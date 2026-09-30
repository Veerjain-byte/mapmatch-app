// Runtime configuration, read once from the environment.
//
// Everything the server can be told lives here, parsed and range-checked in
// one place, so a typo in an env var fails at startup with a clear message
// instead of surfacing as odd behaviour later. .env.example documents each
// variable; keep the two in step.

import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Collects problems instead of exiting on the first, so one run reports them all. */
const problems = [];

function str(name, fallback = null) {
  const v = process.env[name];
  return v == null || v.trim() === '' ? fallback : v.trim();
}

function num(name, fallback, { min = -Infinity, max = Infinity, int = false } = {}) {
  const raw = str(name);
  if (raw == null) return fallback;
  const v = Number(raw);
  if (!Number.isFinite(v) || (int && !Number.isInteger(v)) || v < min || v > max) {
    problems.push(`${name}="${raw}" must be ${int ? 'an integer' : 'a number'} between ${min} and ${max}`);
    return fallback;
  }
  return v;
}

function bool(name, fallback) {
  const raw = str(name);
  if (raw == null) return fallback;
  if (/^(1|true|yes|on)$/i.test(raw)) return true;
  if (/^(0|false|no|off)$/i.test(raw)) return false;
  problems.push(`${name}="${raw}" must be 1/0 or true/false`);
  return fallback;
}

function list(name) {
  const raw = str(name);
  return raw ? raw.split(',').map((s) => s.trim()).filter(Boolean) : [];
}

function url(name, fallback) {
  const raw = str(name, fallback);
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && /^(localhost|127\.)/.test(u.hostname))) throw new Error('scheme');
    return u.toString().replace(/\/$/, '');
  } catch {
    problems.push(`${name} must be an https:// URL (http:// only for localhost)`);
    return fallback;
  }
}

function bbox(name) {
  const raw = str(name);
  if (!raw) return null;
  const b = raw.split(',').map(Number);
  if (b.length !== 4 || b.some((v) => !Number.isFinite(v)) || b[0] >= b[2] || b[1] >= b[3]) {
    problems.push(`${name} must be "minLon,minLat,maxLon,maxLat", e.g. 73.70,18.40,74.05,18.70`);
    return null;
  }
  return b;
}

const NODE_ENV = str('NODE_ENV', 'development');
const isProduction = NODE_ENV === 'production';

export const config = {
  root: ROOT,
  env: NODE_ENV,
  isProduction,

  // ---- network listener ----
  // Production listens on every interface (containers, PaaS); development
  // stays on loopback so a laptop on café Wi-Fi does not expose the API.
  host: str('HOST', isProduction ? '0.0.0.0' : '127.0.0.1'),
  port: num('PORT', 4173, { min: 1, max: 65535, int: true }),
  publicUrl: str('PUBLIC_URL'),
  // Honour X-Forwarded-For only behind a proxy you control (Render, Fly,
  // Nginx); otherwise any client could pick its own rate-limit bucket.
  trustProxy: bool('TRUST_PROXY', false),
  shutdownTimeoutMs: num('SHUTDOWN_TIMEOUT_MS', 10000, { min: 0, max: 120000 }),

  // ---- road data ----
  osmPbf: str('OSM_PBF') ? path.resolve(str('OSM_PBF')) : null,
  osmCache: path.resolve(str('OSM_CACHE', path.join(ROOT, 'network-cache.json'))),
  osmBbox: bbox('OSM_BBOX'),
  osmSimplifyM: num('OSM_SIMPLIFY_M', 2, { min: 0, max: 50 }),
  osmRebuild: bool('OSM_REBUILD', false),
  // Download + build the road network on first boot when there is none
  // (tools/bootstrap-data.sh), for hosts where you cannot run a command
  // before the app starts. The server answers /api/health with 503
  // "loading" meanwhile.
  bootstrapOnStart: bool('BOOTSTRAP_ON_START', false),

  // ---- simulator ----
  // On by default in development (the dashboard is empty without traffic);
  // off in production unless asked for, so real fleets are not mixed with
  // synthetic vehicles. A public demo sets SIM_ENABLED=1.
  simEnabled: bool('SIM_ENABLED', !isProduction) && !process.argv.includes('--no-sim'),

  // ---- auth ----
  // Keys devices send in the x-api-key header (Authorization: Bearer also works).
  ingestApiKeys: list('INGEST_API_KEYS'),
  // Bearer token for admin actions. ADMIN_API_KEY (mm_admin_<hex>) is the
  // older name for the same thing and still works.
  adminToken: str('ADMIN_TOKEN'),
  legacyAdminKey: str('ADMIN_API_KEY'),
  legacyDeviceKey: str('DEVICE_API_KEY'),
  legacyFleetKeys: str('FLEET_API_KEYS'),
  // When set, the dashboard and its read-only API need this password (login
  // page or HTTP Basic auth) or a key. When unset they are public.
  dashboardPassword: str('DASHBOARD_PASSWORD'),
  // Signs login cookies. Default: derived from ADMIN_TOKEN when set (stable
  // across restarts), else random per process (everyone signs in again after
  // a restart).
  sessionSecret: str('SESSION_SECRET'),
  sessionHours: num('SESSION_HOURS', 12, { min: 0.1, max: 24 * 30 }),

  // ---- browser access ----
  // Origins allowed to call the API from a browser on another site, e.g.
  // "https://ops.example.com,https://admin.example.com". Empty = same-origin
  // only. "*" = any origin (no cookies are ever sent cross-origin).
  corsOrigins: list('CORS_ORIGINS'),

  // ---- abuse limits ----
  rateLimitIpPerSec: num('RATE_LIMIT_IP_PER_SEC', 20, { min: 0.1, max: 100000 }),
  rateLimitIpBurst: num('RATE_LIMIT_IP_BURST', 60, { min: 1, max: 100000 }),
  // Per-key limits (requests/second); a key's bucket holds one second's worth.
  rateLimitIngestPerSec: num('RATE_LIMIT_INGEST_PER_SEC', 100, { min: 0.1, max: 100000 }),
  // Sign-in attempts per minute, per client IP (per username it is half this).
  loginAttemptsPerMin: num('LOGIN_ATTEMPTS_PER_MIN', 10, { min: 1, max: 1000 }),
  maxSseClients: num('MAX_SSE_CLIENTS', 100, { min: 1, max: 100000, int: true }),
  maxSsePerIp: num('MAX_SSE_PER_IP', 10, { min: 1, max: 100000, int: true }),
  maxDevices: num('MAX_DEVICES', 5000, { min: 1, max: 10000000, int: true }),
  // Tracks with no fix for this long are dropped (memory), minutes.
  trackTtlMin: num('TRACK_TTL_MIN', 60, { min: 1, max: 60 * 24 * 30 }),
  ingestBodyLimit: num('INGEST_BODY_LIMIT', 1024 * 1024, { min: 1024, max: 64 * 1024 * 1024, int: true }),
  ingestMaxFixes: num('INGEST_MAX_FIXES', 5000, { min: 1, max: 100000, int: true }),

  // ---- persistence (SQLite) ----
  dbPath: path.resolve(str('DB_PATH', path.join(ROOT, 'data', 'mapmatch.db'))),
  // Raw + matched fixes are kept this long (0 = do not store fixes at all).
  fixRetentionHours: num('FIX_RETENTION_HOURS', 24, { min: 0, max: 24 * 365 }),
  // Geofence events are kept this long (0 = forever).
  eventRetentionDays: num('GEOFENCE_EVENT_RETENTION_DAYS', 90, { min: 0, max: 3650 }),
  dbFlushMs: num('DB_FLUSH_MS', 1000, { min: 50, max: 60000, int: true }),
  pruneIntervalMin: num('PRUNE_INTERVAL_MIN', 10, { min: 1, max: 1440 }),
  geofenceFile: str('GEOFENCE_FILE') ? path.resolve(str('GEOFENCE_FILE')) : path.join(ROOT, 'geofences.json'),

  // ---- geofences ----
  geofenceBufferM: num('GEOFENCE_BUFFER_M', 30, { min: 0, max: 1000 }),
  geofenceConfirmFixes: num('GEOFENCE_CONFIRM_FIXES', 2, { min: 1, max: 20, int: true }),
  // Matched fixes below this confidence are ignored by geofencing (a wrong
  // snap should not fire an event).
  geofenceMinConfidence: num('GEOFENCE_MIN_CONFIDENCE', 0.4, { min: 0, max: 1 }),
  // Unmatched fixes are judged on their raw position only when their
  // reported accuracy is at least this good (metres).
  geofenceMaxRawAccuracyM: num('GEOFENCE_MAX_RAW_ACCURACY_M', 100, { min: 1, max: 100000 }),
  // Add a few demo zones around the first city when the simulator runs and
  // no zones exist yet.
  simDemoZones: bool('SIM_DEMO_ZONES', true),

  // ---- map services (sent to the browser by GET /api/config) ----
  // MAP_STYLE_*, ORS_API_KEY, OSRM_URL and NOMINATIM_URL configured the
  // navigation page, which has been removed. Still parsed so old configs boot
  // and /api/config keeps its shape; nothing in the UI uses them.
  mapStyleLight: url('MAP_STYLE_LIGHT', 'https://tiles.openfreemap.org/styles/liberty'),
  mapStyleDark: url('MAP_STYLE_DARK', 'https://tiles.openfreemap.org/styles/fiord'),
  // Dashboard raster basemap; "off" hides it (the road graph still draws).
  basemapTileUrl: str('BASEMAP_TILE_URL', 'https://tile.openstreetmap.org/{z}/{x}/{y}.png'),
  basemapAttribution: str('BASEMAP_ATTRIBUTION', '\u00a9 OpenStreetMap contributors'),
  orsApiKey: str('ORS_API_KEY'),
  osrmUrl: url('OSRM_URL', 'https://router.project-osrm.org/route/v1/driving'),
  nominatimUrl: url('NOMINATIM_URL', 'https://nominatim.openstreetmap.org/search'),
  // Other hosts a custom style loads tiles, glyphs or sprites from.
  mapExtraOrigins: list('MAP_EXTRA_ORIGINS'),
};

if (config.basemapTileUrl !== 'off' && !/^https:\/\/[^\s]*\{z\}[^\s]*\{x\}[^\s]*\{y\}/.test(config.basemapTileUrl)) {
  problems.push('BASEMAP_TILE_URL must be an https:// URL containing {z}, {x} and {y}, or "off"');
}
for (const o of config.mapExtraOrigins) {
  if (!/^https:\/\/[^/\s]+$/.test(o)) problems.push(`MAP_EXTRA_ORIGINS entry "${o}" must be an origin like https://api.maptiler.com`);
}

/** Origins the pages talk to, from the settings above (for the CSP). */
config.externalOrigins = () => {
  const origin = (u) => {
    try {
      return new URL(u.replace(/\{[a-z]\}/g, '0')).origin;
    } catch {
      return null;
    }
  };
  // Only the dashboard basemap loads anything from another origin now that the
  // navigation page (map styles, routing, geocoding) is gone.
  const connect = [];
  const img = [config.basemapTileUrl !== 'off' ? origin(config.basemapTileUrl) : null];
  return {
    connect: [...new Set([...connect, ...config.mapExtraOrigins].filter(Boolean))],
    img: [...new Set([...img, ...config.mapExtraOrigins].filter(Boolean))],
  };
};

const LOOPBACK = /^(127\.|localhost$|::1$)/;
config.loopbackOnly = LOOPBACK.test(config.host);

/**
 * How requests are authenticated:
 *   keys  at least one key or token is configured (always in production)
 *   open  development, no keys configured, listening on loopback only:
 *         every request is treated as admin (loud warning at startup)
 *   generated  development, no keys configured, but reachable from the
 *         network: an admin key is generated and printed, as before
 */
config.hasConfiguredKeys = Boolean(
  config.ingestApiKeys.length || config.adminToken || config.legacyAdminKey || config.legacyDeviceKey || config.legacyFleetKeys
);
config.authMode = config.hasConfiguredKeys || isProduction ? 'keys' : config.loopbackOnly ? 'open' : 'generated';

if (isProduction) {
  if (!config.adminToken && !config.legacyAdminKey) {
    problems.push('production needs ADMIN_TOKEN (the bearer token for admin actions)');
  }
  if (!config.ingestApiKeys.length && !config.legacyDeviceKey && !config.legacyFleetKeys) {
    problems.push('production needs INGEST_API_KEYS (comma-separated keys devices send as x-api-key)');
  }
}
const MIN_SECRET = 16;
for (const k of config.ingestApiKeys) {
  if (k.length < MIN_SECRET) problems.push(`every INGEST_API_KEYS entry must be at least ${MIN_SECRET} characters`);
  if (/[\s"']/.test(k)) problems.push('INGEST_API_KEYS entries must not contain spaces or quotes');
}
if (config.adminToken && config.adminToken.length < MIN_SECRET) {
  problems.push(`ADMIN_TOKEN must be at least ${MIN_SECRET} characters`);
}
if (config.dashboardPassword && config.dashboardPassword.length < 8) {
  problems.push('DASHBOARD_PASSWORD must be at least 8 characters');
}
if (config.sessionSecret && config.sessionSecret.length < MIN_SECRET) {
  problems.push(`SESSION_SECRET must be at least ${MIN_SECRET} characters`);
}
for (const o of config.corsOrigins) {
  if (o !== '*' && !/^https?:\/\/[^/\s]+$/.test(o)) {
    problems.push(`CORS_ORIGINS entry "${o}" must be an origin like https://app.example.com (no path), or *`);
  }
}

/** Throws with every configuration problem found, or returns config. */
export function checkConfig() {
  if (problems.length) {
    const err = new Error(`invalid configuration:\n  - ${problems.join('\n  - ')}`);
    err.code = 'ECONFIG';
    throw err;
  }
  return config;
}

export const _internal = { str, num, bool, list, bbox, problems };
