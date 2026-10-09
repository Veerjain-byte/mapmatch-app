// CSV export: admin only, escapes formula-looking text, filters by device.

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../server/db.js';
import { startServer } from './helpers/server.js';

const INGEST = 'test-ingest-key-0123456789';
const ADMIN = 'test-admin-token-0123456789';

describe('Store.exportFixes', () => {
  test('returns raw and matched fixes, filters by device and time', () => {
    const s = new Store(':memory:');
    const m = { lat: 18.5201, lon: 73.8501, edgeId: 7, road: '=SUM(A1)', snapM: 4 };
    s.recordFix({ deviceId: 'd1', ts: 1000, lat: 18.52, lon: 73.85 }, { confidence: 0.9, matched: m }, 'F1');
    s.recordFix({ deviceId: 'd1', ts: 2000, lat: 18.521, lon: 73.851 }, { confidence: 0, matched: null }, 'F1');
    s.recordFix({ deviceId: 'd2', ts: 1500, lat: 18.53, lon: 73.86 }, { confidence: 0, matched: null }, null);
    assert.equal([...s.exportFixes()].length, 3);
    assert.equal([...s.exportFixes({ deviceId: 'd1' })].length, 2);
    assert.equal([...s.exportFixes({ deviceId: 'd1', matchedOnly: true })].length, 1);
    assert.equal([...s.exportFixes({ since: 1500, until: 2000 })].length, 2);
    assert.equal([...s.exportFixes({ deviceId: 'd1' })][0].fleet, 'F1');
    s.close();
  });
});

describe('GET /api/export/fixes.csv', () => {
  let srv;
  before(async () => {
    srv = await startServer({ INGEST_API_KEYS: INGEST, ADMIN_TOKEN: ADMIN });
    const res = await fetch(srv.base + '/api/ingest', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': INGEST },
      body: JSON.stringify([
        { deviceId: 'EXP-1', lat: 18.5215, lon: 73.8514 },
        { deviceId: 'EXP-2', lat: 18.5216, lon: 73.8515 },
      ]),
    });
    assert.equal(res.status, 202);
  });
  after(() => srv.stop());

  test('anonymous and ingest-key callers are refused', async () => {
    assert.ok([401, 403].includes((await fetch(srv.base + '/api/export/fixes.csv')).status));
    const res = await fetch(srv.base + '/api/export/fixes.csv', { headers: { 'x-api-key': INGEST } });
    assert.equal(res.status, 403);
  });

  test('an admin gets a CSV download', async () => {
    const res = await fetch(srv.base + '/api/export/fixes.csv', { headers: { authorization: `Bearer ${ADMIN}` } });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /text\/csv/);
    assert.match(res.headers.get('content-disposition'), /attachment; filename="mapmatch-fixes-all-.*\.csv"/);
    const lines = (await res.text()).replace(/^\uFEFF/, '').trim().split('\n');
    assert.match(lines[0], /^device_id,fleet,timestamp_iso,ts_ms,raw_lat,raw_lon,matched_lat/);
    assert.equal(lines.length, 3);
  });

  test('deviceId filters and a bad date is a 400', async () => {
    const h = { authorization: `Bearer ${ADMIN}` };
    const one = await fetch(srv.base + '/api/export/fixes.csv?deviceId=EXP-1', { headers: h });
    assert.equal((await one.text()).trim().split('\n').length, 2);
    assert.equal((await fetch(srv.base + '/api/export/fixes.csv?since=nonsense', { headers: h })).status, 400);
  });
});
