// Phase 2 security: auth on ingest and admin routes, path traversal, rate
// limiting, config clamping, CORS and headers.

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { startServer } from './helpers/server.js';
import { resolveStaticPath, RateLimiter } from '../server/security.js';
import { clampPatch, MATCHER_LIMITS, SIM_LIMITS } from '../server/limits.js';

const INGEST = 'test-ingest-key-0123456789';
const ADMIN = 'test-admin-token-0123456789';
const FIX = JSON.stringify({ deviceId: 'SEC-1', lat: 18.5215, lon: 73.8514 });

describe('with keys configured', () => {
  let srv;
  before(async () => {
    srv = await startServer({ INGEST_API_KEYS: INGEST, ADMIN_TOKEN: ADMIN });
  });
  after(() => srv.stop());

  const post = (p, body, headers = {}) =>
    fetch(srv.base + p, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body });

  test('unauthenticated ingest is rejected with 401', async () => {
    const res = await post('/api/ingest', FIX);
    assert.equal(res.status, 401);
  });

  test('a wrong key is rejected with 401, not treated as anonymous', async () => {
    const res = await post('/api/ingest', FIX, { 'x-api-key': 'not-a-real-key-00000000' });
    assert.equal(res.status, 401);
  });

  test('ingest with x-api-key is accepted', async () => {
    const res = await post('/api/ingest', FIX, { 'x-api-key': INGEST });
    assert.equal(res.status, 202);
    assert.equal((await res.json()).accepted, 1);
  });

  test('an ingest key cannot use admin routes', async () => {
    const res = await post('/api/sim/stop', '', { 'x-api-key': INGEST });
    assert.equal(res.status, 403);
  });

  test('admin routes need ADMIN_TOKEN', async () => {
    assert.equal((await post('/api/sim/stop', '')).status, 401);
    assert.equal((await post('/api/matcher/config', '{}')).status, 401);
    assert.equal((await post('/api/sim/stop', '', { authorization: `Bearer ${ADMIN}` })).status, 200);
  });

  test('the dashboard read API is public when DASHBOARD_PASSWORD is unset', async () => {
    const res = await fetch(`${srv.base}/api/devices`);
    assert.equal(res.status, 200);
  });

  test('matcher config values are clamped and reported', async () => {
    const res = await post('/api/matcher/config', JSON.stringify({ gpsSigmaM: 1000, beta: 0.01, searchRadiusM: 95 }), {
      authorization: `Bearer ${ADMIN}`,
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.config.gpsSigmaM, MATCHER_LIMITS.gpsSigmaM.max);
    assert.equal(body.config.beta, MATCHER_LIMITS.beta.min);
    assert.equal(body.config.searchRadiusM, 95);
    assert.deepEqual(Object.keys(body.clamped).sort(), ['beta', 'gpsSigmaM']);
  });

  test('simulator config values are clamped', async () => {
    const res = await post('/api/sim/config', JSON.stringify({ vehicles: 10000, timeScale: -5 }), {
      authorization: `Bearer ${ADMIN}`,
    });
    const body = await res.json();
    assert.equal(body.sim.config.vehicles, SIM_LIMITS.vehicles.max);
    assert.equal(body.sim.config.timeScale, SIM_LIMITS.timeScale.min);
  });

  test('unknown config keys and non-numbers are rejected', async () => {
    const h = { authorization: `Bearer ${ADMIN}` };
    assert.equal((await post('/api/matcher/config', JSON.stringify({ gpsSigma: 10 }), h)).status, 400);
    assert.equal((await post('/api/matcher/config', JSON.stringify({ beta: '5' }), h)).status, 400);
    assert.equal((await post('/api/sim/config', JSON.stringify({ vehicles: 5, rm: 1 }), h)).status, 400);
    assert.equal((await post('/api/matcher/config', '{not json', h)).status, 400);
  });

  test('path traversal is blocked over HTTP', async () => {
    for (const p of ['/../server/auth.js', '/%2e%2e/server/auth.js', '/..%2fserver%2fauth.js', '/.env', '/%2e%2e%2f%2e%2e%2fetc%2fpasswd', '/js/..%2f..%2fpackage.json']) {
      const res = await fetch(srv.base + p);
      const text = await res.text();
      assert.equal(res.status, 404, p);
      assert.ok(!text.includes('import '), `${p} leaked source`);
    }
    assert.equal((await fetch(`${srv.base}/js/app.js`)).status, 200);
  });

  test('oversized ingest bodies get 413', async () => {
    const res = await post('/api/ingest', ' '.repeat(1024 * 1024 + 10), { 'x-api-key': INGEST });
    assert.equal(res.status, 413);
  });

  test('security headers are present', async () => {
    const res = await fetch(`${srv.base}/`);
    const csp = res.headers.get('content-security-policy');
    assert.match(csp, /default-src 'self'/);
    assert.match(csp, /script-src 'self'/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.ok(res.headers.get('referrer-policy'));
    assert.match(res.headers.get('permissions-policy'), /geolocation=\(self\)/);
  });

  test('CORS: no wildcard; unknown origins get no allow header', async () => {
    const res = await fetch(`${srv.base}/api/devices`, { headers: { origin: 'https://evil.example' } });
    assert.equal(res.headers.get('access-control-allow-origin'), null);
    const pre = await fetch(`${srv.base}/api/ingest`, {
      method: 'OPTIONS',
      headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST' },
    });
    assert.equal(pre.status, 403);
  });

  test('a cookie-authenticated write from another site is refused', async () => {
    const res = await post('/api/sim/start', '', { cookie: `mm_key=${ADMIN}`, origin: 'https://evil.example' });
    assert.equal(res.status, 403);
  });
});

describe('rate limiting', () => {
  let srv;
  before(async () => {
    srv = await startServer({
      INGEST_API_KEYS: INGEST,
      ADMIN_TOKEN: ADMIN,
      RATE_LIMIT_IP_PER_SEC: '2',
      RATE_LIMIT_IP_BURST: '5',
    });
  });
  after(() => srv.stop());

  test('per-IP limit answers 429 with Retry-After', async () => {
    const codes = [];
    let limited = null;
    for (let i = 0; i < 12; i++) {
      const res = await fetch(`${srv.base}/api/metrics`);
      codes.push(res.status);
      if (res.status === 429 && !limited) limited = res;
      await res.arrayBuffer();
    }
    assert.ok(codes.includes(200), 'some requests pass');
    assert.ok(codes.includes(429), `limit triggers: ${codes}`);
    assert.ok(Number(limited.headers.get('retry-after')) >= 1);
  });
});

describe('CORS allowlist', () => {
  let srv;
  before(async () => {
    srv = await startServer({ INGEST_API_KEYS: INGEST, ADMIN_TOKEN: ADMIN, CORS_ORIGINS: 'https://ops.example.com' });
  });
  after(() => srv.stop());

  test('an allowed origin is echoed back and preflights pass', async () => {
    const res = await fetch(`${srv.base}/api/devices`, { headers: { origin: 'https://ops.example.com' } });
    assert.equal(res.headers.get('access-control-allow-origin'), 'https://ops.example.com');
    const pre = await fetch(`${srv.base}/api/ingest`, {
      method: 'OPTIONS',
      headers: { origin: 'https://ops.example.com', 'access-control-request-method': 'POST', 'access-control-request-headers': 'x-api-key' },
    });
    assert.equal(pre.status, 204);
    assert.match(pre.headers.get('access-control-allow-headers'), /x-api-key/);
  });
});

describe('dashboard password', () => {
  let srv;
  before(async () => {
    srv = await startServer({ INGEST_API_KEYS: INGEST, ADMIN_TOKEN: ADMIN, DASHBOARD_PASSWORD: 'correct horse battery' });
  });
  after(() => srv.stop());

  test('read API needs a login; health stays public', async () => {
    assert.equal((await fetch(`${srv.base}/api/devices`)).status, 401);
    assert.equal((await fetch(`${srv.base}/api/health`)).status, 200);
  });

  test('HTTP Basic auth with the password works; a wrong one does not', async () => {
    const ok = Buffer.from('any:correct horse battery').toString('base64');
    const bad = Buffer.from('any:nope').toString('base64');
    assert.equal((await fetch(`${srv.base}/api/devices`, { headers: { authorization: `Basic ${ok}` } })).status, 200);
    assert.equal((await fetch(`${srv.base}/api/devices`, { headers: { authorization: `Basic ${bad}` } })).status, 401);
  });

  test('login sets a signed cookie that grants read but not admin access', async () => {
    const res = await fetch(`${srv.base}/login`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'secret=correct+horse+battery&next=%2F%2Fevil.example',
    });
    assert.equal(res.status, 303);
    assert.equal(res.headers.get('location'), '/dashboard', 'no open redirect');
    const cookie = res.headers.get('set-cookie').split(';')[0];
    assert.match(res.headers.get('set-cookie'), /HttpOnly/);
    assert.equal((await fetch(`${srv.base}/api/devices`, { headers: { cookie } })).status, 200);
    assert.equal((await fetch(`${srv.base}/api/sim/stop`, { method: 'POST', headers: { cookie } })).status, 403);
    const forged = cookie.slice(0, -2) + (cookie.endsWith('A') ? 'BB' : 'AA');
    assert.equal((await fetch(`${srv.base}/api/devices`, { headers: { cookie: forged } })).status, 401);
  });

  test('the dashboard page redirects to the login page', async () => {
    const res = await fetch(`${srv.base}/dashboard`, { redirect: 'manual' });
    assert.equal(res.status, 302);
    assert.match(res.headers.get('location'), /^\/login\?next=/);
  });
});

describe('production', () => {
  test('refuses to start without keys', () => {
    const r = spawnSync(process.execPath, ['server/index.js'], {
      cwd: path.join(import.meta.dirname, '..'),
      env: { PATH: process.env.PATH, NODE_ENV: 'production', PORT: '0', OSM_CACHE: '/nonexistent' },
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /production needs ADMIN_TOKEN/);
    assert.match(r.stderr, /production needs INGEST_API_KEYS/);
  });

  test('hides error details in 500 responses', async () => {
    const { internalErrorBody } = await import('../server/security.js');
    // The module reads NODE_ENV at load; check both shapes via a child.
    const code = `process.env.NODE_ENV='production';import('./server/security.js').then(m=>console.log(JSON.stringify(m.internalErrorBody(new Error('secret db password'),'r1'))))`;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
      cwd: path.join(import.meta.dirname, '..'),
      env: { PATH: process.env.PATH, NODE_ENV: 'production' },
      encoding: 'utf8',
    });
    assert.deepEqual(JSON.parse(r.stdout), { error: 'internal error', requestId: 'r1' });
    assert.ok(internalErrorBody(new Error('x'), 'r2').detail, 'development keeps the detail');
  });
});

describe('unit: static path resolution', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-static-'));
  const pub = path.join(root, 'public');
  fs.mkdirSync(path.join(pub, 'js'), { recursive: true });
  fs.writeFileSync(path.join(pub, 'js', 'a.js'), '');
  fs.mkdirSync(path.join(root, 'public-secret'));

  test('serves files inside the root', () => {
    assert.equal(resolveStaticPath(pub, '/js/a.js'), path.join(pub, 'js', 'a.js'));
  });

  test('blocks the sibling-directory bypass that startsWith() allowed', () => {
    // The old check: path.join(pub, '../public-secret/x').startsWith(pub) === true
    assert.ok(path.join(pub, '../public-secret/x').startsWith(pub));
    assert.equal(resolveStaticPath(pub, '/../public-secret/x'), null);
    assert.equal(resolveStaticPath(pub, '/..%2fpublic-secret%2fx'), null);
  });

  test('blocks traversal, dotfiles, NUL bytes and bad escapes', () => {
    for (const p of ['/../package.json', '/%2e%2e/package.json', '/js/../../x', '/.env', '/js/.hidden', '/a%00.js', '/%E0%A4%A', '/', '']) {
      assert.equal(resolveStaticPath(pub, p), null, p);
    }
  });
});

describe('unit: rate limiter and clamping', () => {
  test('token bucket allows a burst, then refills at the rate', () => {
    const rl = new RateLimiter({ ratePerSec: 2, burst: 3 });
    const t = 1_000_000;
    assert.ok(rl.take('a', 1, t).ok);
    assert.ok(rl.take('a', 1, t).ok);
    assert.ok(rl.take('a', 1, t).ok);
    const denied = rl.take('a', 1, t);
    assert.equal(denied.ok, false);
    assert.equal(denied.retryAfterSec, 1);
    assert.ok(rl.take('a', 1, t + 600).ok, 'refilled after 0.5 s+');
    assert.ok(rl.take('b', 1, t).ok, 'buckets are per key');
  });

  test('the bucket map is capped', () => {
    const rl = new RateLimiter({ ratePerSec: 1, burst: 1, maxKeys: 100 });
    for (let i = 0; i < 1000; i++) rl.take(`ip${i}`);
    assert.ok(rl.buckets.size <= 100);
  });

  test('clampPatch clamps, rounds integers and rejects unknown keys', () => {
    const v = clampPatch({ vehicles: 3.6, noiseM: 500, urbanCanyon: false }, SIM_LIMITS);
    assert.ok(v.ok);
    assert.deepEqual(v.patch, { vehicles: 4, noiseM: 100, urbanCanyon: false });
    assert.equal(clampPatch({ nope: 1 }, SIM_LIMITS).ok, false);
    assert.equal(clampPatch([], SIM_LIMITS).ok, false);
    assert.equal(clampPatch({ vehicles: NaN }, SIM_LIMITS).ok, false);
  });
});
