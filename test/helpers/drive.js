// Deterministic "simulated vehicles" for tests: fixes along a path of grid
// points at a fixed speed, with seeded Gaussian GPS noise.

import { metresPerDeg } from '../../server/geo.js';

export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function gauss(rng) {
  let u = 0;
  let v = 0;
  while (u === 0) u = rng();
  while (v === 0) v = rng();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

/**
 * Fixes along `waypoints` ([{lat, lon}]) at `speedMs`, one every `everyMs`.
 * `stops` pauses at a waypoint index for a duration: { [index]: ms }.
 */
export function drive({ deviceId, waypoints, speedMs = 10, everyMs = 2000, noiseM = 6, seed = 1, t0 = Date.UTC(2026, 0, 1, 8), stops = {}, fleet = null }) {
  const rng = mulberry32(seed);
  const fixes = [];
  let t = t0;
  const emit = (lat, lon) => {
    const m = metresPerDeg(lat);
    fixes.push({
      deviceId,
      ts: t,
      lat: lat + (gauss(rng) * noiseM) / m.lat,
      lon: lon + (gauss(rng) * noiseM) / m.lon,
      accuracy: noiseM,
      ...(fleet ? { meta: { fleet } } : {}),
    });
    t += everyMs;
  };
  for (let i = 0; i < waypoints.length - 1; i++) {
    const a = waypoints[i];
    const b = waypoints[i + 1];
    const m = metresPerDeg(a.lat);
    const len = Math.hypot((b.lat - a.lat) * m.lat, (b.lon - a.lon) * m.lon);
    const step = (speedMs * everyMs) / 1000;
    for (let d = 0; d < len; d += step) {
      const k = d / len;
      emit(a.lat + (b.lat - a.lat) * k, a.lon + (b.lon - a.lon) * k);
    }
    if (stops[i + 1]) {
      for (let s = 0; s < stops[i + 1]; s += everyMs) emit(b.lat, b.lon);
    }
  }
  const last = waypoints[waypoints.length - 1];
  emit(last.lat, last.lon);
  return fixes;
}
