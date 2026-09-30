// HTTP-level protections shared by every entry point: response security
// headers, CORS, client IP resolution, token-bucket rate limiting and safe
// static file resolution.

import path from 'node:path';
import { config } from './config.js';

// ---- security headers ------------------------------------------------------------

// External hosts the pages use by default. Keep in step with public/:
//   tile.openstreetmap.org      live map basemap tiles (js/map.js)
// BASEMAP_TILE_URL and MAP_EXTRA_ORIGINS add hosts at startup
// (setExternalOrigins). Everything else, scripts and fonts included, is
// served from this origin.
const DEFAULTS = {
  img: ['https://tile.openstreetmap.org'],
  connect: [],
};

/** The Content-Security-Policy for the given external origins. */
export function contentSecurityPolicy({ connect = [], img = [] } = {}) {
  const c = [...new Set([...DEFAULTS.connect, ...connect])];
  const i = [...new Set([...DEFAULTS.img, ...img])];
  return [
    "default-src 'self'",
    // No inline scripts, no eval, no CDNs: every script and font is self-hosted.
    "script-src 'self'",
    // Inline style attributes are set from JS (bar widths, colours) and the
    // login page carries a <style> block; style injection cannot run script.
    "style-src 'self' 'unsafe-inline'",
    `img-src 'self' data: blob: ${i.join(' ')}`,
    `connect-src 'self' ${c.join(' ')}`,
    "font-src 'self' data:",
    // Service worker (sw.js) from this origin only.
    "worker-src 'self'",
    "child-src 'self'",
    "manifest-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ');
}

let cspValue = contentSecurityPolicy();
export function setExternalOrigins(origins) {
  cspValue = contentSecurityPolicy(origins);
}

export function applySecurityHeaders(req, res) {
  res.setHeader('content-security-policy', cspValue);
  res.setHeader('x-content-type-options', 'nosniff');
  // Origin only on cross-site requests: OSM's tile policy requires a Referer,
  // and full URLs (with query strings) never leave the site.
  res.setHeader('referrer-policy', 'strict-origin-when-cross-origin');
  res.setHeader(
    'permissions-policy',
    'geolocation=(self), camera=(), microphone=(), payment=(), usb=(), magnetometer=(), gyroscope=(), accelerometer=()'
  );
  res.setHeader('x-frame-options', 'DENY');
  res.setHeader('cross-origin-opener-policy', 'same-origin');
  if (isHttps(req)) res.setHeader('strict-transport-security', 'max-age=15552000');
}

export function isHttps(req) {
  if (req.socket && req.socket.encrypted) return true;
  return config.trustProxy && String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
}

// ---- CORS -------------------------------------------------------------------------
// Same-origin requests need nothing. Cross-origin browser calls are allowed
// only from CORS_ORIGINS, and never with credentials: a page on another site
// cannot ride on a user's dashboard cookie; it must send an API key.

export function corsOriginFor(req) {
  const origin = req.headers.origin;
  if (!origin || !config.corsOrigins.length) return null;
  if (config.corsOrigins.includes('*')) return '*';
  return config.corsOrigins.includes(origin) ? origin : null;
}

/** Sets CORS headers; answers preflights. Returns true when the response is done. */
export function handleCors(req, res) {
  const allowed = corsOriginFor(req);
  if (allowed) {
    res.setHeader('access-control-allow-origin', allowed);
    res.setHeader('access-control-expose-headers', 'retry-after, x-ratelimit-limit, x-ratelimit-remaining');
  }
  if (allowed !== '*') res.setHeader('vary', 'Origin');
  if (req.method === 'OPTIONS') {
    if (allowed) {
      res.setHeader('access-control-allow-methods', 'GET, POST, PUT, DELETE, OPTIONS');
      res.setHeader('access-control-allow-headers', 'content-type, authorization, x-api-key');
      res.setHeader('access-control-max-age', '600');
    }
    res.writeHead(allowed ? 204 : 403);
    res.end();
    return true;
  }
  return false;
}

/**
 * State-changing requests authenticated by cookie must come from our own
 * pages (or an allowed origin): SameSite=Strict already blocks most CSRF,
 * this also covers older browsers. Requests with no Origin header (curl,
 * devices) are not browser form posts and pass.
 */
export function originAllowedForCookieWrite(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  const host = req.headers['x-forwarded-host'] && config.trustProxy ? req.headers['x-forwarded-host'] : req.headers.host;
  try {
    if (new URL(origin).host === host) return true;
  } catch {
    return false;
  }
  return config.corsOrigins.includes(origin);
}

// ---- client IP -------------------------------------------------------------------

export function clientIp(req) {
  if (config.trustProxy) {
    // The left-most entry is what the first proxy saw. Behind one proxy
    // (Render, Fly) that is the client.
    const xff = req.headers['x-forwarded-for'];
    if (xff) {
      const first = String(xff).split(',')[0].trim();
      if (first) return first;
    }
    const real = req.headers['fly-client-ip'] || req.headers['x-real-ip'];
    if (real) return String(real).trim();
  }
  const ip = req.socket.remoteAddress || 'unknown';
  return ip.startsWith('::ffff:') ? ip.slice(7) : ip;
}

// ---- token buckets ------------------------------------------------------------------

/**
 * Token buckets keyed by string (IP, key id). Each key may burst up to
 * `burst` requests, refilling at `ratePerSec`. Idle buckets are swept, and
 * the map is capped so a flood of distinct IPs cannot grow it without bound.
 */
export class RateLimiter {
  constructor({ ratePerSec, burst = ratePerSec, maxKeys = 50000, name = 'rate' } = {}) {
    this.rate = ratePerSec;
    this.burst = burst;
    this.maxKeys = maxKeys;
    this.name = name;
    this.buckets = new Map();
    this.sweeper = setInterval(() => this.sweep(), 60000);
    this.sweeper.unref?.();
  }

  /** @returns {{ ok: boolean, remaining: number, retryAfterSec?: number, limit: number }} */
  take(key, cost = 1, now = Date.now()) {
    let b = this.buckets.get(key);
    if (!b) {
      if (this.buckets.size >= this.maxKeys) this.evictOldest();
      b = { tokens: this.burst, last: now };
      this.buckets.set(key, b);
    }
    b.tokens = Math.min(this.burst, b.tokens + ((now - b.last) / 1000) * this.rate);
    b.last = now;
    if (b.tokens >= cost) {
      b.tokens -= cost;
      return { ok: true, remaining: Math.floor(b.tokens), limit: this.rate };
    }
    return {
      ok: false,
      remaining: 0,
      limit: this.rate,
      retryAfterSec: Math.max(1, Math.ceil((cost - b.tokens) / this.rate)),
    };
  }

  forget(key) {
    this.buckets.delete(key);
  }

  sweep(now = Date.now()) {
    // A bucket idle long enough to be full again carries no state.
    const fullAfterMs = (this.burst / this.rate) * 1000;
    for (const [k, b] of this.buckets) if (now - b.last > fullAfterMs) this.buckets.delete(k);
  }

  evictOldest() {
    // Map iteration is insertion order: drop the oldest tenth.
    let n = Math.ceil(this.maxKeys / 10);
    for (const k of this.buckets.keys()) {
      this.buckets.delete(k);
      if (--n <= 0) break;
    }
  }
}

// ---- static files --------------------------------------------------------------------

/**
 * Map a URL path to a file under `root`, or null when it must not be served.
 * `path.join` + `startsWith(root)` is not enough: "/public-secret" starts
 * with "/public". Resolve, then require the relative path to stay inside root,
 * and refuse dotfiles (.env, .git) anywhere in the path.
 */
export function resolveStaticPath(root, urlPath) {
  let decoded;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return null; // malformed %-escapes
  }
  if (decoded.includes('\0')) return null;
  const rootAbs = path.resolve(root);
  const target = path.resolve(rootAbs, `.${path.posix.sep}${decoded.replace(/\\/g, '/')}`);
  const rel = path.relative(rootAbs, target);
  if (rel === '' ) return null; // the directory itself
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  if (rel.split(path.sep).some((part) => part.startsWith('.'))) return null;
  return target;
}

// ---- error bodies --------------------------------------------------------------------

/** 500 body: details only outside production (they are logged either way). */
export function internalErrorBody(err, requestId) {
  return config.isProduction
    ? { error: 'internal error', requestId }
    : { error: 'internal error', requestId, detail: String((err && err.message) || err) };
}
