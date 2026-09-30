// Phase 4: geofence zones. Validation, containment, hysteresis, the
// confidence gate, dwell, filters, the grid index, and end-to-end drives
// through the real server with exact event sequences.

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { Geofences, validateZone, pointInPolygon } from '../server/geofence.js';
import { metresPerDeg } from '../server/geo.js';
import { buildGrid, ORIGIN } from './helpers/grid.js';
import { drive, mulberry32 } from './helpers/drive.js';
import { startServer } from './helpers/server.js';

const m = metresPerDeg(ORIGIN.lat);
const at = (eastM, northM) => ({ lat: ORIGIN.lat + northM / m.lat, lon: ORIGIN.lon + eastM / m.lon });
/** Closed [lon, lat] ring of a rectangle given in metres from ORIGIN. */
const rect = (x0, y0, x1, y1) => {
  const r = [at(x0, y0), at(x1, y0), at(x1, y1), at(x0, y1)].map((p) => [p.lon, p.lat]);
  r.push(r[0]);
  return r;
};
const poly = (name, ring, rules) => ({ name, type: 'polygon', geometry: { type: 'Polygon', coordinates: [ring] }, ...(rules ? { rules } : {}) });

describe('zone validation', () => {
  const ok = (z) => validateZone(z);
  const bad = (z, re) => assert.throws(() => validateZone(z), re);

  test('accepts a closed polygon ring and a circle', () => {
    const p = ok(poly('Yard', rect(0, 0, 300, 200)));
    assert.equal(p.type, 'polygon');
    assert.equal(p.rules.alertOn.join(), 'enter,exit');
    assert.match(p.color, /^#[0-9a-f]{6}$/);
    const c = ok({ name: 'Hub', type: 'circle', geometry: { center: [ORIGIN.lon, ORIGIN.lat], radiusM: 250 } });
    assert.deepEqual(c.geometry, { center: [ORIGIN.lon, ORIGIN.lat], radiusM: 250 });
  });

  test('rejects open rings, too few points, bad coordinates and bow-ties', () => {
    const open = rect(0, 0, 300, 200).slice(0, -1);
    bad(poly('open', open), /closed/);
    bad(poly('two', [[73.85, 18.52], [73.86, 18.52], [73.85, 18.52]]), /at least 4|3 distinct/);
    bad(poly('range', [[73.85, 95], [73.86, 18.52], [73.86, 18.53], [73.85, 95]]), /latitude/);
    // Asymmetric bow-tie (a symmetric one has zero net area and fails the area check first).
    const a = at(0, 0), b = at(300, 0), c = at(0, 200), d = at(300, 300);
    const bow = [[a.lon, a.lat], [d.lon, d.lat], [b.lon, b.lat], [c.lon, c.lat], [a.lon, a.lat]];
    bad(poly('bow', bow), /cross/);
  });

  test('rejects insane areas and radii, too many vertices, bad colours and rules', () => {
    bad(poly('tiny', rect(0, 0, 3, 3)), /too small/);
    bad(poly('huge', [[70, 10], [80, 10], [80, 20], [70, 10]]), /too large/);
    bad({ name: 'c', type: 'circle', geometry: { center: [73.85, 18.52], radiusM: 2 } }, /radiusM/);
    bad({ name: 'c', type: 'circle', geometry: { center: [73.85, 18.52], radiusM: 1e6 } }, /radiusM/);
    const many = Array.from({ length: 1200 }, (_, i) => {
      const t = (i / 1200) * 2 * Math.PI;
      return [ORIGIN.lon + 0.01 * Math.cos(t), ORIGIN.lat + 0.01 * Math.sin(t)];
    });
    many.push(many[0]);
    bad(poly('many', many), /more than 1000/);
    bad({ ...poly('x', rect(0, 0, 300, 200)), color: 'red' }, /color/);
    bad(poly('x', rect(0, 0, 300, 200), { alertOn: ['teleport'] }), /alertOn/);
    bad(poly('x', rect(0, 0, 300, 200), { alertOn: ['dwell'], dwellSeconds: 1 }), /dwellSeconds/);
    bad({ ...poly('x', rect(0, 0, 300, 200)), owner: 'me' }, /unknown field/);
    bad({ geometry: { type: 'Polygon', coordinates: [rect(0, 0, 300, 200)] } }, /name/);
  });

  test('the older {name, fleetId, polygon: [[lat, lon]]} shape still works', () => {
    const z = ok({ name: 'Old', fleetId: 'F1', polygon: [[18.52, 73.85], [18.52, 73.86], [18.53, 73.86]] });
    assert.equal(z.type, 'polygon');
    assert.deepEqual(z.geometry.coordinates[0][0], [73.85, 18.52], 'stored as [lon, lat]');
    assert.deepEqual(z.rules.fleetFilter, ['F1']);
  });
});

describe('engine', () => {
  const fix = (p, extra = {}) => ({ lat: p.lat, lon: p.lon, ts: extra.ts ?? 0, matched: true, confidence: 0.9, ...extra });

  test('circle and concave polygon containment', () => {
    const g = new Geofences({ bufferM: 0, confirmFixes: 1 });
    g.addZone({ name: 'c', type: 'circle', geometry: { center: [ORIGIN.lon, ORIGIN.lat], radiusM: 100 } });
    assert.equal(g.checkPoint(at(0, 90).lat, at(0, 90).lon).length, 1);
    assert.equal(g.checkPoint(at(0, 110).lat, at(0, 110).lon).length, 0);
    // C shape: the notch is outside.
    const C = [at(0, 0), at(0, 300), at(100, 300), at(100, 100), at(200, 100), at(200, 300), at(300, 300), at(300, 0)].map((p) => [p.lat, p.lon]);
    assert.ok(pointInPolygon(at(150, 50).lat, at(150, 50).lon, C));
    assert.ok(!pointInPolygon(at(150, 200).lat, at(150, 200).lon, C));
  });

  test('hysteresis: jitter across an edge produces no events, a real crossing does', () => {
    const g = new Geofences({ bufferM: 30, confirmFixes: 2 });
    const z = g.addZone(poly('Yard', rect(0, 0, 400, 400)));
    const events = [];
    // 40 fixes jittering +/-15 m around the west edge (x = 0).
    const rng = mulberry32(3);
    for (let i = 0; i < 40; i++) events.push(...g.evaluate('d', fix(at((rng() - 0.5) * 30, 200), { ts: i * 1000 })));
    assert.equal(events.length, 0, 'no flicker');
    // Drive in and stay: exactly one enter.
    for (let i = 0; i < 5; i++) events.push(...g.evaluate('d', fix(at(100 + i * 20, 200), { ts: 50000 + i * 1000 })));
    assert.deepEqual(events.map((e) => e.event), ['enter']);
    assert.equal(events[0].zone.id, z.id);
    // Without the guards the same jitter fires repeatedly.
    const naive = new Geofences({ bufferM: 0, confirmFixes: 1 });
    naive.addZone(poly('Yard', rect(0, 0, 400, 400)));
    const r2 = mulberry32(3);
    let n = 0;
    for (let i = 0; i < 40; i++) n += naive.evaluate('d', fix(at((r2() - 0.5) * 30, 200), { ts: i * 1000 })).length;
    assert.ok(n >= 5, `naive check flickers (${n} events)`);
  });

  test('a single stray fix inside does not enter (confirmFixes)', () => {
    const g = new Geofences({ bufferM: 0, confirmFixes: 2 });
    g.addZone(poly('Yard', rect(0, 0, 400, 400)));
    assert.equal(g.evaluate('d', fix(at(200, 200))).length, 0);
    assert.equal(g.evaluate('d', fix(at(-200, 200))).length, 0);
    assert.equal(g.evaluate('d', fix(at(200, 200))).length, 0);
    assert.equal(g.evaluate('d', fix(at(210, 200))).length, 1, 'two in a row enters');
  });

  test('low-confidence matched fixes are ignored; raw (unmatched) fixes are not gated', () => {
    const g = new Geofences({ bufferM: 0, confirmFixes: 1, minConfidence: 0.4 });
    g.addZone(poly('Yard', rect(0, 0, 400, 400)));
    assert.equal(g.evaluate('d', fix(at(200, 200), { confidence: 0.2 })).length, 0);
    assert.equal(g.stats.gated, 1);
    assert.equal(g.zonesOf('d').length, 0, 'no state change');
    assert.equal(g.evaluate('d', fix(at(200, 200), { confidence: 0.8 })).length, 1);
    const g2 = new Geofences({ bufferM: 0, confirmFixes: 1 });
    g2.addZone(poly('Yard', rect(0, 0, 400, 400)));
    assert.equal(g2.evaluate('d', fix(at(200, 200), { matched: false, confidence: 0 })).length, 1);
  });

  test('dwell fires once per visit after dwellSeconds; exit reports the time inside', () => {
    const g = new Geofences({ bufferM: 0, confirmFixes: 1 });
    g.addZone(poly('Yard', rect(0, 0, 400, 400), { alertOn: ['enter', 'exit', 'dwell'], dwellSeconds: 60 }));
    const seq = [];
    for (let t = 0; t <= 120; t += 10) seq.push(...g.evaluate('d', fix(at(200, 200), { ts: t * 1000 })));
    seq.push(...g.evaluate('d', fix(at(-300, 200), { ts: 130000 })));
    assert.deepEqual(seq.map((e) => e.event), ['enter', 'dwell', 'exit']);
    assert.equal(seq[1].dwellSec, 60);
    assert.equal(seq[2].dwellSec, 130);
  });

  test('alertOn, fleetFilter, deviceFilter and active are honoured', () => {
    const g = new Geofences({ bufferM: 0, confirmFixes: 1 });
    const dwellOnly = g.addZone(poly('Dwell only', rect(0, 0, 400, 400), { alertOn: ['dwell'], dwellSeconds: 10 }));
    g.addZone(poly('Fleet A', rect(0, 0, 400, 400), { fleetFilter: ['A'] }));
    g.addZone(poly('Truck 7', rect(0, 0, 400, 400), { deviceFilter: ['truck-7'] }));
    const names = (evts) => evts.map((e) => `${e.zone.name}:${e.event}`).sort();
    assert.deepEqual(names(g.evaluate('bus-1', fix(at(200, 200), { fleetId: 'B' }))), [], 'dwell-only zone is silent on enter');
    assert.deepEqual(names(g.evaluate('bus-2', fix(at(200, 200), { fleetId: 'A' }))), ['Fleet A:enter']);
    assert.deepEqual(names(g.evaluate('truck-7', fix(at(200, 200), { fleetId: 'B' }))), ['Truck 7:enter']);
    g.updateZone(dwellOnly.id, { active: false });
    assert.equal(g.checkPoint(at(200, 200).lat, at(200, 200).lon).length, 2);
  });

  test('deleting or deactivating a zone drops membership without an exit event', () => {
    const g = new Geofences({ bufferM: 0, confirmFixes: 1 });
    const z = g.addZone(poly('Yard', rect(0, 0, 400, 400)));
    g.evaluate('d', fix(at(200, 200)));
    assert.equal(g.zonesOf('d').length, 1);
    g.removeZone(z.id);
    assert.equal(g.zonesOf('d').length, 0);
    assert.equal(g.evaluate('d', fix(at(-500, 200))).length, 0);
  });

  test('updating geometry re-indexes the zone', () => {
    const g = new Geofences({ bufferM: 0, confirmFixes: 1 });
    const z = g.addZone(poly('Yard', rect(0, 0, 400, 400)));
    g.updateZone(z.id, { geometry: { type: 'Polygon', coordinates: [rect(5000, 5000, 5400, 5400)] } });
    assert.equal(g.checkPoint(at(200, 200).lat, at(200, 200).lon).length, 0);
    assert.equal(g.checkPoint(at(5200, 5200).lat, at(5200, 5200).lon).length, 1);
  });

  test('grid index: matches brute force, and 1000 zones stay fast', () => {
    const g = new Geofences({ bufferM: 0, confirmFixes: 1 });
    const rng = mulberry32(11);
    for (let i = 0; i < 1000; i++) {
      const x = rng() * 30000;
      const y = rng() * 30000;
      if (i % 3 === 0) {
        const c = at(x, y);
        g.addZone({ name: `c${i}`, type: 'circle', geometry: { center: [c.lon, c.lat], radiusM: 50 + rng() * 400 } });
      } else {
        const w = 100 + rng() * 800;
        g.addZone(poly(`p${i}`, rect(x, y, x + w, y + w * (0.5 + rng()))));
      }
    }
    // Correctness: the index finds exactly what a scan of every zone finds.
    for (let i = 0; i < 2000; i++) {
      const p = at(rng() * 30000, rng() * 30000);
      const indexed = g.checkPoint(p.lat, p.lon).map((z) => z.id).sort();
      const brute = [...g.zones.values()].filter((z) => g.contains(z, p.lat, p.lon)).map((z) => z.id).sort();
      assert.deepEqual(indexed, brute);
    }
    // Speed: 20,000 fixes from 200 devices.
    const t0 = process.hrtime.bigint();
    for (let i = 0; i < 20000; i++) {
      const p = at(rng() * 30000, rng() * 30000);
      g.evaluate(`d${i % 200}`, { lat: p.lat, lon: p.lon, ts: i * 1000, matched: true, confidence: 0.9 });
    }
    const usPerFix = Number(process.hrtime.bigint() - t0) / 1e3 / 20000;
    assert.ok(usPerFix < 100, `${usPerFix.toFixed(1)} µs per fix with 1000 zones`);
    console.log(`# geofence evaluate: ${usPerFix.toFixed(1)} µs per fix, 1000 zones`);
  });
});

describe('end to end: vehicles driven through zones', () => {
  const ADMIN = 'geo-admin-token-0123456789';
  const INGEST = 'geo-ingest-key-0123456789';
  const { point } = buildGrid(); // same grid the test server loads
  let srv;
  let sseEvents = [];
  let sseReq;
  let hookServer;
  const hookHits = [];

  before(async () => {
    srv = await startServer({
      ADMIN_TOKEN: ADMIN,
      INGEST_API_KEYS: INGEST,
      GEOFENCE_CONFIRM_FIXES: '2',
      GEOFENCE_BUFFER_M: '30',
      // The test replays drives much faster than real time from one address.
      RATE_LIMIT_IP_PER_SEC: '10000',
      RATE_LIMIT_IP_BURST: '10000',
    });
    // Listen to the live stream for "geofence" events.
    await new Promise((resolve) => {
      sseReq = http.get(`${srv.base}/api/stream`, (res) => {
        let buf = '';
        res.on('data', (d) => {
          buf += d;
          let i;
          while ((i = buf.indexOf('\n\n')) >= 0) {
            const block = buf.slice(0, i);
            buf = buf.slice(i + 2);
            const ev = /^event: (.+)$/m.exec(block);
            const data = /^data: (.+)$/m.exec(block);
            if (ev && ev[1] === 'geofence' && data) sseEvents.push(JSON.parse(data[1]));
            if (ev && ev[1] === 'hello') resolve();
          }
        });
      });
    });
    // A local receiver for the zone webhook.
    hookServer = http.createServer((req, res) => {
      let body = '';
      req.on('data', (d) => (body += d));
      req.on('end', () => {
        hookHits.push({ headers: req.headers, body });
        res.writeHead(200).end();
      });
    });
    await new Promise((r) => hookServer.listen(0, '127.0.0.1', r));
  });
  after(async () => {
    sseReq.destroy();
    hookServer.close();
    await srv.stop();
  });

  const admin = (method, p, body) =>
    fetch(srv.base + p, { method, headers: { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
  const ingest = (fixes) => fetch(`${srv.base}/api/ingest`, { method: 'POST', headers: { 'x-api-key': INGEST }, body: JSON.stringify(fixes) });

  test('writes need the admin token', async () => {
    const res = await fetch(`${srv.base}/api/geofences`, { method: 'POST', headers: { 'x-api-key': INGEST }, body: '{}' });
    assert.equal(res.status, 403);
    assert.equal((await fetch(`${srv.base}/api/geofences`, { method: 'POST', body: '{}' })).status, 401);
  });

  test('a drive along Row 5 through a zone fires exactly enter then exit', async () => {
    // Zone over columns 4..7 of the grid, straddling Row 5 Rd.
    const sw = point(4.5, 3.6);
    const ne = point(5.5, 7.4);
    const ring = [[sw.lon, sw.lat], [ne.lon, sw.lat], [ne.lon, ne.lat], [sw.lon, ne.lat], [sw.lon, sw.lat]];
    const res = await admin('POST', '/api/geofences', { name: 'Row 5 yard', type: 'polygon', geometry: { type: 'Polygon', coordinates: [ring] } });
    assert.equal(res.status, 201);
    const zone = await res.json();

    sseEvents = [];
    // Vehicle A: west to east along Row 5 Rd, through the zone.
    const a = drive({ deviceId: 'CAR-A', waypoints: [point(5, 0), point(5, 11)], seed: 5, noiseM: 6 });
    // Vehicle B: along Row 1 Rd, never near the zone.
    const b = drive({ deviceId: 'CAR-B', waypoints: [point(1, 0), point(1, 11)], seed: 6, noiseM: 6 });
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      const batch = [a[i], b[i]].filter(Boolean);
      assert.equal((await ingest(batch)).status, 202);
    }
    await new Promise((r) => setTimeout(r, 300));

    const mine = sseEvents.filter((e) => e.zone.id === zone.id);
    assert.deepEqual(mine.map((e) => `${e.deviceId}:${e.event}`), ['CAR-A:enter', 'CAR-A:exit']);
    // Enter near the west edge, exit near the east edge (within ~100 m).
    const x = (e) => (e.lon - ORIGIN.lon) * m.lon;
    assert.ok(Math.abs(x(mine[0]) - 3.6 * 150) < 100, `enter at x=${x(mine[0]).toFixed(0)} m`);
    assert.ok(Math.abs(x(mine[1]) - 7.4 * 150) < 100, `exit at x=${x(mine[1]).toFixed(0)} m`);
    assert.ok(mine[0].ts < mine[1].ts);

    // The same events are stored and queryable.
    const stored = await (await fetch(`${srv.base}/api/geofence-events?zoneId=${zone.id}`)).json();
    assert.deepEqual(stored.events.map((e) => `${e.deviceId}:${e.event}`), ['CAR-A:exit', 'CAR-A:enter'], 'newest first');
    const byDevice = await (await fetch(`${srv.base}/api/geofence-events?deviceId=CAR-B`)).json();
    assert.equal(byDevice.count, 0);
  });

  test('a stop inside a circle zone fires enter, dwell, exit, and the zone webhook is signed', async () => {
    const center = point(9, 5);
    const res = await admin('POST', '/api/geofences', {
      name: 'Loading bay',
      type: 'circle',
      geometry: { center: [center.lon, center.lat], radiusM: 200 },
      rules: { alertOn: ['enter', 'exit', 'dwell'], dwellSeconds: 60 },
      webhookUrl: `http://127.0.0.1:${hookServer.address().port}/zone`,
    });
    assert.equal(res.status, 201);
    const zone = await res.json();
    assert.ok(zone.webhookSecret, 'secret returned once on create');
    const listed = (await (await fetch(`${srv.base}/api/geofences`)).json()).zones.find((z) => z.id === zone.id);
    assert.equal(listed.webhookUrl, undefined, 'webhook URL hidden from non-admins');

    sseEvents = [];
    hookHits.length = 0;
    // Down Col 5 Rd, stop 90 s at the centre, continue north.
    const fixes = drive({ deviceId: 'VAN-C', waypoints: [point(5, 5), point(9, 5), point(11, 5)], stops: { 1: 90000 }, seed: 9, noiseM: 5 });
    for (let i = 0; i < fixes.length; i += 5) assert.equal((await ingest(fixes.slice(i, i + 5))).status, 202);
    await new Promise((r) => setTimeout(r, 600));

    const mine = sseEvents.filter((e) => e.zone.id === zone.id);
    assert.deepEqual(mine.map((e) => e.event), ['enter', 'dwell', 'exit']);
    assert.ok(mine[1].dwellSec >= 60);
    assert.ok(mine[2].dwellSec >= mine[1].dwellSec);

    // Zone webhook: three signed deliveries.
    for (let i = 0; i < 20 && hookHits.length < 3; i++) await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(hookHits.map((h) => JSON.parse(h.body).event), ['geofence_enter', 'geofence_dwell', 'geofence_exit']);
    for (const h of hookHits) {
      const expected = 'sha256=' + crypto.createHmac('sha256', zone.webhookSecret).update(h.body).digest('hex');
      assert.equal(h.headers['x-mapmatch-signature'], expected);
    }
  });

  test('PUT updates a zone; DELETE removes it', async () => {
    const zones = (await (await fetch(`${srv.base}/api/geofences`)).json()).zones;
    const z = zones.find((x) => x.name === 'Row 5 yard');
    const put = await admin('PUT', `/api/geofences/${z.id}`, { name: 'Row 5 yard (renamed)', color: '#ff0000', active: false });
    assert.equal(put.status, 200);
    const updated = await put.json();
    assert.equal(updated.name, 'Row 5 yard (renamed)');
    assert.equal(updated.active, false);
    assert.deepEqual(updated.geometry, z.geometry, 'geometry kept');
    assert.equal((await admin('PUT', `/api/geofences/${z.id}`, { color: 'blue' })).status, 400);
    assert.equal((await admin('DELETE', `/api/geofences/${z.id}`)).status, 200);
    assert.equal((await admin('DELETE', `/api/geofences/${z.id}`)).status, 404);
  });

  test('event query validates its time filters', async () => {
    assert.equal((await fetch(`${srv.base}/api/geofence-events?since=yesterday`)).status, 400);
    const r = await fetch(`${srv.base}/api/geofence-events?since=2020-01-01T00:00:00Z&limit=2`);
    assert.equal(r.status, 200);
    assert.ok((await r.json()).count <= 2);
  });
});
