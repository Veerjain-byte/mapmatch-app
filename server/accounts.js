// User accounts and persisted API keys, in the same SQLite file as the rest
// of the app (server/db.js).
//
//   users      username + scrypt password hash, role (admin | fleet | viewer),
//              fleet for fleet users, disabled flag, session version
//   api_keys   keys created at runtime (admin page, POST /api/keys, phone
//              pairing), stored as SHA-256 hashes only, so they survive
//              restarts without the full key ever touching the disk
//   revoked_config_keys
//              keys from environment variables an admin revoked: skipped at
//              every start until restored, so revoking one is permanent too
//   password_resets
//              one-time links (hash only, 24 h) an admin hands to someone to
//              set or reset their password; no email server needed
//
// Accounts are created by an admin; there is no public sign-up. Sessions
// carry the user's session version: changing a password, disabling the user
// or deleting it bumps the version and every existing session stops working.

import crypto from 'node:crypto';
import { promisify } from 'node:util';

const scrypt = promisify(crypto.scrypt);

export const USER_ROLES = ['admin', 'fleet', 'viewer'];
const USERNAME_RE = /^[a-z0-9][a-z0-9._-]{2,39}$/;
export const PASSWORD_MIN = 10;
const PASSWORD_MAX = 200;

// scrypt cost: N=2^15, r=8, p=1 is ~32 MB and ~60-100 ms per hash on a
// laptop. Stored with the hash so it can be raised later without breaking
// existing passwords.
const KDF = { N: 32768, r: 8, p: 1, keylen: 32 };

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,
  username      TEXT NOT NULL UNIQUE,
  display_name  TEXT,
  password_hash TEXT NOT NULL,
  role          TEXT NOT NULL CHECK (role IN ('admin', 'fleet', 'viewer')),
  fleet_id      TEXT,
  disabled      INTEGER NOT NULL DEFAULT 0,
  session_ver   INTEGER NOT NULL DEFAULT 1,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  created_by    TEXT,
  last_login_at TEXT
);

CREATE TABLE IF NOT EXISTS revoked_config_keys (
  key_hash   TEXT PRIMARY KEY,
  label      TEXT,
  role       TEXT,
  revoked_at TEXT NOT NULL,
  revoked_by TEXT
);

CREATE TABLE IF NOT EXISTS password_resets (
  token_hash TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_by TEXT,
  used_at    TEXT
);

CREATE TABLE IF NOT EXISTS api_keys (
  id          TEXT PRIMARY KEY,
  key_hash    TEXT NOT NULL UNIQUE,
  prefix      TEXT NOT NULL,
  role        TEXT NOT NULL CHECK (role IN ('device', 'fleet', 'admin')),
  fleet_id    TEXT,
  label       TEXT,
  created_at  TEXT NOT NULL,
  created_by  TEXT
);
`;

export async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const dk = await scrypt(password, salt, KDF.keylen, { N: KDF.N, r: KDF.r, p: KDF.p, maxmem: 128 * KDF.N * KDF.r * 2 });
  return `scrypt$${KDF.N}$${KDF.r}$${KDF.p}$${salt.toString('base64')}$${dk.toString('base64')}`;
}

export async function verifyPassword(password, stored) {
  const parts = String(stored || '').split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, N, r, p, saltB64, hashB64] = parts;
  const expected = Buffer.from(hashB64, 'base64');
  const dk = await scrypt(String(password), Buffer.from(saltB64, 'base64'), expected.length, {
    N: Number(N),
    r: Number(r),
    p: Number(p),
    maxmem: 128 * Number(N) * Number(r) * 2,
  });
  return dk.length === expected.length && crypto.timingSafeEqual(dk, expected);
}

// Verified against when the username does not exist, so a wrong username
// takes as long as a wrong password (no user enumeration by timing).
let dummyHash = null;

function clean(s, max) {
  if (s == null) return null;
  const t = String(s).trim();
  return t ? t.slice(0, max) : null;
}

/** Validate a create/update request. Returns an error string or null. */
export function validateUserInput(input, { creating }) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return 'body must be a JSON object';
  const allowed = new Set(['username', 'password', 'role', 'fleetId', 'displayName', 'disabled', 'setupLink']);
  const unknown = Object.keys(input).filter((k) => !allowed.has(k));
  if (unknown.length) return `unknown field(s): ${unknown.join(', ')}`;
  if (creating || input.username !== undefined) {
    if (typeof input.username !== 'string' || !USERNAME_RE.test(input.username.trim().toLowerCase())) {
      return 'username must be 3 to 40 characters: letters, digits, dot, dash or underscore, starting with a letter or digit';
    }
  }
  // With setupLink the person chooses their own password from a one-time link.
  if ((creating && !input.setupLink) || input.password !== undefined) {
    const e = passwordProblem(input.password, input.username);
    if (e) return e;
  }
  if (creating || input.role !== undefined) {
    if (!USER_ROLES.includes(input.role)) return `role must be one of ${USER_ROLES.join(', ')}`;
  }
  if (input.displayName !== undefined && input.displayName !== null && typeof input.displayName !== 'string') return 'displayName must be text';
  if (input.fleetId !== undefined && input.fleetId !== null && typeof input.fleetId !== 'string') return 'fleetId must be text';
  if (input.disabled !== undefined && typeof input.disabled !== 'boolean') return 'disabled must be true or false';
  return null;
}

export function passwordProblem(password, username) {
  if (typeof password !== 'string' || password.length < PASSWORD_MIN) return `password must be at least ${PASSWORD_MIN} characters`;
  if (password.length > PASSWORD_MAX) return `password must be at most ${PASSWORD_MAX} characters`;
  if (username && password.toLowerCase().includes(String(username).trim().toLowerCase())) return 'password must not contain the username';
  return null;
}

export class Accounts {
  /** @param {import('better-sqlite3').Database} db the Store's database */
  constructor(db) {
    this.db = db;
    db.exec(SCHEMA);
    this.q = {
      all: db.prepare('SELECT * FROM users ORDER BY username'),
      byId: db.prepare('SELECT * FROM users WHERE id = ?'),
      byName: db.prepare('SELECT * FROM users WHERE username = ?'),
      insert: db.prepare(
        `INSERT INTO users (id, username, display_name, password_hash, role, fleet_id, disabled, session_ver, created_at, updated_at, created_by)
         VALUES (@id, @username, @display_name, @password_hash, @role, @fleet_id, 0, 1, @now, @now, @created_by)`
      ),
      del: db.prepare('DELETE FROM users WHERE id = ?'),
      login: db.prepare('UPDATE users SET last_login_at = ? WHERE id = ?'),
      countAdmins: db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND disabled = 0"),
      keys: db.prepare('SELECT * FROM api_keys ORDER BY created_at'),
      keyInsert: db.prepare(
        `INSERT OR IGNORE INTO api_keys (id, key_hash, prefix, role, fleet_id, label, created_at, created_by)
         VALUES (@id, @key_hash, @prefix, @role, @fleet_id, @label, @created_at, @created_by)`
      ),
      keyDelete: db.prepare('DELETE FROM api_keys WHERE id = ?'),
      revokedCfg: db.prepare('SELECT * FROM revoked_config_keys ORDER BY revoked_at'),
      revokeCfg: db.prepare(
        'INSERT OR REPLACE INTO revoked_config_keys (key_hash, label, role, revoked_at, revoked_by) VALUES (?, ?, ?, ?, ?)'
      ),
      restoreCfg: db.prepare('DELETE FROM revoked_config_keys WHERE key_hash = ?'),
      resetInsert: db.prepare(
        'INSERT INTO password_resets (token_hash, user_id, created_at, expires_at, created_by) VALUES (?, ?, ?, ?, ?)'
      ),
      resetGet: db.prepare('SELECT * FROM password_resets WHERE token_hash = ?'),
      resetUse: db.prepare('UPDATE password_resets SET used_at = ? WHERE token_hash = ?'),
      resetDropUser: db.prepare('DELETE FROM password_resets WHERE user_id = ? AND used_at IS NULL'),
      resetPrune: db.prepare('DELETE FROM password_resets WHERE expires_at < ?'),
      fleetsFromDevices: db.prepare("SELECT fleet, COUNT(*) AS n FROM devices WHERE fleet IS NOT NULL AND fleet <> '' GROUP BY fleet"),
    };
  }

  // ---- users -------------------------------------------------------------------

  static publicUser(u) {
    if (!u) return null;
    return {
      id: u.id,
      username: u.username,
      displayName: u.display_name,
      role: u.role,
      fleetId: u.fleet_id,
      disabled: !!u.disabled,
      createdAt: u.created_at,
      updatedAt: u.updated_at,
      createdBy: u.created_by,
      lastLoginAt: u.last_login_at,
    };
  }

  listUsers() {
    return this.q.all.all().map(Accounts.publicUser);
  }
  userCount() {
    return this.q.all.all().length;
  }
  getUser(id) {
    return this.q.byId.get(String(id)) || null;
  }

  async createUser(input, createdBy = null) {
    const err = validateUserInput(input, { creating: true });
    if (err) throw Object.assign(new Error(err), { status: 400 });
    const username = input.username.trim().toLowerCase();
    if (this.q.byName.get(username)) throw Object.assign(new Error('that username is taken'), { status: 409 });
    const role = input.role;
    const fleetId = role === 'fleet' ? clean(input.fleetId, 128) : null;
    if (role === 'fleet' && !fleetId) throw Object.assign(new Error('a fleet user needs a fleet'), { status: 400 });
    const now = new Date().toISOString();
    const row = {
      id: `u_${crypto.randomBytes(6).toString('hex')}`,
      username,
      display_name: clean(input.displayName, 80),
      // setupLink: an unguessable password nobody knows, replaced when the
      // person opens their link.
      password_hash: await hashPassword(input.setupLink ? crypto.randomBytes(32).toString('base64url') : input.password),
      role,
      fleet_id: fleetId,
      now,
      created_by: createdBy,
    };
    this.q.insert.run(row);
    return Accounts.publicUser(this.getUser(row.id));
  }

  /**
   * Change a user. Role, fleet, password and disabled changes end the
   * user's existing sessions (session version bump).
   */
  async updateUser(id, input, { actingUserId = null } = {}) {
    const u = this.getUser(id);
    if (!u) return null;
    const err = validateUserInput({ ...input, username: undefined }, { creating: false });
    if (err) throw Object.assign(new Error(err), { status: 400 });
    if (input.username !== undefined) throw Object.assign(new Error('username cannot be changed; create a new user'), { status: 400 });
    if (actingUserId === id && (input.disabled === true || (input.role && input.role !== 'admin'))) {
      throw Object.assign(new Error('you cannot disable or demote your own account'), { status: 400 });
    }
    const role = input.role ?? u.role;
    let fleetId = input.fleetId !== undefined ? clean(input.fleetId, 128) : u.fleet_id;
    if (role !== 'fleet') fleetId = null;
    if (role === 'fleet' && !fleetId) throw Object.assign(new Error('a fleet user needs a fleet'), { status: 400 });
    const sets = { role, fleet_id: fleetId, updated_at: new Date().toISOString() };
    if (input.displayName !== undefined) sets.display_name = clean(input.displayName, 80);
    if (input.disabled !== undefined) sets.disabled = input.disabled ? 1 : 0;
    if (input.password !== undefined) {
      const e = passwordProblem(input.password, u.username);
      if (e) throw Object.assign(new Error(e), { status: 400 });
      sets.password_hash = await hashPassword(input.password);
    }
    const revoke =
      sets.password_hash || (input.disabled !== undefined && !!input.disabled !== !!u.disabled) || role !== u.role || fleetId !== u.fleet_id;
    if (revoke) sets.session_ver = u.session_ver + 1;
    const cols = Object.keys(sets);
    this.db.prepare(`UPDATE users SET ${cols.map((c) => `${c} = @${c}`).join(', ')} WHERE id = @id`).run({ ...sets, id });
    return Accounts.publicUser(this.getUser(id));
  }

  deleteUser(id, { actingUserId = null } = {}) {
    const u = this.getUser(id);
    if (!u) return null;
    if (actingUserId === id) throw Object.assign(new Error('you cannot delete your own account'), { status: 400 });
    this.q.del.run(id);
    return Accounts.publicUser(u);
  }

  /** The user for a correct username + password, else null. Constant-ish time. */
  async verifyLogin(username, password) {
    const name = String(username || '').trim().toLowerCase();
    const u = USERNAME_RE.test(name) ? this.q.byName.get(name) : null;
    if (!u) {
      dummyHash ||= await hashPassword('not-a-real-password-0000');
      await verifyPassword(String(password || ''), dummyHash);
      return null;
    }
    const ok = await verifyPassword(String(password || ''), u.password_hash);
    if (!ok || u.disabled) return null;
    this.q.login.run(new Date().toISOString(), u.id);
    return u;
  }

  /** A user's own password change: needs the current password. */
  async changeOwnPassword(id, current, next) {
    const u = this.getUser(id);
    if (!u || u.disabled) throw Object.assign(new Error('account not found'), { status: 404 });
    if (!(await verifyPassword(String(current || ''), u.password_hash))) {
      throw Object.assign(new Error('current password is wrong'), { status: 400 });
    }
    return this.updateUser(id, { password: next });
  }

  /** For session checks: the live user if the session version still matches. */
  sessionUser(id, ver) {
    const u = this.getUser(id);
    if (!u || u.disabled || u.session_ver !== ver) return null;
    return u;
  }

  // ---- persisted API keys ------------------------------------------------------------

  loadKeys() {
    return this.q.keys.all();
  }
  saveKey(rec, createdBy = null) {
    this.q.keyInsert.run({
      id: rec.id,
      key_hash: rec.hash,
      prefix: rec.prefix,
      role: rec.role,
      fleet_id: rec.fleetId || null,
      label: rec.label || null,
      created_at: rec.createdAt,
      created_by: createdBy,
    });
  }
  deleteKey(id) {
    return this.q.keyDelete.run(id).changes > 0;
  }

  // ---- revoked configuration keys ------------------------------------------------------

  revokedConfigKeys() {
    return this.q.revokedCfg.all();
  }
  revokeConfigKey(rec, by = null) {
    this.q.revokeCfg.run(rec.hash, rec.label || null, rec.role || null, new Date().toISOString(), by);
  }
  restoreConfigKey(hash) {
    return this.q.restoreCfg.run(hash).changes > 0;
  }

  // ---- one-time password links ------------------------------------------------------------

  /**
   * A single-use token for setting a password. Only its hash is stored; an
   * older unused link for the same user stops working.
   */
  createResetToken(userId, by = null, hours = 24) {
    if (!this.getUser(userId)) return null;
    const token = crypto.randomBytes(32).toString('base64url');
    const h = crypto.createHash('sha256').update(token).digest('hex');
    const now = Date.now();
    this.q.resetPrune.run(now);
    this.q.resetDropUser.run(userId);
    this.q.resetInsert.run(h, userId, new Date(now).toISOString(), now + hours * 3600e3, by);
    return { token, expiresAt: new Date(now + hours * 3600e3).toISOString() };
  }

  /** The user a still-valid token belongs to (for the reset page), or null. */
  resetTokenUser(token) {
    if (typeof token !== 'string' || token.length < 20 || token.length > 200) return null;
    const row = this.q.resetGet.get(crypto.createHash('sha256').update(token).digest('hex'));
    if (!row || row.used_at || row.expires_at < Date.now()) return null;
    return this.getUser(row.user_id);
  }

  /** Set a password with a one-time token. Throws with a readable message. */
  async redeemResetToken(token, password) {
    const u = this.resetTokenUser(token);
    if (!u) throw Object.assign(new Error('this link is invalid, already used or expired; ask your administrator for a new one'), { status: 400 });
    const e = passwordProblem(password, u.username);
    if (e) throw Object.assign(new Error(e), { status: 400 });
    const h = crypto.createHash('sha256').update(token).digest('hex');
    // Mark used first: a second request with the same token must fail even
    // if it races this one.
    if (this.q.resetUse.run(new Date().toISOString(), h).changes !== 1) throw Object.assign(new Error('this link was already used'), { status: 400 });
    await this.updateUser(u.id, { password });
    return Accounts.publicUser(this.getUser(u.id));
  }

  // ---- fleets --------------------------------------------------------------------------

  /** Fleet names seen anywhere (devices, users, keys), with counts, for pickers. */
  fleets(extra = []) {
    const map = new Map();
    const add = (name, field, n = 1) => {
      if (!name) return;
      const f = map.get(name) || { id: name, devices: 0, users: 0, keys: 0 };
      f[field] += n;
      map.set(name, f);
    };
    for (const r of this.q.fleetsFromDevices.all()) add(r.fleet, 'devices', r.n);
    for (const u of this.q.all.all()) if (u.fleet_id) add(u.fleet_id, 'users');
    for (const k of this.q.keys.all()) if (k.fleet_id) add(k.fleet_id, 'keys');
    for (const name of extra) if (name && !map.has(name)) map.set(name, { id: name, devices: 0, users: 0, keys: 0 });
    return [...map.values()].sort((a, b) => a.id.localeCompare(b.id));
  }
}
