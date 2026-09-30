// Phase 3: SQLite persistence (server/db.js) and restart survival.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../server/db.js';
import { startServer } from './helpers/server.js';

const zone = (id, extra = {}) => ({
  id,
  name: `Zone ${id}`,
  type: 'polygon',
  geometry: { type: 'Polygon', coordinates: [[[73.85, 18.52], [73.86, 18.52], [73.86, 18.53], [73.85, 18.52]]] },
  color: '#38bdf8',
  active: true,
  rules: { alertOn: ['enter', 'exit'] },
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  ...extra,
});

describe('Store (unit)', () => {
  test('uses WAL on a file database and creates the schema', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-db-'));
    const s = new Store(path.join(dir, 'nested', 'x.db'));
    assert.equal(s.db.pragma('journal_mode', { simple: true }), 'wal');
    const tables = s.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
    for (const t of ['geofences', 'geofence_events', 'devices', 'fixes']) assert.ok(tables.includes(t), t);
    s.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('zones round-trip, update and delete', () => {
    const s = new Store(':memory:');
    s.saveZone(zone('a'));
    s.saveZone(zone('b', { type: 'circle', geometry: { center: [73.85, 18.52], radiusM: 200 } }));
    s.saveZone({ ...zone('a'), name: 'Renamed', active: false, updatedAt: '2026-02-01T00:00:00.000Z' });
    const zones = s.loadZones();
    assert.equal(zones.length, 2);
    const a = zones.find((z) => z.id === 'a');
    assert.equal(a.name, 'Renamed');
    assert.equal(a.active, false);
    assert.equal(a.createdAt, '2026-01-01T00:00:00.000Z', 'created_at is kept on update');
    assert.deepEqual(zones.find((z) => z.id === 'b').geometry, { center: [73.85, 18.52], radiusM: 200 });
    assert.ok(s.deleteZone('a'));
    assert.equal(s.zoneCount(), 1);
    s.close();
  });

  test('events are stored and filtered by device, zone and time', () => {
    const s = new Store(':memory:');
    const base = { zoneName: 'Depot', lat: 18.52, lon: 73.85 };
    s.insertEvent({ ...base, zoneId: 'z1', deviceId: 'd1', event: 'enter', ts: 1000 });
    s.insertEvent({ ...base, zoneId: 'z1', deviceId: 'd1', event: 'exit', ts: 2000 });
    s.insertEvent({ ...base, zoneId: 'z2', deviceId: 'd2', event: 'enter', ts: 3000 });
    s.insertEvent({ ...base, zoneId: 'z2', deviceId: 'd2', event: 'dwell', ts: 4000, dwellSec: 300 });
    assert.equal(s.events().length, 4);
    assert.deepEqual(s.events({ deviceId: 'd1' }).map((e) => e.event), ['exit', 'enter'], 'newest first');
    assert.equal(s.events({ zoneId: 'z2' }).length, 2);
    assert.equal(s.events({ since: 2500 }).length, 2);
    assert.equal(s.events({ limit: 1 }).length, 1);
    assert.equal(s.events({ zoneId: 'z2', event: 'x' }).find((e) => e.event === 'dwell').dwellSec, 300);
    assert.throws(() => s.insertEvent({ ...base, zoneId: 'z', deviceId: 'd', event: 'teleport', ts: 1 }));
    s.close();
  });

  test('fixes and devices are written in batches and pruned by retention', () => {
    const s = new Store(':memory:', { fixRetentionHours: 1 });
    const result = { confidence: 0.9, matched: { lat: 18.5201, lon: 73.8501, edgeId: 7, road: 'Row 1 Rd', snapM: 3 } };
    for (let i = 0; i < 5; i++) s.recordFix({ deviceId: 'd1', ts: 1000 + i, lat: 18.52, lon: 73.85, speed: 5 }, result, 'F1');
    s.recordFix({ deviceId: 'd2', ts: 5, lat: 18.53, lon: 73.86 }, { confidence: 0, matched: null }, null);
    assert.equal(s.pending, 6);
    assert.equal(s.db.prepare('SELECT COUNT(*) n FROM fixes').get().n, 0, 'nothing written before flush');
    s.flush();
    assert.equal(s.db.prepare('SELECT COUNT(*) n FROM fixes').get().n, 6);
    const d1 = s.device('d1');
    assert.equal(d1.fleet, 'F1');
    assert.equal(d1.fixCount, 5);
    assert.equal(d1.lastLat, 18.5201, 'last position is the matched one');
    // A second batch accumulates counts rather than overwriting.
    s.recordFix({ deviceId: 'd1', ts: 2000, lat: 18.52, lon: 73.85 }, result, null);
    s.flush();
    assert.equal(s.device('d1').fixCount, 6);
    assert.equal(s.device('d1').fleet, 'F1', 'a fix without a fleet keeps the known one');
    const fc = s.deviceHistory('d1', 10);
    assert.equal(fc.count, 6);
    assert.deepEqual(fc.features[0].geometry.coordinates, [73.8501, 18.5201]);
    assert.equal(s.deviceHistory('nobody', 10), null);
    // Everything was received "now": pruning an hour ahead removes it all.
    assert.equal(s.prune(Date.now() + 2 * 3600e3), 7);
    s.close();
  });

  test('FIX_RETENTION_HOURS=0 keeps device metadata but no fixes', () => {
    const s = new Store(':memory:', { fixRetentionHours: 0 });
    s.recordFix({ deviceId: 'd1', ts: 1, lat: 18.52, lon: 73.85 }, null, null);
    s.flush();
    assert.equal(s.db.prepare('SELECT COUNT(*) n FROM fixes').get().n, 0);
    assert.ok(s.device('d1'));
    s.close();
  });
});

describe('restart survival (HTTP)', () => {
  const ADMIN = 'persist-admin-token-0123456789';
  const INGEST = 'persist-ingest-key-0123456789';

  test('geofences, device metadata and recent history survive a restart; matcher state does not', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-persist-'));
    const env = { ADMIN_TOKEN: ADMIN, INGEST_API_KEYS: INGEST, DB_PATH: path.join(dir, 'mapmatch.db'), DB_FLUSH_MS: '100' };
    let srv = await startServer(env);
    const polygon = [[18.521, 73.851], [18.521, 73.856], [18.526, 73.856], [18.526, 73.851]];
    const created = await fetch(`${srv.base}/api/geofences`, {
      method: 'POST',
      headers: { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Persisted depot', polygon }),
    });
    assert.equal(created.status, 201);
    const fixes = Array.from({ length: 5 }, (_, i) => ({ deviceId: 'PERSIST-1', ts: Date.now() + i * 2000, lat: 18.5214, lon: 73.851 + i * 0.0004, meta: { fleet: 'F9' } }));
    const ing = await fetch(`${srv.base}/api/ingest`, { method: 'POST', headers: { 'x-api-key': INGEST }, body: JSON.stringify(fixes) });
    assert.equal(ing.status, 202);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(await srv.stop(), 0, 'graceful exit');

    srv = await startServer(env);
    try {
      const zones = (await (await fetch(`${srv.base}/api/geofences`)).json()).zones;
      assert.equal(zones.length, 1);
      assert.equal(zones[0].name, 'Persisted depot');
      const live = await (await fetch(`${srv.base}/api/devices?known=1`)).json();
      assert.equal(live.devices.length, 0, 'matcher state is in memory only');
      const known = live.known.find((d) => d.id === 'PERSIST-1');
      assert.ok(known, 'device metadata persisted');
      assert.equal(known.fleet, 'F9');
      assert.equal(known.fixCount, 5);
      const hist = await fetch(`${srv.base}/api/devices/PERSIST-1/history`, { headers: { authorization: `Bearer ${ADMIN}` } });
      assert.equal(hist.status, 200);
      assert.equal((await hist.json()).count, 5);
    } finally {
      await srv.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('zones in an old geofences.json are imported once', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-legacy-'));
    const legacy = path.join(dir, 'geofences.json');
    fs.writeFileSync(legacy, JSON.stringify({ zones: [{ id: 'z_old', name: 'Old zone', fleetId: 'F1', polygon: [[18.52, 73.85], [18.52, 73.86], [18.53, 73.86]], createdAt: '2025-01-01T00:00:00.000Z' }] }));
    const srv = await startServer({ ADMIN_TOKEN: ADMIN, INGEST_API_KEYS: INGEST, DB_PATH: path.join(dir, 'm.db'), GEOFENCE_FILE: legacy });
    try {
      const zones = (await (await fetch(`${srv.base}/api/geofences`)).json()).zones;
      assert.equal(zones.length, 1);
      assert.equal(zones[0].id, 'z_old');
      assert.ok(!fs.existsSync(legacy) && fs.existsSync(`${legacy}.imported`), 'file renamed after import');
    } finally {
      await srv.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
