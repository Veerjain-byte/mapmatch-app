# Security

## Reporting a problem

Please do not open a public issue for a security problem. Email
trivediyash154@gmail.com with a description, the steps to reproduce it and the
version (commit) you tested. You should get a reply within a week.

## Security model

MapMatch Analytics handles live vehicle positions, which are personal data
when the vehicle is someone's phone or car. The defaults aim to keep a fresh
deployment from leaking or accepting data it should not.

**Credentials**

- Devices send fixes with a static ingest key (`INGEST_API_KEYS`, `x-api-key`
  header). Admin actions need `ADMIN_TOKEN`. Production refuses to start
  without both, and keys shorter than 16 characters are rejected.
- User accounts are created by an admin only (no public sign-up). Passwords
  are hashed with scrypt (random salt, N=32768), at least 10 characters and
  must not contain the username. A wrong username takes as long to reject as
  a wrong password. Sessions are HMAC-signed and carry a per-user version,
  so disabling a user or changing their password or role ends every session.
- API keys created at runtime are persisted as SHA-256 hashes only; the full
  key is shown once, at creation.
- Keys are held and looked up by SHA-256 hash, never as plain text. Revoking
  a key from environment variables is stored by hash and survives restarts;
  the last admin credential cannot be revoked. The password and HTTP Basic
  checks use a constant-time comparison.
- Password reset and setup links are created by an admin only. The token is
  random (32 bytes), sent in the URL fragment so it stays out of logs, stored
  as a SHA-256 hash, valid 24 hours, single use, and replaced when a new one
  is issued. Redeeming it ends the user's other sessions.
- The dashboard is read-only for anonymous visitors unless
  `DASHBOARD_PASSWORD` is set, in which case the dashboard and its read API
  need a login. **Anyone who can open an unprotected dashboard can watch live
  positions**: set a password for real fleets.
- Login cookies are HMAC-signed, `HttpOnly`, `SameSite=Strict`, `Secure` on
  HTTPS, and expire after `SESSION_HOURS`. Cookie-authenticated writes from
  another origin are refused. Keys in URLs (`?apiKey=`) work in development
  only.
- In development with no keys and a loopback address, the server runs in
  "open mode" (everyone is admin). It never does this on a network-reachable
  address or in production.

**Abuse limits**

- Token-bucket rate limits per client IP and per key (429 with
  `Retry-After`), a login attempt limit, caps on SSE connections (total and per
  IP), on tracked devices, on request body size and on fixes per request.
- Live tuning values are clamped to safe ranges.
- Set `TRUST_PROXY=1` only behind a proxy you control; otherwise clients could
  spoof `X-Forwarded-For` to dodge per-IP limits.

**Browser hardening**

- Content-Security-Policy with `script-src 'self'` (no inline scripts, no CDN:
  fonts are self-hosted), plus `X-Content-Type-Options`, `X-Frame-Options:
  DENY`, `Referrer-Policy`, `Permissions-Policy` (geolocation only for this
  origin), `Cross-Origin-Opener-Policy`, and HSTS on HTTPS.
- CORS is off unless `CORS_ORIGINS` lists allowed origins; cross-origin calls
  never carry cookies.
- The service worker never caches `/api/*`.

**Server**

- Static files are resolved with a strict path check (no traversal, no
  dotfiles, no NUL bytes).
- In production, 500 responses carry only a request id; details go to the log.
- Webhook targets on private, loopback and link-local addresses (including
  cloud metadata endpoints) are refused in production, checked on the address
  actually connected to, which also covers DNS rebinding. Deliveries are
  HMAC-signed.
- The Docker image runs as a non-root user.

## Known gaps

- The tracker page stores its ingest key in the browser's `localStorage`.
  Give each phone its own key so one can be revoked alone; static
  `INGEST_API_KEYS` can be revoked on the Admin page (saved across restarts).
- `webhooks.json` holds signing secrets in plain text on the data volume.
- There is no audit log of admin actions beyond the server log.
- Rate limits are per process and reset on restart.
