// Trips: a device's fixes split wherever it went quiet for more than 5 minutes.
//
//   detectTrips(deviceId, fixes)   pure splitting + distance, no I/O
//   saveTripToDB(trip)             upsert one trip, path stored as a LINESTRING
//   refreshTrips(deviceId)         re-detect the device's recent trips from the
//                                  fixes table and store them (incremental)
//   TripTracker                    notices, as fixes arrive, when a device's
//                                  previous fix is more than 5 minutes old (or
//                                  it has gone silent) and closes its last trip
//
// The fixes table is the source of truth; stored trips are derived from it and
// keyed by (device_id, started_at), so re-running detection updates a trip in
// place and keeps its id stable. Storage is MySQL 8 spatial (the project's
// database); the path is WGS 84 (SRID 4326) in long-lat order.

import * as mysql from './mysql.js';
import { haversine } from './geo.js';

export const TRIP_GAP_MS = 5 * 60 * 1000;

const toMs = (ts) => (ts instanceof Date ? ts.getTime() : Number(ts));

/**
 * Split an ordered array of fixes into trips wherever consecutive fixes are
 * more than `gapMs` apart.
 *
 * @param {string} deviceId
 * @param {Array<{ts: number|Date, lat?: number|null, lon?: number|null}>} fixes
 *   ordered by ts; lat/lon are the matched position (null when unmatched)
 * @returns {Array<{deviceId, startedAt: Date, endedAt: Date, fixes: object[], distanceM: number}>}
 *   distanceM is the sum of haversine distances between consecutive matched positions
 */
export function detectTrips(deviceId, fixes, { gapMs = TRIP_GAP_MS } = {}) {
  const trips = [];
  let cur = null;
  let lastT = -Infinity;
  let prevMatched = null;
  for (const f of fixes) {
    const t = toMs(f.ts);
    if (!cur || t - lastT > gapMs) {
      cur = { deviceId, startedAt: new Date(t), endedAt: new Date(t), fixes: [], distanceM: 0 };
      trips.push(cur);
      prevMatched = null;
    }
    cur.fixes.push(f);
    cur.endedAt = new Date(t);
    lastT = t;
    if (f.lat != null && f.lon != null) {
      if (prevMatched) cur.distanceM += haversine(prevMatched.lat, prevMatched.lon, f.lat, f.lon);
      prevMatched = f;
    }
  }
  return trips;
}

/** WKT for a trip's matched path, or null with fewer than two matched points. */
function pathWkt(trip) {
  const pts = trip.fixes.filter((f) => f.lat != null && f.lon != null);
  if (pts.length < 2) return null;
  return `LINESTRING(${pts.map((f) => `${f.lon} ${f.lat}`).join(',')})`;
}

/**
 * Insert or update one trip (keyed by device + start) with its matched path as
 * a LineString. Returns the trip's id.
 */
export async function saveTripToDB(trip, conn = null) {
  const wkt = pathWkt(trip);
  const run = conn ? (sql, p) => conn.query(sql, p).then(([r]) => r) : (sql, p) => mysql.query(sql, p).then((r) => r);
  await run(
    `INSERT INTO trips (device_id, started_at, ended_at, fix_count, distance_m, geom)
     VALUES (?, ?, ?, ?, ?, ${wkt ? "ST_GeomFromText(?, 4326, 'axis-order=long-lat')" : 'NULL'})
     ON DUPLICATE KEY UPDATE ended_at = VALUES(ended_at), fix_count = VALUES(fix_count),
       distance_m = VALUES(distance_m), geom = VALUES(geom)`,
    [trip.deviceId, trip.startedAt, trip.endedAt, trip.fixes.length, trip.distanceM, ...(wkt ? [wkt] : [])]
  );
  const rows = await run('SELECT id FROM trips WHERE device_id = ? AND started_at = ?', [trip.deviceId, trip.startedAt]);
  const list = Array.isArray(rows) ? rows : rows.rows;
  return list.length ? Number(list[0].id) : null;
}

/**
 * Re-detect a device's trips from the start of its latest stored trip onward
 * (older trips are final and untouched), store them, and drop stored trips in
 * that window that no longer exist. Cheap however long the history is.
 */
export async function refreshTrips(deviceId, { gapMs = TRIP_GAP_MS } = {}) {
  return mysql.transaction(async (conn) => {
    const lock = `mapmatch_trips_${deviceId}`.slice(0, 64);
    await conn.query('SELECT GET_LOCK(?, 10)', [lock]);
    try {
      const [[last]] = await conn.query(
        'SELECT MAX(started_at) AS since FROM trips WHERE device_id = ?',
        [deviceId]
      );
      const since = last && last.since ? last.since : new Date(0);
      const [rows] = await conn.query(
        `SELECT ts, matched_lat AS lat, matched_lon AS lon FROM fixes
         WHERE device_id = ? AND ts >= ? ORDER BY ts`,
        [deviceId, since]
      );
      const trips = detectTrips(deviceId, rows, { gapMs });
      if (trips.length) {
        await conn.query(
          'DELETE FROM trips WHERE device_id = ? AND started_at >= ? AND started_at NOT IN (?)',
          [deviceId, since, trips.map((t) => t.startedAt)]
        );
      }
      for (const t of trips) await saveTripToDB(t, conn);
      return trips.length;
    } finally {
      await conn.query('SELECT RELEASE_LOCK(?)', [lock]).catch(() => {});
    }
  });
}

/** Most recent trips of a device, newest first (optionally with the path as GeoJSON). */
export async function listTrips(deviceId, limit = 10, { withGeometry = false } = {}) {
  const { rows } = await mysql.query(
    `SELECT id, device_id, started_at, ended_at, fix_count, distance_m
            ${withGeometry ? ', ST_AsGeoJSON(geom, 6) AS geometry' : ''}
     FROM trips WHERE device_id = ? ORDER BY started_at DESC LIMIT ?`,
    [deviceId, limit]
  );
  return rows.map((r) => ({
    ...tripSummary(r),
    ...(withGeometry
      ? { geometry: typeof r.geometry === 'string' ? JSON.parse(r.geometry) : r.geometry }
      : {}),
  }));
}

function tripSummary(r) {
  return {
    id: Number(r.id),
    deviceId: r.device_id,
    startedAt: r.started_at.toISOString(),
    endedAt: r.ended_at.toISOString(),
    durationSec: Math.round((r.ended_at - r.started_at) / 1000),
    fixCount: r.fix_count,
    distanceM: Math.round(r.distance_m * 10) / 10,
  };
}

/** One trip's summary and its fixes (matched + raw), ordered by time. */
export async function getTrip(tripId) {
  const { rows } = await mysql.query(
    'SELECT id, device_id, started_at, ended_at, fix_count, distance_m FROM trips WHERE id = ?',
    [tripId]
  );
  if (!rows.length) return null;
  const trip = rows[0];
  const fixes = await mysql.query(
    `SELECT ts, raw_lat, raw_lon, matched_lat, matched_lon, edge_id, confidence, snap_dist
     FROM fixes WHERE device_id = ? AND ts BETWEEN ? AND ? ORDER BY ts`,
    [trip.device_id, trip.started_at, trip.ended_at]
  );
  return { trip: tripSummary(trip), fixes: fixes.rows };
}

/** GeoJSON FeatureCollection: the matched path, then one Point per fix. */
export function tripGeoJSON({ trip, fixes }) {
  const matched = fixes.filter((f) => f.matched_lat != null);
  return {
    type: 'FeatureCollection',
    trip,
    features: [
      {
        type: 'Feature',
        geometry: { type: 'LineString', coordinates: matched.map((f) => [f.matched_lon, f.matched_lat]) },
        properties: { kind: 'matched-path', deviceId: trip.deviceId, distanceM: trip.distanceM },
      },
      ...fixes.map((f) => ({
        type: 'Feature',
        geometry:
          f.matched_lat != null
            ? { type: 'Point', coordinates: [f.matched_lon, f.matched_lat] }
            : null, // off-network fix: no matched position
        properties: {
          kind: 'fix',
          ts: f.ts.toISOString(),
          raw: [f.raw_lon, f.raw_lat],
          edgeId: f.edge_id,
          confidence: f.confidence,
          snapDistM: f.snap_dist,
        },
      })),
    ],
  };
}

/**
 * Ordered replay frames. Very long trips are thinned to `maxPoints` evenly
 * spaced frames (first and last always kept) so the browser stays smooth.
 */
export function tripReplay({ trip, fixes }, maxPoints = 20000) {
  let list = fixes;
  if (list.length > maxPoints) {
    const step = (list.length - 1) / (maxPoints - 1);
    list = Array.from({ length: maxPoints }, (_, i) => fixes[Math.round(i * step)]);
  }
  const r5 = (v) => (v == null ? null : Math.round(v * 1e6) / 1e6);
  return {
    trip,
    thinned: list.length < fixes.length,
    points: list.map((f) => ({
      t: f.ts.getTime(),
      lat: r5(f.matched_lat),
      lon: r5(f.matched_lon),
      rawLat: r5(f.raw_lat),
      rawLon: r5(f.raw_lon),
      c: f.confidence == null ? null : Math.round(f.confidence * 1000) / 1000,
    })),
  };
}

/**
 * Closes trips as fixes arrive. `onFix` is called after each fix is matched
 * and queued for saving; when the device's previous fix is more than the gap
 * older, or when a device goes silent for longer than the gap (checked once a
 * minute), its trips are refreshed in the background so the finished trip is
 * stored with its final end time, distance and path.
 */
export class TripTracker {
  constructor({ gapMs = TRIP_GAP_MS, beforeRefresh = async () => {}, log = console } = {}) {
    this.gapMs = gapMs;
    this.beforeRefresh = beforeRefresh; // e.g. flush buffered fixes first
    this.log = log;
    this.devices = new Map(); // deviceId -> { lastTs, lastSeen, open }
    this.running = new Map(); // deviceId -> in-flight refresh promise
    this.stats = { closed: 0, failures: 0 };
    this.sweeper = setInterval(() => this.sweep(), 60_000);
    this.sweeper.unref?.();
  }

  onFix(deviceId, ts) {
    const t = toMs(ts);
    const d = this.devices.get(deviceId);
    if (!d) {
      this.devices.set(deviceId, { lastTs: t, lastSeen: Date.now(), open: true });
      return;
    }
    const gap = t - d.lastTs;
    d.lastSeen = Date.now();
    if (gap < 0) return; // late / out-of-order fix: not a new trip
    d.lastTs = t;
    if (gap > this.gapMs || !d.open) {
      d.open = true;
      this.close(deviceId, gap > this.gapMs ? 'gap' : 'resumed');
    }
  }

  /** Devices silent (wall clock) for longer than the gap: close their trip. */
  sweep() {
    const now = Date.now();
    for (const [id, d] of this.devices) {
      if (d.open && now - d.lastSeen > this.gapMs) {
        d.open = false;
        this.close(id, 'idle');
      }
    }
  }

  close(deviceId, reason) {
    if (this.running.has(deviceId)) return this.running.get(deviceId);
    const job = (async () => {
      try {
        await this.beforeRefresh();
        await refreshTrips(deviceId, { gapMs: this.gapMs });
        this.stats.closed++;
      } catch (err) {
        this.stats.failures++;
        this.log.error(`[trips] closing trip for ${deviceId} (${reason}) failed: ${err.message}`);
      } finally {
        this.running.delete(deviceId);
      }
    })();
    this.running.set(deviceId, job);
    return job;
  }

  stop() {
    clearInterval(this.sweeper);
    return Promise.all(this.running.values());
  }
}
