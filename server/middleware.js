// Authentication, authorisation and rate limiting for every request.
//
// Who may do what:
//   anyone      GET /api/health, /api/config, /api/whoami, the pages and assets
//   dashboard   the read-only dashboard API (stream, network, roads, devices,
//               metrics, geofences, geofence events). Public, unless
//               DASHBOARD_PASSWORD is set; then it needs a login (password or
//               key), HTTP Basic auth with the password, or any admin/fleet key.
//   device key  POST /api/ingest (INGEST_API_KEYS, sent as x-api-key)
//   fleet key   the dashboard API filtered to its fleet, plus that fleet's
//               history, trips and webhooks
//   admin       everything else: simulator control, matcher tuning, geofence
//               writes, keys, users, pairing (ADMIN_TOKEN, sent as Bearer)
//   accounts    users signed in at /login with a username and password get
//               their account's role (admin, fleet or viewer); the role and
//               fleet are re-read from the database on every request
//
// Credentials are read from, in order: x-api-key, Authorization (Bearer
// <key> or Basic), the mm_key cookie (a key saved by the login page), the
// mm_session cookie (a signed password login), and ?apiKey= outside
// production. A credential that is present but wrong is a 401, never a
// silent downgrade to anonymous.
//
// "Open" auth mode (development, no keys configured, listening on loopback
// only) treats every request as admin; index.js warns loudly about it.

import { lookupKey, verifySession, signSession, safeEqual } from './auth.js';
import { config } from './config.js';
import { RateLimiter, clientIp, isHttps, originAllowedForCookieWrite } from './security.js';

let accounts = null; // server/accounts.js, set by index.js
export function setAccounts(a) {
  accounts = a;
}

const KEY_COOKIE = 'mm_key';
const SESSION_COOKIE = 'mm_session';

// Requests per second per key, by role. A key's bucket holds one second's
// worth, so short bursts up to the rate are fine.
export const RATE_LIMITS = { device: config.rateLimitIngestPerSec, fleet: 30, admin: 500 };

const ipLimiter = new RateLimiter({ ratePerSec: config.rateLimitIpPerSec, burst: config.rateLimitIpBurst, name: 'ip' });
const keyLimiters = Object.fromEntries(
  Object.entries(RATE_LIMITS).map(([role, rate]) => [role, new RateLimiter({ ratePerSec: rate, burst: rate, name: role })])
);
// Password guessing: LOGIN_ATTEMPTS_PER_MIN (default 10) per IP, and half
// that per username (so rotating IPs does not help against one account).
const LOGINS = config.loginAttemptsPerMin;
const loginLimiter = new RateLimiter({ ratePerSec: LOGINS / 60, burst: LOGINS, name: 'login' });
const userLoginLimiter = new RateLimiter({ ratePerSec: Math.max(1, LOGINS / 2) / 60, burst: Math.max(1, Math.ceil(LOGINS / 2)), name: 'login-user' });

// ---- route policy -----------------------------------------------------------------

const ALWAYS_PUBLIC = new Set(['/api/health', '/api/config', '/api/whoami']);
const DASHBOARD_READ = new Set([
  '/api/stream',
  '/api/network',
  '/api/roads',
  '/api/devices',
  '/api/metrics',
  '/api/geofences',
  '/api/geofence-events',
]);
const DEVICE_DETAIL = /^\/api\/devices\/[^/]+$/;
const DEVICE_HISTORY = /^\/api\/devices\/[^/]+\/(history|trips)$/;
const TRIP_ROUTE = /^\/api\/trips\/\d+(\/replay)?$/;

const isDashboardRead = (method, route) =>
  (method === 'GET' || method === 'HEAD') && (DASHBOARD_READ.has(route) || DEVICE_DETAIL.test(route));

/**
 * Whether `role` may call `method route`. role is 'admin' | 'fleet' |
 * 'device' | 'viewer' | null (anonymous). Fleet data filtering happens in the
 * handlers.
 */
export function permits(role, method, route) {
  if ((method === 'GET' || method === 'HEAD') && ALWAYS_PUBLIC.has(route)) return true;
  if (role === 'admin') return true;
  if (isDashboardRead(method, route)) {
    if (role === 'fleet' || role === 'viewer') return true;
    if (role === null) return !config.dashboardPassword;
    return false; // device keys only ingest
  }
  if (role === 'device') return method === 'POST' && route === '/api/ingest';
  // Signed-in read-only users (dashboard password or a viewer account) may
  // also read stored history, which anonymous visitors cannot.
  if (role === 'viewer' && method === 'GET' && (DEVICE_HISTORY.test(route) || TRIP_ROUTE.test(route))) return true;
  if (role === 'fleet') {
    if (method === 'GET' && (DEVICE_HISTORY.test(route) || TRIP_ROUTE.test(route))) return true;
    // Webhooks for their own fleet (the handlers enforce the fleet).
    if (route === '/api/webhooks' && (method === 'GET' || method === 'POST')) return true;
    if (method === 'DELETE' && /^\/api\/webhooks\/[^/]+$/.test(route)) return true;
    if (method === 'GET' && /^\/api\/webhooks\/[^/]+\/test$/.test(route)) return true;
    return false;
  }
  return false;
}

// ---- helpers ------------------------------------------------------------------------

function sendJson(res, code, body, headers = {}) {
  const data = JSON.stringify(body);
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(data),
    'cache-control': 'no-store',
    ...headers,
  });
  res.end(data);
}

function readCookie(req, name) {
  const header = req.headers.cookie;
  if (!header) return null;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) {
      try {
        return decodeURIComponent(part.slice(i + 1).trim());
      } catch {
        return null;
      }
    }
  }
  return null;
}

function cookie(req, name, value, maxAgeSec) {
  const secure = isHttps(req) ? '; Secure' : '';
  return `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSec}${secure}`;
}

const clearCookie = (name) => `${name}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`;

function authFor(record, via) {
  // The full key is never passed around; id + masked prefix identify it.
  return {
    role: record.role,
    fleetId: record.fleetId,
    key: `${record.prefix}…`,
    keyId: record.id,
    internal: !!record.internal,
    via,
  };
}

/**
 * The credential on a request, if any.
 * @returns {{ auth: object|null, invalid: boolean, via: string|null }}
 */
export function identify(req, url) {
  const xKey = req.headers['x-api-key'];
  if (xKey) {
    const r = lookupKey(String(xKey).trim());
    return r ? { auth: authFor(r, 'x-api-key'), invalid: false, via: 'x-api-key' } : { auth: null, invalid: true, via: 'x-api-key' };
  }
  const header = req.headers.authorization;
  if (header) {
    const bearer = /^Bearer\s+(\S+)$/i.exec(header);
    if (bearer) {
      const r = lookupKey(bearer[1]);
      return r ? { auth: authFor(r, 'bearer'), invalid: false, via: 'bearer' } : { auth: null, invalid: true, via: 'bearer' };
    }
    const basic = /^Basic\s+(\S+)$/i.exec(header);
    if (basic) {
      let pass = '';
      try {
        const decoded = Buffer.from(basic[1], 'base64').toString('utf8');
        pass = decoded.slice(decoded.indexOf(':') + 1);
      } catch {
        /* treated as a wrong password */
      }
      if (config.dashboardPassword && pass && safeEqual(pass, config.dashboardPassword)) {
        return { auth: { role: 'viewer', fleetId: null, via: 'basic' }, invalid: false, via: 'basic' };
      }
      const r = lookupKey(pass);
      return r ? { auth: authFor(r, 'basic'), invalid: false, via: 'basic' } : { auth: null, invalid: true, via: 'basic' };
    }
    return { auth: null, invalid: true, via: 'authorization' };
  }
  const cookieKey = readCookie(req, KEY_COOKIE);
  if (cookieKey) {
    const r = lookupKey(cookieKey);
    // A stale cookie (key revoked, server restarted with a new admin key)
    // is not an error for a page view: carry on anonymous and clear it.
    if (r) return { auth: authFor(r, 'cookie'), invalid: false, via: 'cookie' };
    return { auth: null, invalid: false, via: 'stale-cookie' };
  }
  const session = verifySession(readCookie(req, SESSION_COOKIE));
  if (session && session.userId) {
    // A user account: the live row decides, so disabling, a role change or a
    // password change takes effect on the next request.
    const u = accounts && accounts.sessionUser(session.userId, session.ver);
    if (!u) return { auth: null, invalid: false, via: 'stale-session' };
    return {
      auth: { role: u.role, fleetId: u.fleet_id || null, via: 'session', userId: u.id, username: u.username, displayName: u.display_name },
      invalid: false,
      via: 'session',
    };
  }
  if (session) return { auth: { role: session.role, fleetId: session.fleetId, via: 'session' }, invalid: false, via: 'session' };
  if (!config.isProduction) {
    const q = url.searchParams.get('apiKey');
    if (q) {
      const r = lookupKey(q);
      return r ? { auth: authFor(r, 'query'), invalid: false, via: 'query' } : { auth: null, invalid: true, via: 'query' };
    }
  }
  return { auth: null, invalid: false, via: null };
}

function limited(res, result, what) {
  sendJson(
    res,
    429,
    { error: `rate limit exceeded (${what})`, limitPerSec: Math.round(result.limit * 100) / 100, retryAfterSec: result.retryAfterSec },
    {
      'retry-after': String(result.retryAfterSec),
      'x-ratelimit-limit': String(result.limit),
      'x-ratelimit-remaining': '0',
    }
  );
  return false;
}

// ---- the middleware ---------------------------------------------------------------------

/**
 * Runs before every route. Returns true when the request may continue (with
 * req.auth set, or null for anonymous), false when a response was sent.
 */
export function authMiddleware(req, res, url) {
  const route = url.pathname;
  const ip = clientIp(req);
  req.clientIp = ip;

  if (req.method === 'OPTIONS') return true; // CORS preflight: no credentials

  // Pages and assets.
  if (!route.startsWith('/api/')) return pageAccess(req, res, url, ip);

  const found = identify(req, url);
  if (found.via === 'stale-cookie') res.setHeader('set-cookie', clearCookie(KEY_COOKIE));
  if (found.via === 'stale-session') res.setHeader('set-cookie', clearCookie(SESSION_COOKIE));
  if (found.invalid) {
    sendJson(res, 401, { error: 'invalid or revoked API key' }, { 'www-authenticate': 'Bearer' });
    return false;
  }
  let who = found.auth;
  if (!who && config.authMode === 'open') who = { role: 'admin', fleetId: null, via: 'open-mode', open: true };

  // Per-IP limit for everything but the built-in simulator, which posts from
  // loopback on behalf of every simulated vehicle.
  if (!(who && who.internal)) {
    const r = ipLimiter.take(ip);
    if (!r.ok) return limited(res, r, 'per IP');
  }
  // Per-key limit.
  if (who && who.keyId && keyLimiters[who.role]) {
    const r = keyLimiters[who.role].take(who.keyId);
    if (!r.ok) return limited(res, r, `per ${who.role} key`);
    res.setHeader('x-ratelimit-limit', String(r.limit));
    res.setHeader('x-ratelimit-remaining', String(r.remaining));
  }

  const role = who ? who.role : null;
  // One-time password links and phone pairing codes: public (the token is
  // the credential), rate limited like sign-in.
  if (route === '/api/account/reset' || route === '/api/account/reset/check' || route === '/api/pair/claim') {
    const rl = loginLimiter.take(ip);
    if (!rl.ok) return limited(res, rl, 'sign-in attempts');
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'use POST' });
      return false;
    }
    req.auth = who;
    return true;
  }
  // Your own account (change password): any signed-in user account.
  const accountRoute = route.startsWith('/api/account/');
  if (accountRoute && !(who && who.userId)) {
    sendJson(res, who ? 403 : 401, { error: 'sign in with a user account (username and password) first' });
    return false;
  }
  if (!accountRoute && !permits(role, req.method, route)) {
    if (!who) {
      sendJson(res, 401, {
        error: config.dashboardPassword
          ? 'sign in required (DASHBOARD_PASSWORD is set): log in at /login, or send an API key'
          : 'API key required: send x-api-key: <key> or Authorization: Bearer <key>',
      }, { 'www-authenticate': 'Bearer' });
    } else {
      sendJson(res, 403, { error: `${role === 'viewer' ? 'a dashboard login' : `a ${role} key`} cannot ${req.method} ${route}` });
    }
    return false;
  }

  // Cookie-authenticated writes must come from our own pages (CSRF).
  const write = !['GET', 'HEAD', 'OPTIONS'].includes(req.method);
  if (write && who && (who.via === 'cookie' || who.via === 'session') && !originAllowedForCookieWrite(req)) {
    sendJson(res, 403, { error: 'cross-site request refused' });
    return false;
  }

  req.auth = who;
  return true;
}

/** Guard for pages: login/logout, the password wall, the legacy ?apiKey= link. */
function pageAccess(req, res, url, ip) {
  const route = url.pathname;

  if (route === '/logout') {
    res.writeHead(302, { 'set-cookie': [clearCookie(KEY_COOKIE), clearCookie(SESSION_COOKIE)], location: '/' });
    res.end();
    return false;
  }
  if (route === '/login') {
    if (req.method === 'POST') {
      handleLogin(req, res, url, ip);
      return false;
    }
    if (req.method === 'GET' || req.method === 'HEAD') {
      sendLoginPage(res, { next: safeNext(url.searchParams.get('next')) });
      return false;
    }
  }

  // The per-IP limit covers pages too (cheap insurance against scraping loops).
  const r = ipLimiter.take(ip);
  if (!r.ok) return limited(res, r, 'per IP');

  // Development convenience: /?apiKey=<key> stores the key in a cookie and
  // redirects to the clean URL. Disabled in production: keys in URLs end up
  // in proxy logs and browser history.
  const given = url.searchParams.get('apiKey');
  if (given && req.method === 'GET' && !config.isProduction) {
    const record = lookupKey(given);
    if (!record) {
      sendLoginPage(res, { error: 'That key is not valid (the server may have restarted with a new admin key).', status: 401 });
      return false;
    }
    url.searchParams.delete('apiKey');
    res.writeHead(302, {
      'set-cookie': cookie(req, KEY_COOKIE, given, config.sessionHours * 3600),
      location: url.pathname + url.search,
    });
    res.end();
    return false;
  }

  // Password wall for the dashboard page itself.
  if (config.dashboardPassword && isDashboardPage(route) && (req.method === 'GET' || req.method === 'HEAD')) {
    const found = identify(req, url);
    const ok = found.auth && ['viewer', 'admin', 'fleet'].includes(found.auth.role);
    if (!ok) {
      res.writeHead(302, { location: `/login?next=${encodeURIComponent(route + url.search)}` });
      res.end();
      return false;
    }
  }
  return true;
}

// The landing page and the tracker carry no fleet data and stay public; the
// analytics in the same page fetch data only after the gate in public/js/main.js.
const DASHBOARD_PAGES = new Set(['/dashboard', '/dashboard.html', '/pair.html']);
function isDashboardPage(route) {
  return DASHBOARD_PAGES.has(route);
}

/** Only same-site paths: never redirect to another host after login. */
function safeNext(next) {
  if (typeof next !== 'string' || !next.startsWith('/') || next.startsWith('//') || next.includes('\\')) return '/dashboard';
  return next.slice(0, 512);
}

function handleLogin(req, res, url, ip) {
  const r = loginLimiter.take(ip);
  if (!r.ok) {
    sendLoginPage(res, { error: `Too many attempts. Try again in ${r.retryAfterSec} s.`, status: 429, headers: { 'retry-after': String(r.retryAfterSec) } });
    return;
  }
  if (!originAllowedForCookieWrite(req)) {
    sendLoginPage(res, { error: 'Cross-site login refused.', status: 403 });
    return;
  }
  let size = 0;
  const chunks = [];
  req.on('data', (c) => {
    size += c.length;
    if (size > 8192) req.destroy();
    else chunks.push(c);
  });
  req.on('end', async () => {
    const form = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
    const next = safeNext(form.get('next'));
    const username = (form.get('username') || '').trim().toLowerCase();
    const password = form.get('password') || '';

    // Username + password: a user account.
    if (username) {
      const ru = userLoginLimiter.take(username);
      if (!ru.ok) {
        sendLoginPage(res, { error: `Too many attempts for this account. Try again in ${ru.retryAfterSec} s.`, status: 429, next, username });
        return;
      }
      const u = accounts ? await accounts.verifyLogin(username, password).catch(() => null) : null;
      if (!u) {
        sendLoginPage(res, { error: 'Wrong username or password, or the account is disabled.', status: 401, next, username });
        return;
      }
      res.writeHead(303, {
        'set-cookie': [
          cookie(req, SESSION_COOKIE, signSession(u.role, u.fleet_id, config.sessionHours, { id: u.id, ver: u.session_ver }), config.sessionHours * 3600),
          clearCookie(KEY_COOKIE),
        ],
        location: next,
      });
      res.end();
      return;
    }

    // Otherwise the single field: the dashboard password or an API key.
    const secret = (form.get('secret') || '').trim();
    if (config.dashboardPassword && secret && safeEqual(secret, config.dashboardPassword)) {
      res.writeHead(303, {
        'set-cookie': cookie(req, SESSION_COOKIE, signSession('viewer'), config.sessionHours * 3600),
        location: next,
      });
      res.end();
      return;
    }
    const record = secret ? lookupKey(secret) : null;
    if (record && (record.role === 'admin' || record.role === 'fleet')) {
      res.writeHead(303, { 'set-cookie': cookie(req, KEY_COOKIE, secret, config.sessionHours * 3600), location: next });
      res.end();
      return;
    }
    sendLoginPage(res, {
      error: record ? 'Device keys can only send fixes; use an admin or fleet key.' : secret ? 'Wrong password or key.' : 'Enter your username and password.',
      status: 401,
      next,
      openKey: !!secret,
    });
  });
}

function sendLoginPage(res, { error = null, status = 200, next = '/dashboard', headers = {}, username = '', openKey = false } = {}) {
  const body = LOGIN_PAGE(error, next, username, openKey);
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    ...headers,
  });
  res.end(body);
}

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const LOGIN_PAGE = (error, next, username = '', openKey = false) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#05070d">
<title>Sign in · MapMatch</title>
<link rel="icon" href="/icons/icon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/css/base.css">
<style>
  body{display:grid;place-items:center;padding:16px}
  .box{width:min(400px,100%);padding:28px;display:grid;gap:16px}
  form{display:grid;gap:14px}
  .brand{display:flex;align-items:center;gap:10px;font:700 13px/1 var(--sans);letter-spacing:.26em;color:var(--text)}
  .brand svg{width:26px;height:26px;padding:4px;border-radius:8px;color:var(--cyan);background:rgba(0,229,255,.08);border:1px solid rgba(0,229,255,.25)}
  h1{font-size:22px;margin-top:4px}
  p{color:var(--muted);font-size:14px}
  .btn{width:100%;min-height:44px}
  details{border-top:1px solid var(--line);padding-top:14px}
  summary{cursor:pointer;color:var(--muted);font-size:13px}
  details form{margin-top:12px}
</style></head><body>
<div class="bg-atmos" aria-hidden="true"></div>
<main class="box glass">
  <span class="brand"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 18.5 8.5 9l5 6.5L21 4.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/><circle cx="8.5" cy="9" r="2.1" fill="currentColor"/></svg>MAPMATCH</span>
  <h1>Sign in</h1>
  ${error ? `<p class="notice error" role="alert">${esc(error)}</p>` : ''}
  <form method="post" action="/login">
    <input type="hidden" name="next" value="${esc(next)}">
    <label class="field" for="username">Username
      <input id="username" name="username" autocomplete="username" autocapitalize="none" spellcheck="false" value="${esc(username)}" ${openKey ? '' : 'autofocus'}>
    </label>
    <label class="field" for="password">Password
      <input id="password" name="password" type="password" autocomplete="current-password">
    </label>
    <button class="btn btn-primary" type="submit">Sign in</button>
  </form>
  <details${openKey ? ' open' : ''}>
    <summary>${config.dashboardPassword ? 'Use the dashboard password or an API key' : 'Use an admin or fleet API key'}</summary>
    <form method="post" action="/login">
      <input type="hidden" name="next" value="${esc(next)}">
      <label class="field" for="secret">${config.dashboardPassword ? 'Dashboard password or API key' : 'API key'}
        <input id="secret" name="secret" type="password" autocomplete="off" ${openKey ? 'autofocus' : ''}>
      </label>
      <button class="btn" type="submit">Sign in with key</button>
    </form>
  </details>
  <p>Forgot your password? Ask your administrator for a reset link.</p>
  <p><a href="/">Back to the start page</a></p>
</main></body></html>`;

/** Forget a revoked key's rate-limit bucket. */
export function dropBucket(keyId) {
  for (const l of Object.values(keyLimiters)) l.forget(keyId);
}

export const _limiters = { ipLimiter, keyLimiters, loginLimiter };
