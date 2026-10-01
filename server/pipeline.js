// Helpers shared by the single-process server (index.js) and the scaled
// pipeline (ingest.js, worker.js, gateway.js), so both modes parse, validate
// and serialise fixes identically.

import zlib from 'node:zlib';

export const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
  '.webmanifest': 'application/manifest+json',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
};

export const round1 = (v) => Math.round(v * 10) / 10;
export const round3 = (v) => Math.round(v * 1000) / 1000;

/** True when the client accepts gzip (every browser does). */
export function acceptsGzip(req) {
  return !!req && /\bgzip\b/i.test(String(req.headers['accept-encoding'] || ''));
}

/**
 * Send a JSON (or pre-serialised) body, gzipped when it is worth it: road
 * geometry compresses about 4x, which matters on phones and slow links.
 * `gz` may hold an already compressed copy of `data` (cached payloads).
 */
export function sendJsonText(res, code, data, gz = null) {
  const headers = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', vary: 'accept-encoding' };
  if (Buffer.byteLength(data) > 2048 && acceptsGzip(res.req)) {
    const body = gz || zlib.gzipSync(data, { level: 4 });
    res.writeHead(code, { ...headers, 'content-encoding': 'gzip', 'content-length': body.length });
    return res.end(body);
  }
  res.writeHead(code, { ...headers, 'content-length': Buffer.byteLength(data) });
  res.end(data);
}

export function json(res, code, body) {
  sendJsonText(res, code, JSON.stringify(body));
}

export function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        const err = new Error('payload too large');
        err.code = 'ETOOLARGE';
        reject(err);
        // Stop reading but keep the socket, so the 413 can still be sent.
        req.removeAllListeners('data');
        req.resume();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/** Accepts a single fix, a JSON array, or newline-delimited JSON. */
export function parseFixes(raw, contentType = '') {
  const text = raw.trim();
  if (!text) return [];
  if (contentType.includes('ndjson') || (text[0] !== '[' && text.includes('\n'))) {
    return text
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  }
  const parsed = JSON.parse(text);
  return Array.isArray(parsed) ? parsed : [parsed];
}

export function validateFix(fix) {
  if (!fix || typeof fix !== 'object') return 'fix must be an object';
  if (typeof fix.deviceId !== 'string' || !fix.deviceId) return 'deviceId is required';
  if (!Number.isFinite(fix.lat) || fix.lat < -90 || fix.lat > 90) return 'lat out of range';
  if (!Number.isFinite(fix.lon) || fix.lon < -180 || fix.lon > 180) return 'lon out of range';
  return null;
}

/**
 * Normalised fix, with fleet ownership applied for the caller's key: a
 * fleet-bound device key stamps its fleet onto every fix.
 */
export function normaliseFix(fix, who) {
  let meta = fix.meta && typeof fix.meta === 'object' ? fix.meta : null;
  if (who && who.role === 'device' && who.fleetId) meta = { ...(meta || {}), fleet: who.fleetId };
  return {
    deviceId: String(fix.deviceId).slice(0, 64),
    lat: fix.lat,
    lon: fix.lon,
    ts: Number.isFinite(fix.ts) ? fix.ts : Date.parse(fix.ts) || Date.now(),
    speed: Number.isFinite(fix.speed) ? fix.speed : null,
    heading: Number.isFinite(fix.heading) ? fix.heading : null,
    accuracy: Number.isFinite(fix.accuracy) ? fix.accuracy : null,
    meta,
  };
}

/**
 * Only an admin may move an existing device to another fleet; returns an
 * error string when this fix tries to.
 */
export function fleetConflict(track, normalised, role) {
  const owner = track ? track.fleet || null : null;
  const claimed = normalised.meta && normalised.meta.fleet ? String(normalised.meta.fleet) : null;
  if (role && role !== 'admin' && owner && claimed && claimed !== owner) {
    return 'device belongs to another fleet';
  }
  return null;
}

/** Book-keeping after matching: fleet, last-seen and simulator ground truth. */
export function annotate(result, track, normalised) {
  track.lastSeen = Date.now();
  if (normalised.meta && normalised.meta.fleet) track.fleet = normalised.meta.fleet;
  if (normalised.meta) {
    result.truth =
      normalised.meta.truthLat != null
        ? { lat: normalised.meta.truthLat, lon: normalised.meta.truthLon }
        : null;
    result.outlier = !!normalised.meta.outlier;
  }
  result.fleet = track.fleet || null;
  return result;
}

/** Wire-trimmed match result for the live stream. */
export function compact(r, fleet = r.fleet) {
  return {
    d: r.deviceId,
    s: r.seq,
    ts: r.ts,
    r: [r.raw.lat, r.raw.lon],
    m: r.matched ? [r.matched.lat, r.matched.lon] : null,
    e: r.matched ? r.matched.edgeId : null,
    road: r.matched ? r.matched.road : null,
    ref: r.matched ? r.matched.ref : null,
    k: r.matched ? r.matched.roadClass : null,
    sn: r.matched ? r.matched.snapM : null,
    c: r.confidence,
    cp: r.components || null,
    cand: (r.candidates || []).slice(0, 5),
    rt: r.routeM,
    st: r.straightM,
    v: r.speedKph,
    hit: r.truthHit,
    out: r.outlier || false,
    rev: r.revisions || [],
    lat: Math.round(r.latencyMs * 100) / 100,
    fleet: fleet || null,
    truth: r.truth || null,
  };
}

/** Dashboard summary for one device track. */
export function deviceSummary(track) {
  const cur = track.current;
  return {
    id: track.id,
    fleet: track.fleet || null,
    points: track.stats.points,
    matched: track.stats.matched,
    unmatched: track.stats.unmatched,
    breaks: track.stats.breaks,
    revisions: track.stats.revisions,
    meanConfidence: round3(track.meanConfidence),
    meanSnapM: round1(track.meanSnap),
    accuracy: track.accuracy == null ? null : round3(track.accuracy),
    lastTs: track.stats.lastTs,
    confidence: cur ? cur.confidence : 0,
    components: cur ? cur.components || null : null,
    candidates: cur ? (cur.candidates || []).slice(0, 5) : [],
    snapM: cur && cur.matched ? cur.matched.snapM : null,
    road: cur && cur.matched ? cur.matched.road : null,
    ref: cur && cur.matched ? cur.matched.ref : null,
    roadClass: cur && cur.matched ? cur.matched.roadClass : null,
    speedKph: cur ? cur.speedKph : null,
    lat: cur && cur.matched ? cur.matched.lat : cur ? cur.raw.lat : null,
    lon: cur && cur.matched ? cur.matched.lon : cur ? cur.raw.lon : null,
    spark: track.stats.confHistory.slice(-40),
    distanceKm: round1(track.stats.distanceM / 1000),
    stale: Date.now() - (track.lastSeen || 0) > 20000,
  };
}
