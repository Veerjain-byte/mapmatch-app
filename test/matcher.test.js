// Sanity checks for the HMM matcher on a synthetic grid. These do not tune
// or benchmark it (tools/validate.js does that); they catch regressions that
// would make it obviously wrong: snapping to a parallel street, losing the
// road after a turn, or inventing a match far from any road.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { MapMatcher } from '../server/matcher.js';
import { metresPerDeg } from '../server/geo.js';
import { buildGrid } from './helpers/grid.js';
import { drive } from './helpers/drive.js';

const { net, point } = buildGrid({ rows: 12, cols: 12, spacingM: 150 });

// Row 5 eastwards from column 1 to 7, then north up Column 7 to row 10.
const route = [point(5, 1), point(5, 4), point(5, 7), point(8, 7), point(10, 7)];
const corner = point(5, 7);

function distM(a, b) {
  const m = metresPerDeg(a.lat);
  return Math.hypot((a.lat - b.lat) * m.lat, (a.lon - b.lon) * m.lon);
}

function run(noiseM, seed = 3) {
  const matcher = new MapMatcher(net);
  const noisy = drive({ deviceId: 'car', waypoints: route, noiseM, seed, speedMs: 10, everyMs: 2000 });
  const truth = drive({ deviceId: 'car', waypoints: route, noiseM: 0, seed, speedMs: 10, everyMs: 2000 });
  const results = noisy.map((f) => matcher.match(f));
  return { matcher, results, truth };
}

/** Distance to the nearest grid intersection, where two roads meet at 0 m. */
function toIntersectionM(p) {
  const o = point(0, 0);
  const step = { lat: point(1, 0).lat - o.lat, lon: point(0, 1).lon - o.lon };
  const r = Math.round((p.lat - o.lat) / step.lat);
  const c = Math.round((p.lon - o.lon) / step.lon);
  return distM(p, point(r, c));
}

/**
 * Which road the vehicle was really on; null at the turn and exactly on a
 * crossing, where both roads are equally right.
 */
function expectedRoad(p) {
  if (distM(p, corner) < 30 || toIntersectionM(p) < 2) return null;
  return p.lat < corner.lat - 1e-7 || Math.abs(p.lat - corner.lat) < 1e-7 ? 'Row 5 Rd' : 'Col 7 Rd';
}

describe('matcher sanity', () => {
  test('noise-free fixes snap onto the road they are on', () => {
    const { results, truth } = run(0);
    for (let i = 0; i < results.length; i++) {
      const r = results[i];
      assert.ok(r.matched, `fix ${i} unmatched`);
      assert.ok(r.matched.snapM < 1, `fix ${i} snapped ${r.matched.snapM} m`);
      const want = expectedRoad(truth[i]);
      if (want) assert.equal(r.matched.road, want, `fix ${i}`);
    }
  });

  test('with 12 m GPS noise it stays on the right street through a turn', () => {
    const { results, truth } = run(12);
    let checked = 0;
    let right = 0;
    for (let i = 0; i < results.length; i++) {
      const want = expectedRoad(truth[i]);
      if (!want) continue;
      checked++;
      // Judge the final (possibly revised) answer, as the dashboard shows it.
      if (results[i].matched && results[i].matched.road === want) right++;
    }
    assert.ok(checked > 40, `only ${checked} fixes checked`);
    assert.ok(right / checked >= 0.9, `${right}/${checked} fixes on the right road`);
  });

  test('confidence is a probability, and higher on clean data than noisy data', () => {
    const clean = run(0).results;
    const noisy = run(25).results;
    const mean = (rs) => rs.reduce((s, r) => s + r.confidence, 0) / rs.length;
    for (const r of [...clean, ...noisy]) assert.ok(r.confidence >= 0 && r.confidence <= 1);
    assert.ok(mean(clean) > mean(noisy), `clean ${mean(clean)} vs noisy ${mean(noisy)}`);
  });

  test('a fix far from every road is reported unmatched, not forced onto one', () => {
    const matcher = new MapMatcher(net);
    const far = { lat: point(5, 5).lat + 0.05, lon: point(5, 5).lon + 0.05 }; // about 7 km away
    const r = matcher.match({ deviceId: 'lost', ts: Date.UTC(2026, 0, 1), ...far });
    assert.equal(r.matched, null);
    assert.equal(r.confidence, 0);
  });

  test('tracks are independent per device', () => {
    const matcher = new MapMatcher(net);
    const a = drive({ deviceId: 'a', waypoints: [point(2, 1), point(2, 6)], noiseM: 0 });
    const b = drive({ deviceId: 'b', waypoints: [point(9, 1), point(9, 6)], noiseM: 0 });
    for (let i = 0; i < Math.min(a.length, b.length); i++) {
      if (toIntersectionM(a[i]) < 2) {
        matcher.match(a[i]);
        matcher.match(b[i]);
        continue;
      }
      assert.equal(matcher.match(a[i]).matched.road, 'Row 2 Rd');
      assert.equal(matcher.match(b[i]).matched.road, 'Row 9 Rd');
    }
    assert.equal(matcher.tracks.size, 2);
  });
});
