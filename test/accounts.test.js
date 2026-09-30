// User accounts and saved API keys: password hashing, admin-only user
// management, role enforcement for signed-in users, immediate effect of
// disabling and password changes, and keys that survive a restart.

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer } from './helpers/server.js';
import { hashPassword, verifyPassword, validateUserInput } from '../server/accounts.js';

const ADMIN = 'accounts-admin-token-0123456789';
const INGEST = 'accounts-ingest-key-0123456789';

describe('unit: passwords and validation', () => {
  test('scrypt hashes verify, are salted, and reject wrong passwords', async () => {
    const a = await hashPassword('correct horse battery');
    const b = await hashPassword('correct horse battery');
    assert.notEqual(a, b, 'salted');
    assert.match(a, /^scrypt\$\d+\$\d+\$\d+\$/);
    assert.equal(await verifyPassword('correct horse battery', a), true);
    assert.equal(await verifyPassword('correct horse batterx', a), false);
    assert.equal(await verifyPassword('anything', 'not-a-hash'), false);
  });

  test('usernames, roles and passwords are validated', () => {
    const ok = { username: 'priya.ops', password: 'long-enough-pw', role: 'viewer' };
    assert.equal(validateUserInput(ok, { creating: true }), null);
    assert.match(validateUserInput({ ...ok, username: 'a' }, { creating: true }), /username/);
    assert.match(validateUserInput({ ...ok, username: 'bad name' }, { creating: true }), /username/);
    assert.match(validateUserInput({ ...ok, password: 'short' }, { creating: true }), /at least 10/);
    assert.match(validateUserInput({ ...ok, password: 'priya.ops-123456' }, { creating: true }), /username/);
    assert.match(validateUserInput({ ...ok, role: 'root' }, { creating: true }), /role/);
    assert.match(validateUserInput({ ...ok, isAdmin: true }, { creating: true }), /unknown/);
  });
});

describe('accounts over HTTP', () => {
  let srv;
  let dir;
  let env;
  const admin = { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' };

  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-accounts-'));
    env = { ADMIN_TOKEN: ADMIN, INGEST_API_KEYS: INGEST, DB_PATH: path.join(dir, 'mapmatch.db'), LOGIN_ATTEMPTS_PER_MIN: '200' };
    srv = await startServer(env);
  });
  after(async () => {
    await srv.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const createUser = (body) => fetch(`${srv.base}/api/users`, { method: 'POST', headers: admin, body: JSON.stringify(body) });

  async function login(username, password) {
    const res = await fetch(`${srv.base}/login`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ username, password, next: '/dashboard' }).toString(),
    });
    const session = res.headers.getSetCookie().find((c) => c.startsWith('mm_session='));
    return { res, cookie: session ? session.split(';')[0] : null };
  }

  test('only admins can list or create users', async () => {
    assert.equal((await fetch(`${srv.base}/api/users`)).status, 401);
    assert.equal((await fetch(`${srv.base}/api/users`, { headers: { 'x-api-key': INGEST } })).status, 403);
    const res = await createUser({ username: 'Ops.Admin', password: 'admin-password-1', role: 'admin', displayName: 'Ops' });
    assert.equal(res.status, 201);
    const { user } = await res.json();
    assert.equal(user.username, 'ops.admin', 'usernames are lower-cased');
    assert.equal(user.passwordHash, undefined, 'hash never returned');
    assert.equal((await createUser({ username: 'ops.admin', password: 'another-password', role: 'viewer' })).status, 409);
    assert.equal((await createUser({ username: 'fleetless', password: 'fleet-password-1', role: 'fleet' })).status, 400);
  });

  test('a user signs in with username and password; wrong ones are refused', async () => {
    const bad = await login('ops.admin', 'wrong-password-x');
    assert.equal(bad.res.status, 401);
    assert.equal(bad.cookie, null);
    const nobody = await login('no.such.user', 'whatever-password');
    assert.equal(nobody.res.status, 401);
    const { res, cookie } = await login('OPS.ADMIN', 'admin-password-1');
    assert.equal(res.status, 303);
    assert.ok(cookie);
    const who = await (await fetch(`${srv.base}/api/whoami`, { headers: { cookie } })).json();
    assert.equal(who.role, 'admin');
    assert.equal(who.user.username, 'ops.admin');
    // an admin account can manage users too
    assert.equal((await fetch(`${srv.base}/api/users`, { headers: { cookie } })).status, 200);
  });

  test('fleet users are scoped to their fleet and cannot use admin routes', async () => {
    assert.equal((await createUser({ username: 'ride.client', password: 'fleet-password-1', role: 'fleet', fleetId: 'Ride hailing' })).status, 201);
    const fixes = [
      { deviceId: 'CAB-A', lat: 18.5204, lon: 73.8567, meta: { fleet: 'Ride hailing' } },
      { deviceId: 'TRK-B', lat: 18.5304, lon: 73.8467, meta: { fleet: 'Long-haul freight' } },
    ];
    assert.equal((await fetch(`${srv.base}/api/ingest`, { method: 'POST', headers: { 'x-api-key': INGEST }, body: JSON.stringify(fixes) })).status, 202);
    const { cookie } = await login('ride.client', 'fleet-password-1');
    const devices = await (await fetch(`${srv.base}/api/devices`, { headers: { cookie } })).json();
    const ids = devices.devices.map((d) => d.id);
    assert.deepEqual(ids, ['CAB-A'], 'only its own fleet');
    assert.equal((await fetch(`${srv.base}/api/users`, { headers: { cookie } })).status, 403);
    assert.equal((await fetch(`${srv.base}/api/sim/stop`, { method: 'POST', headers: { cookie } })).status, 403);
  });

  test('disabling a user ends their session at once; enabling does not revive it', async () => {
    const created = await (await createUser({ username: 'temp.viewer', password: 'viewer-password-1', role: 'viewer' })).json();
    const { cookie } = await login('temp.viewer', 'viewer-password-1');
    assert.equal((await fetch(`${srv.base}/api/whoami`, { headers: { cookie } }).then((r) => r.json())).role, 'viewer');
    const patch = (body) => fetch(`${srv.base}/api/users/${created.user.id}`, { method: 'PATCH', headers: admin, body: JSON.stringify(body) });
    assert.equal((await patch({ disabled: true })).status, 200);
    assert.equal((await fetch(`${srv.base}/api/whoami`, { headers: { cookie } }).then((r) => r.json())).role, null, 'old session dead');
    assert.equal((await login('temp.viewer', 'viewer-password-1')).res.status, 401, 'cannot sign in while disabled');
    await patch({ disabled: false });
    assert.equal((await fetch(`${srv.base}/api/whoami`, { headers: { cookie } }).then((r) => r.json())).role, null, 'still dead after enabling');
    assert.equal((await login('temp.viewer', 'viewer-password-1')).res.status, 303);
  });

  test('changing your own password needs the current one and signs out other sessions', async () => {
    await createUser({ username: 'self.service', password: 'first-password-1', role: 'viewer' });
    const a = await login('self.service', 'first-password-1');
    const b = await login('self.service', 'first-password-1');
    const change = (cookie, body) =>
      fetch(`${srv.base}/api/account/password`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal((await change(a.cookie, { current: 'wrong-password-x', next: 'second-password-2' })).status, 400);
    const ok = await change(a.cookie, { current: 'first-password-1', next: 'second-password-2' });
    assert.equal(ok.status, 200);
    const fresh = ok.headers.getSetCookie().find((c) => c.startsWith('mm_session=')).split(';')[0];
    assert.equal((await fetch(`${srv.base}/api/whoami`, { headers: { cookie: fresh } }).then((r) => r.json())).role, 'viewer', 'this browser stays in');
    assert.equal((await fetch(`${srv.base}/api/whoami`, { headers: { cookie: b.cookie } }).then((r) => r.json())).role, null, 'other browser signed out');
    assert.equal((await login('self.service', 'first-password-1')).res.status, 401);
    assert.equal((await login('self.service', 'second-password-2')).res.status, 303);
    // keys and anonymous callers have no account to change
    assert.equal((await fetch(`${srv.base}/api/account/password`, { method: 'POST', headers: admin, body: '{}' })).status, 403);
  });

  test('repeated wrong passwords for one account are rate limited', async () => {
    let last;
    for (let i = 0; i < 160; i++) {
      last = await login('ride.client', `wrong-password-${i}`);
      if (last.res.status === 429) break;
    }
    assert.equal(last.res.status, 429, 'per-username limit kicks in');
  });

  test('you cannot delete or demote your own account', async () => {
    const { cookie } = await login('ops.admin', 'admin-password-1');
    const users = (await (await fetch(`${srv.base}/api/users`, { headers: admin })).json()).users;
    const me = users.find((u) => u.username === 'ops.admin');
    const h = { cookie, 'content-type': 'application/json' };
    assert.equal((await fetch(`${srv.base}/api/users/${me.id}`, { method: 'DELETE', headers: h })).status, 400);
    assert.equal((await fetch(`${srv.base}/api/users/${me.id}`, { method: 'PATCH', headers: h, body: JSON.stringify({ role: 'viewer' }) })).status, 400);
  });

  test('API keys and users created at runtime survive a restart; revoked keys stay revoked', async () => {
    const mk = (body) => fetch(`${srv.base}/api/keys`, { method: 'POST', headers: admin, body: JSON.stringify(body) }).then((r) => r.json());
    const keep = await mk({ role: 'fleet', fleetId: 'Ride hailing', label: 'client portal' });
    const gone = await mk({ role: 'device', label: 'old tablet' });
    assert.match(keep.key, /^mm_fleet_[0-9a-f]{40}$/);
    assert.equal((await fetch(`${srv.base}/api/keys/${gone.id}`, { method: 'DELETE', headers: admin })).status, 200);
    const fleets = (await (await fetch(`${srv.base}/api/fleets`, { headers: admin })).json()).fleets.map((f) => f.id);
    assert.ok(fleets.includes('Ride hailing'));

    assert.equal(await srv.stop(), 0);
    const raw = fs.readFileSync(env.DB_PATH).toString('latin1') + (fs.existsSync(`${env.DB_PATH}-wal`) ? fs.readFileSync(`${env.DB_PATH}-wal`).toString('latin1') : '');
    assert.ok(!raw.includes(keep.key), 'the full key is never written to disk');
    srv = await startServer(env);

    assert.equal((await fetch(`${srv.base}/api/devices`, { headers: { 'x-api-key': keep.key } })).status, 200, 'saved key still works');
    assert.equal((await fetch(`${srv.base}/api/ingest`, { method: 'POST', headers: { 'x-api-key': gone.key }, body: '{}' })).status, 401, 'revoked key stays revoked');
    assert.equal((await login('ride.client', 'fleet-password-1')).res.status, 303, 'users persist');
  });
});

describe('reset links, config keys and per-fleet metrics', () => {
  let srv;
  let dir;
  let env;
  const admin = { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' };
  const FLEET_KEY = `mm_fleet_${'ab'.repeat(20)}`;

  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-accounts2-'));
    env = {
      ADMIN_TOKEN: ADMIN,
      INGEST_API_KEYS: INGEST,
      FLEET_API_KEYS: `${FLEET_KEY}=Ride hailing`,
      DB_PATH: path.join(dir, 'mapmatch.db'),
      LOGIN_ATTEMPTS_PER_MIN: '200',
    };
    srv = await startServer(env);
  });
  after(async () => {
    await srv.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const post = (p, body, headers = admin) => fetch(`${srv.base}${p}`, { method: 'POST', headers, body: JSON.stringify(body || {}) });
  const login = (username, password) =>
    fetch(`${srv.base}/login`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ username, password }).toString(),
    });

  test('a user created with a setup link chooses their own password, once', async () => {
    const res = await post('/api/users', { username: 'new.hire', role: 'viewer', setupLink: true });
    assert.equal(res.status, 201);
    const out = await res.json();
    assert.match(out.setupUrl, /\/reset#[\w-]{40,}$/);
    const token = out.setupUrl.split('#')[1];
    const pub = { 'content-type': 'application/json' };
    const check = await post('/api/account/reset/check', { token }, pub);
    assert.equal((await check.json()).username, 'new.hire');
    assert.equal((await post('/api/account/reset', { token, password: 'short' }, pub)).status, 400);
    assert.equal((await post('/api/account/reset', { token, password: 'chosen-by-them-1' }, pub)).status, 200);
    assert.equal((await post('/api/account/reset', { token, password: 'second-try-12345' }, pub)).status, 400, 'single use');
    assert.equal((await login('new.hire', 'chosen-by-them-1')).status, 303);
  });

  test('a reset link from the admin replaces a forgotten password and signs the user out', async () => {
    const created = await (await post('/api/users', { username: 'forgetful', password: 'original-password', role: 'viewer' })).json();
    const r = await login('forgetful', 'original-password');
    const cookie = r.headers.getSetCookie().find((c) => c.startsWith('mm_session=')).split(';')[0];
    const link = await (await post(`/api/users/${created.user.id}/reset-link`)).json();
    const token = link.url.split('#')[1];
    // a newer link replaces an older one
    const link2 = await (await post(`/api/users/${created.user.id}/reset-link`)).json();
    const pub = { 'content-type': 'application/json' };
    assert.equal((await post('/api/account/reset', { token, password: 'brand-new-password' }, pub)).status, 400, 'older link revoked');
    assert.equal((await post('/api/account/reset', { token: link2.url.split('#')[1], password: 'brand-new-password' }, pub)).status, 200);
    assert.equal((await fetch(`${srv.base}/api/whoami`, { headers: { cookie } }).then((x) => x.json())).role, null, 'old session ended');
    assert.equal((await login('forgetful', 'original-password')).status, 401);
    assert.equal((await login('forgetful', 'brand-new-password')).status, 303);
    assert.equal((await post(`/api/users/${created.user.id}/reset-link`, {}, { 'content-type': 'application/json' })).status, 401, 'admin only');
  });

  test('fleet keys and users get their own fleet metrics, never the pipeline totals', async () => {
    const fixes = [
      ...Array.from({ length: 3 }, (_, i) => ({ deviceId: 'CAB-M', ts: Date.now() + i * 2000, lat: 18.5204, lon: 73.8567 + i * 0.0003, meta: { fleet: 'Ride hailing' } })),
      ...Array.from({ length: 5 }, (_, i) => ({ deviceId: 'TRK-M', ts: Date.now() + i * 2000, lat: 18.5304, lon: 73.8467 + i * 0.0003, meta: { fleet: 'Long-haul freight' } })),
    ];
    assert.equal((await fetch(`${srv.base}/api/ingest`, { method: 'POST', headers: { 'x-api-key': INGEST }, body: JSON.stringify(fixes) })).status, 202);
    const all = await (await fetch(`${srv.base}/api/metrics`, { headers: admin })).json();
    const mine = await (await fetch(`${srv.base}/api/metrics`, { headers: { 'x-api-key': FLEET_KEY } })).json();
    assert.equal(all.totalIngested, 8);
    assert.equal(mine.totalIngested, 3, 'only Ride hailing fixes');
    assert.equal(mine.windowPoints, 3);
    assert.equal(mine.fleet, 'Ride hailing');
  });

  test('revoking a configuration key sticks across restarts and can be restored; the last admin credential is protected', async () => {
    const keys = (await (await fetch(`${srv.base}/api/keys`, { headers: admin })).json()).keys;
    const ingest = keys.find((k) => k.label === 'INGEST_API_KEYS[0]');
    const adminKey = keys.find((k) => k.label === 'ADMIN_TOKEN');
    assert.equal((await fetch(`${srv.base}/api/keys/${adminKey.id}`, { method: 'DELETE', headers: admin })).status, 409, 'no admin account yet');
    assert.equal((await fetch(`${srv.base}/api/keys/${ingest.id}`, { method: 'DELETE', headers: admin })).status, 200);
    assert.equal((await fetch(`${srv.base}/api/ingest`, { method: 'POST', headers: { 'x-api-key': INGEST }, body: '{}' })).status, 401);

    assert.equal(await srv.stop(), 0);
    srv = await startServer(env);
    assert.equal((await fetch(`${srv.base}/api/ingest`, { method: 'POST', headers: { 'x-api-key': INGEST }, body: '{}' })).status, 401, 'still revoked after restart');
    const revoked = (await (await fetch(`${srv.base}/api/keys/revoked`, { headers: admin })).json()).revoked;
    assert.equal(revoked.length, 1);
    assert.equal((await fetch(`${srv.base}/api/keys/revoked/${revoked[0].id}/restore`, { method: 'POST', headers: admin })).status, 200);
    const body = JSON.stringify({ deviceId: 'BACK-1', lat: 18.52, lon: 73.85 });
    assert.equal((await fetch(`${srv.base}/api/ingest`, { method: 'POST', headers: { 'x-api-key': INGEST }, body })).status, 202, 'works again at once');
  });
});

describe('phone pairing by QR (web tracker)', () => {
  let srv;
  let dir;
  const admin = { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' };

  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-pair-'));
    srv = await startServer({ ADMIN_TOKEN: ADMIN, INGEST_API_KEYS: INGEST, DB_PATH: path.join(dir, 'mapmatch.db'), LOGIN_ATTEMPTS_PER_MIN: '200' });
  });
  after(async () => {
    await srv.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const claim = (code) =>
    fetch(`${srv.base}/api/pair/claim`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code }) });

  test('only admins create codes; a code is traded once for a working, fleet-pinned device key', async () => {
    assert.equal((await fetch(`${srv.base}/api/pair?mode=web`)).status, 401);
    assert.equal((await fetch(`${srv.base}/api/pair?mode=web`, { headers: { 'x-api-key': INGEST } })).status, 403);

    const res = await fetch(`${srv.base}/api/pair?mode=web&fleetId=Delivery&server=https://track.example.com`, { headers: admin });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.key, undefined, 'no key in the QR response');
    const m = /^https:\/\/track\.example\.com\/tracker#pair=([A-Za-z0-9_-]+)$/.exec(body.trackerUrl);
    assert.ok(m, body.trackerUrl);
    assert.ok(body.expiresAt > Date.now());

    const first = await claim(m[1]);
    assert.equal(first.status, 201);
    const paired = await first.json();
    assert.match(paired.key, /^mm_device_/);
    assert.equal(paired.deviceId, body.deviceId);
    assert.equal(paired.fleetId, 'Delivery');

    assert.equal((await claim(m[1])).status, 404, 'single use');
    assert.equal((await claim('not-a-real-code-0000000')).status, 404);
    assert.equal((await fetch(`${srv.base}/api/pair/claim`)).status, 405);

    const ingest = await fetch(`${srv.base}/api/ingest`, {
      method: 'POST',
      headers: { 'x-api-key': paired.key, 'content-type': 'application/json' },
      body: JSON.stringify({ deviceId: paired.deviceId, lat: 18.5204, lon: 73.8567 }),
    });
    assert.ok(ingest.status === 200 || ingest.status === 202, `ingest ${ingest.status}`);

    const keys = await (await fetch(`${srv.base}/api/keys`, { headers: admin })).json();
    const list = keys.keys || keys;
    assert.ok(list.some((k) => k.id === paired.keyId && k.role === 'device'), 'listed for revocation');
  });
});
