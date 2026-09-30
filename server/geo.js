// Geodesy helpers. All distances in metres, angles in degrees unless noted.

export const R_EARTH = 6371008.8;
const D2R = Math.PI / 180;

export function haversine(aLat, aLon, bLat, bLon) {
  const dLat = (bLat - aLat) * D2R;
  const dLon = (bLon - aLon) * D2R;
  const la1 = aLat * D2R;
  const la2 = bLat * D2R;
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(la1) * Math.cos(la2) * Math.sin(dLon / 2) ** 2;
  return 2 * R_EARTH * Math.asin(Math.min(1, Math.sqrt(h)));
}

// Metres-per-degree at a given latitude. Good enough for the <50 km spans we
// project locally when snapping a fix onto a road segment.
export function metresPerDeg(lat) {
  return { lat: 111132.92, lon: 111412.84 * Math.cos(lat * D2R) };
}

export function kmToDegLat(km) {
  return (km * 1000) / 111132.92;
}

export function kmToDegLon(km, lat) {
  return (km * 1000) / (111412.84 * Math.cos(lat * D2R) || 1);
}

/**
 * Perpendicular projection of a fix onto the segment a->b, computed in a local
 * equirectangular frame anchored at the fix.
 * @returns {{lat:number, lon:number, t:number, dist:number}} t in [0,1]
 */
export function projectOnSegment(pLat, pLon, aLat, aLon, bLat, bLon) {
  const m = metresPerDeg(pLat);
  const ax = (aLon - pLon) * m.lon;
  const ay = (aLat - pLat) * m.lat;
  const bx = (bLon - pLon) * m.lon;
  const by = (bLat - pLat) * m.lat;
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  let t = len2 === 0 ? 0 : (-ax * dx - ay * dy) / len2;
  t = Math.max(0, Math.min(1, t));
  const cx = ax + t * dx;
  const cy = ay + t * dy;
  return {
    lat: pLat + cy / m.lat,
    lon: pLon + cx / m.lon,
    t,
    dist: Math.hypot(cx, cy),
  };
}

export function bearing(aLat, aLon, bLat, bLon) {
  const y = Math.sin((bLon - aLon) * D2R) * Math.cos(bLat * D2R);
  const x =
    Math.cos(aLat * D2R) * Math.sin(bLat * D2R) -
    Math.sin(aLat * D2R) * Math.cos(bLat * D2R) * Math.cos((bLon - aLon) * D2R);
  return (Math.atan2(y, x) / D2R + 360) % 360;
}

export function angleDelta(a, b) {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

// Deterministic PRNG so a given seed always builds the same road network.
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Box-Muller, used for GPS noise in the simulator.
export function gauss(rng) {
  let u = 0;
  let v = 0;
  while (u === 0) u = rng();
  while (v === 0) v = rng();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}
