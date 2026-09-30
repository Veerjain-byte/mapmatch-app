// Webhooks: HTTP POST notifications to external services (dispatch, billing,
// alerting) so they do not have to hold an SSE connection open.
//
// A registration is { id, url, events[], fleetId, secret }. fleetId null means
// "every fleet" (admin only); otherwise the webhook only hears about that
// fleet's devices.
//
// Delivery
//   body     {"event", "deliveryId", "webhookId", "fleetId", "createdAt", "data"}
//            The body is identical on every retry, so receivers can dedupe on
//            deliveryId.
//   headers  X-MapMatch-Signature: sha256=<hex HMAC-SHA256 of the raw body, keyed by the secret>
//            X-MapMatch-Event, X-MapMatch-Delivery, X-MapMatch-Attempt
//   success  any 2xx
//   retry    network error, timeout, 408, 429 or 5xx: up to 3 retries after
//            1 s, 2 s and 4 s. Other 4xx and 3xx are final (redirects are not
//            followed, so a receiver cannot bounce us somewhere else).
//   timeout  WEBHOOK_TIMEOUT_MS, default 5000
//   backlog  at most 100 deliveries in flight (including ones waiting to
//            retry) per webhook; beyond that new events are dropped and
//            counted, so one dead receiver cannot eat the server's memory.
//
// Address safety (SSRF): a webhook makes this server send requests wherever
// the registrant says. Loopback, private, link-local and similar addresses are
// refused unless the registration allows them. The check runs on the address
// actually connected to (a custom DNS lookup on the socket), so a hostname
// that resolves somewhere public at registration and to 127.0.0.1 later is
// still caught. See WEBHOOK_ALLOW_PRIVATE in server/index.js for who may.
//
// Registrations (with their secrets, which are needed to sign) are saved to a
// JSON file; delivery statistics are kept in memory only.

import crypto from 'node:crypto';
import dns from 'node:dns';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

export const EVENT_TYPES = ['low_confidence', 'geofence_enter', 'geofence_exit', 'geofence_dwell', 'device_offline', 'match_error'];

export const RETRY_DELAYS_MS = [1000, 2000, 4000];
const MAX_IN_FLIGHT = 100;
const MAX_WEBHOOKS = 200;
const MAX_PER_FLEET = 20;
const MAX_URL_LENGTH = 2048;

// ---- address policy -----------------------------------------------------------

const blocked = new net.BlockList();
for (const [a, bits] of [
  ['0.0.0.0', 8], // "this" network
  ['10.0.0.0', 8],
  ['100.64.0.0', 10], // carrier-grade NAT
  ['127.0.0.0', 8],
  ['169.254.0.0', 16], // link-local, incl. cloud metadata 169.254.169.254
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved + broadcast
]) blocked.addSubnet(a, bits, 'ipv4');
for (const [a, bits] of [
  ['::', 128],
  ['::1', 128],
  ['fc00::', 7], // unique local
  ['fe80::', 10], // link-local
  ['ff00::', 8], // multicast
]) blocked.addSubnet(a, bits, 'ipv6');

/** True for loopback, private, link-local, multicast and other non-public addresses. */
export function isPrivateAddress(ip) {
  const family = net.isIP(ip);
  if (!family) return false;
  if (family === 6) {
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
    if (mapped) return blocked.check(mapped[1], 'ipv4');
    return blocked.check(ip, 'ipv6');
  }
  return blocked.check(ip, 'ipv4');
}

/** DNS lookup for http.request that refuses non-public addresses. */
function guardedLookup(hostname, options, callback) {
  dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err);
    const bad = addresses.find((a) => isPrivateAddress(a.address));
    if (bad) {
      const e = new Error(`${hostname} resolves to non-public address ${bad.address}`);
      e.code = 'EWEBHOOKPRIVATE';
      return callback(e);
    }
    if (options.all) return callback(null, addresses);
    return callback(null, addresses[0].address, addresses[0].family);
  });
}

/**
 * Validate a webhook URL. Throws with a readable message.
 * Literal private IPs and "localhost" are refused here unless allowPrivate;
 * hostnames are re-checked against their resolved address on every delivery.
 */
export function validateUrl(raw, { allowPrivate = false } = {}) {
  if (typeof raw !== 'string' || !raw.trim()) throw new Error('url is required');
  if (raw.length > MAX_URL_LENGTH) throw new Error(`url is longer than ${MAX_URL_LENGTH} characters`);
  let u;
  try {
    u = new URL(raw.trim());
  } catch {
    throw new Error('url is not a valid absolute URL');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('url must be http:// or https://');
  if (u.username || u.password) throw new Error('url must not contain credentials; use the signing secret instead');
  if (u.hash) u.hash = '';
  if (!allowPrivate) {
    const host = u.hostname.replace(/^\[|\]$/g, '');
    if (host === 'localhost' || host.endsWith('.localhost') || isPrivateAddress(host)) {
      throw new Error(`url points at a private or loopback address (${host}); not allowed for this key`);
    }
  }
  return u.toString();
}

function validateEvents(events) {
  if (!Array.isArray(events) || !events.length) {
    throw new Error(`events must be a non-empty array of: ${EVENT_TYPES.join(', ')}`);
  }
  const unknown = events.filter((e) => !EVENT_TYPES.includes(e));
  if (unknown.length) throw new Error(`unknown event type(s): ${unknown.join(', ')}; valid: ${EVENT_TYPES.join(', ')}`);
  return [...new Set(events)];
}

function validateSecret(secret) {
  if (secret == null || secret === '') return crypto.randomBytes(32).toString('hex');
  if (typeof secret !== 'string' || secret.length < 16 || secret.length > 256) {
    throw new Error('secret must be a string of 16 to 256 characters (or omit it to have one generated)');
  }
  return secret;
}

export function sign(secret, body) {
  return 'sha256=' + crypto.createHmac('sha256', secret).update(body).digest('hex');
}

// ---- registry --------------------------------------------------------------------

export class WebhookRegistry {
  /**
   * @param {object} [opts]
   * @param {string|null} [opts.file] JSON file registrations are loaded from and saved to
   * @param {number} [opts.timeoutMs] per-attempt timeout
   * @param {number[]} [opts.retryDelaysMs] backoff before each retry
   * @param {Console} [opts.log]
   */
  constructor({ file = null, timeoutMs = 5000, retryDelaysMs = RETRY_DELAYS_MS, log = console } = {}) {
    this.file = file;
    this.timeoutMs = timeoutMs;
    this.retryDelaysMs = retryDelaysMs;
    this.log = log;
    this.hooks = new Map(); // id -> registration
    this.stats = new Map(); // id -> delivery stats (memory only)
    if (file) this.load();
  }

  registerWebhook(url, events, fleetId = null, secret = null, { allowPrivate = false, label = null } = {}) {
    const hook = {
      id: `wh_${crypto.randomBytes(6).toString('hex')}`,
      url: validateUrl(url, { allowPrivate }),
      events: validateEvents(events),
      fleetId: fleetId == null || fleetId === '' ? null : String(fleetId).slice(0, 128),
      secret: validateSecret(secret),
      allowPrivate: Boolean(allowPrivate),
      label: label == null ? null : String(label).slice(0, 120),
      createdAt: new Date().toISOString(),
    };
    if (this.hooks.size >= MAX_WEBHOOKS) throw new Error(`webhook limit reached (${MAX_WEBHOOKS})`);
    if (hook.fleetId && [...this.hooks.values()].filter((h) => h.fleetId === hook.fleetId).length >= MAX_PER_FLEET) {
      throw new Error(`fleet ${hook.fleetId} already has ${MAX_PER_FLEET} webhooks`);
    }
    this.hooks.set(hook.id, hook);
    this.save();
    this.log.log?.(`[webhook] registered ${hook.id} -> ${hook.url} for ${hook.events.join(',')} (fleet ${hook.fleetId ?? 'all'})`);
    return hook.id;
  }

  removeWebhook(id) {
    const existed = this.hooks.delete(id);
    this.stats.delete(id);
    if (existed) {
      this.save();
      this.log.log?.(`[webhook] removed ${id}`);
    }
    return existed;
  }

  getWebhook(id) {
    return this.hooks.get(id) || null;
  }

  /**
   * Registrations, secrets masked. fleetId undefined = all; a string = that
   * fleet's webhooks only (not the all-fleet ones, which belong to admins).
   */
  listWebhooks(fleetId) {
    const out = [];
    for (const h of this.hooks.values()) {
      if (fleetId !== undefined && h.fleetId !== fleetId) continue;
      out.push(this.describe(h));
    }
    return out;
  }

  describe(h) {
    const { secret, ...rest } = h;
    return { ...rest, secretHint: `${secret.slice(0, 4)}…`, delivery: { ...this.statsFor(h.id) } };
  }

  statsFor(id) {
    let s = this.stats.get(id);
    if (!s) {
      s = { delivered: 0, failed: 0, retried: 0, dropped: 0, inFlight: 0, lastStatus: null, lastError: null, lastAttemptAt: null, lastSuccessAt: null };
      this.stats.set(id, s);
    }
    return s;
  }

  /**
   * Fire-and-forget: POST `payload` to every webhook subscribed to `eventType`
   * whose fleet matches. Returns the number of deliveries started.
   * @param {string} eventType one of EVENT_TYPES
   * @param {object} payload   the event's data
   * @param {{fleetId?: string|null}} [ctx] the fleet the event belongs to
   */
  dispatch(eventType, payload, { fleetId = null } = {}) {
    let started = 0;
    for (const h of this.hooks.values()) {
      if (!h.events.includes(eventType)) continue;
      if (h.fleetId && h.fleetId !== fleetId) continue;
      const s = this.statsFor(h.id);
      if (s.inFlight >= MAX_IN_FLIGHT) {
        s.dropped++;
        if (s.dropped === 1 || s.dropped % 100 === 0) {
          this.log.warn?.(`[webhook] ${h.id} backlog full (${MAX_IN_FLIGHT} in flight); dropped ${s.dropped} event(s) so far`);
        }
        continue;
      }
      const body = this.envelope(h, eventType, payload, fleetId);
      s.inFlight++;
      started++;
      this.attempt(h.id, eventType, body, 1).catch((err) => this.log.error?.(`[webhook] ${h.id} internal error: ${err.message}`));
    }
    return started;
  }

  /**
   * Per-zone webhooks (a geofence with a webhookUrl): same signing, timeout,
   * retries and address checks as registered webhooks. `resolveZone(zoneId)`
   * returns the zone's current { url, secret, allowPrivate } or null, so a
   * zone deleted (or whose URL was removed) mid-retry stops being called.
   */
  setZoneResolver(resolveZone) {
    this.resolveZone = resolveZone;
  }

  dispatchToZone(zoneId, eventType, payload, fleetId = null) {
    const target = this.resolveZone && this.resolveZone(zoneId);
    if (!target) return false;
    const h = { id: `zone:${zoneId}`, ...target };
    const s = this.statsFor(h.id);
    if (s.inFlight >= MAX_IN_FLIGHT) {
      s.dropped++;
      return false;
    }
    s.inFlight++;
    this.attempt(h.id, eventType, this.envelope(h, eventType, payload, fleetId), 1).catch((err) =>
      this.log.error?.(`[webhook] ${h.id} internal error: ${err.message}`)
    );
    return true;
  }

  /** A registered webhook, or a zone's webhook target. */
  resolve(id) {
    if (id.startsWith('zone:')) {
      const t = this.resolveZone && this.resolveZone(id.slice(5));
      return t ? { id, ...t } : null;
    }
    return this.hooks.get(id) || null;
  }

  envelope(h, event, data, fleetId) {
    return JSON.stringify({
      event,
      deliveryId: `dl_${crypto.randomBytes(8).toString('hex')}`,
      webhookId: h.id,
      fleetId: fleetId ?? null,
      createdAt: new Date().toISOString(),
      data,
    });
  }

  /** One attempt, then schedule the next on a retryable failure. */
  async attempt(id, eventType, body, n) {
    const h = this.resolve(id);
    const s = this.statsFor(id);
    if (!h) {
      s.inFlight = Math.max(0, s.inFlight - 1);
      return; // removed while waiting to retry
    }
    const r = await this.post(h, eventType, body, n);
    s.lastAttemptAt = new Date().toISOString();
    s.lastStatus = r.status;
    const tag = `[webhook] ${id} ${eventType} attempt ${n}/${this.retryDelaysMs.length + 1}`;
    if (r.ok) {
      s.delivered++;
      s.lastSuccessAt = s.lastAttemptAt;
      s.lastError = null;
      s.inFlight = Math.max(0, s.inFlight - 1);
      this.log.log?.(`${tag}: delivered, HTTP ${r.status} in ${r.durationMs} ms`);
      return;
    }
    s.lastError = r.error;
    const delay = this.retryDelaysMs[n - 1];
    if (r.retryable && delay != null) {
      s.retried++;
      this.log.warn?.(`${tag}: failed (${r.error}); retrying in ${delay / 1000} s`);
      setTimeout(() => {
        this.attempt(id, eventType, body, n + 1).catch((err) => this.log.error?.(`[webhook] ${id} internal error: ${err.message}`));
      }, delay).unref?.();
      return;
    }
    s.failed++;
    s.inFlight = Math.max(0, s.inFlight - 1);
    this.log.warn?.(`${tag}: failed (${r.error}); ${r.retryable ? 'giving up' : 'not retryable'}`);
  }

  /**
   * POST one body to one webhook. Never throws.
   * @returns {Promise<{ok:boolean, status:number|null, durationMs:number, error:string|null, retryable:boolean}>}
   */
  post(h, eventType, body, attempt = 1) {
    const t0 = Date.now();
    return new Promise((resolve) => {
      let settled = false;
      const done = (r) => {
        if (settled) return;
        settled = true;
        resolve({ durationMs: Date.now() - t0, ...r });
      };
      let u;
      try {
        u = new URL(h.url);
      } catch {
        return done({ ok: false, status: null, error: 'invalid url', retryable: false });
      }
      const mod = u.protocol === 'https:' ? https : http;
      const payload = Buffer.from(body);
      const req = mod.request(
        u,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'content-length': payload.length,
            'user-agent': 'MapMatch-Webhooks/1',
            'x-mapmatch-event': eventType,
            'x-mapmatch-delivery': JSON.parse(body).deliveryId,
            'x-mapmatch-attempt': String(attempt),
            'x-mapmatch-signature': sign(h.secret, payload),
          },
          lookup: h.allowPrivate ? undefined : guardedLookup,
          agent: false,
        },
        (res) => {
          const status = res.statusCode;
          res.resume(); // drain and discard the response body
          const ok = status >= 200 && status < 300;
          const retryable = status === 408 || status === 429 || status >= 500;
          done({
            ok,
            status,
            error: ok ? null : status >= 300 && status < 400 ? `HTTP ${status} (redirects are not followed)` : `HTTP ${status}`,
            retryable,
          });
        }
      );
      // Hard deadline for the whole exchange (the socket 'timeout' option only
      // measures idle time, so a receiver dripping bytes could hold us forever).
      const timer = setTimeout(() => req.destroy(new Error(`timed out after ${this.timeoutMs} ms`)), this.timeoutMs);
      timer.unref?.();
      req.on('close', () => clearTimeout(timer));
      req.on('error', (err) => {
        done({ ok: false, status: null, error: err.message, retryable: err.code !== 'EWEBHOOKPRIVATE' });
      });
      req.end(payload);
    });
  }

  /** Send one dummy event now, no retries, and report what happened. */
  async test(id) {
    const h = this.hooks.get(id);
    if (!h) return null;
    const body = this.envelope(h, 'test', {
      message: 'MapMatch webhook test delivery',
      subscribedEvents: h.events,
      sample: { deviceId: 'TEST-DEVICE', confidence: 0.31, lat: 18.5204, lon: 73.8567, ts: Date.now() },
    }, h.fleetId);
    const r = await this.post(h, 'test', body, 1);
    const s = this.statsFor(id);
    s.lastAttemptAt = new Date().toISOString();
    s.lastStatus = r.status;
    s.lastError = r.error;
    if (r.ok) s.lastSuccessAt = s.lastAttemptAt;
    this.log.log?.(`[webhook] ${id} test: ${r.ok ? 'delivered' : 'failed'}${r.status ? `, HTTP ${r.status}` : ''}${r.error && !r.ok ? ` (${r.error})` : ''} in ${r.durationMs} ms`);
    return { delivered: r.ok, status: r.status, durationMs: r.durationMs, error: r.ok ? null : r.error, url: h.url };
  }

  load() {
    if (!this.file || !fs.existsSync(this.file)) return;
    const saved = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    for (const h of saved.webhooks || []) {
      try {
        validateUrl(h.url, { allowPrivate: h.allowPrivate });
        validateEvents(h.events);
        if (typeof h.id !== 'string' || typeof h.secret !== 'string' || !h.secret) throw new Error('missing id or secret');
        this.hooks.set(h.id, { ...h, fleetId: h.fleetId ?? null, allowPrivate: Boolean(h.allowPrivate) });
      } catch (err) {
        this.log.warn?.(`[webhook] skipped saved webhook ${h && h.id}: ${err.message}`);
      }
    }
  }

  save() {
    if (!this.file) return;
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ webhooks: [...this.hooks.values()] }, null, 1), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }
}

// ---- module-level API --------------------------------------------------------------
// The server uses one registry; these wrap it. configureWebhooks() must run
// first to load saved registrations.

let registry = new WebhookRegistry();

export function configureWebhooks(opts) {
  registry = new WebhookRegistry(opts);
  return registry;
}
export const registerWebhook = (url, events, fleetId, secret, opts) => registry.registerWebhook(url, events, fleetId, secret, opts);
export const removeWebhook = (id) => registry.removeWebhook(id);
export const listWebhooks = (fleetId) => registry.listWebhooks(fleetId);
export const getWebhook = (id) => registry.getWebhook(id);
export const describeWebhook = (h) => registry.describe(h);
export const dispatch = (eventType, payload, ctx) => registry.dispatch(eventType, payload, ctx);
export const testWebhook = (id) => registry.test(id);
export const setZoneResolver = (fn) => registry.setZoneResolver(fn);
export const dispatchToZone = (zoneId, eventType, payload, fleetId) => registry.dispatchToZone(zoneId, eventType, payload, fleetId);

// ---- event rules --------------------------------------------------------------------
// Turns the raw stream of matches into the events above, once per episode, so
// a receiver gets "device X went low-confidence" rather than one POST per fix.

export class WebhookEvents {
  /**
   * @param {(type:string, payload:object, ctx:{fleetId:string|null}) => void} emit usually dispatch
   * @param {object} [opts]
   * @param {number} [opts.lowConfidence]     threshold, default 0.5
   * @param {number} [opts.lowConfidenceRun]  consecutive fixes, default 3
   * @param {number} [opts.offlineMs]         silence before device_offline, default 5 min
   * @param {number} [opts.errorCooldownMs]   minimum gap between match_error events per device for thrown errors
   */
  constructor(emit, { lowConfidence = 0.5, lowConfidenceRun = 3, offlineMs = 5 * 60 * 1000, errorCooldownMs = 60 * 1000 } = {}) {
    this.emit = emit;
    this.lowConfidence = lowConfidence;
    this.lowConfidenceRun = lowConfidenceRun;
    this.offlineMs = offlineMs;
    this.errorCooldownMs = errorCooldownMs;
    this.devices = new Map(); // deviceId -> { lowRun, lowFired, unmatched, offline, lastThrowAt, suppressed }
    this.counts = Object.fromEntries(EVENT_TYPES.map((t) => [t, 0]));
  }

  state(id) {
    let s = this.devices.get(id);
    if (!s) this.devices.set(id, (s = { lowRun: 0, lowFired: false, unmatched: false, offline: false, lastThrowAt: 0, suppressed: 0 }));
    return s;
  }

  fire(type, payload, fleetId) {
    this.counts[type]++;
    this.emit(type, payload, { fleetId: fleetId || null });
  }

  /**
   * After every match. low_confidence fires once when a run of `lowConfidenceRun`
   * matched fixes below the threshold is reached, and re-arms on the next fix
   * at or above it. An off-network fix fires match_error once per episode.
   */
  onMatch(result, fleetId) {
    const s = this.state(result.deviceId);
    s.offline = false;
    if (!result.matched) {
      if (!s.unmatched) {
        s.unmatched = true;
        this.fire('match_error', {
          deviceId: result.deviceId,
          rawLat: result.raw.lat,
          rawLon: result.raw.lon,
          ts: result.ts,
          error: result.reason === 'no-candidate' ? 'no-candidate: no road within the search radius' : result.reason || 'unmatched',
        }, fleetId);
      }
      return; // neither extends nor breaks a low-confidence run
    }
    s.unmatched = false;
    if (result.confidence < this.lowConfidence) {
      s.lowRun++;
      if (s.lowRun >= this.lowConfidenceRun && !s.lowFired) {
        s.lowFired = true;
        this.fire('low_confidence', {
          deviceId: result.deviceId,
          confidence: result.confidence,
          lat: result.matched.lat,
          lon: result.matched.lon,
          ts: result.ts,
        }, fleetId);
      }
    } else {
      s.lowRun = 0;
      s.lowFired = false;
    }
  }

  /** The matcher threw for this fix. Rate-limited per device. */
  onMatchThrow(fix, err, fleetId) {
    const s = this.state(fix.deviceId);
    const now = Date.now();
    if (now - s.lastThrowAt < this.errorCooldownMs) {
      s.suppressed++;
      return;
    }
    const suppressed = s.suppressed;
    s.lastThrowAt = now;
    s.suppressed = 0;
    this.fire('match_error', {
      deviceId: fix.deviceId,
      rawLat: fix.lat,
      rawLon: fix.lon,
      ts: fix.ts,
      error: `matcher error: ${err && err.message ? err.message : String(err)}${suppressed ? ` (${suppressed} more since the last report)` : ''}`,
    }, fleetId);
  }

  geofence(deviceId, fleetId, zone, event, lat, lon, ts, dwellSec = null) {
    const payload = { deviceId, zoneId: zone.id, zoneName: zone.name, lat, lon, ts };
    if (dwellSec != null) payload.dwellSec = dwellSec;
    this.fire(`geofence_${event}`, payload, fleetId);
  }

  /**
   * Periodic sweep over live tracks: a device silent for more than offlineMs
   * (by server receive time, not the device's clock) fires device_offline
   * once; its next fix re-arms it.
   * @param {Iterable<[string, object]>} tracks matcher.tracks
   */
  sweepOffline(tracks, now = Date.now()) {
    for (const [deviceId, track] of tracks) {
      if (!track.lastSeen) continue;
      const s = this.state(deviceId);
      if (s.offline || now - track.lastSeen <= this.offlineMs) continue;
      s.offline = true;
      const pos = track.current && track.current.matched ? track.current.matched : track.lastFix;
      this.fire('device_offline', {
        deviceId,
        lastSeen: track.lastSeen,
        lastLat: pos ? pos.lat : null,
        lastLon: pos ? pos.lon : null,
      }, track.fleet);
    }
    // Forget devices the matcher no longer tracks (e.g. after a reset).
    const live = tracks instanceof Map ? tracks : new Map(tracks);
    for (const id of this.devices.keys()) if (!live.has(id)) this.devices.delete(id);
  }
}
