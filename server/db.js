// SQLite persistence: what must survive a restart.
//
//   geofences         zone definitions (the geofence module keeps a copy in memory)
//   geofence_events   enter / exit / dwell history
//   devices           id, fleet, first and last seen, fix count, last position
//   fixes             recent raw + matched fixes, pruned after FIX_RETENTION_HOURS
//
// The matcher's state (HMM columns, trails) stays in memory by design: it is
// rebuilt from the next few fixes after a restart, and writing it per fix
// would cost more than it saves.
//
// better-sqlite3 is synchronous, which suits SQLite: a prepared statement on
// a local file takes microseconds, and writes are batched into one
// transaction per flush so ingest never waits on the disk. WAL mode lets the
// API read while a flush writes.
//
// For long-term history across many machines, the optional MySQL store
// (server/mysql.js, DATABASE_URL) still works alongside this.

import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

const SCHEMA_VERSION = 1;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS geofences (
  id             TEXT PRIMARY KEY,
  name           TEXT NOT NULL,
  type           TEXT NOT NULL CHECK (type IN ('polygon', 'circle')),
  geometry       TEXT NOT NULL,              -- JSON, see geofence.js
  color          TEXT,
  active         INTEGER NOT NULL DEFAULT 1,
  rules          TEXT NOT NULL DEFAULT '{}', -- JSON: alertOn, dwellSeconds, filters
  webhook_url    TEXT,
  webhook_secret TEXT,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS geofence_events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  zone_id    TEXT NOT NULL,
  zone_name  TEXT NOT NULL,
  device_id  TEXT NOT NULL,
  fleet_id   TEXT,
  event      TEXT NOT NULL CHECK (event IN ('enter', 'exit', 'dwell')),
  ts         INTEGER NOT NULL,               -- fix time, ms since epoch
  lat        REAL,
  lon        REAL,
  dwell_sec  REAL,
  created_at INTEGER NOT NULL                -- server time, ms
);
CREATE INDEX IF NOT EXISTS geofence_events_device ON geofence_events (device_id, ts);
CREATE INDEX IF NOT EXISTS geofence_events_zone   ON geofence_events (zone_id, ts);
CREATE INDEX IF NOT EXISTS geofence_events_ts     ON geofence_events (ts);

CREATE TABLE IF NOT EXISTS devices (
  id         TEXT PRIMARY KEY,
  fleet      TEXT,
  first_seen INTEGER NOT NULL,               -- server time, ms
  last_seen  INTEGER NOT NULL,
  fix_count  INTEGER NOT NULL DEFAULT 0,
  last_lat   REAL,
  last_lon   REAL
);
CREATE INDEX IF NOT EXISTS devices_last_seen ON devices (last_seen);

CREATE TABLE IF NOT EXISTS fixes (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  device_id   TEXT NOT NULL,
  ts          INTEGER NOT NULL,              -- fix time, ms
  received_at INTEGER NOT NULL,              -- server time, ms (pruning uses this)
  raw_lat     REAL NOT NULL,
  raw_lon     REAL NOT NULL,
  matched_lat REAL,
  matched_lon REAL,
  edge_id     INTEGER,
  road        TEXT,
  confidence  REAL,
  snap_dist   REAL,
  speed       REAL,
  heading     REAL,
  accuracy    REAL
);
CREATE INDEX IF NOT EXISTS fixes_device_ts ON fixes (device_id, ts);
CREATE INDEX IF NOT EXISTS fixes_received  ON fixes (received_at);
`;

const parseJson = (s, fallback) => {
  try {
    return s ? JSON.parse(s) : fallback;
  } catch {
    return fallback;
  }
};

export class Store {
  /**
   * @param {string} file database path (':memory:' for tests)
   * @param {object} [opts]
   * @param {number} [opts.fixRetentionHours] 0 = do not store fixes
   * @param {number} [opts.eventRetentionDays] 0 = keep geofence events forever
   */
  constructor(file, { fixRetentionHours = 24, eventRetentionDays = 90, log = console } = {}) {
    if (file !== ':memory:') fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
    this.file = file;
    this.log = log;
    this.fixRetentionHours = fixRetentionHours;
    this.eventRetentionDays = eventRetentionDays;
    this.db = new Database(file);
    // WAL: readers do not block the writer and vice versa. NORMAL sync is
    // durable across application crashes; an OS crash can lose the last
    // flush, which is acceptable for this data.
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('synchronous = NORMAL');
    this.db.pragma('busy_timeout = 5000');
    this.db.pragma('foreign_keys = ON');
    this.migrate();
    this.prepare();
    this.fixBuffer = [];
    this.deviceBuffer = new Map();
    this.stats = { fixesWritten: 0, eventsWritten: 0, flushes: 0, pruned: 0, lastError: null };
  }

  migrate() {
    this.db.exec(SCHEMA);
    const row = this.db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get();
    if (!row) this.db.prepare("INSERT INTO meta (key, value) VALUES ('schema_version', ?)").run(String(SCHEMA_VERSION));
    // Future migrations: compare Number(row.value) and upgrade step by step.
  }

  prepare() {
    const d = this.db;
    this.q = {
      zoneAll: d.prepare('SELECT * FROM geofences ORDER BY created_at'),
      zoneUpsert: d.prepare(`
        INSERT INTO geofences (id, name, type, geometry, color, active, rules, webhook_url, webhook_secret, created_at, updated_at)
        VALUES (@id, @name, @type, @geometry, @color, @active, @rules, @webhookUrl, @webhookSecret, @createdAt, @updatedAt)
        ON CONFLICT (id) DO UPDATE SET
          name = excluded.name, type = excluded.type, geometry = excluded.geometry, color = excluded.color,
          active = excluded.active, rules = excluded.rules, webhook_url = excluded.webhook_url,
          webhook_secret = excluded.webhook_secret, updated_at = excluded.updated_at`),
      zoneDelete: d.prepare('DELETE FROM geofences WHERE id = ?'),
      zoneCount: d.prepare('SELECT COUNT(*) AS n FROM geofences'),
      eventInsert: d.prepare(`
        INSERT INTO geofence_events (zone_id, zone_name, device_id, fleet_id, event, ts, lat, lon, dwell_sec, created_at)
        VALUES (@zoneId, @zoneName, @deviceId, @fleetId, @event, @ts, @lat, @lon, @dwellSec, @createdAt)`),
      deviceUpsert: d.prepare(`
        INSERT INTO devices (id, fleet, first_seen, last_seen, fix_count, last_lat, last_lon)
        VALUES (@id, @fleet, @seen, @seen, @count, @lat, @lon)
        ON CONFLICT (id) DO UPDATE SET
          fleet = COALESCE(excluded.fleet, devices.fleet),
          last_seen = MAX(devices.last_seen, excluded.last_seen),
          fix_count = devices.fix_count + excluded.fix_count,
          last_lat = COALESCE(excluded.last_lat, devices.last_lat),
          last_lon = COALESCE(excluded.last_lon, devices.last_lon)`),
      deviceGet: d.prepare('SELECT * FROM devices WHERE id = ?'),
      fixInsert: d.prepare(`
        INSERT INTO fixes (device_id, ts, received_at, raw_lat, raw_lon, matched_lat, matched_lon, edge_id, road,
                           confidence, snap_dist, speed, heading, accuracy)
        VALUES (@deviceId, @ts, @receivedAt, @rawLat, @rawLon, @matchedLat, @matchedLon, @edgeId, @road,
                @confidence, @snapDist, @speed, @heading, @accuracy)`),
      history: d.prepare(`
        SELECT ts, raw_lat, raw_lon, matched_lat, matched_lon, edge_id, confidence, snap_dist
        FROM fixes WHERE device_id = ? AND matched_lat IS NOT NULL
        ORDER BY ts DESC LIMIT ?`),
      pruneFixes: d.prepare('DELETE FROM fixes WHERE received_at < ?'),
      pruneEvents: d.prepare('DELETE FROM geofence_events WHERE created_at < ?'),
    };
    this.writeBatch = d.transaction((fixes, devices) => {
      for (const f of fixes) this.q.fixInsert.run(f);
      for (const dev of devices) this.q.deviceUpsert.run(dev);
    });
  }

  // ---- geofences --------------------------------------------------------------

  loadZones() {
    return this.q.zoneAll.all().map((r) => ({
      id: r.id,
      name: r.name,
      type: r.type,
      geometry: parseJson(r.geometry, null),
      color: r.color,
      active: r.active === 1,
      rules: parseJson(r.rules, {}),
      webhookUrl: r.webhook_url,
      webhookSecret: r.webhook_secret,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  }

  saveZone(z) {
    this.q.zoneUpsert.run({
      id: z.id,
      name: z.name,
      type: z.type,
      geometry: JSON.stringify(z.geometry),
      color: z.color ?? null,
      active: z.active === false ? 0 : 1,
      rules: JSON.stringify(z.rules || {}),
      webhookUrl: z.webhookUrl ?? null,
      webhookSecret: z.webhookSecret ?? null,
      createdAt: z.createdAt,
      updatedAt: z.updatedAt || z.createdAt,
    });
  }

  deleteZone(id) {
    return this.q.zoneDelete.run(id).changes > 0;
  }

  zoneCount() {
    return this.q.zoneCount.get().n;
  }

  // ---- geofence events -------------------------------------------------------------

  /** Written immediately: events are rare and must not be lost in a buffer. */
  insertEvent(e) {
    this.q.eventInsert.run({
      zoneId: e.zoneId,
      zoneName: e.zoneName,
      deviceId: e.deviceId,
      fleetId: e.fleetId ?? null,
      event: e.event,
      ts: e.ts,
      lat: e.lat ?? null,
      lon: e.lon ?? null,
      dwellSec: e.dwellSec ?? null,
      createdAt: Date.now(),
    });
    this.stats.eventsWritten++;
  }

  /**
   * Stored events, newest first.
   * @param {{ deviceId?: string, zoneId?: string, fleetId?: string, since?: number, until?: number, limit?: number }} f
   */
  events({ deviceId, zoneId, fleetId, since, until, limit = 100 } = {}) {
    const where = [];
    const args = [];
    if (deviceId) {
      where.push('device_id = ?');
      args.push(deviceId);
    }
    if (zoneId) {
      where.push('zone_id = ?');
      args.push(zoneId);
    }
    if (fleetId) {
      where.push('fleet_id = ?');
      args.push(fleetId);
    }
    if (Number.isFinite(since)) {
      where.push('ts >= ?');
      args.push(since);
    }
    if (Number.isFinite(until)) {
      where.push('ts <= ?');
      args.push(until);
    }
    args.push(Math.max(1, Math.min(1000, limit | 0 || 100)));
    // Only fixed SQL fragments are concatenated; every value is a parameter.
    const sql = `SELECT * FROM geofence_events ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY ts DESC, id DESC LIMIT ?`;
    return this.db
      .prepare(sql)
      .all(...args)
      .map((r) => ({
        id: r.id,
        zoneId: r.zone_id,
        zoneName: r.zone_name,
        deviceId: r.device_id,
        fleetId: r.fleet_id,
        event: r.event,
        ts: r.ts,
        lat: r.lat,
        lon: r.lon,
        dwellSec: r.dwell_sec,
      }));
  }

  // ---- devices and fixes --------------------------------------------------------------

  /** Buffer one ingested fix (and its device); flush() writes them. */
  recordFix(fix, result, fleet) {
    const now = Date.now();
    const m = result && result.matched;
    let dev = this.deviceBuffer.get(fix.deviceId);
    if (!dev) this.deviceBuffer.set(fix.deviceId, (dev = { id: fix.deviceId, fleet: null, seen: now, count: 0, lat: null, lon: null }));
    dev.fleet = fleet || dev.fleet;
    dev.seen = now;
    dev.count++;
    dev.lat = m ? m.lat : fix.lat;
    dev.lon = m ? m.lon : fix.lon;
    if (this.fixRetentionHours > 0) {
      this.fixBuffer.push({
        deviceId: fix.deviceId,
        ts: fix.ts,
        receivedAt: now,
        rawLat: fix.lat,
        rawLon: fix.lon,
        matchedLat: m ? m.lat : null,
        matchedLon: m ? m.lon : null,
        edgeId: m ? m.edgeId : null,
        road: m ? m.road : null,
        confidence: result ? result.confidence : null,
        snapDist: m ? m.snapM : null,
        speed: fix.speed ?? null,
        heading: fix.heading ?? null,
        accuracy: fix.accuracy ?? null,
      });
    }
    // A runaway buffer (disk gone) must not eat the heap.
    if (this.fixBuffer.length > 50000) this.fixBuffer.splice(0, this.fixBuffer.length - 50000);
  }

  get pending() {
    return this.fixBuffer.length;
  }

  flush() {
    if (!this.fixBuffer.length && !this.deviceBuffer.size) return;
    const fixes = this.fixBuffer;
    const devices = [...this.deviceBuffer.values()];
    this.fixBuffer = [];
    this.deviceBuffer = new Map();
    try {
      this.writeBatch(fixes, devices);
      this.stats.fixesWritten += fixes.length;
      this.stats.flushes++;
      this.stats.lastError = null;
    } catch (err) {
      this.stats.lastError = err.message;
      this.log.error?.(`[db] flush failed: ${err.message}`);
    }
  }

  device(id) {
    const r = this.q.deviceGet.get(id);
    return r
      ? { id: r.id, fleet: r.fleet, firstSeen: r.first_seen, lastSeen: r.last_seen, fixCount: r.fix_count, lastLat: r.last_lat, lastLon: r.last_lon }
      : null;
  }

  /** Known devices (persisted), most recently seen first. */
  devices({ fleet, limit = 500 } = {}) {
    const rows = fleet
      ? this.db.prepare('SELECT * FROM devices WHERE fleet = ? ORDER BY last_seen DESC LIMIT ?').all(fleet, limit)
      : this.db.prepare('SELECT * FROM devices ORDER BY last_seen DESC LIMIT ?').all(limit);
    return rows.map((r) => ({
      id: r.id,
      fleet: r.fleet,
      firstSeen: r.first_seen,
      lastSeen: r.last_seen,
      fixCount: r.fix_count,
      lastLat: r.last_lat,
      lastLon: r.last_lon,
    }));
  }

  /** Last `limit` matched fixes as GeoJSON (the same shape as the MySQL store's). */
  deviceHistory(deviceId, limit) {
    if (!this.q.deviceGet.get(deviceId)) return null;
    const rows = this.q.history.all(deviceId, limit).reverse();
    return {
      type: 'FeatureCollection',
      deviceId,
      count: rows.length,
      retentionHours: this.fixRetentionHours,
      features: rows.map((r) => ({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [r.matched_lon, r.matched_lat] },
        properties: {
          ts: new Date(r.ts).toISOString(),
          confidence: r.confidence,
          edgeId: r.edge_id,
          snapDistM: r.snap_dist,
          raw: [r.raw_lon, r.raw_lat],
        },
      })),
    };
  }

  /**
   * Every stored fix (raw and matched, unmatched ones included) for CSV export,
   * oldest first per device. Streams row by row so a big export stays flat in memory.
   * @param {{deviceId?: string|null, since?: number|null, until?: number|null, matchedOnly?: boolean}} [opts]
   */
  *exportFixes({ deviceId = null, since = null, until = null, matchedOnly = false } = {}) {
    this.flush();
    const where = [];
    const args = [];
    if (deviceId) {
      where.push('f.device_id = ?');
      args.push(deviceId);
    }
    if (since != null) {
      where.push('f.ts >= ?');
      args.push(since);
    }
    if (until != null) {
      where.push('f.ts <= ?');
      args.push(until);
    }
    if (matchedOnly) where.push('f.matched_lat IS NOT NULL');
    const sql = `SELECT f.device_id, d.fleet, f.ts, f.raw_lat, f.raw_lon, f.matched_lat, f.matched_lon,
                        f.edge_id, f.road, f.confidence, f.snap_dist, f.speed, f.heading, f.accuracy
                 FROM fixes f LEFT JOIN devices d ON d.id = f.device_id
                 ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
                 ORDER BY f.device_id, f.ts, f.id`;
    yield* this.db.prepare(sql).iterate(...args);
  }

  // ---- retention ---------------------------------------------------------------------------

  prune(now = Date.now()) {
    let n = 0;
    if (this.fixRetentionHours > 0) n += this.q.pruneFixes.run(now - this.fixRetentionHours * 3600e3).changes;
    if (this.eventRetentionDays > 0) n += this.q.pruneEvents.run(now - this.eventRetentionDays * 86400e3).changes;
    this.stats.pruned += n;
    return n;
  }

  close() {
    this.flush();
    try {
      this.db.pragma('wal_checkpoint(TRUNCATE)');
    } catch {
      /* best effort */
    }
    this.db.close();
  }
}
