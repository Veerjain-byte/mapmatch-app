// API keys, roles and login sessions.
//
//   device  POST /api/ingest only; a device key bound to a fleet stamps every
//           fix with that fleet and cannot write to another fleet's devices
//   fleet   the live dashboard API, filtered to the key's fleetId, plus the
//           fleet's device history, trips and webhooks
//   admin   everything: simulator control, matcher tuning, geofence writes,
//           key management
//   viewer  (session only) a person who logged in with DASHBOARD_PASSWORD:
//           the read-only dashboard, all fleets
//
// Where keys come from:
//   INGEST_API_KEYS   comma-separated device keys, any string of 16+ chars
//   ADMIN_TOKEN       the admin bearer token, any string of 16+ chars
//   ADMIN_API_KEY, DEVICE_API_KEY, FLEET_API_KEYS
//                     the older mm_<role>_<40 hex> keys, still accepted
//   POST /api/keys, GET /api/pair
//                     generated at runtime (mm_<role>_<40 hex>)
// The store is an in-memory Map. Keys from the environment are re-registered
// at every start; keys generated at runtime are also written (as hashes) to
// SQLite through attachPersistence(), so they survive restarts.
//
// Only a SHA-256 hash of each key is kept as the Map key. Looking a key up by
// its hash is also why comparisons do not leak timing about the secret.

import crypto from 'node:crypto';
import { config } from './config.js';

export const ROLES = ['device', 'fleet', 'admin'];
const KEY_RE = /^mm_(device|fleet|admin)_[0-9a-f]{40}$/;
const MAX_KEYS = 10000;

const store = new Map(); // sha256(key) -> record
let persistence = null; // accounts.js: saveKey, deleteKey, loadKeys, revoked config keys
let revokedConfig = new Set(); // hashes of environment keys an admin revoked

const hash = (key) => crypto.createHash('sha256').update(key).digest('hex');

function publicRecord(r) {
  // Never includes the full key.
  return {
    id: r.id,
    key: `${r.prefix}…`,
    role: r.role,
    fleetId: r.fleetId,
    label: r.label,
    source: r.source,
    persisted: !!r.persisted,
    createdAt: r.createdAt,
    lastUsedAt: r.lastUsedAt,
    usageCount: r.usageCount,
  };
}

function insert(key, role, fleetId, label, { source = 'runtime', internal = false } = {}) {
  if (store.size >= MAX_KEYS) throw new Error(`key store is full (${MAX_KEYS}); revoke unused keys`);
  const record = {
    id: crypto.randomBytes(4).toString('hex'), // short handle for revoking by id
    // Configured keys are arbitrary strings: show less of them.
    prefix: KEY_RE.test(key) ? key.slice(0, 12) : key.slice(0, 4),
    role,
    fleetId: fleetId || null,
    label: label || null,
    source,
    hash: hash(key),
    // The built-in simulator's key: exempt from per-IP rate limits (it
    // posts from loopback on behalf of dozens of vehicles).
    internal,
    createdAt: new Date().toISOString(),
    lastUsedAt: null,
    usageCount: 0,
  };
  store.set(hash(key), record);
  return record;
}

/**
 * Create a key. Returns { key, ...record }; this is the only time the full
 * key is available.
 */
export function generateKey(role, fleetId = null, label = null, opts = {}) {
  if (!ROLES.includes(role)) throw new Error(`role must be one of ${ROLES.join(', ')}`);
  if (role === 'fleet' && !fleetId) throw new Error('a fleet key needs a fleetId');
  const key = `mm_${role}_${crypto.randomBytes(20).toString('hex')}`;
  const record = insert(key, role, fleetId, label, opts);
  // Runtime keys are kept across restarts (hash only); the simulator's
  // internal key is recreated at every start and never stored.
  if (persistence && !record.internal && record.source === 'runtime') {
    persistence.saveKey(record, opts.createdBy || null);
    record.persisted = true;
  }
  return { ...publicRecord(record), key };
}

/**
 * Load keys saved by earlier runs and save future runtime keys. Called once
 * at startup with the accounts store (server/accounts.js).
 */
export function attachPersistence(p) {
  persistence = p;
  revokedConfig = new Set(p.revokedConfigKeys().map((r) => r.key_hash));
  // The admin credential registered at import time may have been revoked.
  for (const h of revokedConfig) store.delete(h);
  let n = 0;
  for (const row of p.loadKeys()) {
    if (store.has(row.key_hash)) continue;
    store.set(row.key_hash, {
      id: row.id,
      prefix: row.prefix,
      role: row.role,
      fleetId: row.fleet_id || null,
      label: row.label || null,
      source: 'runtime',
      hash: row.key_hash,
      internal: false,
      persisted: true,
      createdAt: row.created_at,
      lastUsedAt: null,
      usageCount: 0,
    });
    n++;
  }
  return n;
}

/**
 * Register a mm_<role>_<hex> key supplied from outside (ADMIN_API_KEY,
 * DEVICE_API_KEY, FLEET_API_KEYS). The role comes from the key's prefix.
 */
export function importKey(key, fleetId = null, label = null) {
  const m = KEY_RE.exec(key || '');
  if (!m) throw new Error('key must look like mm_<device|fleet|admin>_<40 hex chars>');
  if (m[1] === 'fleet' && !fleetId) throw new Error('a fleet key needs a fleetId');
  if (revokedConfig.has(hash(key))) return null; // revoked on the admin page
  const existing = store.get(hash(key));
  if (existing) return publicRecord(existing);
  return publicRecord(insert(key, m[1], fleetId, label, { source: 'env' }));
}

/** Register a configured key of any format (INGEST_API_KEYS, ADMIN_TOKEN). */
export function registerStaticKey(key, role, label, fleetId = null) {
  if (typeof key !== 'string' || key.length < 16) throw new Error('configured keys must be at least 16 characters');
  if (!ROLES.includes(role)) throw new Error(`role must be one of ${ROLES.join(', ')}`);
  if (revokedConfig.has(hash(key))) return null; // revoked on the admin page
  const existing = store.get(hash(key));
  if (existing) return publicRecord(existing);
  return publicRecord(insert(key, role, fleetId, label, { source: 'env' }));
}

/** Record for a key (and count the use), or null when unknown. */
export function lookupKey(key) {
  if (typeof key !== 'string' || key.length < 16 || key.length > 512) return null;
  const record = store.get(hash(key));
  if (!record) return null;
  record.usageCount++;
  record.lastUsedAt = new Date().toISOString();
  return record;
}

/** Remove a key, given the full key or the short id from listKeys(). */
export function revokeKey(keyOrId, by = null) {
  if (typeof keyOrId !== 'string') return null;
  let found = null;
  const h = hash(keyOrId);
  if (store.has(h)) found = [h, store.get(h)];
  else for (const entry of store) if (entry[1].id === keyOrId) found = entry;
  if (!found || found[1].internal) return null;
  const [k, record] = found;
  store.delete(k);
  if (record.persisted && persistence) persistence.deleteKey(record.id);
  // A key from an environment variable is remembered as revoked, so it stays
  // off after a restart even though the variable still holds it.
  if (record.source === 'env' && persistence) {
    persistence.revokeConfigKey(record, by);
    revokedConfig.add(record.hash);
  }
  return { ...publicRecord(record), returnsOnRestart: record.source === 'env' && !persistence };
}

/** The public record for a full key or key id, without counting a use. */
export function findKey(keyOrId) {
  if (typeof keyOrId !== 'string') return null;
  const direct = store.get(hash(keyOrId));
  if (direct) return direct.internal ? null : publicRecord(direct);
  for (const r of store.values()) if (r.id === keyOrId && !r.internal) return publicRecord(r);
  return null;
}

/** Undo revoking a configuration key: it works again at once if still configured. */
export function restoreConfigKey(keyHash) {
  if (!persistence || !persistence.restoreConfigKey(keyHash)) return false;
  revokedConfig.delete(keyHash);
  importEnvKeys();
  if (config.adminToken && config.adminToken.length >= 16) registerStaticKey(config.adminToken, 'admin', 'ADMIN_TOKEN');
  if (config.legacyAdminKey && KEY_RE.test(config.legacyAdminKey)) importKey(config.legacyAdminKey, null, 'ADMIN_API_KEY');
  return true;
}

/** All keys, masked. The simulator's internal key is left out. */
export function listKeys() {
  return [...store.values()].filter((r) => !r.internal).map(publicRecord);
}

// ---- keys from the environment ------------------------------------------------

/**
 * Register every key configured in the environment. Called by each process
 * (index.js, and the scaled ingest / gateway), so they all accept the same
 * keys even though each has its own in-memory store. Returns what was added.
 */
export function importEnvKeys() {
  const added = [];
  for (const [i, key] of config.ingestApiKeys.entries()) {
    if (key.length < 16) continue; // reported by checkConfig()
    added.push(registerStaticKey(key, 'device', `INGEST_API_KEYS[${i}]`));
  }
  if (config.legacyDeviceKey) added.push(importKey(config.legacyDeviceKey, null, 'DEVICE_API_KEY'));
  // null entries are keys an admin revoked; they are not registered.
  for (const pair of (config.legacyFleetKeys || '').split(';')) {
    if (!pair.trim()) continue;
    const i = pair.indexOf('=');
    if (i < 0) throw new Error('FLEET_API_KEYS entries must look like <key>=<fleetId>');
    added.push(importKey(pair.slice(0, i).trim(), pair.slice(i + 1).trim(), 'FLEET_API_KEYS'));
  }
  return added.filter(Boolean);
}

// ---- the admin credential ------------------------------------------------------
// ADMIN_TOKEN (any 16+ char string) or ADMIN_API_KEY (mm_admin_<hex>) when
// set. Otherwise, in "generated" auth mode, a new key printed at startup; in
// "open" mode (local development) none is needed.

function createDefaultAdmin() {
  // Invalid values are reported by checkConfig() (index.js), which runs after
  // this module loads; skip them here rather than crash with a stack trace.
  if (config.adminToken && config.adminToken.length >= 16) {
    return { ...registerStaticKey(config.adminToken, 'admin', 'ADMIN_TOKEN'), key: config.adminToken, pinned: true, from: 'ADMIN_TOKEN' };
  }
  if (config.legacyAdminKey) {
    if (!KEY_RE.test(config.legacyAdminKey) || !config.legacyAdminKey.startsWith('mm_admin_')) {
      console.error('[auth] ADMIN_API_KEY must look like mm_admin_<40 lowercase hex chars>; or use ADMIN_TOKEN');
      process.exit(1);
    }
    return { ...importKey(config.legacyAdminKey, null, 'ADMIN_API_KEY'), key: config.legacyAdminKey, pinned: true, from: 'ADMIN_API_KEY' };
  }
  if (config.authMode === 'open') return { key: null, pinned: false, from: 'open mode' };
  return { ...generateKey('admin', null, 'default admin'), pinned: false, from: 'generated' };
}

export const defaultAdmin = createDefaultAdmin();

// ---- login sessions --------------------------------------------------------------
// A session is a signed, expiring token in an HttpOnly cookie:
//   base64url(JSON {r: role, f: fleetId, exp}) + "." + base64url(HMAC-SHA256)
// Used for DASHBOARD_PASSWORD logins (role "viewer"). Key logins keep the key
// itself in a cookie instead, so revoking the key ends the session at once.

const SESSION_SECRET = config.sessionSecret
  ? Buffer.from(config.sessionSecret)
  : config.adminToken
    ? crypto.createHmac('sha256', config.adminToken).update('mapmatch-session-v1').digest()
    : crypto.randomBytes(32);

const b64u = (buf) => Buffer.from(buf).toString('base64url');
const mac = (data) => crypto.createHmac('sha256', SESSION_SECRET).update(data).digest();

/**
 * @param {string} role
 * @param {string|null} fleetId
 * @param {number} hours
 * @param {{id: string, ver: number}} [user] a user account session: role and
 *   fleet are re-read from the account on every request, and the version
 *   invalidates the session when the password or access changes
 */
export function signSession(role, fleetId = null, hours = config.sessionHours, user = null) {
  const payload = { r: role, f: fleetId, exp: Date.now() + hours * 3600e3 };
  if (user) {
    payload.u = user.id;
    payload.v = user.ver;
  }
  const body = b64u(JSON.stringify(payload));
  return `${body}.${b64u(mac(body))}`;
}

/** { role, fleetId } for a valid, unexpired token; null otherwise. */
export function verifySession(token) {
  if (typeof token !== 'string' || token.length > 1024) return null;
  const dot = token.indexOf('.');
  if (dot < 1) return null;
  const body = token.slice(0, dot);
  let given;
  try {
    given = Buffer.from(token.slice(dot + 1), 'base64url');
  } catch {
    return null;
  }
  const expected = mac(body);
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!p || typeof p.exp !== 'number' || p.exp < Date.now()) return null;
    return { role: p.r, fleetId: p.f || null, userId: p.u || null, ver: p.v || null };
  } catch {
    return null;
  }
}

/** Constant-time string comparison (for the dashboard password). */
export function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}
