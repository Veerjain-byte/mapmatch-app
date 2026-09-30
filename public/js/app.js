// Live analytics controller: consumes the SSE match stream, keeps the map,
// vehicle list, history, zones and inspector in sync, and republishes every
// update on the UI bus (ui.js) for the Overview, Simulator, Validation and
// System views. It is the only place the stream is opened.

import { MapView, confidenceColor } from './map.js';
import { $, el, esc, fmt, on, emit, shared, adminFetch, notice, drawSparkline } from './ui.js';

const map = new MapView($('map'));
const state = {
  devices: new Map(),   // id -> summary from the server
  fixes: new Map(),     // id -> recent match records
  selected: null,
  metrics: null,
  sim: null,
  matcherCfg: null,
  filter: '',
  sortBy: 'id',
  geoEvents: [],        // last 20 geofence events, newest first
  zones: [],            // zone list from the server
  occupancy: {},        // zone id -> vehicles inside
  zoneCount: 0,
  tab: 'live',          // 'live' | 'history'
  trips: [],            // stored trips of the selected device
  tripsFor: null,       // device those trips belong to
};

// ---------------------------------------------------------------- bootstrap

let started = false;
let liveVisible = false;

/** Open the stream and load the road network. Safe to call more than once. */
export async function startLive() {
  if (started) return;
  started = true;
  applyLayout();
  // Basemap settings from the server (BASEMAP_TILE_URL). Defaults stay if unreachable.
  fetch('/api/config')
    .then((r) => (r.ok ? r.json() : null))
    .then((cfg) => {
      if (!cfg) return;
      emit('config', cfg);
      map.setBasemap(cfg.basemapTileUrl, cfg.basemapAttribution);
      if (!cfg.basemapTileUrl) {
        const cb = document.querySelector('[data-layer=basemap]');
        cb.checked = false;
        cb.disabled = true;
        cb.parentElement.title = 'Basemap turned off on this server (BASEMAP_TILE_URL=off)';
      }
    })
    .catch(() => {});
  const payload = await fetchNetwork();
  map.setNetwork(payload);
  const s = payload.stats;
  emit('network', s);
  $('netSummary').textContent =
    `· ${s.edges.toLocaleString()} road segments · ${s.lengthKm.toLocaleString()} km`;
  connect();
  loop();
}

/** Called by the router when the Live view is shown or hidden. */
export function setLiveVisible(visible) {
  liveVisible = visible;
  if (visible) {
    applyLayout();
    frameFleet();
    map.dirty = true;
  }
}

/**
 * Road geometry, retried while the server is still starting (503) or
 * unreachable, so opening the dashboard during a deploy does not leave a
 * blank page.
 */
let retryNetworkNow = null;
$('mapStateRetry').addEventListener('click', () => retryNetworkNow && retryNetworkNow());

function mapState(text, { error = false, retry = false } = {}) {
  $('mapState').hidden = false;
  $('mapState').classList.toggle('error', error);
  $('mapStateText').textContent = text;
  $('mapStateRetry').hidden = !retry;
  $('netSummary').textContent = `· ${text}`;
}

async function fetchNetwork() {
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch('/api/network');
      if (res.ok) {
        const payload = await res.json();
        $('mapState').hidden = true;
        return payload;
      }
      if (res.status === 503) mapState('The server is starting and still loading the road network. This page will update by itself.');
      else mapState(`The road network could not be loaded (HTTP ${res.status}). Retrying…`, { error: true, retry: true });
    } catch {
      mapState('Cannot reach the server. Check your connection; retrying…', { error: true, retry: true });
    }
    // Wait with backoff, or until the person presses "Try again".
    await new Promise((r) => {
      const t = setTimeout(r, Math.min(15000, 1000 * 2 ** attempt));
      retryNetworkNow = () => {
        clearTimeout(t);
        attempt = -1;
        r();
      };
    });
    retryNetworkNow = null;
  }
}

// Render only while the map is on screen; the stream keeps state current
// in the background, so switching back is instant.
function loop() {
  if (liveVisible && !document.hidden) {
    if (map.selected && map.devices.has(map.selected)) map.pulse(); // animates the selected vehicle's marker
    map.render();
  }
  requestAnimationFrame(loop);
}

// ---------------------------------------------------------------- history + replay

const fmtDuration = (sec) => {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  return h ? `${h}h ${String(m).padStart(2, '0')}m` : `${m}m ${String(s).padStart(2, '0')}s`;
};
const fmtKm = (m) => (m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${Math.round(m)} m`);
const fmtWhen = (iso) =>
  new Date(iso).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const fmtClockMs = (ms) => {
  const s = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

function setTab(tab) {
  if (tab === 'model' && !mobile.matches) tab = 'live';
  state.tab = tab;
  for (const [id, name] of [['tabLive', 'live'], ['tabHistory', 'history'], ['tabZones', 'zones'], ['tabModel', 'model']]) {
    $(id).setAttribute('aria-selected', String(tab === name));
    $(id).tabIndex = tab === name ? 0 : -1;
  }
  $('liveView').hidden = tab !== 'live';
  $('historyView').hidden = tab !== 'history';
  $('zonesView').hidden = tab !== 'zones';
  if (mobile.matches) {
    $('modelView').hidden = tab !== 'model';
    if (sheet.state === 'peek') setSheet('half'); // choosing a tab means "show me"
  }
  if (tab === 'history') loadTrips();
  if (tab === 'zones') renderZoneList();
}
$('tabLive').addEventListener('click', () => setTab('live'));
$('tabHistory').addEventListener('click', () => setTab('history'));
$('tabZones').addEventListener('click', () => setTab('zones'));
$('tabModel').addEventListener('click', () => setTab('model'));
// Arrow keys move between tabs (WAI-ARIA tabs pattern).
document.querySelector('.tabs').addEventListener('keydown', (e) => {
  if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
  const tabs = [...document.querySelectorAll('.tabs [role=tab]')].filter((t) => t.offsetParent !== null);
  const i = tabs.indexOf(document.activeElement);
  const next = tabs[(i + (e.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length];
  next.focus();
  next.click();
});

// ---------------------------------------------------------------- phone layout
//
// Under 768 px the left panel becomes a bottom sheet (peek / half / full) and
// the right panel's content moves into it as the "Model" tab, so there is one
// sheet instead of two competing floating panels. Moving the node keeps its
// event listeners; it moves back when the window grows.

const mobile = window.matchMedia('(max-width: 900px)');
const sheet = { state: 'half', height: 0 };

function sheetHeights() {
  const h = $('panelLeft').parentElement.clientHeight; // the stage (below the top bar)
  return { peek: 88, half: Math.round(h * 0.45), full: Math.max(200, h - 12) };
}

function setSheet(stateName, animate = true) {
  if (!mobile.matches) return;
  sheet.state = stateName;
  applySheetHeight(sheetHeights()[stateName], animate);
  $('sheetHandle').setAttribute('aria-label', `Resize panel (now ${stateName}). Tap to ${stateName === 'full' ? 'shrink' : 'enlarge'}.`);
}

function applySheetHeight(px, animate) {
  sheet.height = px;
  const panel = $('panelLeft');
  panel.classList.toggle('animate', animate);
  document.documentElement.style.setProperty('--sheet-h', `${px}px`);
  map.bottomInset = px;
  map.dirty = true;
}

function applyLayout() {
  const panelRight = $('panelRight');
  const panelLeft = $('panelLeft');
  const model = $('modelView');
  if (mobile.matches) {
    if (model.parentElement !== panelLeft) panelLeft.append(model);
    model.hidden = state.tab !== 'model';
    panelLeft.classList.remove('collapsed');
    setSheet(sheet.state, false);
  } else {
    if (model.parentElement !== panelRight) panelRight.append(model);
    model.hidden = false;
    if (state.tab === 'model') setTab('live');
    document.documentElement.style.removeProperty('--sheet-h');
    map.bottomInset = 0;
    $('legend').classList.remove('open');
  }
  // Keep the default framing clear of the floating panels.
  const stage = $('stage').getBoundingClientRect();
  const lp = $('panelLeft').getBoundingClientRect();
  const rp = $('panelRight').getBoundingClientRect();
  map.inset = mobile.matches
    ? { left: 16, right: 16, top: 56, bottom: 16 }
    : { left: lp.width ? lp.right - stage.left + 16 : 16, right: rp.width ? stage.right - rp.left + 16 : 16, top: 56, bottom: 64 };
  map.resize();
}
mobile.addEventListener('change', applyLayout);
window.addEventListener('resize', () => {
  if (!liveVisible) return;
  if (mobile.matches) setSheet(sheet.state, false);
});

// Drag the handle (or the sheet's header) to resize; release snaps to the
// nearest height. A tap on the handle cycles peek -> half -> full.
{
  let startY = 0;
  let startH = 0;
  let moved = 0;
  let active = false;
  const onDown = (e) => {
    if (!mobile.matches || (e.target.closest('button, input, select') && e.target !== $('sheetHandle') && !$('sheetHandle').contains(e.target))) return;
    active = true;
    moved = 0;
    startY = e.clientY;
    startH = sheet.height;
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onMove = (e) => {
    if (!active) return;
    const dy = startY - e.clientY;
    moved = Math.max(moved, Math.abs(dy));
    const { peek, full } = sheetHeights();
    applySheetHeight(Math.min(full, Math.max(peek, startH + dy)), false);
  };
  const onUp = () => {
    if (!active) return;
    active = false;
    const hs = sheetHeights();
    if (moved < 6) {
      setSheet(sheet.state === 'peek' ? 'half' : sheet.state === 'half' ? 'full' : 'peek');
      return;
    }
    const nearest = Object.entries(hs).sort((a, b) => Math.abs(a[1] - sheet.height) - Math.abs(b[1] - sheet.height))[0][0];
    setSheet(nearest);
  };
  for (const target of [$('sheetHandle'), $('panelLeft').querySelector('.panel-head')]) {
    target.addEventListener('pointerdown', onDown);
    target.addEventListener('pointermove', onMove);
    target.addEventListener('pointerup', onUp);
    target.addEventListener('pointercancel', onUp);
  }
  $('sheetHandle').addEventListener('keydown', (e) => {
    const order = ['peek', 'half', 'full'];
    const i = order.indexOf(sheet.state);
    if (e.key === 'ArrowUp' && i < 2) setSheet(order[i + 1]);
    else if (e.key === 'ArrowDown' && i > 0) setSheet(order[i - 1]);
    else return;
    e.preventDefault();
  });
}

$('btnLayers').addEventListener('click', () => {
  const open = $('legend').classList.toggle('open');
  $('btnLayers').setAttribute('aria-expanded', String(open));
});

let tripsRequest = 0;
async function loadTrips() {
  const id = state.selected;
  $('historyDevice').textContent = id || 'No vehicle selected';
  const hint = $('historyHint');
  const list = $('tripList');
  if (!id) {
    list.replaceChildren();
    hint.hidden = false;
    hint.textContent = 'Select a vehicle to see its stored trips.';
    return;
  }
  const req = ++tripsRequest;
  hint.hidden = false;
  hint.textContent = 'Loading trips…';
  if (state.tripsFor !== id) list.replaceChildren();
  try {
    const res = await fetch(`/api/devices/${encodeURIComponent(id)}/trips?limit=10`);
    if (req !== tripsRequest) return; // a newer selection won
    if (res.status === 503) {
      hint.textContent = 'Stored trips need the optional MySQL history (DATABASE_URL). Recent positions are still on the map.';
      list.replaceChildren();
      return;
    }
    if (res.status === 401 || res.status === 403) {
      hint.textContent = 'Stored trips are visible to signed-in users. Sign in to see them.';
      list.replaceChildren();
      return;
    }
    if (res.status === 404) {
      hint.textContent = `No trips stored for ${id} yet.`;
      list.replaceChildren();
      return;
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = await res.json();
    state.trips = body.trips || [];
    state.tripsFor = id;
    renderTrips();
  } catch (err) {
    if (req === tripsRequest) hint.textContent = `Could not load trips (${err.message}).`;
  }
}

function renderTrips() {
  const list = $('tripList');
  $('historyHint').hidden = state.trips.length > 0;
  list.replaceChildren(
    ...state.trips.map((trip) => {
      const li = el('li', `trip${replay && replay.tripId === trip.id ? ' active' : ''}`);
      li.append(
        el('span', 'trip-when', fmtWhen(trip.startedAt)),
        el('span', 'trip-facts', `${fmtDuration(trip.durationSec)} · ${fmtKm(trip.distanceM)} · ${trip.fixCount} fixes`)
      );
      const btn = el('button', 'trip-replay', 'Replay');
      btn.type = 'button';
      btn.setAttribute('aria-label', `Replay trip starting ${fmtWhen(trip.startedAt)}`);
      btn.addEventListener('click', () => startReplay(trip, btn));
      li.append(btn);
      return li;
    })
  );
}

// Replay state: simulated time t runs from t0 to t1 at `speed` times real time.
let replay = null;

async function startReplay(trip, btn) {
  if (btn) btn.disabled = true;
  try {
    const res = await fetch(`/api/trips/${trip.id}/replay`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (!data.points.length) throw new Error('trip has no fixes');
    stopReplay();
    replay = {
      tripId: trip.id,
      deviceId: data.trip.deviceId,
      t0: data.points[0].t,
      t1: data.points[data.points.length - 1].t,
      t: data.points[0].t,
      playing: true,
      resumeAfterScrub: false,
      speed: Number($('replaySpeed').value) || 10,
      last: performance.now(),
      raf: 0,
    };
    map.startReplay(data.points);
    $('replayDevice').textContent = data.trip.deviceId;
    $('replayMeta').textContent =
      `${fmtWhen(data.trip.startedAt)} · ${fmtDuration(data.trip.durationSec)} · ${fmtKm(data.trip.distanceM)}` +
      (data.thinned ? ' · thinned for display' : '');
    $('replayScrub').max = String(Math.max(1, replay.t1 - replay.t0));
    $('replayBar').hidden = false;
    updateReplayUi();
    renderTrips();
    replay.raf = requestAnimationFrame(replayFrame);
  } catch (err) {
    $('historyHint').hidden = false;
    $('historyHint').textContent = `Could not load that trip (${err.message}).`;
  } finally {
    if (btn) btn.disabled = false;
  }
}

function replayFrame(now) {
  if (!replay) return;
  const dt = now - replay.last;
  replay.last = now;
  if (replay.playing) {
    replay.t = Math.min(replay.t1, replay.t + dt * replay.speed);
    if (replay.t >= replay.t1) replay.playing = false; // stop at the end
    map.setReplayTime(replay.t);
    updateReplayUi();
  }
  replay.raf = requestAnimationFrame(replayFrame);
}

function updateReplayUi() {
  if (!replay) return;
  $('replayScrub').value = String(Math.round(replay.t - replay.t0));
  $('replayClock').textContent = clock(replay.t);
  $('replayElapsed').textContent = `${fmtClockMs(replay.t - replay.t0)} / ${fmtClockMs(replay.t1 - replay.t0)}`;
  const playBtn = $('replayPlay');
  playBtn.textContent = replay.playing ? '❚❚' : '▶';
  playBtn.setAttribute('aria-label', replay.playing ? 'Pause' : 'Play');
}

function stopReplay() {
  if (!replay) return;
  cancelAnimationFrame(replay.raf);
  replay = null;
  map.stopReplay();
  $('replayBar').hidden = true;
  renderTrips();
}

$('replayPlay').addEventListener('click', () => {
  if (!replay) return;
  if (!replay.playing && replay.t >= replay.t1) replay.t = replay.t0; // replay from the start
  replay.playing = !replay.playing;
  replay.last = performance.now();
  updateReplayUi();
});
$('replayClose').addEventListener('click', stopReplay);
$('replaySpeed').addEventListener('change', (e) => {
  if (replay) replay.speed = Number(e.target.value) || 10;
});
// Dragging the timeline jumps straight to that moment; playback pauses while
// the thumb is held and resumes when it is released.
const scrub = $('replayScrub');
scrub.addEventListener('pointerdown', () => {
  if (!replay) return;
  replay.resumeAfterScrub = replay.playing;
  replay.playing = false;
});
scrub.addEventListener('input', () => {
  if (!replay) return;
  replay.t = replay.t0 + Number(scrub.value);
  map.setReplayTime(replay.t);
  updateReplayUi();
});
const endScrub = () => {
  if (!replay || !replay.resumeAfterScrub) return;
  replay.resumeAfterScrub = false;
  replay.playing = replay.t < replay.t1;
  replay.last = performance.now();
  updateReplayUi();
};
scrub.addEventListener('pointerup', endScrub);
scrub.addEventListener('change', endScrub);
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && replay && liveVisible) stopReplay();
});

// ---------------------------------------------------------------- geofences

const TOAST_MS = 5000;
const MAX_TOASTS = 4;
const clock = (ts) =>
  new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const fmtDwell = (sec) => (sec >= 3600 ? `${(sec / 3600).toFixed(1)} h` : sec >= 60 ? `${Math.round(sec / 60)} min` : `${sec} s`);
const EVENT_TEXT = { enter: 'entered', exit: 'left', dwell: 'has been in' };

function setZones(zones) {
  state.zones = zones;
  map.setZones(zones);
  state.zoneCount = zones.length;
  $('geofenceCount').textContent = `${zones.length} zone${zones.length === 1 ? '' : 's'}`;
  emit('zones', zones);
  renderGeofenceEvents();
  renderZoneList();
}

function setOccupancy(occ) {
  if (!occ) return;
  const changed = JSON.stringify(occ) !== JSON.stringify(state.occupancy);
  state.occupancy = occ;
  map.setOccupancy(occ);
  if (changed && state.tab === 'zones') renderZoneList();
}

function onGeofenceEvent(evt) {
  state.geoEvents.unshift(evt);
  if (state.geoEvents.length > 20) state.geoEvents.length = 20;
  renderGeofenceEvents();
  showToast(evt);
  map.flashZone(evt.zone.id, evt.event);
}


function eventSentence(evt) {
  const verb = EVENT_TEXT[evt.event] || evt.event;
  return evt.event === 'dwell' && evt.dwellSec ? ` ${verb} ${evt.zone.name} for ${fmtDwell(evt.dwellSec)}` : ` ${verb} ${evt.zone.name}`;
}

/** Select a device and centre the map on it (without toggling it off). */
function focusDevice(id) {
  if (state.selected !== id) select(id);
  const d = state.devices.get(id);
  if (d && d.lat != null) map.flyTo(d.lat, d.lon, Math.max(map.zoom, 14));
}

function showToast(evt) {
  const host = $('toasts');
  const toast = el('button', `toast ${evt.event}`);
  toast.type = 'button';
  const text = el('span', 'toast-text');
  text.append(el('b', null, evt.deviceId), eventSentence(evt));
  const time = el('time', null, clock(evt.ts));
  time.dateTime = new Date(evt.ts).toISOString();
  toast.title = 'Show this vehicle on the map';
  toast.append(text, time);
  toast.addEventListener('click', () => focusDevice(evt.deviceId));
  host.prepend(toast);
  while (host.children.length > MAX_TOASTS) host.lastChild.remove();
  setTimeout(() => {
    toast.classList.add('leaving');
    setTimeout(() => toast.remove(), 220);
  }, TOAST_MS);
}

function renderGeofenceEvents() {
  const list = $('geofenceEvents');
  list.replaceChildren(
    ...state.geoEvents.map((evt) => {
      const li = el('li', evt.event);
      const btn = el('button', 'geo-row');
      btn.type = 'button';
      btn.title = `${evt.deviceId}${eventSentence(evt)}. Show on the map.`;
      const what = el('span', 'geo-what');
      what.append(el('span', 'geo-device', evt.deviceId), ' ', el('span', 'geo-zone', evt.zone.name));
      btn.append(el('span', 'geo-kind', evt.event), what, el('time', null, clock(evt.ts)));
      btn.addEventListener('click', () => focusDevice(evt.deviceId));
      li.append(btn);
      return li;
    })
  );
  $('geofenceHint').hidden = state.geoEvents.length > 0;
  $('geofenceHint').textContent = state.zoneCount
    ? 'No enter, exit or dwell events yet.'
    : 'No zones yet. Draw one on the Zones tab (admin), or POST /api/geofences.';
  shared.geoEvents = state.geoEvents;
  emit('geoEvents', state.geoEvents);
}

/** Show a vehicle on the live map (used by the Overview lists). */
export function showVehicle(id) {
  location.hash = '#/live';
  setTimeout(() => focusDevice(id), 60);
}

// ---- zones tab

function renderZoneList() {
  const list = $('zoneList');
  const admin = state.viewer && state.viewer.role === 'admin';
  $('zonesHint').hidden = state.zones.length > 0;
  $('zonesHint').textContent = admin ? 'No zones yet. Draw one with + Polygon or + Circle.' : 'No zones yet.';
  list.replaceChildren(
    ...state.zones.map((z) => {
      const li = el('li', `zone${z.active === false ? ' inactive' : ''}`);
      li.dataset.id = z.id;
      const sw = el('span', 'zone-swatch');
      sw.style.background = z.color;
      const name = el('button', 'zone-name', z.name);
      name.type = 'button';
      name.title = 'Show this zone on the map';
      name.addEventListener('click', () => fitZone(z));
      const inside = state.occupancy[z.id] || 0;
      const meta = el(
        'span',
        'zone-meta',
        `${z.type}${z.active === false ? ' · off' : ''} · ${z.rules.alertOn.join('/')}${inside ? ` · ${inside} inside` : ''}`
      );
      const vis = el('button', 'icon-btn', map.hiddenZones.has(z.id) ? 'show' : 'hide');
      vis.type = 'button';
      vis.setAttribute('aria-pressed', String(!map.hiddenZones.has(z.id)));
      vis.setAttribute('aria-label', `${map.hiddenZones.has(z.id) ? 'Show' : 'Hide'} ${z.name} on the map`);
      vis.addEventListener('click', () => {
        if (map.hiddenZones.has(z.id)) map.hiddenZones.delete(z.id);
        else map.hiddenZones.add(z.id);
        map.dirty = true;
        renderZoneList();
      });
      li.append(sw, name, vis, meta);
      if (admin) {
        const edit = el('button', 'icon-btn', 'edit');
        edit.type = 'button';
        edit.setAttribute('aria-label', `Edit ${z.name}`);
        edit.addEventListener('click', () => openZoneEditor({ zone: z }));
        const del = el('button', 'icon-btn danger', 'delete');
        del.type = 'button';
        del.setAttribute('aria-label', `Delete ${z.name}`);
        del.addEventListener('click', () => deleteZone(z));
        const actions = el('span', 'zone-actions');
        actions.append(edit, del);
        li.append(actions);
      }
      if (inside) li.classList.add('occupied');
      return li;
    })
  );
}

function fitZone(z) {
  const [w, s, e, n] = z.bbox;
  const padLat = Math.max(0.002, (n - s) * 0.25);
  const padLon = Math.max(0.002, (e - w) * 0.25);
  map.userMoved = true;
  map.fitBounds({ minLat: s - padLat, maxLat: n + padLat, minLon: w - padLon, maxLon: e + padLon });
}

async function deleteZone(z) {
  if (!window.confirm(`Delete zone "${z.name}"? Its past events are kept.`)) return;
  const res = await adminFetch('DELETE', `/api/geofences/${encodeURIComponent(z.id)}`);
  if (res.ok) notice(`Deleted ${z.name}.`);
}

// ---- drawing

const DRAW_HELP = {
  polygon: 'Click to add corners. Double-click, click the first corner or press Finish to close. Esc cancels.',
  circle: 'Press at the centre and drag out the radius. Esc cancels.',
};

function startDrawing(kind) {
  if (map.draw) map.cancelDraw();
  $('drawBar').hidden = false;
  $('drawUndo').hidden = kind !== 'polygon';
  $('drawFinish').hidden = kind !== 'polygon';
  $('drawHelp').textContent = DRAW_HELP[kind];
  map.startDraw(kind, {
    onChange: (d) => {
      if (d.kind === 'polygon') {
        $('drawFinish').disabled = d.points.length < 3;
        $('drawUndo').disabled = !d.points.length;
        $('drawHelp').textContent = d.points.length ? `${d.points.length} corner${d.points.length === 1 ? '' : 's'}. ${DRAW_HELP.polygon}` : DRAW_HELP.polygon;
      }
    },
    onDone: (shape) => {
      $('drawBar').hidden = true;
      openZoneEditor({ shape });
    },
  });
}
function stopDrawing() {
  map.cancelDraw();
  $('drawBar').hidden = true;
}
$('drawPolygon').addEventListener('click', () => startDrawing('polygon'));
$('drawCircle').addEventListener('click', () => startDrawing('circle'));
$('drawUndo').addEventListener('click', () => map.undoDrawPoint());
$('drawFinish').addEventListener('click', () => map.finishDraw());
$('drawCancel').addEventListener('click', stopDrawing);

// ---- zone editor

let editing = null; // { zone?: existing, shape?: new geometry }

function openZoneEditor(target) {
  editing = target;
  const z = target.zone;
  $('zoneDialogTitle').textContent = z ? `Edit ${z.name}` : target.shape.type === 'circle' ? 'New circle zone' : 'New polygon zone';
  $('zfName').value = z ? z.name : '';
  $('zfColor').value = z ? z.color : ['#00e5ff', '#22c55e', '#f59e0b', '#a78bfa', '#f472b6'][state.zones.length % 5];
  $('zfActive').checked = z ? z.active !== false : true;
  const alertOn = z ? z.rules.alertOn : ['enter', 'exit'];
  document.querySelectorAll('#zoneForm input[name=alertOn]').forEach((cb) => (cb.checked = alertOn.includes(cb.value)));
  $('zfDwellSeconds').value = z ? z.rules.dwellSeconds : 300;
  $('zfFleets').value = z && z.rules.fleetFilter ? z.rules.fleetFilter.join(', ') : '';
  $('zfDevices').value = z && z.rules.deviceFilter ? z.rules.deviceFilter.join(', ') : '';
  $('zfWebhook').value = z && z.webhookUrl ? z.webhookUrl : '';
  $('zfError').hidden = true;
  syncDwellRow();
  $('zoneDialog').showModal();
  $('zfName').focus();
}
function syncDwellRow() {
  $('zfDwellRow').hidden = !$('zfDwell').checked;
}
$('zfDwell').addEventListener('change', syncDwellRow);
$('zfCancel').addEventListener('click', () => $('zoneDialog').close());
$('zoneDialog').addEventListener('close', () => {
  editing = null;
});

const splitList = (v) => {
  const out = v.split(',').map((x) => x.trim()).filter(Boolean);
  return out.length ? out : null;
};

$('zoneForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!editing) return;
  const alertOn = [...document.querySelectorAll('#zoneForm input[name=alertOn]:checked')].map((cb) => cb.value);
  const err = (msg) => {
    $('zfError').textContent = msg;
    $('zfError').hidden = false;
  };
  const name = $('zfName').value.trim();
  if (!name) return err('Give the zone a name.');
  if (!alertOn.length) return err('Choose at least one event to alert on.');
  const body = {
    name,
    color: $('zfColor').value,
    active: $('zfActive').checked,
    rules: {
      alertOn,
      dwellSeconds: Number($('zfDwellSeconds').value) || 300,
      fleetFilter: splitList($('zfFleets').value),
      deviceFilter: splitList($('zfDevices').value),
    },
    webhookUrl: $('zfWebhook').value.trim() || null,
  };
  if (editing.shape) Object.assign(body, editing.shape);
  $('zfSave').disabled = true;
  try {
    const res = editing.zone
      ? await adminFetch('PUT', `/api/geofences/${encodeURIComponent(editing.zone.id)}`, body, { quiet: true })
      : await adminFetch('POST', '/api/geofences', body, { quiet: true });
    const out = await res.json().catch(() => ({}));
    if (!res.ok) return err(out.error || `Could not save (HTTP ${res.status}).`);
    $('zoneDialog').close();
    notice(`${editing && editing.zone ? 'Updated' : 'Created'} ${out.name}.`);
    if (out.webhookSecret) {
      notice(`Webhook signing secret for ${out.name} (shown once): ${out.webhookSecret}`, 30000);
    }
  } finally {
    $('zfSave').disabled = false;
  }
});

// ---------------------------------------------------------------- streaming

// The stream reconnects with exponential backoff (1 s doubling to 15 s, with
// jitter so a restarted server is not hit by every dashboard at once). The
// server's heartbeat comments keep proxies from closing an idle stream.
let es = null;
let retryAttempt = 0;
let retryTimer = null;
let retryAt = 0;
function connect() {
  clearTimeout(retryTimer);
  if (es) es.close();
  setStatus('connecting');
  es = new EventSource('/api/stream');
  es.addEventListener('hello', (e) => {
    retryAttempt = 0;
    const d = JSON.parse(e.data);
    applyViewer(d.viewer);
    state.matcherCfg = d.matcher;
    shared.matcherCfg = d.matcher;
    state.sim = d.sim;
    emit('hello', d);
    onTick(d);
    setStatus('live');
    if (!hydrated) {
      hydrated = true;
      hydrateAll(d.devices || []);
    }
    if (d.geofences) {
      setZones(d.geofences.zones || []);
      setOccupancy(d.geofences.occupancy);
      // Replay recent events into the panel (no toasts for history).
      state.geoEvents = (d.geofences.events || []).slice(-20).reverse();
      renderGeofenceEvents();
    }
  });
  es.addEventListener('tick', (e) => onTick(JSON.parse(e.data)));
  es.addEventListener('open', () => setStatus('connecting'));
  es.addEventListener('geofence', (e) => onGeofenceEvent(JSON.parse(e.data)));
  es.addEventListener('geofence_zones', (e) => setZones(JSON.parse(e.data).zones || []));
  es.onerror = () => {
    es.close();
    scheduleReconnect();
  };
}

function scheduleReconnect() {
  const base = Math.min(15000, 1000 * 2 ** retryAttempt++);
  const delay = base / 2 + Math.random() * (base / 2);
  retryAt = Date.now() + delay;
  clearTimeout(retryTimer);
  retryTimer = setTimeout(connect, delay);
  setStatus(navigator.onLine === false ? 'offline' : 'down');
}

// Count down "reconnecting in Ns" while waiting.
setInterval(() => {
  if (retryTimer && Date.now() < retryAt && shared.status === 'down') setStatus('down');
}, 1000);
// Back online: try straight away instead of waiting out the backoff.
window.addEventListener('online', () => {
  retryAttempt = 0;
  connect();
});
window.addEventListener('offline', () => setStatus('offline'));

// After a reload the server still holds every track, so pull the existing
// trails back rather than starting the map from empty.
let hydrated = false;
async function hydrateAll(devices) {
  for (const d of devices.slice(0, 60)) await hydrate(d.id);
  map.dirty = true;
}

async function hydrate(id) {
  try {
    const res = await fetch(`/api/devices/${encodeURIComponent(id)}`);
    if (!res.ok) return;
    const detail = await res.json();
    const dev = map.device(id);
    if (dev.trail.length < detail.trail.length) {
      dev.trail = detail.trail.map((p) => ({ lat: p.lat, lon: p.lon, c: p.confidence, seq: p.seq }));
      dev.raw = detail.raw.map((p) => ({ lat: p.lat, lon: p.lon, seq: p.seq, matched: true }));
      const last = dev.trail[dev.trail.length - 1];
      if (last) dev.last = { lat: last.lat, lon: last.lon };
      dev.confidence = detail.current ? detail.current.confidence : 0;
    }
    if (!(state.fixes.get(id) || []).length) {
      state.fixes.set(
        id,
        detail.trail.slice(-40).map((p) => ({
          d: id, s: p.seq, ts: p.ts, road: p.road, ref: p.ref, sn: p.snapM,
          c: p.confidence, m: [p.lat, p.lon], rt: null, st: null, rev: [], cand: [],
          cp: null,
        }))
      );
    }
    map.dirty = true;
  } catch { /* the stream will refill it */ }
}

const STATUS = {
  live: { cls: 'live', text: 'Live', sub: 'Connected', dot: 'live', tip: 'Receiving the live match stream' },
  connecting: { cls: '', text: 'Processing', sub: 'Connecting…', dot: 'warn', tip: 'Connecting to the live stream' },
  down: { cls: 'offline', text: 'Offline', sub: '', dot: 'bad', tip: 'Live stream disconnected; retrying with backoff. Click to retry now.' },
  offline: { cls: 'offline', text: 'Offline', sub: 'No network', dot: 'bad', tip: 'This device is offline; will reconnect when the network returns' },
};

function setStatus(kind) {
  const s = STATUS[kind];
  const secs = Math.max(1, Math.ceil((retryAt - Date.now()) / 1000));
  const sub = kind === 'down' ? `reconnecting in ${secs}s` : s.sub;
  const pill = $('status');
  pill.className = `status-pill app-only ${s.cls}`;
  pill.querySelector('.dot').className = `dot ${s.dot}`;
  pill.querySelector('.status-text').textContent = s.text;
  pill.dataset.tip = s.tip;
  const fl = $('liveStatus');
  fl.className = `float-status glass ${s.cls}`;
  fl.querySelector('.dot').className = `dot ${s.dot}`;
  fl.querySelector('b').textContent = s.text;
  fl.querySelector('span').textContent = sub;
  // Once data has arrived, a dropped stream means what is on screen is
  // getting old: say so and dim the live panels rather than look current.
  const stale = hydrated && kind !== 'live' && kind !== 'connecting';
  $('staleBanner').hidden = !stale;
  $('staleBanner').textContent =
    kind === 'offline'
      ? 'You are offline. Showing the last data received; will reconnect when the network returns.'
      : 'Live connection lost. Showing the last data received; reconnecting…';
  document.body.classList.toggle('stale', stale);
  if (shared.status !== kind) emit('status', kind);
}
$('status').addEventListener('click', () => {
  if (shared.status !== 'live') {
    retryAttempt = 0;
    connect();
  }
});

function onTick(payload) {
  if (payload.matches) {
    for (const m of payload.matches) {
      map.pushMatch(m);
      let list = state.fixes.get(m.d);
      if (!list) state.fixes.set(m.d, (list = []));
      list.push(m);
      if (list.length > 60) list.shift();
    }
  }
  if (payload.devices) {
    state.devices = new Map(payload.devices.map((d) => [d.id, d]));
    shared.devices = state.devices;
    renderStreams();
    frameFleet();
    emit('devices', state.devices);
  }
  if (payload.metrics) {
    state.metrics = payload.metrics;
    emit('metrics', payload.metrics);
  } else if ('metrics' in payload) {
    emit('metrics-hidden');
  }
  if (payload.occupancy) setOccupancy(payload.occupancy);
  if (payload.sim) {
    state.sim = payload.sim;
    emit('sim', payload.sim);
  }
  emit('tick', payload);
  // The inspector rebuilds tables; twice a second is as fast as anyone reads it.
  if (liveVisible && performance.now() - inspectorAt > 500) {
    inspectorAt = performance.now();
    renderInspector();
  }
}
let inspectorAt = 0;

// ---------------------------------------------------------------- streams

const rows = new Map();

function renderStreams() {
  const host = $('streamList');
  let list = [...state.devices.values()];
  const q = state.filter.trim().toLowerCase();
  if (q) list = list.filter((d) => d.id.toLowerCase().includes(q) || (d.road || '').toLowerCase().includes(q));
  const sorters = {
    id: (a, b) => a.id.localeCompare(b.id),
    conf: (a, b) => b.confidence - a.confidence,
    acc: (a, b) => (b.accuracy ?? -1) - (a.accuracy ?? -1),
    points: (a, b) => b.points - a.points,
  };
  list.sort(sorters[state.sortBy] || sorters.id);

  $('deviceCount').textContent = state.devices.size;

  if (!list.length) {
    host.innerHTML = `<li class="empty"></li>`;
    host.firstElementChild.textContent = state.devices.size ? 'No stream matches the filter.' : emptyStreamsText();
    rows.clear();
    return;
  }
  if (host.firstElementChild && host.firstElementChild.className === 'empty') host.innerHTML = '';

  const seen = new Set();
  list.forEach((d, i) => {
    seen.add(d.id);
    let row = rows.get(d.id);
    if (!row) {
      row = buildRow(d.id);
      rows.set(d.id, row);
    }
    updateRow(row, d);
    if (host.children[i] !== row.el) host.insertBefore(row.el, host.children[i] || null);
  });
  for (const [id, row] of rows) {
    if (!seen.has(id)) {
      row.el.remove();
      rows.delete(id);
    }
  }
}

function emptyStreamsText() {
  if (!hydrated) return 'Connecting to the live stream…';
  const admin = state.viewer && state.viewer.role === 'admin';
  if (state.sim && !state.sim.running && admin)
    return 'No vehicles yet. Start a simulation on the Simulator page, open the phone tracker, or POST fixes to /api/ingest.';
  return 'No vehicles yet. Open the phone tracker, or POST fixes to /api/ingest with an ingest key.';
}

function buildRow(id) {
  const el = document.createElement('li');
  el.className = 'stream';
  // A real button for keyboard and screen reader users; aria-pressed
  // mirrors the selection highlight.
  el.tabIndex = 0;
  el.setAttribute('role', 'button');
  el.setAttribute('aria-pressed', 'false');
  el.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      select(id);
    }
  });
  el.innerHTML = `
    <span class="stream-id"></span>
    <span class="stream-conf"></span>
    <span class="stream-road"></span>
    <span class="stream-speed"></span>
    <span class="stream-bar"><span></span></span>
    <canvas class="stream-spark" height="18"></canvas>`;
  el.addEventListener('click', () => select(id));
  return {
    el,
    id: el.querySelector('.stream-id'),
    conf: el.querySelector('.stream-conf'),
    road: el.querySelector('.stream-road'),
    speed: el.querySelector('.stream-speed'),
    bar: el.querySelector('.stream-bar span'),
    spark: el.querySelector('.stream-spark'),
  };
}

function updateRow(row, d) {
  const col = confidenceColor(d.confidence);
  row.el.classList.toggle('selected', state.selected === d.id);
  row.el.setAttribute('aria-pressed', String(state.selected === d.id));
  row.el.setAttribute('aria-label', `${d.id}, confidence ${fmt.conf(d.confidence)}, ${d.road ? stripRef(d.road) : 'off network'}`);
  row.el.classList.toggle('stale', !!d.stale);
  row.id.textContent = d.id;
  row.conf.textContent = fmt.conf(d.confidence);
  row.conf.style.color = col;
  row.road.textContent = d.road ? `${d.ref ? d.ref + ' · ' : ''}${stripRef(d.road)}` : 'off network';
  row.road.title = d.fleet ? `${d.fleet}: ${d.road || 'off network'}` : d.road || '';
  row.speed.textContent = d.speedKph == null ? '—' : `${Math.round(d.speedKph)} km/h`;
  row.bar.style.width = `${Math.round(d.confidence * 100)}%`;
  row.bar.style.background = col;
  // Sparklines only change when a new fix lands; skip identical redraws.
  const spark = d.spark || [];
  const sig = `${spark.length}|${spark[spark.length - 1]}|${col}`;
  if (row.sparkSig !== sig) {
    row.sparkSig = sig;
    drawSparkline(row.spark, spark, col, { min: 0, max: 1 });
  }
}

function stripRef(road) {
  return road.replace(/^NH\s?\d+[A-Z]?\s/, '');
}

function select(id) {
  if (id && state.selected !== id) hydrate(id);
  state.selected = state.selected === id ? null : id;
  map.selected = state.selected;
  map.dirty = true;
  renderStreams();
  renderInspector();
  if (state.tab === 'history') loadTrips();
  const d = state.devices.get(state.selected);
  if (d && d.lat != null) map.flyTo(d.lat, d.lon, Math.max(map.zoom, 12.5));
}

// ---------------------------------------------------------------- inspector

function renderInspector() {
  const id = state.selected;
  const body = $('inspectorBody');
  const hint = $('inspectorHint');
  if (!id || !state.devices.has(id)) {
    body.hidden = true;
    hint.hidden = false;
    $('inspectorId').textContent = 'none';
    return;
  }
  const d = state.devices.get(id);
  const fixes = state.fixes.get(id) || [];
  const last = fixes[fixes.length - 1];
  body.hidden = false;
  hint.hidden = true;
  $('inspectorId').textContent = id;

  const conf = d.confidence || 0;
  const arc = $('dialArc');
  arc.style.strokeDashoffset = String(251.3 * (1 - conf));
  arc.style.stroke = confidenceColor(conf);
  $('dialNum').textContent = conf.toFixed(2);

  const comps = (last && last.cp) || d.components || { posterior: 0, proximity: 0, continuity: 0 };
  $('components').innerHTML = [
    ['Posterior', comps.posterior, 'how far ahead the winning road is'],
    ['Proximity', comps.proximity, 'how close the raw fix landed'],
    ['Continuity', comps.continuity, 'route distance vs straight-line'],
  ]
    .map(
      ([label, v, tip]) => `
      <div title="${tip}">
        <div class="comp-label"><span>${label}</span><span>${(v ?? 0).toFixed(2)}</span></div>
        <div class="comp-bar"><span style="width:${Math.round((v ?? 0) * 100)}%"></span></div>
      </div>`
    )
    .join('');

  $('facts').innerHTML = [
    ['Fleet', d.fleet || '—'],
    ['Fixes', d.points.toLocaleString()],
    ['Segment acc.', d.accuracy == null ? '—' : fmt.pct(d.accuracy)],
    ['Mean conf.', fmt.conf(d.meanConfidence)],
    ['Mean snap', `${fmt.n1(d.meanSnapM)} m`],
    ['Matched dist.', `${fmt.n1(d.distanceKm)} km`],
    ['Self-revisions', d.revisions],
    ['Track breaks', d.breaks],
  ]
    .map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`)
    .join('');

  const cands = (last && last.cand && last.cand.length ? last.cand : d.candidates) || [];
  $('candidates').innerHTML = cands.length
    ? cands
        .map(
          (c) => `<li class="${c.chosen ? 'chosen' : ''}">
            <span class="cand-road" title="${esc(c.road)}">${esc(stripRef(c.road))}</span>
            <span class="cand-d">${c.snapM.toFixed(0)}m</span>
            <span class="cand-p">${c.posterior.toFixed(3)}</span></li>`
        )
        .join('')
    : '<li><span class="cand-road">no candidates in radius</span></li>';

  const revised = new Set(fixes.flatMap((f) => f.rev || []));
  $('fixRows').innerHTML = fixes
    .slice(-24)
    .reverse()
    .map((f) => {
      const cls = [revised.has(f.s) ? 'revised' : '', f.c < 0.55 ? 'missfit' : ''].filter(Boolean).join(' ');
      const delta = f.rt != null && f.st != null ? (f.rt - f.st).toFixed(0) : '—';
      return `<tr class="${cls}">
        <td>${f.s}</td>
        <td class="road" title="${esc(f.road || 'unmatched')}">${esc(f.road ? stripRef(f.road) : '—')}</td>
        <td>${f.sn == null ? '—' : f.sn.toFixed(0)}</td>
        <td class="conf" style="color:${f.m ? confidenceColor(f.c) : 'var(--rose)'}">${f.c.toFixed(2)}</td>
        <td>${delta}</td></tr>`;
    })
    .join('');
}


// ---------------------------------------------------------------- access

// Admin-only controls (simulator, tuning, zone drawing) are hidden from
// everyone else; the server enforces the same rule.
state.viewer = { role: null };
function applyViewer(viewer) {
  state.viewer = viewer || { role: null };
  const admin = state.viewer.role === 'admin';
  document.querySelectorAll('.admin-only').forEach((node) => (node.hidden = !admin));
  renderZoneList();
  emit('viewer', state.viewer); // account.js updates the navbar
}
on('auth-lost', () => applyViewer({ role: null, authMode: state.viewer.authMode }));

// ---------------------------------------------------------------- controls

map.onSelect = (id, zone) => {
  if (id) select(id);
  else if (zone) {
    // A click on a zone opens it in the Zones tab.
    setTab('zones');
    const row = document.querySelector(`#zoneList li[data-id="${CSS.escape(zone.id)}"]`);
    if (row) {
      row.scrollIntoView({ block: 'nearest' });
      row.classList.add('flash');
      setTimeout(() => row.classList.remove('flash'), 1200);
    }
  } else if (state.selected) select(state.selected);
};

map.onHover = (hit, pos) => {
  const tip = $('tooltip');
  $('readout').textContent = `${pos.lat.toFixed(4)}, ${pos.lon.toFixed(4)}  z${map.zoom.toFixed(1)}`;
  if (!hit) {
    tip.hidden = true;
    return;
  }
  const d = state.devices.get(hit.id);
  if (!d) {
    tip.hidden = true;
    return;
  }
  tip.hidden = false;
  tip.innerHTML = `<b>${esc(d.id)}</b> · ${esc(d.fleet || '')}<br>${esc(d.road || 'off network')}<br>conf ${fmt.conf(d.confidence)} · snap ${fmt.n1(d.meanSnapM)} m · ${d.speedKph == null ? '—' : Math.round(d.speedKph) + ' km/h'}`;
  const x = Math.min(pos.x + 14, map.width - 210);
  tip.style.left = `${x}px`;
  tip.style.top = `${pos.y + 14}px`;
};

$('search').addEventListener('input', (e) => {
  state.filter = e.target.value;
  renderStreams();
});
$('sortBy').addEventListener('change', (e) => {
  state.sortBy = e.target.value;
  renderStreams();
});

document.querySelectorAll('[data-layer]').forEach((cb) => {
  cb.addEventListener('change', () => {
    map.layers[cb.dataset.layer] = cb.checked;
    map.dirty = true;
  });
});

document.querySelectorAll('[data-collapse]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const panel = $(btn.dataset.collapse);
    const collapsed = panel.classList.toggle('collapsed');
    btn.textContent = collapsed ? '+' : '–';
  });
});

$('zoomIn').onclick = () => map.zoomBy(0.8);
$('zoomOut').onclick = () => map.zoomBy(-0.8);
$('zoomReset').onclick = () => {
  state.selected = null;
  map.selected = null;
  renderStreams();
  renderInspector();
  map.resetView();
};

// The first time vehicles report, frame them instead of the whole road
// network (a city network is far larger than where the traffic is). Once
// the person pans or zooms, the view is theirs.
let framed = false;
function frameFleet() {
  if (framed || map.userMoved || !map.width) return;
  const pts = [...state.devices.values()].filter((d) => d.lat != null);
  if (pts.length < 1) return;
  framed = true;
  let minLat = Infinity, maxLat = -Infinity, minLon = Infinity, maxLon = -Infinity;
  for (const d of pts) {
    minLat = Math.min(minLat, d.lat); maxLat = Math.max(maxLat, d.lat);
    minLon = Math.min(minLon, d.lon); maxLon = Math.max(maxLon, d.lon);
  }
  const padLat = Math.max(0.006, (maxLat - minLat) * 0.3);
  const padLon = Math.max(0.006, (maxLon - minLon) * 0.3);
  map.fitBounds({ minLat: minLat - padLat, maxLat: maxLat + padLat, minLon: minLon - padLon, maxLon: maxLon + padLon }, !!liveVisible);
  map.userMoved = true; // a later resize keeps this framing instead of snapping back to the whole network
}

/** Forget every track on screen (after a simulator reset). */
export function clearTracks() {
  map.clearDevices();
  state.devices.clear();
  state.fixes.clear();
  state.selected = null;
  map.selected = null;
  rows.clear();
  $('streamList').replaceChildren();
  renderStreams();
  renderInspector();
}

window.addEventListener('keydown', (e) => {
  if (!liveVisible || e.target.matches('input, select, textarea') || $('zoneDialog').open) return;
  if (map.draw) {
    if (e.key === 'Escape') stopDrawing();
    else if (e.key === 'Enter') map.finishDraw();
    else if (e.key === 'Backspace') map.undoDrawPoint();
    else return;
    e.preventDefault();
    return;
  }
  if (e.key === 'r') $('zoomReset').click();
  if (e.key === '+' || e.key === '=') map.zoomBy(0.8);
  if (e.key === '-') map.zoomBy(-0.8);
});

// Console handle for ad-hoc inspection during a review session.
window.mapmatch = { map, state, hydrate };
