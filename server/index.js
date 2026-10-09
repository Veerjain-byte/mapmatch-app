// MapMatch Analytics: HTTP API, live stream hub and static host (single process).
//
// Routes, access rules and response shapes are documented in README.md
// ("API reference"); access is enforced in middleware.js before any handler
// here runs. In brief:
//   POST /api/ingest                      fixes in (x-api-key)
//   GET  /api/stream                      SSE: hello, tick, geofence, geofence_zones
//   GET  /api/network, /api/roads         road geometry for the renderers
//   GET  /api/devices[/:id[/history]]     live and stored device data
//   GET  /api/metrics                     rolling pipeline metrics
//   /api/geofences[/:id], /api/geofence-events   zones (writes admin-only) and stored events
//   /api/webhooks, /api/keys, /api/pair   integrations and credentials
//   POST /api/matcher/config, /api/sim/*  admin tuning and simulator control
//   GET  /api/health, /api/config, /api/whoami   public
// Optional MySQL history (DATABASE_URL, mysql.js) adds /api/devices/:id/trips,
// /api/trips/:id[/replay] and /api/stats.

import http from 'node:http';
import { spawn } from 'node:child_process';
import os from 'node:os';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RoadNetwork } from './network.js';
import { config, checkConfig } from './config.js';
import { MapMatcher } from './matcher.js';
import { describeModel } from './confidence.js';
import { Metrics } from './metrics.js';
import { FleetSimulator } from './simulator.js';
import { INDIA_OUTLINE, NEIGHBOUR_OUTLINES } from './cities.js';
import { LOADER_VERSION } from './osm-loader.js';
import * as mysql from './mysql.js';
import { Store } from './db.js';
import {
  MIME,
  json,
  sendJsonText,
  readBody,
  parseFixes,
  validateFix,
  normaliseFix,
  fleetConflict,
  annotate,
  compact,
  deviceSummary,
  round1,
  round3,
} from './pipeline.js';
import { Geofences } from './geofence.js';
import {
  configureWebhooks,
  registerWebhook,
  removeWebhook,
  listWebhooks,
  getWebhook,
  describeWebhook,
  dispatch,
  testWebhook,
  WebhookEvents,
  validateUrl,
  setZoneResolver,
  dispatchToZone,
} from './webhooks.js';
import { demoZones } from './demo-zones.js';
import { TripTracker, refreshTrips, listTrips, getTrip, tripGeoJSON, tripReplay } from './trips.js';
import * as auth from './auth.js';
import { authMiddleware, dropBucket, RATE_LIMITS, setAccounts } from './middleware.js';
import { Accounts } from './accounts.js';
import { applySecurityHeaders, handleCors, resolveStaticPath, internalErrorBody, clientIp, setExternalOrigins, isHttps } from './security.js';
import { MATCHER_LIMITS, SIM_LIMITS, clampPatch } from './limits.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, '..', 'public');

try {
  checkConfig();
} catch (err) {
  console.error(`[config] ${err.message}`);
  process.exit(1);
}
const { port: PORT, host: HOST } = config;
// The built-in simulator is a client of this server. It always talks to the
// loopback interface, whatever HOST is, so binding to 0.0.0.0 behind a proxy
// (or a public IP) never sends synthetic traffic out and back in. The one
// exception: a server bound to a single non-loopback address does not listen
// on loopback at all, so the simulator has to use that address.
const LOCAL_BASE = /^(0\.0\.0\.0|::|127\.|localhost$|::1$)/.test(HOST)
  ? `http://127.0.0.1:${PORT}`
  : `http://${HOST.includes(':') ? `[${HOST}]` : HOST}:${PORT}`;

// ---- HTTP server ----------------------------------------------------------------
// Listens before the road network loads: parsing a PBF on first boot can take
// minutes, and platforms (Render, Fly, Docker health checks) treat a port that
// stays closed that long as a crashed app. Until everything is ready,
// /api/health answers 503 "loading", other API calls answer 503 with
// Retry-After, and the static pages are served so the UI can say so.

setExternalOrigins(config.externalOrigins()); // CSP allows the configured map / routing hosts

let appHandler = null; // the full request handler, set once ready
let startupError = null;
let shuttingDown = false;
// Registered first thing: as PID 1 in a container, Node ignores SIGTERM
// unless a handler exists, and `docker stop` would wait 10 s to SIGKILL.
// Before the app is ready there is nothing to flush, so just exit.
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    if (appHandler) return shutdown(sig);
    console.log(`[mapmatch] ${sig} during startup: exiting`);
    process.exit(0);
  });
}
let requestSeq = 0;
const server = http.createServer((req, res) => {
  // Every response, including 404s and pre-ready 503s, carries the security
  // headers and the CORS decision.
  req.id = `${Date.now().toString(36)}-${(++requestSeq).toString(36)}`;
  applySecurityHeaders(req, res);
  if (handleCors(req, res)) return;
  if (appHandler) return appHandler(req, res);
  return bootingHandler(req, res);
});
// Slow-loris guard: a client must send its headers within 20 s. (Node's
// requestTimeout, 300 s by default, would cut long SSE streams, so leave it.)
server.headersTimeout = 20000;
server.requestTimeout = 0;
server.on('error', (err) => {
  console.error(
    err.code === 'EADDRINUSE'
      ? `[http] port ${PORT} on ${HOST} is already in use; stop the other process or set PORT`
      : `[http] ${err.message}`
  );
  process.exit(1);
});
server.listen(PORT, HOST, () => {
  console.log(`[http] listening on http://${HOST.includes(':') ? `[${HOST}]` : HOST}:${PORT} (${config.env}); loading road network…`);
});

async function bootingHandler(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const route = url.pathname;
  if (route === '/api/health') {
    return json(res, 503, {
      ok: false,
      status: startupError ? 'error' : 'loading',
      uptimeSec: Math.round(process.uptime()),
      network: { loaded: false },
      devices: 0,
    });
  }
  if (route.startsWith('/api/')) {
    res.setHeader('retry-after', '5');
    return json(res, 503, { error: 'starting: the road network is still loading', retryAfterSec: 5 });
  }
  if (req.method === 'GET' || req.method === 'HEAD') return serveStatic(req, res, route);
  return json(res, 503, { error: 'starting' });
}

// ---- road network ------------------------------------------------------------
//
//   OSM_PBF        path to a .osm.pbf extract (see tools/download-osm.sh)
//   OSM_CACHE      parsed-graph cache (default: network-cache.json in the repo root)
//   OSM_BBOX       optional clip, "minLon,minLat,maxLon,maxLat"
//   OSM_SIMPLIFY_M collinear-vertex tolerance in metres (default 2, 0 = off)
//   OSM_REBUILD=1  ignore the cache and re-parse the PBF

const OSM_PBF = config.osmPbf;
const OSM_CACHE = config.osmCache;
const OSM_BBOX = config.osmBbox;
const OSM_SIMPLIFY_M = config.osmSimplifyM;

/** True when the cache was built from this exact PBF with these settings. */
function cacheMatches(meta) {
  if (!OSM_PBF) return true; // no PBF given: whatever is cached is what we have
  if (!meta) return false;
  const stat = fs.statSync(OSM_PBF);
  return (
    meta.source === path.basename(OSM_PBF) &&
    meta.bytes === stat.size &&
    meta.mtimeMs === Math.round(stat.mtimeMs) &&
    JSON.stringify(meta.bbox || null) === JSON.stringify(OSM_BBOX) &&
    meta.simplifyM === OSM_SIMPLIFY_M &&
    meta.loaderVersion === LOADER_VERSION
  );
}

async function loadNetwork() {
  if (OSM_PBF && !fs.existsSync(OSM_PBF)) {
    throw new Error(`OSM_PBF points at ${OSM_PBF}, which does not exist`);
  }
  if (fs.existsSync(OSM_CACHE) && !config.osmRebuild) {
    const t0 = Date.now();
    let raw = null;
    try {
      raw = JSON.parse(await fs.promises.readFile(OSM_CACHE, 'utf8'));
    } catch (err) {
      console.log(`[network] cache unreadable (${err.message}), rebuilding`);
    }
    if (raw && cacheMatches(raw.meta)) {
      const loaded = RoadNetwork.fromJSON(raw);
      console.log(`[network] loaded cache ${path.basename(OSM_CACHE)} in ${Date.now() - t0} ms`);
      return loaded;
    }
    if (raw) console.log('[network] cache is stale for this PBF / settings, rebuilding');
  }
  if (!OSM_PBF && config.bootstrapOnStart) {
    await runBootstrap();
    return RoadNetwork.fromJSON(JSON.parse(await fs.promises.readFile(OSM_CACHE, 'utf8')));
  }
  if (!OSM_PBF) {
    const err = new Error(
      [
        `No road network: ${OSM_CACHE.startsWith(process.cwd()) ? path.relative(process.cwd(), OSM_CACHE) : OSM_CACHE} does not exist and OSM_PBF is not set.`,
        '',
        '  Quick start (downloads the Geofabrik Western Zone extract, ~210 MB, and builds',
        '  a cache clipped to Pune; takes a few minutes the first time):',
        '',
        '    tools/bootstrap-data.sh',
        '',
        '  Other areas: OSM_BBOX=minLon,minLat,maxLon,maxLat tools/bootstrap-data.sh',
        '  Or point at an extract you already have:  OSM_PBF=path/to/file.osm.pbf npm start',
        '  In Docker, set BOOTSTRAP_ON_START=1 to run the bootstrap on first boot.',
      ].join('\n')
    );
    err.code = 'ENONETWORK';
    throw err;
  }
  console.log(`[network] parsing ${OSM_PBF} (first boot only; this can take a few minutes)`);
  const built = await RoadNetwork.fromOSM(OSM_PBF, {
    bbox: OSM_BBOX,
    simplifyM: OSM_SIMPLIFY_M,
    log: (m) => console.log(m),
  });
  const t0 = Date.now();
  const tmp = `${OSM_CACHE}.tmp`;
  await fs.promises.writeFile(tmp, JSON.stringify(built));
  await fs.promises.rename(tmp, OSM_CACHE); // never leave a half-written cache
  const mb = (fs.statSync(OSM_CACHE).size / 1e6).toFixed(1);
  console.log(`[network] wrote ${path.basename(OSM_CACHE)} (${mb} MB) in ${Date.now() - t0} ms`);
  return built;
}

/** Run tools/bootstrap-data.sh (download + build), streaming its output to our log. */
function runBootstrap() {
  console.log('[network] no road network yet and BOOTSTRAP_ON_START=1: running tools/bootstrap-data.sh');
  return new Promise((resolve, reject) => {
    const child = spawn('bash', [path.join(config.root, 'tools', 'bootstrap-data.sh')], {
      env: { ...process.env, OSM_CACHE },
      stdio: ['ignore', 'inherit', 'inherit'],
    });
    child.on('error', reject);
    child.on('exit', (code) => {
      if (code === 0 && fs.existsSync(OSM_CACHE)) resolve();
      else reject(new Error(`tools/bootstrap-data.sh exited with ${code}; see the output above`));
    });
  });
}

// ---- database ------------------------------------------------------------------
// Migrated before the (slow) network load so a bad DATABASE_URL fails fast.

const STATS_TZ = process.env.STATS_TZ || Intl.DateTimeFormat().resolvedOptions().timeZone;
try {
  new Intl.DateTimeFormat('en-US', { timeZone: STATS_TZ });
} catch {
  console.error(`[db] STATS_TZ "${STATS_TZ}" is not a valid IANA time zone`);
  process.exit(1);
}
let writer = null;
if (mysql.enabled) {
  try {
    const t0 = Date.now();
    await mysql.migrate();
    writer = new mysql.FixWriter();
    const where = new URL(process.env.DATABASE_URL);
    console.log(`[db] connected to ${where.host}${where.pathname}, schema ready in ${Date.now() - t0} ms`);
  } catch (err) {
    console.error(`[db] cannot use DATABASE_URL: ${err.message}`);
    // Production stops so a broken database is noticed; in development the
    // app runs on SQLite alone (MySQL only adds long-term trips and stats).
    if (config.isProduction) process.exit(1);
    console.error('[db] continuing without MySQL (development): trips and /api/stats are off; start MySQL or remove DATABASE_URL to silence this');
    await mysql.close().catch(() => {});
  }
} else {
  console.log('[db] MySQL history off (DATABASE_URL not set); SQLite below keeps zones, events, devices and recent fixes');
}

// SQLite: geofences, geofence events, device metadata, recent fixes. Opened
// before the network loads so a bad DB_PATH (read-only volume) fails fast.
let store;
try {
  store = new Store(config.dbPath, {
    fixRetentionHours: config.fixRetentionHours,
    eventRetentionDays: config.eventRetentionDays,
  });
  console.log(
    `[db] SQLite ${path.relative(process.cwd(), config.dbPath) || config.dbPath} (WAL); ` +
      `fixes kept ${config.fixRetentionHours ? `${config.fixRetentionHours} h` : 'not stored'}, ` +
      `geofence events ${config.eventRetentionDays ? `${config.eventRetentionDays} days` : 'forever'}`
  );
} catch (err) {
  console.error(`[db] cannot open ${config.dbPath}: ${err.message}`);
  process.exit(1);
}
// User accounts and saved API keys live in the same SQLite file.
const accounts = new Accounts(store.db);
setAccounts(accounts);
{
  const restored = auth.attachPersistence(accounts);
  console.log(`[auth] ${accounts.userCount()} user account(s), ${restored} saved API key(s)`);
}

const bootStart = Date.now();
let net;
try {
  net = await loadNetwork();
} catch (err) {
  startupError = err;
  console.error(`[network] ${err.message}`);
  // Exit so a supervisor (Docker, systemd, PaaS) notices and restarts or
  // surfaces the failure, rather than serving "loading" forever.
  process.exit(1);
}
const matcher = new MapMatcher(net);
{
  const cm = matcher.confidence;
  console.log(`[confidence] ${cm.source === 'trained' ? `trained model (${cm.trainedOn} samples, ${cm.trainedAt})` : `hand-tuned weights: ${cm.note || 'fallback'}`}`);
}
const metrics = new Metrics();
// Keys from the environment (INGEST_API_KEYS, DEVICE_API_KEY, FLEET_API_KEYS).
try {
  auth.importEnvKeys();
} catch (err) {
  console.error(`[auth] ${err.message}`);
  process.exit(1);
}
// The built-in simulator posts over HTTP like any device. It gets its own
// internal key: never printed or listed, and exempt from the per-IP limit
// (it posts from loopback for every simulated vehicle).
const simKey = auth.generateKey('device', null, 'built-in simulator', { internal: true, source: 'internal' }).key;
const sim = new FleetSimulator(net, { endpoint: `${LOCAL_BASE}/api/ingest`, apiKey: simKey });

// ---- geofences ------------------------------------------------------------------

let geofences;
try {
  geofences = new Geofences({
    store,
    bufferM: config.geofenceBufferM,
    confirmFixes: config.geofenceConfirmFixes,
    minConfidence: config.geofenceMinConfidence,
    // Zone webhooks are admin-created; the SSRF policy below still applies.
    checkWebhookUrl: (url) => validateUrl(url, { allowPrivate: zoneWebhooksMayUsePrivate() }),
  });
  // Zones from before the database existed (geofences.json) move in once.
  const imported = geofences.importLegacyFile(config.geofenceFile);
  if (imported) console.log(`[geofence] imported ${imported} zones from ${path.basename(config.geofenceFile)} into SQLite`);
} catch (err) {
  console.error(`[geofence] cannot load zones: ${err.message}`);
  process.exit(1);
}
const recentGeofenceEvents = []; // last 50, replayed to dashboards on connect

// ---- webhooks ---------------------------------------------------------------------

const WEBHOOK_FILE = path.resolve(process.env.WEBHOOK_FILE || path.join(__dirname, '..', 'webhooks.json'));
// Who may point a webhook at loopback / private addresses (SSRF guard):
//   admin (default) only admin keys; 1 = everyone; 0 = nobody
// Default: admins may in development (local test receivers); nobody may in
// production, where a private target is almost always an SSRF attempt.
const WEBHOOK_ALLOW_PRIVATE = String(process.env.WEBHOOK_ALLOW_PRIVATE ?? (config.isProduction ? '0' : 'admin')).toLowerCase();
function zoneWebhooksMayUsePrivate() {
  return WEBHOOK_ALLOW_PRIVATE === '1' || WEBHOOK_ALLOW_PRIVATE === 'admin';
}
try {
  configureWebhooks({ file: WEBHOOK_FILE, timeoutMs: Number(process.env.WEBHOOK_TIMEOUT_MS ?? 5000) });
} catch (err) {
  console.error(`[webhook] cannot read ${WEBHOOK_FILE}: ${err.message}`);
  process.exit(1);
}
const webhookEvents = new WebhookEvents(dispatch, {
  offlineMs: Number(process.env.WEBHOOK_OFFLINE_MS ?? 5 * 60 * 1000),
});
console.log(`[webhook] ${listWebhooks().length} webhooks from ${path.basename(WEBHOOK_FILE)}`);
// Per-zone webhook targets, looked up at delivery time (so edits apply to retries).
setZoneResolver((zoneId) => {
  const z = geofences.zoneForDelivery(zoneId);
  return z && z.webhookUrl ? { url: z.webhookUrl, secret: z.webhookSecret, allowPrivate: zoneWebhooksMayUsePrivate() } : null;
});
// device_offline check.
setInterval(() => webhookEvents.sweepOffline(matcher.tracks), Number(process.env.WEBHOOK_SWEEP_MS ?? 30 * 1000)).unref?.();

// Closes a device's trip (in the background) when its previous fix is more
// than 5 minutes old or it has gone silent; buffered fixes are flushed first
// so the stored trip includes them.
const tripTracker = writer ? new TripTracker({ beforeRefresh: () => writer.flush() }) : null;
console.log(`[geofence] ${geofences.listZones().length} zones`);

// Buffered fix/device writes and retention pruning.
setInterval(() => store.flush(), config.dbFlushMs).unref?.();
setInterval(() => {
  try {
    const n = store.prune();
    if (n) console.log(`[db] pruned ${n} rows past retention`);
  } catch (err) {
    console.error(`[db] prune failed: ${err.message}`);
  }
}, config.pruneIntervalMin * 60 * 1000).unref?.();
const netStats = net.stats();
console.log(
  `[network] ${netStats.nodes.toLocaleString()} nodes / ${netStats.edges.toLocaleString()} edges / ` +
    `${netStats.lengthKm.toLocaleString()} km ready in ${Date.now() - bootStart} ms ` +
    `(${JSON.stringify(netStats.byKind)}; cities: ${net.cities.map((c) => c.name).join(', ')})`
);

// Road geometry for the map is large and never changes, so serialise it once.
let networkPayload = null;
let networkGzip = null; // gzipped copy of networkPayload, built on first request
function networkJSON() {
  if (!networkPayload) {
    const geometry = net.toGeometry();
    if (Object.keys(geometry.omitted).length) {
      console.log(
        `[network] map shows ${geometry.count.toLocaleString()} segments; omitted for render ` +
          `budget: ${JSON.stringify(geometry.omitted)} (matching still uses all of them)`
      );
    }
    networkPayload = JSON.stringify({
      stats: netStats,
      geometry,
      cities: net.cities.map((c) => ({ name: c.name, lat: c.lat, lon: c.lon, tier: c.tier })),
      bounds: net.bounds(),
      outline: INDIA_OUTLINE,
      neighbours: NEIGHBOUR_OUTLINES,
    });
  }
  return networkPayload;
}

// ---- SSE hub ---------------------------------------------------------------

const clients = new Map(); // SSE response -> req.auth
const sseByIp = new Map(); // client IP -> open streams

// ---- device memory bound -----------------------------------------------------------
// Each track holds a trail, raw fixes and HMM state. Without a bound, an ingest
// key (or a bug in a client generating random ids) could grow memory forever.
// Tracks silent for TRACK_TTL_MIN are dropped every minute; a new device is
// admitted while there are fewer than MAX_DEVICES, after evicting stale ones.

const trackTtlMs = config.trackTtlMin * 60 * 1000;
let evictedTracks = 0;
function evictStale(now = Date.now()) {
  let n = 0;
  for (const [id, t] of matcher.tracks) {
    if (now - (t.lastSeen || 0) > trackTtlMs) {
      matcher.tracks.delete(id);
      geofences.forgetDevice?.(id);
      n++;
    }
  }
  evictedTracks += n;
  return n;
}
function admitDevice() {
  if (matcher.tracks.size < config.maxDevices) return true;
  evictStale();
  return matcher.tracks.size < config.maxDevices;
}
setInterval(() => {
  const n = evictStale();
  if (n) console.log(`[tracks] dropped ${n} silent for ${config.trackTtlMin} min (${matcher.tracks.size} live)`);
}, 60000).unref?.();

const zoneRef = (z) => ({ id: z.id, name: z.name, color: z.color, type: z.type });

/**
 * One geofence event (enter / exit / dwell): stored, pushed to stream clients
 * allowed to see the device (SSE event type "geofence"), and sent to
 * registered webhooks and the zone's own webhook.
 */
function emitGeofence(deviceId, fleet, e) {
  const evt = {
    type: 'geofence',
    event: e.event,
    deviceId,
    fleet: fleet || null,
    zone: zoneRef(e.zone),
    ts: e.ts,
    lat: e.lat,
    lon: e.lon,
    dwellSec: e.dwellSec ?? null,
  };
  try {
    store.insertEvent({ zoneId: e.zone.id, zoneName: e.zone.name, deviceId, fleetId: fleet || null, event: e.event, ts: e.ts, lat: e.lat, lon: e.lon, dwellSec: e.dwellSec ?? null });
  } catch (err) {
    console.error(`[db] could not store geofence event: ${err.message}`);
  }
  recentGeofenceEvents.push(evt);
  if (recentGeofenceEvents.length > 50) recentGeofenceEvents.shift();
  const payload = `event: geofence\ndata: ${JSON.stringify(evt)}\n\n`;
  for (const [res, a] of clients) {
    const scope = scopeOf(a);
    if (scope && scope !== evt.fleet) continue;
    if (!res.writableEnded) res.write(payload);
  }
  webhookEvents.geofence(deviceId, fleet, e.zone, e.event, e.lat, e.lon, e.ts, e.dwellSec ?? null);
  dispatchToZone(e.zone.id, `geofence_${e.event}`, {
    deviceId,
    zoneId: e.zone.id,
    zoneName: e.zone.name,
    lat: e.lat,
    lon: e.lon,
    ts: e.ts,
    ...(e.dwellSec != null ? { dwellSec: e.dwellSec } : {}),
  }, fleet || null);
}

/** Tell every stream client its current zone list (after a create / delete). */
function broadcastZones() {
  for (const [res, a] of clients) {
    const scope = scopeOf(a);
    const zones = geofences.listZones(scope ?? undefined, { admin: !!a && a.role === 'admin' });
    if (!res.writableEnded) res.write(`event: geofence_zones\ndata: ${JSON.stringify({ zones })}\n\n`);
  }
}
let pending = [];

/** Fleet a request is limited to, or null for full visibility (admin). */
const scopeOf = (a) => (a && a.role === 'fleet' ? a.fleetId : null);

/** Who did it, for logs and created_by columns. */
function actorName(who) {
  if (!who) return null;
  if (who.username) return who.username;
  if (who.open) return 'open-mode';
  return who.key ? `${who.role} key ${who.key}` : who.role;
}
/** Link for a one-time password token. The token rides in the fragment, which browsers never send to servers or put in Referer headers. */
function resetUrl(req, token) {
  const base = config.publicUrl || `${isHttps(req) ? 'https' : 'http'}://${req.headers.host}`;
  return `${base.replace(/\/$/, '')}/reset#${token}`;
}

// One-time phone pairing codes (web tracker). Held in memory: they live 15
// minutes, so losing them on a restart only means making a new QR code.
const PAIR_CODE_TTL_MS = 15 * 60 * 1000;
const pairCodes = new Map(); // sha256(code) -> {deviceId, fleetId, createdBy, expiresAt}
const sha256 = (v) => crypto.createHash('sha256').update(String(v)).digest('hex');
function createPairCode(info) {
  const now = Date.now();
  for (const [h, e] of pairCodes) if (e.expiresAt <= now) pairCodes.delete(h);
  while (pairCodes.size >= 1000) pairCodes.delete(pairCodes.keys().next().value);
  const code = crypto.randomBytes(18).toString('base64url');
  const expiresAt = now + PAIR_CODE_TTL_MS;
  pairCodes.set(sha256(code), { ...info, expiresAt });
  return { code, expiresAt };
}
/** Single use: a code is deleted the moment it is claimed. */
function claimPairCode(code) {
  if (typeof code !== 'string' || code.length < 16 || code.length > 64) return null;
  const h = sha256(code);
  const entry = pairCodes.get(h);
  if (!entry) return null;
  pairCodes.delete(h);
  return entry.expiresAt > Date.now() ? entry : null;
}

/** The signed-in user account, if the request came from one. */
function publicSessionUser(who) {
  return who && who.userId ? { id: who.userId, username: who.username, displayName: who.displayName || null } : null;
}

// Matches are batched so a fast stream does not produce a write per fix. Each
// client gets a payload filtered to its fleet; one payload per distinct scope.
setInterval(() => {
  if (!clients.size) {
    pending = [];
    return;
  }
  const batch = pending;
  pending = [];
  const payloads = new Map();
  for (const [res, a] of clients) {
    if (res.writableEnded) continue;
    const scope = scopeOf(a);
    const k = scope ?? '\u0000all';
    if (!payloads.has(k)) {
      const data = scope
        ? {
            matches: batch.filter((m) => m.fleet === scope),
            metrics: metrics.snapshot(scope), // this fleet's own numbers only
            devices: deviceSummaries(scope),
            sim: null,
            occupancy: zoneOccupancy(scope),
          }
        : { matches: batch, metrics: metrics.snapshot(), devices: deviceSummaries(), sim: sim.status(), occupancy: zoneOccupancy(null) };
      payloads.set(k, `event: tick\ndata: ${JSON.stringify(data)}\n\n`);
    }
    res.write(payloads.get(k));
  }
}, 300).unref?.();

/** zoneId -> devices inside, counting only devices this viewer may see. */
function zoneOccupancy(fleetId) {
  return geofences.occupancy(fleetId ? (id) => (matcher.tracks.get(id) || {}).fleet === fleetId : null);
}

/** Live device summaries, limited to one fleet when `fleetId` is given. */
function deviceSummaries(fleetId = null) {
  const out = [];
  for (const track of matcher.tracks.values()) {
    if (fleetId && track.fleet !== fleetId) continue;
    const summary = deviceSummary(track);
    const inZones = geofences.devices.get(track.id);
    summary.zones = inZones && inZones.size ? [...inZones.keys()] : [];
    out.push(summary);
  }
  out.sort((a, b) => a.id.localeCompare(b.id));
  return out;
}

// ---- request handling ------------------------------------------------------

async function handleRequest(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const route = url.pathname;

  // Authentication, role check and rate limits for everything below.
  if (!authMiddleware(req, res, url)) return;
  const who = req.auth || null;
  const scope = scopeOf(who);

  try {
    // ---- ingest ------------------------------------------------------------
    if (route === '/api/ingest' && req.method === 'POST') {
      let fixes;
      try {
        fixes = parseFixes(await readBody(req, config.ingestBodyLimit), req.headers['content-type'] || '');
      } catch (err) {
        if (err.code === 'ETOOLARGE') {
          return json(res, 413, { error: `body larger than ${config.ingestBodyLimit} bytes (INGEST_BODY_LIMIT); send smaller batches` });
        }
        return json(res, 400, { error: 'invalid payload', detail: String(err.message).slice(0, 200) });
      }
      if (!fixes.length) return json(res, 400, { error: 'no fixes in payload' });
      if (fixes.length > config.ingestMaxFixes) {
        return json(res, 413, { error: `batch limit is ${config.ingestMaxFixes} fixes` });
      }

      const results = [];
      const errors = [];
      for (const fix of fixes) {
        const problem = validateFix(fix);
        if (problem) {
          errors.push({ fix, error: problem });
          continue;
        }
        const normalised = normaliseFix(fix, who);
        const conflict = fleetConflict(matcher.tracks.get(normalised.deviceId), normalised, who && who.role);
        if (conflict) {
          errors.push({ fix, error: conflict });
          continue;
        }
        // Memory bound: a new device needs a free slot (stale tracks are
        // evicted to make room; live ones are never dropped for a newcomer).
        if (!matcher.tracks.has(normalised.deviceId) && !admitDevice()) {
          errors.push({ fix, error: `device capacity reached (${config.maxDevices}, MAX_DEVICES)` });
          continue;
        }
        // One bad fix must not fail the rest of the batch.
        let result;
        try {
          result = matcher.match(normalised);
        } catch (err) {
          console.error(`[matcher] ${normalised.deviceId}: ${err.message}`);
          const live = matcher.tracks.get(normalised.deviceId);
          webhookEvents.onMatchThrow(normalised, err, (live && live.fleet) || (normalised.meta && normalised.meta.fleet) || null);
          errors.push({ fix, error: 'matcher error' });
          continue;
        }
        const track = matcher.track(normalised.deviceId);
        annotate(result, track, normalised);
        webhookEvents.onMatch(result, track.fleet);
        // Geofences judge the matched position, or the raw fix when it did not
        // match a road (unless its reported accuracy is too poor to trust).
        if (geofences.zones.size) {
          const m = result.matched;
          const rawOk = !m && (normalised.accuracy == null || normalised.accuracy <= config.geofenceMaxRawAccuracyM);
          if (m || rawOk) {
            const events = geofences.evaluate(normalised.deviceId, {
              lat: m ? m.lat : normalised.lat,
              lon: m ? m.lon : normalised.lon,
              ts: normalised.ts,
              matched: !!m,
              confidence: result.confidence,
              fleetId: track.fleet || null,
            });
            for (const e of events) emitGeofence(normalised.deviceId, track.fleet, e);
          }
        }
        metrics.record(result, track.fleet || null);
        store.recordFix(normalised, result, track.fleet); // buffered; flushed every DB_FLUSH_MS
        // Long-term MySQL record, when configured; also buffered.
        if (writer) {
          writer.record(normalised, result, track, track.fleet);
          tripTracker.onFix(normalised.deviceId, normalised.ts);
        }
        results.push(result);
        if (pending.length < 4000) pending.push(compact(result, track.fleet));
      }
      return json(res, errors.length && !results.length ? 400 : 202, {
        accepted: results.length,
        rejected: errors.length,
        errors: errors.slice(0, 10),
        results: url.searchParams.get('verbose') === '1' ? results : undefined,
      });
    }

    // ---- stream ------------------------------------------------------------
    if (route === '/api/stream' && req.method === 'GET') {
      if (clients.size >= config.maxSseClients) {
        res.setHeader('retry-after', '15');
        return json(res, 503, { error: `too many live stream clients (${config.maxSseClients}, MAX_SSE_CLIENTS)` });
      }
      const ip = req.clientIp || clientIp(req);
      if ((sseByIp.get(ip) || 0) >= config.maxSsePerIp) {
        res.setHeader('retry-after', '15');
        return json(res, 429, { error: `too many live streams from one address (${config.maxSsePerIp}, MAX_SSE_PER_IP)` });
      }
      sseByIp.set(ip, (sseByIp.get(ip) || 0) + 1);
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      });
      // retry: how long EventSource waits before its own reconnect attempt.
      res.write('retry: 3000\n: connected\n\n');
      res.write(
        `event: hello\ndata: ${JSON.stringify({
          network: netStats,
          matcher: matcher.cfg,
          sim: scope ? null : sim.status(),
          metrics: metrics.snapshot(scope || null),
          devices: deviceSummaries(scope),
          viewer: { role: who ? who.role : null, fleetId: scope, authMode: config.authMode, via: who ? who.via : null, user: publicSessionUser(who) },
          geofences: {
            zones: geofences.listZones(scope ?? undefined, { admin: !!who && who.role === 'admin' }),
            occupancy: zoneOccupancy(scope),
            events: recentGeofenceEvents.filter((e) => !scope || e.fleet === scope).slice(-20),
          },
        })}\n\n`
      );
      clients.set(res, who);
      const keepAlive = setInterval(() => {
        if (!res.writableEnded) res.write(': ping\n\n');
      }, 15000);
      keepAlive.unref?.();
      req.on('close', () => {
        clearInterval(keepAlive);
        clients.delete(res);
        const n = (sseByIp.get(ip) || 1) - 1;
        if (n > 0) sseByIp.set(ip, n);
        else sseByIp.delete(ip);
      });
      return;
    }

    // ---- reference data ----------------------------------------------------
    if (route === '/api/network' && req.method === 'GET') {
      const data = networkJSON();
      networkGzip ||= zlib.gzipSync(data, { level: 6 });
      return sendJsonText(res, 200, data, networkGzip);
    }

    // Road segments inside the current map view, for street-level detail.
    //   GET /api/roads?minLat=&minLon=&maxLat=&maxLon=&z=
    if (route === '/api/roads' && req.method === 'GET') {
      const q = url.searchParams;
      const box = {
        minLat: Number(q.get('minLat')),
        minLon: Number(q.get('minLon')),
        maxLat: Number(q.get('maxLat')),
        maxLon: Number(q.get('maxLon')),
      };
      const z = Number(q.get('z'));
      if (![box.minLat, box.minLon, box.maxLat, box.maxLon, z].every(Number.isFinite)) {
        return json(res, 400, { error: 'minLat, minLon, maxLat, maxLon and z are required' });
      }
      // Level of detail by zoom: HIGHWAY_TYPES index of the least important
      // road type to include (10 unclassified, 11 residential, 12 service).
      const maxRank = z >= 14 ? 12 : z >= 12.5 ? 11 : z >= 11 ? 10 : 9;
      // Phones ask for fewer segments (the most important roads are kept).
      const limit = Math.max(2000, Math.min(150000, Number(q.get('limit')) || 150000));
      return json(res, 200, net.geometryInBox(box, maxRank, limit));
    }

    // ---- CSV export (admin only) ---------------------------------------------
    // GET /api/export/fixes.csv?deviceId=&since=&until=&matchedOnly=1
    // since / until: epoch ms or an ISO date. Downloads every stored fix (raw and
    // matched) still inside FIX_RETENTION_HOURS.
    if (route === '/api/export/fixes.csv' && req.method === 'GET') {
      if (!who || who.role !== 'admin') return json(res, 403, { error: 'only an admin can export data' });
      const parseTime = (v) => {
        if (v == null || v === '') return null;
        const n = /^\d+$/.test(v) ? Number(v) : Date.parse(v);
        return Number.isFinite(n) ? n : NaN;
      };
      const since = parseTime(url.searchParams.get('since'));
      const until = parseTime(url.searchParams.get('until'));
      if (Number.isNaN(since) || Number.isNaN(until)) {
        return json(res, 400, { error: 'since and until must be epoch milliseconds or ISO dates' });
      }
      const deviceId = url.searchParams.get('deviceId') || null;
      const matchedOnly = url.searchParams.get('matchedOnly') === '1';
      const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', '-');
      const label = (deviceId || 'all').replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 60);
      res.writeHead(200, {
        'content-type': 'text/csv; charset=utf-8',
        'content-disposition': `attachment; filename="mapmatch-fixes-${label}-${stamp}.csv"`,
        'cache-control': 'no-store',
      });
      // Text that starts with = + - @ would run as a formula in Excel; prefix it.
      const cell = (v) => {
        if (v == null) return '';
        if (typeof v === 'number') return Number.isFinite(v) ? String(v) : '';
        let t = String(v);
        if (/^[=+\-@\t\r]/.test(t)) t = `'${t}`;
        return /[",\n\r]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
      };
      let chunk = '\uFEFF' + 'device_id,fleet,timestamp_iso,ts_ms,raw_lat,raw_lon,matched_lat,matched_lon,edge_id,road,confidence,snap_dist_m,speed,heading,accuracy_m\n';
      let rows = 0;
      for (const r of store.exportFixes({ deviceId, since, until, matchedOnly })) {
        chunk += [
          cell(r.device_id), cell(r.fleet), new Date(r.ts).toISOString(), r.ts,
          cell(r.raw_lat), cell(r.raw_lon), cell(r.matched_lat), cell(r.matched_lon),
          cell(r.edge_id), cell(r.road), cell(r.confidence), cell(r.snap_dist),
          cell(r.speed), cell(r.heading), cell(r.accuracy),
        ].join(',') + '\n';
        rows++;
        if (rows % 2000 === 0) {
          if (!res.write(chunk)) await new Promise((ok) => res.once('drain', ok));
          chunk = '';
        }
      }
      res.end(chunk);
      return;
    }

    // ---- persisted history -------------------------------------------------
    const hist = /^\/api\/devices\/([^/]+)\/(history|trips)$/.exec(route);
    if (hist && hist[2] === 'history' && req.method === 'GET' && !writer) {
      // Without MySQL, recent history comes from SQLite (FIX_RETENTION_HOURS).
      const deviceId = decodeURIComponent(hist[1]);
      if (scope && (await deviceFleet(deviceId)) !== scope) return json(res, 404, { error: 'unknown device' });
      store.flush();
      const limit = Math.max(1, Math.min(5000, Number(url.searchParams.get('limit')) || 500));
      const fc = store.deviceHistory(deviceId, limit);
      if (!fc) return json(res, 404, { error: 'unknown device' });
      return json(res, 200, fc);
    }
    if ((hist || route === '/api/stats') && req.method === 'GET') {
      if (!writer) {
        return json(res, 503, { error: 'trips and stats need the MySQL store; start the server with DATABASE_URL set' });
      }
      await writer.flush(); // include fixes still in the write buffer
      if (route === '/api/stats') return json(res, 200, await mysql.summaryStats(STATS_TZ));
      const deviceId = decodeURIComponent(hist[1]);
      if (scope && (await deviceFleet(deviceId)) !== scope) {
        return json(res, 404, { error: 'unknown device' }); // don't reveal other fleets' devices
      }
      if (hist[2] === 'history') {
        const limit = Math.max(1, Math.min(5000, Number(url.searchParams.get('limit')) || 500));
        const fc = await mysql.deviceHistory(deviceId, limit);
        if (!fc) return json(res, 404, { error: 'unknown device' });
        return json(res, 200, fc);
      }
      const limit = Math.max(1, Math.min(100, Number(url.searchParams.get('limit')) || 10));
      await refreshTrips(deviceId); // picks up the trip in progress
      const trips = await listTrips(deviceId, limit, { withGeometry: url.searchParams.get('geometry') === '1' });
      if (!trips.length) return json(res, 404, { error: 'unknown device' });
      return json(res, 200, { deviceId, gapMinutes: 5, count: trips.length, trips });
    }

    // ---- stored trips ---------------------------------------------------------
    const tripRoute = /^\/api\/trips\/(\d+)(\/replay)?$/.exec(route);
    if (tripRoute && req.method === 'GET') {
      if (!writer) {
        return json(res, 503, { error: 'persistence is disabled; start the server with DATABASE_URL set' });
      }
      await writer.flush();
      const detail = await getTrip(Number(tripRoute[1]));
      // Fleet keys only see their own fleet's trips (404, not 403: don't reveal it exists).
      if (!detail || (scope && (await deviceFleet(detail.trip.deviceId)) !== scope)) {
        return json(res, 404, { error: 'no such trip' });
      }
      return json(res, 200, tripRoute[2] ? tripReplay(detail) : tripGeoJSON(detail));
    }

    if (route === '/api/devices' && req.method === 'GET') {
      // ?known=1 adds every device the database has seen (including ones not
      // live since the last restart).
      if (url.searchParams.get('known') === '1') {
        store.flush();
        return json(res, 200, { devices: deviceSummaries(scope), known: store.devices({ fleet: scope || undefined }) });
      }
      return json(res, 200, { devices: deviceSummaries(scope) });
    }

    if (route.startsWith('/api/devices/') && req.method === 'GET') {
      const id = decodeURIComponent(route.slice('/api/devices/'.length));
      const track = matcher.tracks.get(id);
      if (!track || (scope && track.fleet !== scope)) return json(res, 404, { error: 'unknown device' });
      return json(res, 200, {
        id: track.id,
        fleet: track.fleet || null,
        stats: {
          ...track.stats,
          meanConfidence: round3(track.meanConfidence),
          meanSnapM: round1(track.meanSnap),
          accuracy: track.accuracy == null ? null : round3(track.accuracy),
          rmseSnapM: track.stats.matched
            ? round1(Math.sqrt(track.stats.snapSqSum / track.stats.matched))
            : 0,
        },
        current: track.current,
        trail: track.trail,
        raw: track.raw,
      });
    }

    if (route === '/api/metrics' && req.method === 'GET') {
      // A fleet caller gets its fleet's numbers, never the whole pipeline's.
      return json(res, 200, { ...metrics.snapshot(scope || null), fleet: scope || null });
    }

    // Which confidence model the matcher is using (admin only: the middleware
    // allows non-admin roles only on an explicit list, which this is not on).
    if (route === '/api/confidence-model' && req.method === 'GET') {
      return json(res, 200, describeModel(matcher.confidence));
    }

    if (route === '/api/matcher/config' && req.method === 'POST') {
      const body = await readJson(req, res, 16 * 1024);
      if (body === undefined) return;
      const v = clampPatch(body, MATCHER_LIMITS);
      if (!v.ok) return json(res, 400, { error: v.error });
      return json(res, 200, { config: matcher.configure(v.patch), clamped: v.clamped });
    }

    if (route.startsWith('/api/sim/') && req.method === 'POST') {
      const action = route.slice('/api/sim/'.length);
      // Demo zones around the network's first city: the simulator's vehicles
      // drive through them, so the geofence feature demonstrates itself.
      if (action === 'demo-zones') {
        const created = createDemoZones({ force: true });
        return json(res, 201, { created: created.length, zones: created });
      }
      if (action === 'start') sim.start();
      else if (action === 'stop') sim.stop();
      else if (action === 'config') {
        const body = await readJson(req, res, 16 * 1024);
        if (body === undefined) return;
        const v = clampPatch(body, SIM_LIMITS);
        if (!v.ok) return json(res, 400, { error: v.error });
        sim.setConfig(v.patch);
        return json(res, 200, { ok: true, sim: sim.status(), clamped: v.clamped });
      }
      else if (action === 'reset') {
        matcher.reset();
        return json(res, 200, { ok: true, sim: sim.status() });
      } else return json(res, 404, { error: 'unknown sim action' });
      return json(res, 200, { ok: true, sim: sim.status() });
    }

    // ---- webhooks ------------------------------------------------------------
    if (route === '/api/webhooks' && req.method === 'GET') {
      const fleet = scope ?? (url.searchParams.has('fleetId') ? url.searchParams.get('fleetId') : undefined);
      return json(res, 200, { webhooks: listWebhooks(fleet) });
    }

    if (route === '/api/webhooks' && req.method === 'POST') {
      let body;
      try {
        body = JSON.parse((await readBody(req, 64 * 1024)) || '{}');
      } catch {
        return json(res, 400, { error: 'body must be JSON: {url, events: [...], fleetId?, secret?, label?}' });
      }
      if (scope) {
        if (body.fleetId != null && body.fleetId !== scope) {
          return json(res, 403, { error: 'a fleet key can only register webhooks for its own fleet' });
        }
        body.fleetId = scope;
      }
      const allowPrivate = WEBHOOK_ALLOW_PRIVATE === '1' || (WEBHOOK_ALLOW_PRIVATE === 'admin' && who && who.role === 'admin');
      try {
        const id = registerWebhook(body.url, body.events, body.fleetId ?? null, body.secret ?? null, { allowPrivate, label: body.label });
        const hook = getWebhook(id);
        // The secret is shown once, like API keys.
        return json(res, 201, { webhook: describeWebhook(hook), secret: hook.secret });
      } catch (err) {
        return json(res, 400, { error: err.message });
      }
    }

    {
      const m = /^\/api\/webhooks\/([^/]+)(\/test)?$/.exec(route);
      if (m && ((req.method === 'DELETE' && !m[2]) || (req.method === 'GET' && m[2]))) {
        const id = decodeURIComponent(m[1]);
        const hook = getWebhook(id);
        // A fleet key cannot see other fleets' webhooks or the all-fleet ones.
        if (!hook || (scope && hook.fleetId !== scope)) return json(res, 404, { error: 'no such webhook' });
        if (req.method === 'DELETE') {
          removeWebhook(id);
          return json(res, 200, { ok: true, removed: id });
        }
        return json(res, 200, await testWebhook(id));
      }
    }

    // ---- geofences ----------------------------------------------------------
    // Reads follow the dashboard's access rules; writes are admin-only (the
    // middleware enforces both). A fleet key sees its own zones plus global
    // ones; an admin sees all, or one fleet's with ?fleetId=.
    if (route === '/api/geofences' && req.method === 'GET') {
      const fleet = scope ?? (url.searchParams.has('fleetId') ? url.searchParams.get('fleetId') : undefined);
      return json(res, 200, { zones: geofences.listZones(fleet, { admin: !!who && who.role === 'admin' }) });
    }

    if (route === '/api/geofences' && req.method === 'POST') {
      const body = await readJson(req, res, 512 * 1024);
      if (body === undefined) return;
      try {
        const zone = geofences.addZone(body);
        broadcastZones();
        // The zone webhook's signing secret is shown once, like API keys.
        const secret = zone.webhookUrl ? geofences.zoneForDelivery(zone.id).webhookSecret : undefined;
        return json(res, 201, secret ? { ...zone, webhookSecret: secret } : zone);
      } catch (err) {
        return json(res, 400, { error: err.message });
      }
    }

    {
      const m = /^\/api\/geofences\/([^/]+)$/.exec(route);
      if (m && (req.method === 'GET' || req.method === 'PUT' || req.method === 'DELETE')) {
        const id = decodeURIComponent(m[1]);
        const admin = !!who && who.role === 'admin';
        if (req.method === 'GET') {
          const zone = geofences.getZone(id, { admin });
          const ff = zone && zone.rules.fleetFilter;
          if (!zone || (scope && ff && !ff.includes(scope))) return json(res, 404, { error: 'no such zone' });
          return json(res, 200, zone);
        }
        if (req.method === 'DELETE') {
          const removed = geofences.removeZone(id);
          if (!removed) return json(res, 404, { error: 'no such zone' });
          broadcastZones();
          return json(res, 200, { removed });
        }
        const body = await readJson(req, res, 512 * 1024);
        if (body === undefined) return;
        try {
          const before = geofences.zoneForDelivery(id);
          const hadSecret = before && before.webhookSecret;
          const zone = geofences.updateZone(id, body);
          if (!zone) return json(res, 404, { error: 'no such zone' });
          broadcastZones();
          const after = geofences.zoneForDelivery(id);
          // A newly generated webhook secret is returned once.
          return json(res, 200, after.webhookSecret && after.webhookSecret !== hadSecret ? { ...zone, webhookSecret: after.webhookSecret } : zone);
        } catch (err) {
          return json(res, 400, { error: err.message });
        }
      }
    }

    //   GET /api/geofence-events?deviceId=&zoneId=&since=&until=&limit=
    // since / until: epoch ms or an ISO date. Newest first; limit <= 1000.
    if (route === '/api/geofence-events' && req.method === 'GET') {
      const q = url.searchParams;
      const time = (v) => {
        if (v == null || v === '') return undefined;
        const n = /^\d+$/.test(v) ? Number(v) : Date.parse(v);
        return Number.isFinite(n) ? n : NaN;
      };
      const since = time(q.get('since'));
      const until = time(q.get('until'));
      if (Number.isNaN(since) || Number.isNaN(until)) return json(res, 400, { error: 'since / until must be epoch milliseconds or an ISO date' });
      const events = store.events({
        deviceId: q.get('deviceId') || undefined,
        zoneId: q.get('zoneId') || undefined,
        fleetId: scope || undefined,
        since,
        until,
        limit: Number(q.get('limit')) || 100,
      });
      return json(res, 200, { count: events.length, events });
    }

    // ---- API keys (admin only; enforced by the middleware) ----------------
    // ---- phone pairing -------------------------------------------------------
    // Admin only (not on the middleware's fleet list). Every call mints a new
    // device key, so the pair page makes one per click, not per poll.
    if (route === '/api/pair' && req.method === 'GET' && url.searchParams.get('mode') === 'web') {
      // Phone browser pairing: the QR opens /tracker with a one-time code in
      // the URL fragment. The phone trades the code for its own device key
      // (POST /api/pair/claim), so no key is ever printed or photographed.
      const warnings = [];
      const fleetId = url.searchParams.get('fleetId') ? String(url.searchParams.get('fleetId')).slice(0, 128) : null;
      let base = url.searchParams.get('server') || config.publicUrl || null;
      if (base) {
        try {
          const u = new URL(base);
          if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('protocol');
          base = u.origin;
        } catch {
          return json(res, 400, { error: 'server must be an absolute http(s) URL, e.g. https://track.example.com' });
        }
      } else {
        const host = String(req.headers.host || '');
        const loopback = /^(localhost|127\.|\[::1\])/i.test(host);
        if (host && !loopback) base = `${isHttps(req) ? 'https' : 'http'}://${host}`;
        else {
          const lan = lanAddresses();
          base = `http://${lan[0] ? lan[0].address : HOST}:${PORT}`;
          warnings.push('You opened this page on the server itself, so the code points at a LAN address. Open this page at the address phones use (your https domain or tunnel), or set PUBLIC_URL.');
        }
      }
      if (base.startsWith('http://')) {
        warnings.push('Phones only share GPS with https pages. Use an https address (deploy, or a tunnel such as cloudflared) or the tracker will not start.');
      }
      const deviceId = `PHONE-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
      const code = createPairCode({ deviceId, fleetId, createdBy: actorName(who) });
      const trackerUrl = `${base.replace(/\/$/, '')}/tracker#pair=${code.code}`;
      let qrSvg = null;
      try {
        const QRCode = (await import('qrcode')).default;
        qrSvg = await QRCode.toString(trackerUrl, { type: 'svg', errorCorrectionLevel: 'M', margin: 2 });
      } catch (err) {
        warnings.push(`QR code unavailable (${err.code === 'ERR_MODULE_NOT_FOUND' ? 'run: npm install' : err.message}); send the link instead.`);
      }
      console.log(`[pair] web pairing code for ${deviceId}${fleetId ? ` (fleet ${fleetId})` : ''}, expires ${new Date(code.expiresAt).toISOString()}`);
      return json(res, 200, { mode: 'web', deviceId, fleetId, serverUrl: base, trackerUrl, expiresAt: code.expiresAt, qrSvg, warnings });
    }

    if (route === '/api/pair/claim' && req.method === 'POST') {
      let body;
      try {
        body = JSON.parse((await readBody(req, 4 * 1024)) || '{}');
      } catch {
        return json(res, 400, { error: 'body must be JSON: {code}' });
      }
      const entry = claimPairCode(body && body.code);
      if (!entry) return json(res, 404, { error: 'This pairing code is invalid, already used or expired. Ask your administrator for a new one.' });
      const created = auth.generateKey('device', entry.fleetId, `phone ${entry.deviceId} (tracker)`, { createdBy: entry.createdBy });
      console.log(`[pair] ${entry.deviceId} paired, device key ${created.key.slice(0, 12)}…`);
      return json(res, 201, { key: created.key, keyId: created.id, deviceId: entry.deviceId, fleetId: entry.fleetId });
    }

    if (route === '/api/pair' && req.method === 'GET') {
      const warnings = [];
      const fleetId = url.searchParams.get('fleetId') ? String(url.searchParams.get('fleetId')).slice(0, 128) : null;
      let serverUrl = url.searchParams.get('server') || process.env.PUBLIC_URL || null;
      if (serverUrl) {
        try {
          const u = new URL(serverUrl);
          if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('protocol');
          serverUrl = u.origin;
        } catch {
          return json(res, 400, { error: 'server must be an absolute http(s) URL, e.g. http://192.168.1.20:4173' });
        }
      } else {
        // The phone cannot use 127.0.0.1 (that is the phone itself): pick this
        // machine's most likely Wi-Fi / Ethernet address. Virtual adapters
        // (WSL, Hyper-V, VirtualBox, Docker) are also "non-internal" but a
        // phone cannot reach them, so they rank last.
        const lan = lanAddresses();
        serverUrl = `http://${lan[0] ? lan[0].address : HOST}:${PORT}`;
        if (!lan.length) warnings.push('No LAN address found; set PUBLIC_URL or pass ?server= with an address the phone can reach.');
        else if (lan.length > 1) {
          warnings.push(`Using ${lan[0].address} (${lan[0].name}). If the phone cannot connect, try: ${lan.slice(1).map((a) => `${a.address} (${a.name})`).join(', ')}.`);
        }
      }
      if (HOST === '127.0.0.1' || HOST === 'localhost' || HOST === '::1') {
        warnings.push(`The server only listens on ${HOST}, so a phone cannot connect. Restart it with HOST=0.0.0.0 (and allow port ${PORT} through the firewall).`);
      }
      if (serverUrl.startsWith('http://')) {
        warnings.push('Plain http: the Android app must allow cleartext traffic to this address (see android-sdk/README.md).');
      }
      const deviceId = `PHONE-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
      const created = auth.generateKey('device', fleetId, `paired phone ${deviceId}`, { createdBy: actorName(who) });
      const pairingUrl =
        `mapmatch://pair?server=${encodeURIComponent(serverUrl)}` +
        `&deviceId=${encodeURIComponent(deviceId)}&key=${encodeURIComponent(created.key)}`;
      let qrSvg = null;
      try {
        const QRCode = (await import('qrcode')).default;
        qrSvg = await QRCode.toString(pairingUrl, { type: 'svg', errorCorrectionLevel: 'M', margin: 2 });
      } catch (err) {
        warnings.push(`QR code unavailable (${err.code === 'ERR_MODULE_NOT_FOUND' ? 'run: npm install' : err.message}); use the pairing link instead.`);
      }
      console.log(`[pair] new device key ${created.key.slice(0, 12)}… for ${deviceId}${fleetId ? ` (fleet ${fleetId})` : ''}`);
      return json(res, 200, { deviceId, serverUrl, fleetId, key: created.key, keyId: created.id, pairingUrl, qrSvg, warnings });
    }

    if (route === '/api/keys' && req.method === 'POST') {
      let body;
      try {
        body = JSON.parse((await readBody(req, 16 * 1024)) || '{}');
      } catch {
        return json(res, 400, { error: 'body must be JSON: {role, fleetId, label}' });
      }
      const role = body.role;
      const fleetId = body.fleetId == null || body.fleetId === '' ? null : String(body.fleetId).trim().slice(0, 128);
      const label = body.label == null ? null : String(body.label).trim().slice(0, 128);
      try {
        const created = auth.generateKey(role, role === 'admin' ? null : fleetId, label, { createdBy: actorName(who) });
        return json(res, 201, {
          ...created,
          rateLimitPerSec: RATE_LIMITS[role],
          note: 'Store this key now; it is never shown in full again.',
        });
      } catch (err) {
        return json(res, 400, { error: err.message });
      }
    }

    if (route === '/api/keys' && req.method === 'GET') {
      return json(res, 200, { keys: auth.listKeys() });
    }

    if (route.startsWith('/api/keys/') && req.method === 'DELETE') {
      const target = decodeURIComponent(route.slice('/api/keys/'.length));
      const rec = auth.findKey(target);
      if (!rec) return json(res, 404, { error: 'no such key' });
      // Never lock every admin out: keep at least one other way in.
      if (rec.role === 'admin') {
        const otherAdminKeys = auth.listKeys().filter((k) => k.role === 'admin' && k.id !== rec.id).length;
        const adminUsers = accounts.listUsers().filter((u) => u.role === 'admin' && !u.disabled).length;
        if (!otherAdminKeys && !adminUsers) {
          return json(res, 409, { error: 'this is the last admin credential; create an admin user account first, then revoke it' });
        }
      }
      const revoked = auth.revokeKey(target, actorName(who));
      if (!revoked) return json(res, 404, { error: 'no such key' });
      dropBucket(revoked.id);
      console.log(`[auth] key ${revoked.label || revoked.key} (${revoked.role}) revoked by ${actorName(who)}`);
      return json(res, 200, { revoked });
    }

    // Keys from environment variables that were revoked here, and undoing that.
    if (route === '/api/keys/revoked' && req.method === 'GET') {
      return json(res, 200, {
        revoked: accounts.revokedConfigKeys().map((r) => ({ id: r.key_hash.slice(0, 16), label: r.label, role: r.role, revokedAt: r.revoked_at, revokedBy: r.revoked_by })),
      });
    }
    {
      const m = /^\/api\/keys\/revoked\/([0-9a-f]{16})\/restore$/.exec(route);
      if (m && req.method === 'POST') {
        const row = accounts.revokedConfigKeys().find((r) => r.key_hash.startsWith(m[1]));
        if (!row || !auth.restoreConfigKey(row.key_hash)) return json(res, 404, { error: 'no such revoked key' });
        console.log(`[auth] configuration key ${row.label} restored by ${actorName(who)}`);
        return json(res, 200, { restored: { id: m[1], label: row.label, role: row.role } });
      }
    }

    // ---- user accounts (admin only; enforced by the middleware) ------------
    //   GET    /api/users            list
    //   POST   /api/users            {username, password, role, fleetId?, displayName?}
    //   PATCH  /api/users/:id        {displayName?, role?, fleetId?, disabled?, password?}
    //   DELETE /api/users/:id
    //   GET    /api/fleets           fleet names seen in devices, users and keys
    //   POST   /api/account/password {current, next}: your own password (any account)
    if (route === '/api/users' && req.method === 'GET') {
      return json(res, 200, { users: accounts.listUsers() });
    }
    if (route === '/api/users' && req.method === 'POST') {
      const body = await readJson(req, res, 16 * 1024);
      if (body === undefined) return;
      try {
        const user = await accounts.createUser(body, actorName(who));
        console.log(`[auth] user ${user.username} (${user.role}${user.fleetId ? ` · ${user.fleetId}` : ''}) created by ${actorName(who)}`);
        if (body && body.setupLink) {
          const t = accounts.createResetToken(user.id, actorName(who));
          return json(res, 201, { user, setupUrl: resetUrl(req, t.token), expiresAt: t.expiresAt });
        }
        return json(res, 201, { user });
      } catch (err) {
        return json(res, err.status || 400, { error: err.message });
      }
    }
    {
      const m = /^\/api\/users\/([\w-]{1,64})$/.exec(route);
      if (m && (req.method === 'PATCH' || req.method === 'DELETE')) {
        const acting = who && who.userId ? who.userId : null;
        try {
          if (req.method === 'DELETE') {
            const removed = accounts.deleteUser(m[1], { actingUserId: acting });
            if (!removed) return json(res, 404, { error: 'no such user' });
            console.log(`[auth] user ${removed.username} deleted by ${actorName(who)}`);
            return json(res, 200, { removed });
          }
          const body = await readJson(req, res, 16 * 1024);
          if (body === undefined) return;
          const user = await accounts.updateUser(m[1], body, { actingUserId: acting });
          if (!user) return json(res, 404, { error: 'no such user' });
          return json(res, 200, { user });
        } catch (err) {
          return json(res, err.status || 400, { error: err.message });
        }
      }
    }
    {
      const m = /^\/api\/users\/([\w-]{1,64})\/reset-link$/.exec(route);
      if (m && req.method === 'POST') {
        const t = accounts.createResetToken(m[1], actorName(who));
        if (!t) return json(res, 404, { error: 'no such user' });
        console.log(`[auth] password link for user ${m[1]} created by ${actorName(who)}`);
        return json(res, 200, { url: resetUrl(req, t.token), expiresAt: t.expiresAt });
      }
    }
    // One-time password links (public: the token is the credential).
    if (route === '/api/account/reset/check') {
      const body = await readJson(req, res, 1024);
      if (body === undefined) return;
      const u = accounts.resetTokenUser(body && body.token);
      if (!u) return json(res, 400, { error: 'this link is invalid, already used or expired; ask your administrator for a new one' });
      return json(res, 200, { username: u.username, displayName: u.display_name || null });
    }
    if (route === '/api/account/reset') {
      const body = await readJson(req, res, 4096);
      if (body === undefined) return;
      try {
        const u = await accounts.redeemResetToken(body && body.token, body && body.password);
        console.log(`[auth] user ${u.username} set a password with a one-time link`);
        return json(res, 200, { ok: true, username: u.username });
      } catch (err) {
        return json(res, err.status || 400, { error: err.message });
      }
    }
    if (route === '/api/fleets' && req.method === 'GET') {
      const simFleets = sim.status().fleets || [];
      const keyFleets = auth.listKeys().map((k) => k.fleetId).filter(Boolean);
      return json(res, 200, { fleets: accounts.fleets([...simFleets, ...keyFleets]) });
    }
    if (route === '/api/account/password' && req.method === 'POST') {
      const body = await readJson(req, res, 4096);
      if (body === undefined) return;
      try {
        await accounts.changeOwnPassword(who.userId, body && body.current, body && body.next);
        // The version bump signed out every session, this one included: hand
        // this browser a fresh one so the person stays signed in here.
        const u = accounts.getUser(who.userId);
        const token = auth.signSession(u.role, u.fleet_id, config.sessionHours, { id: u.id, ver: u.session_ver });
        res.setHeader(
          'set-cookie',
          `mm_session=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${config.sessionHours * 3600}${isHttps(req) ? '; Secure' : ''}`
        );
        return json(res, 200, { ok: true });
      } catch (err) {
        return json(res, err.status || 400, { error: err.message });
      }
    }

    // Public client configuration: which map, tile and routing services the
    // pages should use (all overridable by env; see .env.example).
    if (route === '/api/config' && req.method === 'GET') {
      return json(res, 200, {
        mapStyleLight: config.mapStyleLight,
        mapStyleDark: config.mapStyleDark,
        basemapTileUrl: config.basemapTileUrl === 'off' ? null : config.basemapTileUrl,
        basemapAttribution: config.basemapAttribution,
        osrmUrl: config.osrmUrl,
        osrmIsPublicDemo: /router\.project-osrm\.org/.test(config.osrmUrl),
        nominatimUrl: config.nominatimUrl,
        // The navigation page that used this is gone; the field stays for
        // response-shape compatibility but never exposes the key any more.
        orsApiKey: null,
        authMode: config.authMode,
        dashboardPasswordRequired: Boolean(config.dashboardPassword),
      });
    }

    // Who the caller is, for the UI to decide which controls to show.
    if (route === '/api/whoami' && req.method === 'GET') {
      return json(res, 200, {
        role: who ? who.role : null,
        fleetId: scope,
        via: who ? who.via : null,
        user: publicSessionUser(who),
        authMode: config.authMode,
        dashboardPasswordRequired: Boolean(config.dashboardPassword),
      });
    }

    // Public liveness for load balancers and Docker HEALTHCHECK; an admin key
    // adds operational detail (database, keys).
    if (route === '/api/health') {
      const body = {
        ok: true,
        status: shuttingDown ? 'stopping' : 'ok',
        uptimeSec: Math.round(process.uptime()),
        network: {
          loaded: true,
          nodes: netStats.nodes,
          edges: netStats.edges,
          lengthKm: netStats.lengthKm,
          source: netStats.source || null,
        },
        devices: matcher.tracks.size,
        streamClients: clients.size,
        limits: { maxDevices: config.maxDevices, maxStreamClients: config.maxSseClients, evictedTracks },
        simulator: sim.running,
      };
      if (who && who.role === 'admin') {
        body.sqlite = { ...store.stats, pending: store.pending };
        body.db = writer ? { ...writer.stats, pending: writer.pending } : 'disabled';
        body.keys = auth.listKeys().length;
      }
      return json(res, shuttingDown ? 503 : 200, body);
    }

    // ---- static ------------------------------------------------------------
    if (req.method === 'GET' || req.method === 'HEAD') return serveStatic(req, res, route);

    return json(res, 405, { error: 'method not allowed' });
  } catch (err) {
    // Logged in full here; the client gets a request id to quote, and the
    // message only outside production.
    console.error(`[error] ${req.id} ${req.method} ${route}`, err);
    if (res.headersSent) return res.end();
    return json(res, 500, internalErrorBody(err, req.id));
  }
}

/** Parse a small JSON body; answers 400/413 itself and returns undefined on failure. */
async function readJson(req, res, limit) {
  let raw;
  try {
    raw = await readBody(req, limit);
  } catch (err) {
    json(res, err.code === 'ETOOLARGE' ? 413 : 400, { error: err.code === 'ETOOLARGE' ? `body larger than ${limit} bytes` : 'could not read body' });
    return undefined;
  }
  try {
    return raw.trim() ? JSON.parse(raw) : {};
  } catch {
    json(res, 400, { error: 'body must be valid JSON' });
    return undefined;
  }
}

// Clean URLs for the pages.
// '/' and '/dashboard' are the same single-page app (public/index.html): the
// landing page and the analytics views switch without a reload; /dashboard
// opens straight into the analytics.
const PAGE_ALIASES = {
  '/': '/index.html',
  '/dashboard': '/index.html',
  '/tracker': '/tracker.html',
  '/reset': '/reset.html',
};
// Pages that no longer exist, redirected so old links keep working.
const PAGE_REDIRECTS = {
  '/navigation': '/dashboard',
  '/navigation.html': '/dashboard',
  '/dashboard.html': '/dashboard',
};

/** Files under public/ (never outside it, never dotfiles). */
async function serveStatic(req, res, route) {
  if (PAGE_REDIRECTS[route]) {
    res.writeHead(301, { location: PAGE_REDIRECTS[route] });
    return res.end();
  }
  const file = resolveStaticPath(PUBLIC_DIR, PAGE_ALIASES[route] || route);
  if (!file) return json(res, 404, { error: 'not found' });
  try {
    const stat = await fs.promises.stat(file);
    if (!stat.isFile()) return json(res, 404, { error: 'not found' });
    const body = await fs.promises.readFile(file);
    res.writeHead(200, {
      'content-type': MIME[path.extname(file)] || 'application/octet-stream',
      'cache-control': 'no-cache',
    });
    return res.end(req.method === 'HEAD' ? undefined : body);
  } catch {
    return json(res, 404, { error: 'not found' });
  }
}

/** This machine's IPv4 addresses a phone on the same network might reach, best guess first. */
function lanAddresses() {
  const virtual = /vEthernet|WSL|Hyper-V|VirtualBox|VMware|docker|br-|veth|virbr|utun|tailscale|zerotier/i;
  const score = (name, ip) =>
    (virtual.test(name) ? 100 : 0) +
    (ip.startsWith('169.254.') ? 200 : 0) + // link-local: no DHCP, unreachable
    (ip.startsWith('192.168.') ? 0 : ip.startsWith('10.') ? 1 : /^172\.(1[6-9]|2\d|3[01])\./.test(ip) ? 2 : 3);
  const out = [];
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family === 'IPv4' && !a.internal) out.push({ name, address: a.address, score: score(name, a.address) });
    }
  }
  return out.sort((x, y) => x.score - y.score);
}

/** Fleet a device belongs to: live track first, then the database. */
async function deviceFleet(deviceId) {
  const live = matcher.tracks.get(deviceId);
  if (live && live.fleet) return live.fleet;
  const known = store.device(deviceId);
  if (known) return known.fleet;
  if (!writer) return null;
  const { rows } = await mysql.query('SELECT fleet_id FROM devices WHERE device_id = ?', [deviceId]);
  return rows.length ? rows[0].fleet_id : null;
}

// ---- demo zones ---------------------------------------------------------------------

/**
 * Add the demo zones (server/demo-zones.js). Without `force`, only when the
 * simulator runs and there are no zones yet, so real zones are never mixed
 * with demo ones by accident. Returns the zones created.
 */
function createDemoZones({ force = false } = {}) {
  if (!force && (geofences.zones.size || !config.simEnabled || !config.simDemoZones)) return [];
  const created = [];
  for (const input of demoZones(net)) {
    if (geofences.zones.has(input.id)) continue;
    try {
      created.push(geofences.addZone(input));
    } catch (err) {
      console.warn(`[geofence] demo zone ${input.id}: ${err.message}`);
    }
  }
  if (created.length) {
    console.log(`[geofence] added ${created.length} demo zones around ${net.cities[0] ? net.cities[0].name : 'the network centre'}`);
    broadcastZones();
  }
  return created;
}

// ---- shutdown -------------------------------------------------------------------
// SIGTERM is what Docker, Render and Fly send before killing a container, and
// SIGINT is Ctrl+C. Stop taking new work, tell stream clients to go away, then
// flush what is buffered. A second signal, or SHUTDOWN_TIMEOUT_MS passing,
// exits immediately.

async function shutdown(signal) {
  if (shuttingDown) {
    console.log(`[mapmatch] ${signal} again: exiting now`);
    process.exit(1);
  }
  shuttingDown = true;
  console.log(`[mapmatch] ${signal}: shutting down`);
  const force = setTimeout(() => {
    console.error(`[mapmatch] shutdown took longer than ${config.shutdownTimeoutMs} ms; exiting`);
    process.exit(1);
  }, config.shutdownTimeoutMs);
  force.unref();

  sim.stop();
  // No new connections; idle keep-alive sockets close now, busy ones after
  // their current response.
  server.close();
  server.closeIdleConnections?.();
  // SSE responses never finish on their own. Ending them lets browsers
  // reconnect (to another instance, or this one after a restart).
  for (const res of clients.keys()) {
    try {
      res.end();
    } catch {
      /* already gone */
    }
  }
  clients.clear();
  try {
    store.close(); // flushes buffered fixes, checkpoints the WAL
  } catch (err) {
    console.error(`[db] close: ${err.message}`);
  }
  if (writer) {
    await Promise.race([writer.flush(), new Promise((r) => setTimeout(r, 5000))]);
    await Promise.race([tripTracker.stop(), new Promise((r) => setTimeout(r, 5000))]);
    await mysql.close().catch(() => {});
  }
  server.closeAllConnections?.();
  clearTimeout(force);
  console.log('[mapmatch] stopped');
  process.exit(0);
}

// ---- ready ----------------------------------------------------------------------

process.on('unhandledRejection', (err) => console.error('[error] unhandled rejection', err));

appHandler = handleRequest;
{
  const admin = auth.defaultAdmin;
  const base = config.publicUrl || `http://${HOST === '0.0.0.0' || HOST === '::' ? '127.0.0.1' : HOST}:${PORT}`;
  if (config.authMode === 'open') {
    const bar = '!'.repeat(78);
    console.warn(`\n${bar}\n  OPEN MODE: no INGEST_API_KEYS / ADMIN_TOKEN configured. Every request is treated\n  as admin. Allowed only because this is development and the server listens on\n  ${HOST} (loopback). Set keys before exposing it: see .env.example.\n${bar}\n`);
  } else if (config.authMode === 'generated') {
    console.warn('[auth]     WARNING: no keys configured and the server is reachable from the network;');
    console.warn('[auth]     using a generated admin key. Set ADMIN_TOKEN and INGEST_API_KEYS (see .env.example).');
  }
  if (admin.key) {
    // A key from the environment is the operator's own secret: say where it
    // came from, never echo it. Only a freshly generated one is printed.
    console.log(admin.pinned ? `[auth]     admin      from ${admin.from}` : `[auth]     admin key  ${admin.key}  (new on every restart; set ADMIN_TOKEN to keep one)`);
  }
  console.log(`[auth]     ingest     ${config.ingestApiKeys.length} key(s) from INGEST_API_KEYS${config.legacyDeviceKey ? ' + DEVICE_API_KEY' : ''}`);
  console.log(`[auth]     dashboard  ${config.dashboardPassword ? 'password protected (DASHBOARD_PASSWORD)' : 'public read-only (set DASHBOARD_PASSWORD to restrict)'}`);
  if (config.isProduction && !config.dashboardPassword) {
    console.warn('[auth]     note: anyone who can reach this server can watch live vehicle positions.');
  }
  console.log(`[mapmatch] ready in ${((Date.now() - bootStart) / 1000).toFixed(1)} s`);
  console.log(`[mapmatch] dashboard  ${base}/dashboard`);
  if (admin.key && !admin.pinned && !config.isProduction) {
    console.log(`[mapmatch] admin      ${base}/dashboard?apiKey=${admin.key}  (opens the dashboard signed in)`);
  }
  console.log(`[mapmatch] ingest     POST ${base}/api/ingest  (header x-api-key)`);
  createDemoZones();
  if (config.simEnabled) {
    sim.start();
    console.log(`[mapmatch] simulator  ${sim.config.vehicles} vehicles streaming to ${LOCAL_BASE}`);
  } else {
    console.log('[mapmatch] simulator  off (SIM_ENABLED=1 to turn it on)');
  }
}
