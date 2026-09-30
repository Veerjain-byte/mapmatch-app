# MapMatch Android SDK

One Kotlin file that streams a phone's GPS fixes to a MapMatch Analytics
server (`POST /api/ingest`). Fixes are sent as a JSON array every few seconds,
buffered in memory (newest 100) while the server is unreachable, and resent as
soon as the network comes back.

## Add it to your app

**Option 1: copy the file.** Put `MapMatchClient.kt` in your app, for example
`app/src/main/java/com/mapmatch/sdk/MapMatchClient.kt` (keep the package, or
change its first `package` line to one of yours). Then add to
`app/build.gradle.kts`:

```kotlin
dependencies {
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.8.1")
    implementation("com.google.android.gms:play-services-location:21.3.0")
}
```

**Option 2: use this folder as a module.** In `settings.gradle.kts`:

```kotlin
include(":mapmatch-sdk")
project(":mapmatch-sdk").projectDir = file("../android-sdk")   // path to this folder
```

and in the app: `implementation(project(":mapmatch-sdk"))`. Your root
build file must declare the Android library and Kotlin Android plugins
(`apply false`), as new Android Studio projects already do.

Needs minSdk 24 and Google Play services on the phone (for the fused location
provider).

## Permissions

In your app's `AndroidManifest.xml`:

```xml
<uses-permission android:name="android.permission.INTERNET" />
<uses-permission android:name="android.permission.ACCESS_NETWORK_STATE" />
<uses-permission android:name="android.permission.ACCESS_COARSE_LOCATION" />
<uses-permission android:name="android.permission.ACCESS_FINE_LOCATION" />
<uses-permission android:name="android.permission.ACCESS_BACKGROUND_LOCATION" />
```

- `ACCESS_NETWORK_STATE` lets the client notice when connectivity returns.
  Without it the SDK still works, but only retries on its timer.
- `ACCESS_COARSE_LOCATION` must be declared next to FINE: since Android 12 a
  FINE request without COARSE in the manifest is ignored.
- Location permissions must also be **granted at runtime** before `start()`,
  or it throws `SecurityException`. Ask for FINE (with COARSE) first; ask for
  BACKGROUND separately afterwards (Android sends the user to Settings for it).

**Tracking with the screen off.** `ACCESS_BACKGROUND_LOCATION` alone does not
keep your app alive: Android stops location updates for backgrounded apps
within minutes. For continuous tracking, run the client from a foreground
service with a visible notification, which on targetSdk 34 also needs:

```xml
<uses-permission android:name="android.permission.FOREGROUND_SERVICE" />
<uses-permission android:name="android.permission.FOREGROUND_SERVICE_LOCATION" />
<service android:name=".TrackingService" android:foregroundServiceType="location" android:exported="false" />
```

**Plain `http://` servers** (a laptop on your Wi-Fi) are blocked by default
since Android 9. For development, add `android:usesCleartextTraffic="true"`
to `<application>`, or better, a network security config that allows only
your server's address. Use `https://` for anything real.

## Usage

```kotlin
val client = MapMatchClient(context, "http://192.168.1.20:4173", "PHONE-1A2B3C", "mm_device_...")
client.statusListener = MapMatchClient.StatusListener { s -> Log.d("MapMatch", "$s") }
client.start(intervalMs = 3000)   // after location permission is granted
// ...
client.stop()
```

`context` is required (the location and connectivity services need it); the
client keeps only the application context, so passing an Activity does not
leak it.

### Pairing with a QR code

Open `http://<server>/pair.html` in a browser signed in with an admin key. It
shows a QR code for a link like

```
mapmatch://pair?server=http%3A%2F%2F192.168.1.20%3A4173&deviceId=PHONE-1A2B3C&key=mm_device_...
```

Scan it with any QR scanner in your app (ML Kit, ZXing) and build the client
from it:

```kotlin
val client = MapMatchClient.fromPairingUri(context, scannedText)
```

To let the phone's own camera app open your app when it scans the code,
register the scheme on an activity and read `intent.data`:

```xml
<intent-filter>
    <action android:name="android.intent.action.VIEW" />
    <category android:name="android.intent.category.DEFAULT" />
    <category android:name="android.intent.category.BROWSABLE" />
    <data android:scheme="mapmatch" android:host="pair" />
</intent-filter>
```

Store the three values (server, deviceId, key) yourself, for example in
EncryptedSharedPreferences, so the phone stays paired across app restarts.

## Behaviour

| Situation | What happens |
| --- | --- |
| Normal | Fixes from the fused provider (high accuracy, every `intervalMs`) are posted as one JSON array per interval: `[{deviceId, lat, lon, ts, accuracy, speed, heading}, ...]`. `accuracy`, `speed` and `heading` are left out when the phone does not report them, rather than sent as 0 |
| No network | Nothing is attempted; fixes accumulate. When `ConnectivityManager` reports a network, the buffer is sent immediately |
| Server down, 5xx, 429 | Fixes are kept; retries back off (interval, then doubling up to 60 s) |
| Buffer full (100) | The oldest fix is dropped for each new one; counted in `Status.droppedTotal` |
| 401 / 403 | Fixes are kept and `Status.authFailed` is set. Usually the server restarted: its keys live in memory, so pair the phone again |
| 400 | The server rejected the fixes as invalid; they are dropped, since resending cannot help |
| `stop()` | Location updates and the network callback are removed and any request in flight is cancelled. Buffered fixes stay in memory and go out after the next `start()` |

The buffer is in memory only: fixes still buffered when Android kills the
process are lost.

## Server side

`GET /api/pair` (admin key) creates a device key and device id and returns the
link, used by `pair.html`. For a phone to connect, the server must listen on
the network, not only on `127.0.0.1`:

```bat
set HOST=0.0.0.0
npm start
```

and Windows Firewall must allow the port (4173 by default). The pair page
warns about both.
