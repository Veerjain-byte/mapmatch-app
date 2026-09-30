// MapMatch Analytics: minimal Android client.
//
// Streams the phone's GPS fixes to a MapMatch server's POST /api/ingest.
//
//   val client = MapMatchClient(context, "http://192.168.1.20:4173", "PHONE-1a2b3c", "mm_device_...")
//   client.start()          // after the location permission is granted
//   client.stop()
//
// Fixes are collected from the fused location provider and posted as one
// JSON array every intervalMs. When the server cannot be reached they stay in
// an in-memory buffer (newest 100 kept) and are sent when the network comes
// back or the next attempt succeeds. Nothing is written to disk: fixes still
// buffered when the process dies are lost.
//
// Dependencies: OkHttp 4, kotlinx-coroutines-android, play-services-location 21+.

package com.mapmatch.sdk

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.PackageManager
import android.location.Location
import android.net.ConnectivityManager
import android.net.Network
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.util.Log
import com.google.android.gms.location.FusedLocationProviderClient
import com.google.android.gms.location.LocationCallback
import com.google.android.gms.location.LocationRequest
import com.google.android.gms.location.LocationResult
import com.google.android.gms.location.LocationServices
import com.google.android.gms.location.Priority
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import okhttp3.Call
import okhttp3.Callback
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlin.math.min

class MapMatchClient(
    context: Context,
    serverUrl: String,
    val deviceId: String,
    private val apiKey: String,
) {
    /** One GPS fix, as the server's /api/ingest expects it. */
    data class Fix(
        val lat: Double,
        val lon: Double,
        val ts: Long,
        val accuracy: Float?,
        val speed: Float?,
        val heading: Float?,
    )

    /** Delivery state, reported after every send attempt. */
    data class Status(
        /** Fixes waiting to be sent. */
        val buffered: Int,
        /** Fixes the server has accepted since this client was created. */
        val sentTotal: Long,
        /** Fixes discarded: buffer overflow, or rejected by the server as invalid. */
        val droppedTotal: Long,
        /** HTTP status of the last attempt, null if it never reached the server. */
        val lastHttpCode: Int?,
        /** Why the last attempt failed, null on success. */
        val lastError: String?,
        /** The server refused the API key (401/403). Re-pair the device. */
        val authFailed: Boolean,
    )

    fun interface StatusListener {
        fun onStatus(status: Status)
    }

    companion object {
        private const val TAG = "MapMatchClient"
        const val MAX_BUFFER = 100
        private const val MAX_BACKOFF_MS = 60_000L
        private val JSON = "application/json; charset=utf-8".toMediaType()

        /**
         * Build a client from a pairing link, as shown by the server's pair page:
         * mapmatch://pair?server=<url>&deviceId=<id>&key=<device key>
         */
        @JvmStatic
        fun fromPairingUri(context: Context, uri: String): MapMatchClient {
            val u = Uri.parse(uri)
            require(u.scheme == "mapmatch" && u.host == "pair") { "not a mapmatch://pair link: $uri" }
            val server = u.getQueryParameter("server")
            val deviceId = u.getQueryParameter("deviceId")
            val key = u.getQueryParameter("key")
            require(!server.isNullOrBlank() && !deviceId.isNullOrBlank() && !key.isNullOrBlank()) {
                "pairing link needs server, deviceId and key"
            }
            return MapMatchClient(context, server, deviceId, key)
        }
    }

    private val appContext: Context = context.applicationContext
    private val ingestUrl: String = serverUrl.trim().trimEnd('/') + "/api/ingest"

    init {
        require(ingestUrl.startsWith("http://") || ingestUrl.startsWith("https://")) {
            "serverUrl must start with http:// or https://"
        }
        require(deviceId.isNotBlank()) { "deviceId is required" }
        require(apiKey.isNotBlank()) { "apiKey is required" }
    }

    /** Called on the main thread after each send attempt. */
    var statusListener: StatusListener? = null

    private val http = OkHttpClient.Builder()
        .connectTimeout(10, TimeUnit.SECONDS)
        .callTimeout(20, TimeUnit.SECONDS)
        .build()
    private val fused: FusedLocationProviderClient = LocationServices.getFusedLocationProviderClient(appContext)
    private val connectivity = appContext.getSystemService(ConnectivityManager::class.java)
    private val mainHandler = Handler(Looper.getMainLooper())

    // Guarded by `buffer`. Survives stop()/start(), so a restart resends it.
    // Each fix carries a sequence number so a successful send removes exactly
    // the fixes it carried, even if overflow dropped some meanwhile.
    private val buffer = ArrayDeque<Pair<Long, Fix>>()
    private var nextSeq = 0L
    private val sendLock = Mutex() // one POST at a time

    @Volatile private var scope: CoroutineScope? = null
    @Volatile private var online = true
    @Volatile private var backoffMs = 0L
    @Volatile private var sentTotal = 0L
    @Volatile private var droppedTotal = 0L
    @Volatile private var authFailed = false
    private var intervalMs = 3000L

    val isRunning: Boolean get() = scope != null

    /** Number of fixes waiting to be sent. */
    val bufferedCount: Int get() = synchronized(buffer) { buffer.size }

    private val locationCallback = object : LocationCallback() {
        override fun onLocationResult(result: LocationResult) {
            // Several locations arrive together when the OS batches updates.
            for (location in result.locations) enqueue(location.toFix())
        }
    }

    private val networkCallback = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) {
            online = true
            backoffMs = 0
            flushSoon() // connectivity is back: send what piled up
        }

        override fun onLost(network: Network) {
            // The default network changed or vanished; onAvailable follows if
            // another one takes over.
            online = connectivity?.activeNetwork != null
        }
    }

    /**
     * Start collecting fixes and sending them every [intervalMs].
     * Needs ACCESS_FINE_LOCATION (or COARSE) granted at runtime first; throws
     * SecurityException otherwise. Calling start() while running restarts with
     * the new interval.
     */
    @SuppressLint("MissingPermission") // checked below
    @Synchronized
    fun start(intervalMs: Long = 3000) {
        require(intervalMs >= 1000) { "intervalMs must be at least 1000" }
        if (!hasLocationPermission()) {
            throw SecurityException("MapMatchClient needs ACCESS_FINE_LOCATION or ACCESS_COARSE_LOCATION granted before start()")
        }
        if (isRunning) stop()
        this.intervalMs = intervalMs
        val newScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        scope = newScope

        val request = LocationRequest.Builder(Priority.PRIORITY_HIGH_ACCURACY, intervalMs)
            .setMinUpdateIntervalMillis(intervalMs / 2)
            .build()
        fused.requestLocationUpdates(request, locationCallback, Looper.getMainLooper())
            .addOnFailureListener { e -> Log.e(TAG, "location updates failed to start", e) }

        online = connectivity?.activeNetwork != null
        try {
            connectivity?.registerDefaultNetworkCallback(networkCallback)
        } catch (e: RuntimeException) {
            // Missing ACCESS_NETWORK_STATE, or too many callbacks registered:
            // still works, just without the instant resend on reconnect.
            Log.w(TAG, "could not watch connectivity: ${e.message}")
        }

        newScope.launch {
            while (isActive) {
                delay(intervalMs + backoffMs)
                flush()
            }
        }
    }

    /**
     * Stop location updates and cancel any request in flight. Buffered fixes
     * are kept in memory and sent after the next start().
     */
    @Synchronized
    fun stop() {
        fused.removeLocationUpdates(locationCallback)
        try {
            connectivity?.unregisterNetworkCallback(networkCallback)
        } catch (_: IllegalArgumentException) {
            // was not registered
        }
        scope?.cancel() // cancels the send loop and the OkHttp call in flight
        scope = null
    }

    /** Add a fix yourself (for example from your own location source). */
    fun enqueue(fix: Fix) {
        synchronized(buffer) {
            buffer.addLast(nextSeq++ to fix)
            // Keep the newest: an old position is worth less than a new one.
            while (buffer.size > MAX_BUFFER) {
                buffer.removeFirst()
                droppedTotal++
            }
        }
    }

    private fun flushSoon() {
        scope?.launch { flush() }
    }

    /** Send everything buffered as one JSON array. */
    private suspend fun flush() = sendLock.withLock {
        if (!online) return@withLock
        val batch = synchronized(buffer) { buffer.toList() }
        if (batch.isEmpty()) return@withLock
        val lastSeq = batch.last().first

        var code: Int? = null
        var error: String? = null
        try {
            code = post(toJson(batch.map { it.second }))
            when {
                code in 200..299 -> {
                    removeUpTo(lastSeq)
                    sentTotal += batch.size
                    backoffMs = 0
                    authFailed = false
                }
                code == 400 || code == 413 -> {
                    // The server rejected the fixes themselves; resending the
                    // same data cannot succeed.
                    droppedTotal += removeUpTo(lastSeq)
                    error = "server rejected the batch (HTTP $code)"
                }
                code == 401 || code == 403 -> {
                    authFailed = true
                    error = "API key refused (HTTP $code); the key may have been revoked or the server restarted"
                    increaseBackoff()
                }
                else -> { // 429, 5xx, anything unexpected: keep and retry later
                    error = "HTTP $code"
                    increaseBackoff()
                }
            }
        } catch (e: IOException) {
            error = e.message ?: e.javaClass.simpleName
            increaseBackoff()
        }
        if (error != null) Log.w(TAG, "send failed: $error; ${bufferedCount} fixes buffered")
        report(code, error)
    }

    /** Remove the fixes up to and including [seq]; returns how many were removed. */
    private fun removeUpTo(seq: Long): Int = synchronized(buffer) {
        var n = 0
        while (buffer.isNotEmpty() && buffer.first().first <= seq) {
            buffer.removeFirst()
            n++
        }
        n
    }

    private fun increaseBackoff() {
        backoffMs = if (backoffMs == 0L) intervalMs else min(backoffMs * 2, MAX_BACKOFF_MS)
    }

    private suspend fun post(body: String): Int = suspendCancellableCoroutine { cont ->
        val request = Request.Builder()
            .url(ingestUrl)
            .header("Authorization", "Bearer $apiKey")
            .post(body.toRequestBody(JSON))
            .build()
        val call = http.newCall(request)
        cont.invokeOnCancellation { call.cancel() }
        call.enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) {
                if (cont.isActive) cont.resumeWithException(e)
            }

            override fun onResponse(call: Call, response: Response) {
                val code = response.use { it.code }
                if (cont.isActive) cont.resume(code)
            }
        })
    }

    private fun toJson(batch: List<Fix>): String {
        val array = JSONArray()
        for (f in batch) {
            val o = JSONObject()
                .put("deviceId", deviceId)
                .put("lat", f.lat)
                .put("lon", f.lon)
                .put("ts", f.ts)
            // Omitted rather than sent as 0: 0 would claim a stationary fix
            // heading due north.
            f.accuracy?.let { o.put("accuracy", it.toDouble()) }
            f.speed?.let { o.put("speed", it.toDouble()) }
            f.heading?.let { o.put("heading", it.toDouble()) }
            array.put(o)
        }
        return array.toString()
    }

    private fun report(code: Int?, error: String?) {
        val listener = statusListener ?: return
        val status = Status(bufferedCount, sentTotal, droppedTotal, code, error, authFailed)
        mainHandler.post { listener.onStatus(status) }
    }

    private fun hasLocationPermission(): Boolean =
        appContext.checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED ||
            appContext.checkSelfPermission(Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED

    private fun Location.toFix() = Fix(
        lat = latitude,
        lon = longitude,
        ts = time,
        accuracy = if (hasAccuracy()) accuracy else null,
        speed = if (hasSpeed()) speed else null,
        heading = if (hasBearing()) bearing else null,
    )
}
