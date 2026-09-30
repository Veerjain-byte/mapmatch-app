// MySQL persistence: the permanent record of every fix, the matcher's result
// for it, and per-device totals. The in-memory matcher state stays the source
// for live streaming; this is written alongside it.
//
//   DATABASE_URL=mysql://user:pass@localhost:3306/mapmatch
//
// Needs MySQL 8.0+ (SRID-typed spatial columns). The database itself is
// created if it does not exist. All times are stored as UTC.
//
// Writes are buffered and flushed in batches (every 250 ms or 500 fixes), so a
// slow or briefly unavailable database never blocks ingest or the live stream.

import mysql from 'mysql2/promise';

export const enabled = Boolean(process.env.DATABASE_URL);

function connectionConfig(withDatabase = true) {
  const u = new URL(process.env.DATABASE_URL);
  if (u.protocol !== 'mysql:') {
    throw new Error(`DATABASE_URL must start with mysql:// (got ${u.protocol}//)`);
  }
  return {
    host: u.hostname || 'localhost',
    port: Number(u.port || 3306),
    user: decodeURIComponent(u.username || 'root'),
    password: decodeURIComponent(u.password || ''),
    database: withDatabase ? databaseName() : undefined,
    timezone: 'Z', // JS Dates <-> DATETIME as UTC
    dateStrings: false,
    supportBigNumbers: true,
    connectionLimit: 10,
    waitForConnections: true,
  };
}

function databaseName() {
  const name = decodeURIComponent(new URL(process.env.DATABASE_URL).pathname.replace(/^\//, ''));
  if (!/^[A-Za-z0-9_$]+$/.test(name)) {
    throw new Error('DATABASE_URL must name a database, e.g. mysql://root:pass@localhost:3306/mapmatch');
  }
  return name;
}

let _pool = null;
function pool() {
  if (!enabled) throw new Error('DATABASE_URL is not set');
  if (!_pool) {
    _pool = mysql.createPool(connectionConfig(true));
    // Every connection works in UTC so NOW() and DATETIME agree with JS.
    _pool.pool.on('connection', (conn) => conn.query("SET time_zone = '+00:00'"));
  }
  return _pool;
}

/** Run one parameterised statement. Returns { rows, rowCount }. */
export async function query(text, params = []) {
  const [result] = await pool().query(text, params);
  return Array.isArray(result)
    ? { rows: result, rowCount: result.length }
    : { rows: [], rowCount: result.affectedRows };
}

/** Run `fn(conn)` inside a transaction. */
export async function transaction(fn) {
  const conn = await pool().getConnection();
  try {
    await conn.beginTransaction();
    const out = await fn(conn);
    await conn.commit();
    return out;
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
}

// Spatial columns use SRID 4326 (WGS 84). MySQL's native axis order for 4326
// is lat-long, so geometry is always built from WKT with an explicit long-lat
// order to keep GeoJSON-style [lon, lat] semantics.
const POINT_SQL = "ST_GeomFromText(?, 4326, 'axis-order=long-lat')";
const pointWkt = (lon, lat) => `POINT(${lon} ${lat})`;

const MIGRATION = [
  `CREATE TABLE IF NOT EXISTS devices (
     device_id  VARCHAR(64) NOT NULL PRIMARY KEY,
     fleet_id   VARCHAR(128) NULL,
     first_seen DATETIME(3) NULL,
     last_seen  DATETIME(3) NULL,
     fix_count  INT NOT NULL DEFAULT 0
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  // geom is NOT NULL because MySQL spatial indexes require it: it holds the
  // matched point, or the raw point for an off-network fix (matched_lat NULL).
  `CREATE TABLE IF NOT EXISTS fixes (
     id          BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
     device_id   VARCHAR(64) NOT NULL,
     ts          DATETIME(3) NOT NULL,
     raw_lat     DOUBLE NOT NULL,
     raw_lon     DOUBLE NOT NULL,
     matched_lat DOUBLE NULL,
     matched_lon DOUBLE NULL,
     edge_id     INT NULL,
     confidence  DOUBLE NULL,
     snap_dist   DOUBLE NULL,
     geom        POINT NOT NULL SRID 4326,
     KEY fixes_device_ts_idx (device_id, ts),
     KEY fixes_ts_idx (ts),
     SPATIAL KEY fixes_geom_idx (geom)
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS trips (
     id         BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
     device_id  VARCHAR(64) NOT NULL,
     started_at DATETIME(3) NOT NULL,
     ended_at   DATETIME(3) NOT NULL,
     fix_count  INT NOT NULL,
     distance_m DOUBLE NOT NULL DEFAULT 0,
     geom       LINESTRING NULL SRID 4326,
     UNIQUE KEY trips_device_start_idx (device_id, started_at)
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
];

/** Create the database, tables and indexes if they do not exist. */
export async function migrate() {
  const name = databaseName();
  const admin = await mysql.createConnection(connectionConfig(false));
  try {
    const [[{ v }]] = await admin.query('SELECT VERSION() AS v');
    const major = parseInt(v, 10);
    if (!/mariadb/i.test(v) && major < 8) {
      throw new Error(`MySQL ${v} is too old; 8.0 or newer is needed for SRID spatial columns`);
    }
    await admin.query(
      `CREATE DATABASE IF NOT EXISTS \`${name}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`
    );
  } finally {
    await admin.end();
  }
  // Serialise concurrent boots (server + seed script) on a named lock.
  const conn = await pool().getConnection();
  try {
    await conn.query("SELECT GET_LOCK('mapmatch_migrate', 30)");
    for (const stmt of MIGRATION) await conn.query(stmt);
  } finally {
    await conn.query("SELECT RELEASE_LOCK('mapmatch_migrate')").catch(() => {});
    conn.release();
  }
}

// ---- buffered writer --------------------------------------------------------

const FLUSH_MS = 250;
const FLUSH_ROWS = 500;
const INSERT_CHUNK = 1000; // rows per INSERT statement
const MAX_BUFFER = 50000; // cap memory if the DB is down for a long time

// DATETIME(3) keeps milliseconds; round once so inserts and the later
// revision UPDATEs compare the exact same value.
const toDate = (ms) => new Date(Math.round(ms));

export class FixWriter {
  constructor() {
    this.fixes = [];
    this.revisions = [];
    this.timer = null;
    this.flushing = null;
    this.stats = { written: 0, revised: 0, dropped: 0, failures: 0, lastError: null };
    this.lastErrorLog = 0;
  }

  /**
   * Record one matched (or off-network) fix plus any earlier fixes the matcher
   * just revised. `track` is the matcher's track for the device.
   */
  record(fix, result, track, fleet) {
    const m = result.matched;
    this.fixes.push({
      device: fix.deviceId,
      fleet: fleet || null,
      ts: Math.round(fix.ts),
      rawLat: fix.lat,
      rawLon: fix.lon,
      lat: m ? m.lat : null,
      lon: m ? m.lon : null,
      edge: m ? m.edgeId : null,
      conf: m ? result.confidence : null,
      snap: m ? m.snapM : null,
    });
    // Self-revision rewrote earlier matches; keep the stored record in step.
    if (result.revisions && result.revisions.length) {
      for (const seq of result.revisions) {
        const p = track.trail.find((x) => x.seq === seq);
        if (!p) continue;
        this.revisions.push({
          device: fix.deviceId,
          ts: Math.round(p.ts),
          lat: p.lat,
          lon: p.lon,
          edge: p.edgeId,
          snap: p.snapM,
        });
      }
    }
    if (this.fixes.length > MAX_BUFFER) {
      const over = this.fixes.length - MAX_BUFFER;
      this.fixes.splice(0, over);
      this.stats.dropped += over;
    }
    if (this.fixes.length >= FLUSH_ROWS) this.flush();
    else if (!this.timer) this.timer = setTimeout(() => this.flush(), FLUSH_MS);
  }

  get pending() {
    return this.fixes.length + this.revisions.length;
  }

  /**
   * Write everything buffered, including batches another caller already has
   * in flight. Resolves once the buffer is empty, or after a failed write
   * (the rows stay buffered and are retried in 2 s).
   */
  async flush() {
    clearTimeout(this.timer);
    this.timer = null;
    while (this.flushing || this.pending) {
      if (this.flushing) {
        await this.flushing;
        continue;
      }
      const fixes = this.fixes;
      const revisions = this.revisions;
      this.fixes = [];
      this.revisions = [];
      let ok = true;
      this.flushing = this.write(fixes, revisions)
        .then(() => {
          this.stats.written += fixes.length;
          this.stats.revised += revisions.length;
        })
        .catch((err) => {
          ok = false;
          // Put the batch back in front of anything that arrived meanwhile.
          this.fixes = fixes.concat(this.fixes);
          this.revisions = revisions.concat(this.revisions);
          this.stats.failures++;
          this.stats.lastError = err.message;
          if (Date.now() - this.lastErrorLog > 10000) {
            this.lastErrorLog = Date.now();
            console.error(`[db] write failed, ${this.pending} rows buffered: ${err.message}`);
          }
          if (!this.timer) this.timer = setTimeout(() => this.flush(), 2000);
        })
        .finally(() => {
          this.flushing = null;
        });
      await this.flushing;
      if (!ok) return;
    }
  }

  async write(fixes, allRevisions) {
    // A fix can be revised more than once per batch; only the latest counts.
    const latest = new Map();
    for (const r of allRevisions) latest.set(`${r.device}\u0000${r.ts}`, r);
    const revisions = [...latest.values()];

    // Per-device totals for the upsert.
    const dev = new Map();
    for (const f of fixes) {
      const d = dev.get(f.device);
      if (!d) dev.set(f.device, { fleet: f.fleet, first: f.ts, last: f.ts, n: 1 });
      else {
        d.n++;
        if (f.ts < d.first) d.first = f.ts;
        if (f.ts > d.last) d.last = f.ts;
        if (f.fleet) d.fleet = f.fleet;
      }
    }

    await transaction(async (conn) => {
      for (let i = 0; i < fixes.length; i += INSERT_CHUNK) {
        const chunk = fixes.slice(i, i + INSERT_CHUNK);
        const params = [];
        for (const f of chunk) {
          params.push(
            f.device, toDate(f.ts), f.rawLat, f.rawLon, f.lat, f.lon, f.edge, f.conf, f.snap,
            f.lat == null ? pointWkt(f.rawLon, f.rawLat) : pointWkt(f.lon, f.lat)
          );
        }
        await conn.query(
          `INSERT INTO fixes (device_id, ts, raw_lat, raw_lon, matched_lat, matched_lon,
                              edge_id, confidence, snap_dist, geom)
           VALUES ${chunk.map(() => `(?,?,?,?,?,?,?,?,?,${POINT_SQL})`).join(',')}`,
          params
        );
      }
      if (dev.size) {
        const rows = [...dev.entries()];
        await conn.query(
          `INSERT INTO devices (device_id, fleet_id, first_seen, last_seen, fix_count)
           VALUES ${rows.map(() => '(?,?,?,?,?)').join(',')}
           ON DUPLICATE KEY UPDATE
             fleet_id   = COALESCE(VALUES(fleet_id), fleet_id),
             first_seen = LEAST(first_seen, VALUES(first_seen)),
             last_seen  = GREATEST(last_seen, VALUES(last_seen)),
             fix_count  = fix_count + VALUES(fix_count)`,
          rows.flatMap(([id, d]) => [id, d.fleet, toDate(d.first), toDate(d.last), d.n])
        );
      }
      // A fix is identified by device + timestamp; seq numbers restart with the server.
      for (const r of revisions) {
        await conn.query(
          `UPDATE fixes SET matched_lat = ?, matched_lon = ?, edge_id = ?, snap_dist = ?,
                            geom = ${POINT_SQL}
           WHERE device_id = ? AND ts = ?`,
          [r.lat, r.lon, r.edge, r.snap, pointWkt(r.lon, r.lat), r.device, toDate(r.ts)]
        );
      }
    });
  }
}

// ---- read side ----------------------------------------------------------------

/** Last `limit` matched fixes for a device, oldest first, as a GeoJSON FeatureCollection. */
export async function deviceHistory(deviceId, limit) {
  const known = await query('SELECT 1 FROM devices WHERE device_id = ?', [deviceId]);
  if (!known.rowCount) return null;
  const { rows } = await query(
    `SELECT ts, raw_lat, raw_lon, matched_lat, matched_lon, edge_id, confidence, snap_dist
     FROM fixes
     WHERE device_id = ? AND matched_lat IS NOT NULL
     ORDER BY ts DESC
     LIMIT ?`,
    [deviceId, limit]
  );
  rows.reverse();
  return {
    type: 'FeatureCollection',
    deviceId,
    count: rows.length,
    features: rows.map((r) => ({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [r.matched_lon, r.matched_lat] },
      properties: {
        ts: r.ts.toISOString(),
        confidence: r.confidence,
        edgeId: r.edge_id,
        snapDistM: r.snap_dist,
        raw: [r.raw_lon, r.raw_lat],
      },
    })),
  };
}

// Trip detection and storage live in trips.js.

/** Offset of `timeZone` from UTC at `date`, in ms. */
function tzOffsetMs(timeZone, date) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(date);
  const p = Object.fromEntries(parts.map((x) => [x.type, Number(x.value)]));
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(date.getTime() / 1000) * 1000;
}

/** Midnight today in `timeZone`, as a Date (DST-safe). */
export function startOfToday(timeZone, now = new Date()) {
  const local = new Date(now.getTime() + tzOffsetMs(timeZone, now));
  const midnightAsUtc = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate());
  const guess = midnightAsUtc - tzOffsetMs(timeZone, new Date(midnightAsUtc));
  return new Date(midnightAsUtc - tzOffsetMs(timeZone, new Date(guess)));
}

/** Fixes today (in `timeZone`), devices ever seen, and today's mean confidence. */
export async function summaryStats(timeZone) {
  const since = startOfToday(timeZone);
  const { rows } = await query(
    `SELECT (SELECT COUNT(*) FROM fixes WHERE ts >= ?) AS fixes_today,
            (SELECT AVG(confidence) FROM fixes WHERE ts >= ? AND confidence IS NOT NULL)
              AS avg_confidence_today,
            (SELECT COUNT(*) FROM devices) AS devices_seen`,
    [since, since]
  );
  const r = rows[0];
  return {
    timeZone,
    since: since.toISOString(),
    fixesToday: Number(r.fixes_today),
    devicesSeen: Number(r.devices_seen),
    avgConfidenceToday:
      r.avg_confidence_today == null ? null : Math.round(Number(r.avg_confidence_today) * 1000) / 1000,
  };
}

export async function close() {
  if (_pool) await _pool.end();
  _pool = null;
}
