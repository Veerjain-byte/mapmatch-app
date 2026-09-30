// Phone tracker: watchPosition -> batched POSTs to /api/ingest.
//
// - Fixes are queued and sent every few seconds as one JSON array.
// - When the network drops (or the server is unreachable), the queue keeps
//   growing (up to MAX_QUEUE, oldest dropped first) and is persisted to
//   localStorage, so a reload does not lose it; it is sent when the browser
//   comes back online.
// - A screen Wake Lock keeps the display on while tracking: most phones stop
//   GPS for a tab once the screen turns off.
// - Geolocation only works in a secure context (HTTPS or localhost).

const $ = (id) => document.getElementById(id);
const LS = {
  key: 'mapmatch_tracker_key',
  device: 'mapmatch_tracker_device',
  fleet: 'mapmatch_tracker_fleet',
  interval: 'mapmatch_tracker_interval',
  queue: 'mapmatch_tracker_queue',
  awake: 'mapmatch_tracker_awake',
};
const MAX_QUEUE = 2000; // ~250 KB in localStorage
const MAX_BATCH = 500;

const store = {
  get(k) {
    try {
      return localStorage.getItem(k);
    } catch {
      return null;
    }
  },
  set(k, v) {
    try {
      if (v == null) localStorage.removeItem(k);
      else localStorage.setItem(k, v);
    } catch {
      /* private mode or quota: keep going without persistence */
    }
  },
};

const state = {
  watchId: null,
  timer: null,
  queue: loadQueue(),
  sent: 0,
  last: null, // last GeolocationPosition
  lastSentTs: 0,
  wakeLock: null,
  backoffMs: 0,
  sending: false,
};

function loadQueue() {
  try {
    const q = JSON.parse(store.get(LS.queue) || '[]');
    return Array.isArray(q) ? q.slice(-MAX_QUEUE) : [];
  } catch {
    return [];
  }
}
const saveQueue = () => store.set(LS.queue, state.queue.length ? JSON.stringify(state.queue) : null);

// ---- settings --------------------------------------------------------------------

function randomId() {
  const a = new Uint8Array(3);
  crypto.getRandomValues(a);
  return `PHONE-${[...a].map((b) => b.toString(16).padStart(2, '0')).join('').toUpperCase()}`;
}

$('deviceId').value = store.get(LS.device) || randomId();
store.set(LS.device, $('deviceId').value);
$('apiKey').value = store.get(LS.key) || '';
$('fleet').value = store.get(LS.fleet) || '';
$('interval').value = store.get(LS.interval) || '5000';
$('keepAwake').checked = store.get(LS.awake) !== '0';

$('deviceId').addEventListener('change', () => store.set(LS.device, $('deviceId').value.trim()));
$('fleet').addEventListener('change', () => store.set(LS.fleet, $('fleet').value.trim() || null));
$('interval').addEventListener('change', () => {
  store.set(LS.interval, $('interval').value);
  if (state.timer) restartTimer();
});
$('keepAwake').addEventListener('change', () => {
  store.set(LS.awake, $('keepAwake').checked ? '1' : '0');
  if (state.watchId != null) ($('keepAwake').checked ? acquireWakeLock() : releaseWakeLock());
});
$('apiKey').addEventListener('change', () => {
  if ($('rememberKey').checked) store.set(LS.key, $('apiKey').value.trim() || null);
});
$('rememberKey').addEventListener('change', () => {
  store.set(LS.key, $('rememberKey').checked ? $('apiKey').value.trim() || null : null);
});
$('btnForget').addEventListener('click', () => {
  store.set(LS.key, null);
  $('apiKey').value = '';
  setServer('Saved key removed from this phone.');
});
$('settings').addEventListener('submit', (e) => e.preventDefault());

// ---- capability checks -------------------------------------------------------------

const secure = window.isSecureContext;
const hasGeo = 'geolocation' in navigator;
$('secureNotice').hidden = secure;
$('noGeoNotice').hidden = !secure || hasGeo;
if (!secure || !hasGeo) $('btnToggle').disabled = true;

// ---- UI --------------------------------------------------------------------------------

function setPill(kind, text) {
  const p = $('statePill');
  p.className = `pill ${kind}`;
  p.textContent = text;
}
function setServer(text) {
  $('rServer').textContent = text;
}
const fmtAge = (ms) => (ms < 1500 ? 'just now' : ms < 90000 ? `${Math.round(ms / 1000)} s ago` : `${Math.round(ms / 60000)} min ago`);

function render() {
  const p = state.last;
  if (p) {
    const c = p.coords;
    $('rPos').textContent = `${c.latitude.toFixed(5)}, ${c.longitude.toFixed(5)}`;
    $('rAcc').textContent = `±${Math.round(c.accuracy)} m`;
    $('rSpeed').textContent = c.speed == null || Number.isNaN(c.speed) ? '–' : `${(c.speed * 3.6).toFixed(0)} km/h`;
    $('rHeading').textContent = c.heading == null || Number.isNaN(c.heading) ? '–' : `${Math.round(c.heading)}°`;
    $('rAge').textContent = fmtAge(Date.now() - p.timestamp);
  }
  $('rSent').textContent = state.sent.toLocaleString();
  $('rQueued').textContent = state.queue.length.toLocaleString();
  $('rWake').textContent = state.wakeLock ? 'kept on' : 'wakeLock' in navigator ? 'may sleep' : 'no wake lock';
  const tracking = state.watchId != null;
  $('btnToggle').textContent = tracking ? 'Stop tracking' : 'Start tracking';
  $('btnToggle').classList.toggle('stop', tracking);
  $('btnToggle').classList.toggle('btn-primary', !tracking);
}
setInterval(render, 1000);

// ---- tracking ----------------------------------------------------------------------------

function start() {
  const key = $('apiKey').value.trim();
  if (!key) {
    setServer('Enter the ingest API key first, or scan a pairing QR code from your administrator.');
    $('apiKey').focus();
    return;
  }
  if (!$('deviceId').value.trim()) $('deviceId').value = randomId();
  if ($('rememberKey').checked) store.set(LS.key, key);
  setPill('waiting', 'waiting for GPS');
  state.watchId = navigator.geolocation.watchPosition(onPosition, onGeoError, {
    enableHighAccuracy: true,
    maximumAge: 0,
    timeout: 30000,
  });
  restartTimer();
  if ($('keepAwake').checked) acquireWakeLock();
  render();
}

function stop() {
  if (state.watchId != null) navigator.geolocation.clearWatch(state.watchId);
  state.watchId = null;
  clearTimeout(state.timer);
  state.timer = null;
  releaseWakeLock();
  flush(); // send what is queued
  setPill('', 'stopped');
  render();
}

$('btnToggle').addEventListener('click', () => (state.watchId == null ? start() : stop()));

// ---- QR pairing --------------------------------------------------------------------------
// An admin's pairing QR opens /tracker#pair=<one-time code>. The code is
// traded once for this phone's own device key, which is then saved here, so
// nobody has to type or see a key. The fragment is removed from the address
// bar straight away and never reaches the server's logs.

function showPairNotice(kind, text) {
  const n = $('pairNotice');
  n.className = `notice ${kind}`;
  n.textContent = text;
  n.hidden = false;
}

async function claimPairing(code) {
  if (state.watchId != null) stop();
  showPairNotice('', 'Pairing this phone…');
  try {
    const res = await fetch('/api/pair/claim', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code }),
      cache: 'no-store',
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || `Pairing failed (HTTP ${res.status}).`);
    $('apiKey').value = body.key;
    $('rememberKey').checked = true;
    store.set(LS.key, body.key);
    $('deviceId').value = body.deviceId;
    store.set(LS.device, body.deviceId);
    $('fleet').value = body.fleetId || '';
    store.set(LS.fleet, body.fleetId || null);
    // Fixes queued under an old identity would be sent with the new key.
    state.queue = [];
    saveQueue();
    showPairNotice('ok', `Paired as ${body.deviceId}${body.fleetId ? ` in fleet ${body.fleetId}` : ''}. Tap Start tracking.`);
    render();
  } catch (err) {
    showPairNotice('error', err.message);
  }
}

{
  const m = /(?:^#|&)pair=([A-Za-z0-9_-]{16,64})/.exec(location.hash);
  if (m) {
    history.replaceState(null, '', location.pathname + location.search);
    claimPairing(m[1]);
  }
}

function onPosition(p) {
  // Browsers sometimes repeat a fix; one per second is plenty.
  if (state.last && p.timestamp - state.last.timestamp < 900) return;
  state.last = p;
  const c = p.coords;
  const fix = {
    deviceId: $('deviceId').value.trim(),
    ts: p.timestamp,
    lat: c.latitude,
    lon: c.longitude,
    accuracy: Math.round(c.accuracy * 10) / 10,
  };
  // Leave speed / heading out when unknown: 0 would claim a stationary fix
  // heading due north.
  if (c.speed != null && !Number.isNaN(c.speed)) fix.speed = c.speed;
  if (c.heading != null && !Number.isNaN(c.heading)) fix.heading = c.heading;
  const fleet = $('fleet').value.trim();
  if (fleet) fix.meta = { fleet };
  state.queue.push(fix);
  if (state.queue.length > MAX_QUEUE) state.queue.splice(0, state.queue.length - MAX_QUEUE);
  saveQueue();
  if (navigator.onLine === false) setPill('offline', 'offline · queueing');
  else if (!state.backoffMs) setPill('tracking', 'tracking');
  render();
}

function onGeoError(err) {
  const msg = {
    1: 'Location permission denied. Allow location for this site in the browser settings, then start again.',
    2: 'Position unavailable. Move somewhere with a clearer view of the sky.',
    3: 'No GPS fix yet (timed out); still trying.',
  }[err.code] || err.message;
  setServer(msg);
  if (err.code === 1) {
    setPill('error', 'no permission');
    stop();
  }
}

function restartTimer() {
  clearTimeout(state.timer);
  const every = Number($('interval').value) || 5000;
  state.timer = setTimeout(async () => {
    await flush();
    if (state.watchId != null) restartTimer();
  }, every + state.backoffMs);
}

async function flush() {
  if (state.sending || !state.queue.length) return;
  if (navigator.onLine === false) return; // the 'online' event triggers a send
  const key = $('apiKey').value.trim();
  if (!key) return;
  state.sending = true;
  const batch = state.queue.slice(0, MAX_BATCH);
  try {
    const res = await fetch('/api/ingest', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': key },
      body: JSON.stringify(batch),
      keepalive: batch.length < 100, // lets a final send finish as the page closes
    });
    if (res.ok || res.status === 400) {
      // 400: the server rejected these fixes as invalid; resending cannot help.
      state.queue.splice(0, batch.length);
      saveQueue();
      if (res.ok) {
        const body = await res.json().catch(() => ({}));
        state.sent += body.accepted ?? batch.length;
        state.lastSentTs = Date.now();
        state.backoffMs = 0;
        setServer(`Last upload ${new Date().toLocaleTimeString()}: ${body.accepted ?? batch.length} fixes accepted.`);
        if (state.watchId != null) setPill('tracking', 'tracking');
      } else {
        setServer('The server rejected some fixes as invalid; they were dropped.');
      }
    } else if (res.status === 401 || res.status === 403) {
      stop();
      setPill('error', 'key refused');
      setServer('The server refused the API key (it may have been revoked). Scan a new pairing QR code or enter a valid key, then start again.');
    } else {
      throw new Error(`HTTP ${res.status}`);
    }
  } catch (err) {
    // Network error, 429 or 5xx: keep the queue, back off (5 s doubling to 60 s).
    state.backoffMs = Math.min(60000, state.backoffMs ? state.backoffMs * 2 : 5000);
    setPill('offline', 'retrying');
    setServer(`Upload failed (${err.message}); ${state.queue.length} fixes kept, retrying in ${Math.round(((Number($('interval').value) || 5000) + state.backoffMs) / 1000)} s.`);
  } finally {
    state.sending = false;
    render();
  }
}

window.addEventListener('online', () => {
  state.backoffMs = 0;
  flush();
});
window.addEventListener('offline', () => {
  if (state.watchId != null) setPill('offline', 'offline · queueing');
});
// Last chance to send when the page is hidden or closed.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') flush();
  else if (state.watchId != null && $('keepAwake').checked) acquireWakeLock(); // the lock is lost when hidden
});

// ---- wake lock -----------------------------------------------------------------------------

async function acquireWakeLock() {
  if (!('wakeLock' in navigator) || state.wakeLock) return;
  try {
    state.wakeLock = await navigator.wakeLock.request('screen');
    state.wakeLock.addEventListener('release', () => {
      state.wakeLock = null;
      render();
    });
  } catch {
    state.wakeLock = null; // battery saver, or not allowed right now
  }
  render();
}

function releaseWakeLock() {
  if (state.wakeLock) state.wakeLock.release().catch(() => {});
  state.wakeLock = null;
}

if (state.queue.length) setServer(`${state.queue.length} fixes from an earlier session are waiting; they are sent when tracking starts.`);
render();
