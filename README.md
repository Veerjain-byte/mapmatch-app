# MapMatch Analytics

Live GPS map matching as a small self-hosted web product. Phones and trackers
send fixes; a streaming hidden Markov model snaps each one onto the
OpenStreetMap road network and scores how confident it is; geofences raise
enter, exit and dwell events; the analytics app and a phone tracker run in
any browser, including on a phone.

```bash
npm install                  # one native dependency: better-sqlite3
tools/bootstrap-data.sh      # first time only: download OSM and build the Pune road network
npm start                    # http://127.0.0.1:4173
npm test                     # node:test suite, about 10 s
```

Node 20 or newer. One process, one SQLite file, one road network cache.

---

## Contents

- [Architecture](#architecture)
- [Pages](#pages)
- [Configuration](#configuration)
- [API reference](#api-reference)
- [Geofencing](#geofencing)
- [Phones: tracker page, PWA and Android SDK](#phones-tracker-page-pwa-and-android-sdk)
- [Deploying](#deploying)
- [Tests and measured accuracy](#tests-and-measured-accuracy)
- [The matcher and the confidence score](#the-matcher-and-the-confidence-score)
- [Webhooks](#webhooks)
- [Optional: MySQL history and the Redis scaled setup](#optional-mysql-history-and-the-redis-scaled-setup)
- [Changes to existing API behaviour](#changes-to-existing-api-behaviour)
- [Known limits](#known-limits)
- [Repository layout](#repository-layout)

## Architecture

```
  phones (/tracker, Android SDK)   trackers, scripts, the built-in simulator
                 \                   /
                  \  POST /api/ingest (x-api-key)
                   v                v
 +----------------------------------------------------------------------+
 |  server/index.js  (one Node process, plain http, no framework)        |
 |                                                                      |
 |  middleware.js  auth (keys, admin token, dashboard password),        |
 |                 rate limits, CORS, security headers                  |
 |        |                                                             |
 |        v                                                             |
 |  matcher.js  HMM per device  ->  geofence.js  enter / exit / dwell   |
 |  (network.js: road graph,        (hysteresis, confirmation,          |
 |   spatial grid, routing)          confidence gate)                   |
 |        |                                 |                           |
 |        +----------> SSE hub <------------+----> webhooks.js (signed) |
 |        |          /api/stream                                        |
 |        v                                                             |
 |  db.js  SQLite (WAL): zones, geofence events, devices, recent fixes  |
 |  mysql.js  optional long-term history and trips (DATABASE_URL)       |
 +----------------------------------------------------------------------+
        |  static files (public/), service worker, self-hosted fonts
        v
  browsers:  /  landing + analytics (one page)     /tracker
```

- **Road network.** Built from an OpenStreetMap `.osm.pbf` extract into a JSON
  cache (`OSM_CACHE`) the first time, then loaded in a few seconds at start.
  `tools/bootstrap-data.sh` downloads the Geofabrik Western India extract and
  clips it to Pune by default (`OSM_BBOX` picks another area).
- **State.** Live HMM state per device lives in memory. Zones, geofence
  events, device metadata and the last 24 h of fixes live in SQLite, so they
  survive restarts. The matcher's in-flight state does not: after a restart
  each device's next fix starts a fresh track.
- **One instance.** Tracks, SSE clients and rate-limit buckets are per process,
  so run exactly one instance and scale up, not out (see
  [docs/DEPLOY.md](docs/DEPLOY.md)).

## The web app

`/` is a single-page app: the landing page and the analytics live in one
document (`public/index.html`), so **Launch Analytics** fades into the
dashboard without a reload. `/dashboard` opens the same page straight into the
analytics. Views are addressed by hash:

| View | URL | What it shows |
| --- | --- | --- |
| Landing | `/` | Product overview, an animated map-matching illustration, and this server's live numbers (from `/api/metrics`) |
| Overview | `/dashboard#/overview` | KPI cards (segment accuracy, matched fixes, snap error, confidence, p95 latency, with 60 s trends), throughput, confidence distribution, vehicles needing attention, geofence events |
| Live Analytics | `#/live` | The live map: raw GPS (muted), matched trajectory (cyan), current positions (the selected vehicle pulses), road network, zones; vehicle list, trip history and replay, zone drawing (admin), inspector with candidate roads and confidence breakdown |
| Simulator | `#/simulator` | Start, pause and reset the built-in fleet; sliders for vehicles, speed-up, GPS noise, sampling interval, outliers, dropouts; urban-canyon toggle (admin) |
| Validation | `#/validation` | Segment accuracy against simulator ground truth, snap error, confidence, latency, throughput and unmatched rate over the last 10 minutes; snap distance distribution; live matcher tuning (admin) |
| System | `#/system` | Interactive pipeline diagram (GPS data, preprocessing, map matcher, road network, analytics) with live facts per stage, server health, device onboarding, access and limits |

Other pages: `/tracker` (phone browser as a GPS source; needs HTTPS),
`/pair.html` (admin: pair a phone browser or an Android SDK app by QR code), and
`/login`, `/logout`.

**Design.** Dark-first, minimal, one accent (cyan `#00e5ff`) for interaction
and the matched trajectory, violet used sparingly. Inter and JetBrains Mono
are self-hosted in `public/fonts/` (OFL), so nothing loads from a font CDN.
No UI framework, chart or animation library: charts are a 4 kB canvas module
(`public/js/charts.js`), animation is CSS plus `requestAnimationFrame`. The
live map renders only while it is on screen.

**Accessibility.** Keyboard access throughout (map: focus it, then arrows
pan, `+`/`-` zoom, `0` resets; vehicle rows and pipeline stages are buttons
and tabs), visible focus rings, labelled icon buttons with tooltips, AA
contrast for text, and `prefers-reduced-motion` turns off the ambient
animation, fly-to motion and pulses. Every panel has loading, empty and error
states; when the live stream drops, the status reads **Offline**, a banner
says the data is stale and the panels dim until it reconnects.

**Layouts.** Desktop and laptop get floating panels over the map; under
900 px the vehicle panel becomes a draggable bottom sheet (with the inspector
as a tab) and the navbar folds into a menu; phones get single-column cards
and full-width hero buttons. No view scrolls sideways at 375 px.

The live map is drawn on a canvas by `public/js/map.js`; basemap tiles come
from `BASEMAP_TILE_URL` (OpenStreetMap by default, `off` for none).

## Configuration

Everything is set with environment variables. The server does not read `.env`
files itself; use your host's settings page, `docker run -e`, or `set -a; .
./.env; set +a`. [`.env.example`](.env.example) documents every variable. The
ones that matter most:

| Variable | Default | Purpose |
| --- | --- | --- |
| `NODE_ENV` | `development` | `production` binds `0.0.0.0`, requires keys, hides error details, turns the simulator off |
| `HOST` / `PORT` | `127.0.0.1` (dev), `0.0.0.0` (prod) / `4173` | Listen address. The Docker image uses port 8080 |
| `PUBLIC_URL` | derived | The address people and phones use; printed links and phone pairing |
| `TRUST_PROXY` | `0` | `1` behind a proxy you control, so rate limits see the real client IP |
| `INGEST_API_KEYS` | none | **Required in production.** Comma-separated keys devices send as `x-api-key`, 16+ characters each |
| `ADMIN_TOKEN` | none | **Required in production.** Bearer token for admin actions, 16+ characters |
| `DASHBOARD_PASSWORD` | none | When set, the dashboard and its read API need this password or a key. When unset they are public and read-only |
| `SESSION_SECRET` | from `ADMIN_TOKEN` | Signs login cookies |
| `CORS_ORIGINS` | none (same origin) | Other sites allowed to call the API from a browser |
| `OSM_CACHE` | `./network-cache.json` | Road network cache |
| `OSM_PBF`, `OSM_BBOX` | none | Extract to build the cache from, and the clip box |
| `BOOTSTRAP_ON_START` | `0` | `1` downloads and builds the network on first boot (the Docker deploys use this) |
| `DB_PATH` | `./data/mapmatch.db` | SQLite file; put it on a persistent volume |
| `FIX_RETENTION_HOURS` / `GEOFENCE_EVENT_RETENTION_DAYS` | `24` / `90` | Pruning |
| `SIM_ENABLED` | on in dev, off in prod | Built-in synthetic fleet |
| `SIM_DEMO_ZONES` | `1` | Three demo zones when the simulator runs and no zones exist |
| `GEOFENCE_BUFFER_M` / `GEOFENCE_CONFIRM_FIXES` | `30` / `2` | Geofence hysteresis band and confirmation count |
| `GEOFENCE_MIN_CONFIDENCE` | `0.4` | Matched fixes below this confidence are ignored by geofencing |
| `RATE_LIMIT_IP_PER_SEC` / `RATE_LIMIT_IP_BURST` | `20` / `60` | Per client IP |
| `RATE_LIMIT_INGEST_PER_SEC` | `100` | Per ingest key |
| `MAX_SSE_CLIENTS` / `MAX_SSE_PER_IP` | `100` / `10` | Live stream connection caps |
| `MAX_DEVICES` / `TRACK_TTL_MIN` | `5000` / `60` | Tracks held in memory |
| `INGEST_BODY_LIMIT` / `INGEST_MAX_FIXES` | 1 MB / `5000` | Per ingest request |
| `BASEMAP_TILE_URL` | OpenStreetMap raster | Dashboard basemap, or `off` |
| `WEBHOOK_ALLOW_PRIVATE` | `admin` (dev), `0` (prod) | Who may point webhooks at private addresses |
| `DATABASE_URL` | none | Optional MySQL for long-term history and trips |

**Auth modes.** In development with no keys configured and a loopback
`HOST`, every request is treated as admin ("open mode", logged loudly at
start). With no keys and a network-reachable `HOST`, the server generates a
one-off admin key and prints it. In production it refuses to start without
`ADMIN_TOKEN` and `INGEST_API_KEYS`.

## API reference

All responses are JSON. Errors look like `{"error": "..."}` with `400` bad
input, `401` missing or wrong credentials, `403` role not allowed, `404`,
`413` body too large, `429` rate limited (with `Retry-After`), `503` still
starting. In production a `500` carries only a request id, never a stack trace.

### Authentication

| Credential | How to send it | Grants |
| --- | --- | --- |
| User account (username + password) | `/login` form (signed `mm_session` cookie) | Its role: **admin** (everything), **fleet** (one fleet's data, history and webhooks) or **viewer** (all vehicles, read-only, including history) |
| Ingest key (one of `INGEST_API_KEYS`) | `x-api-key: <key>` or `Authorization: Bearer <key>` | `POST /api/ingest` only |
| Admin token (`ADMIN_TOKEN`) | `Authorization: Bearer <token>` or `x-api-key` | Everything |
| Fleet key (`mm_fleet_...`, from `POST /api/keys`) | Same | Read access filtered to one fleet, plus history, trips and that fleet's webhooks |
| Device key (`mm_device_...`, from `POST /api/keys` or `/api/pair`) | Same | `POST /api/ingest`, optionally pinned to one fleet |
| Dashboard password | `/login` form (signed `mm_session` cookie) or HTTP Basic | Dashboard read access |

**User accounts.** An admin creates them on the **Admin** page
(`/dashboard#/admin`); there is no public sign-up. Passwords are hashed with
scrypt (salted, 32 MB cost) in SQLite, and the session cookie carries a
per-user version: disabling a user, changing their role or fleet, or setting
a new password signs them out everywhere on their next request. Users change
their own password from the account menu (top right). There is no email
reset: a user who forgets their password asks an admin, who clicks **Reset
link** on the Admin page and sends them the link (`/reset#...`, valid 24 h,
works once; the token is in the URL fragment, so it never reaches server
logs). New users can be created with **Send a setup link instead** so the
admin never knows their password. Links use `PUBLIC_URL` when it is set.
The first time, sign
in with `ADMIN_TOKEN` (the "Use an admin or fleet API key" option on the
sign-in page), create an admin account for yourself, and use that from then
on. Sign-in is rate limited to `LOGIN_ATTEMPTS_PER_MIN` (default 10) per IP
and half that per username.

**API keys** created on the Admin page, with `POST /api/keys` or by phone
pairing are saved in SQLite as SHA-256 hashes (the key itself is shown once
and never stored), so they keep working after a restart; revoking one is
permanent. Keys from environment variables (`ADMIN_TOKEN`, `INGEST_API_KEYS`,
`FLEET_API_KEYS`) are listed as "Server config": revoking one is also saved
(by hash) and survives restarts, and **Restore** on the Admin page undoes it.
The server refuses (409) to revoke the last admin credential when no other
admin key or active admin user exists.

**Fleet scope.** Fleet users and fleet keys see only their fleet: devices,
events, history, and the Overview KPIs and charts (`/api/metrics` and the
stream's `metrics` are computed from that fleet's fixes only).

Signing in at `/login` with an admin or fleet key stores it in an HttpOnly
`SameSite=Strict` cookie so the dashboard works; cookie-authenticated writes
from another origin are refused. `?apiKey=` in the URL is accepted in
development only.

Public without credentials: `/api/health`, `/api/config`, `/api/whoami`, and,
unless `DASHBOARD_PASSWORD` is set, the dashboard read routes (`/api/stream`,
`/api/network`, `/api/roads`, `/api/devices`, `/api/devices/:id`,
`/api/metrics`, `/api/geofences`, `/api/geofence-events`).

### Routes

| Route | Access | Purpose |
| --- | --- | --- |
| `POST /api/ingest` | ingest / device / admin | Fixes in: one object, an array, or NDJSON. `?verbose=1` returns full match results |
| `GET /api/stream` | dashboard read | Server-sent events, see below |
| `GET /api/network` | dashboard read | Road geometry for the renderer |
| `GET /api/roads?minLat=&minLon=&maxLat=&maxLon=&z=` | dashboard read | Street-level detail for a view |
| `GET /api/devices` | dashboard read | Live summary per device. `?known=1` adds devices stored in SQLite |
| `GET /api/devices/:id` | dashboard read | Trail, raw fixes, candidates and stats; falls back to SQLite history after a restart |
| `GET /api/devices/:id/history` | fleet / admin | Recent matched fixes as GeoJSON |
| `GET /api/metrics` | dashboard read | Rolling 60 s pipeline metrics; fleet callers get their fleet's numbers and `fleet` is set |
| `GET /api/geofences` | dashboard read | `{zones: [...]}` |
| `POST /api/geofences` | admin | Create a zone |
| `GET/PUT/DELETE /api/geofences/:id` | read / admin / admin | One zone |
| `GET /api/geofence-events` | dashboard read | Stored events, filters below |
| `POST/GET /api/webhooks`, `DELETE /api/webhooks/:id`, `GET /api/webhooks/:id/test` | fleet / admin | [Webhooks](#webhooks) |
| `POST /api/matcher/config` | admin | Live tuning; values are clamped and the applied values returned |
| `POST /api/sim/{start,stop,reset,config,demo-zones}` | admin | Simulator control |
| `POST/GET /api/keys`, `DELETE /api/keys/:id` | admin | Create, list (masked) and revoke fleet, device and admin keys (saved across restarts) |
| `GET/POST /api/users`, `PATCH/DELETE /api/users/:id` | admin | User accounts: `{username, password, role, fleetId?, displayName?}`; PATCH also takes `disabled` and a new `password` |
| `GET /api/fleets` | admin | Fleet names seen in devices, users and keys, with counts |
| `POST /api/account/password` | any user account | Change your own password: `{current, next}` |
| `POST /api/users` with `setupLink: true` | admin | Create a user without a password; the response has `setupUrl` |
| `POST /api/users/:id/reset-link` | admin | One-time password link for that user: `{url, expiresAt}` (24 h) |
| `POST /api/account/reset/check`, `POST /api/account/reset` | public, rate limited | Used by `/reset`: `{token}` returns the username; `{token, password}` sets the password |
| `GET /api/keys/revoked`, `POST /api/keys/revoked/:id/restore` | admin | Revoked server-config keys and undoing a revocation |
| `GET /api/pair` | admin | New device key plus a `mapmatch://pair` link and QR for the Android SDK |
| `GET /api/pair?mode=web` | admin | One-time phone pairing code (15 min) and a QR for `/tracker#pair=<code>`; no key in the response |
| `POST /api/pair/claim` | public, rate limited | `{code}` → `{key, keyId, deviceId, fleetId}`, once per code |
| `GET /api/confidence-model` | admin | Active confidence model and its scores |
| `GET /api/config` | public | Map style, tile, routing URLs and auth mode for the pages |
| `GET /api/whoami` | public | `{role, fleetId, via, authMode, dashboardPasswordRequired}` |
| `GET /api/health` | public | `200 {"ok":true,"status":"ok",...}` when ready; `503` with `status: "loading"` while the network loads |

A fix:

```json
{ "deviceId": "van-7", "ts": 1780000000000, "lat": 18.5204, "lon": 73.8567,
  "speed": 11.2, "heading": 84, "accuracy": 9, "meta": { "fleet": "Delivery" } }
```

`deviceId`, `lat` and `lon` are required; `ts` defaults to receive time.
Unknown fields are ignored. A fix with no road inside the search radius comes
back with `matched: null` instead of being forced onto a wrong road. The
response is `{accepted, rejected, errors}`.

```bash
curl -X POST http://127.0.0.1:4173/api/ingest \
  -H 'x-api-key: YOUR_INGEST_KEY' -H 'content-type: application/json' \
  -d '{"deviceId":"van-7","lat":18.5204,"lon":73.8567}'
```

### Live stream events (`/api/stream`)

| Event | Data |
| --- | --- |
| `hello` | Snapshot on connect: devices, metrics, matcher and simulator config, `viewer {role, fleetId, authMode}`, `geofences {zones, events, occupancy}` |
| `tick` | Every 300 ms: new `matches`, `devices`, `metrics` (null for fleet viewers), `occupancy` |
| `geofence` | `{type:"geofence", event:"enter"\|"exit"\|"dwell", deviceId, fleet, zone:{id,name,color,type}, ts, lat, lon, dwellSec}` |
| `geofence_zones` | `{zones}` whenever zones change |

Fleet viewers only receive their own fleet's devices and events.

## Geofencing

Zones are polygons or circles, stored in SQLite and evaluated on every fix.

```bash
# Polygon (GeoJSON order: [lon, lat]; the ring must be closed)
curl -X POST http://127.0.0.1:4173/api/geofences \
  -H "Authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' -d '{
    "name": "Depot",
    "geometry": {"type": "Polygon", "coordinates": [[[73.85,18.52],[73.86,18.52],[73.86,18.53],[73.85,18.53],[73.85,18.52]]]},
    "rules": {"alertOn": ["enter","exit","dwell"], "dwellSeconds": 300, "fleetFilter": ["Delivery"]},
    "color": "#34d399"
  }'

# Circle
curl -X POST http://127.0.0.1:4173/api/geofences \
  -H "Authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' \
  -d '{"name":"Market","type":"circle","geometry":{"center":[73.8567,18.5204],"radiusM":400}}'

curl "http://127.0.0.1:4173/api/geofence-events?zoneId=z_abc&since=2026-09-01&limit=50"
```

- **Fields.** `name`, `type` (`polygon` or `circle`), `geometry`, `color`,
  `active`, `rules {alertOn, dwellSeconds, deviceFilter, fleetFilter}`, and an
  optional per-zone `webhookUrl` (its signing secret is returned once). The
  older `{name, fleetId, polygon: [[lat, lon], ...]}` body is still accepted.
- **Validation.** Closed rings of 4 to 1000 points, no self-intersection, area
  between 100 m² and 10,000 km², radius 10 m to 50 km, at most 5000 zones.
- **Why events do not flap.** Containment uses the matched position, which
  jitters along the road. A vehicle must be `GEOFENCE_BUFFER_M` inside to enter
  and that far outside to exit (capped at a quarter of the zone's size), and
  the change must hold for `GEOFENCE_CONFIRM_FIXES` fixes. Matched fixes below
  `GEOFENCE_MIN_CONFIDENCE` are ignored; unmatched fixes count only when their
  reported accuracy is `GEOFENCE_MAX_RAW_ACCURACY_M` or better. In
  `tools/validate.js`, 100 drives at 25 m GPS error produced 522 spurious
  events with a plain inside test and 0 with these guards; events arrive a few
  seconds after the real crossing.
- **Dwell** fires once per visit after `dwellSeconds` inside; the exit event
  reports the time spent inside.
- **Dashboard.** The Zones tab lists zones with live occupancy. Admins draw
  polygons (click corners, Enter to finish, Backspace to undo) or circles
  (press and drag), and edit or delete them. Events appear in the side panel and
  as toasts.
- **Events go to** SQLite (`GET /api/geofence-events?deviceId=&zoneId=&since=&until=&limit=`,
  times as epoch ms or ISO dates), the live stream, registered webhooks
  (`geofence_enter`, `geofence_exit`, `geofence_dwell`) and the zone's own
  webhook.

## Phones: tracker page, PWA and Android SDK

**Pairing a phone (no key to type).** An admin opens **Admin > Pair a phone**
(`/pair.html`), optionally enters a fleet, and shows the QR code. The driver
scans it with the phone camera; it opens `/tracker#pair=<code>`, the page
trades the one-time code for the phone's own device key
(`POST /api/pair/claim`), saves it, and shows "Paired as PHONE-XXXX". The
driver taps **Start tracking**. The code works once, expires after 15
minutes, and lives in the URL fragment (never in server logs); the key itself
is never displayed. Each phone's key is listed on the Admin page, so a lost
phone is revoked on its own. Open the pair page at the address phones will
use (your `https://` domain or tunnel), or set `PUBLIC_URL`: phones only give
GPS to HTTPS pages.

- **`/tracker`** sends the phone's position every 2 to 30 s with an ingest key
  you paste in (stored in that browser only). Fixes are batched, queued in
  `localStorage` while offline and sent when the network returns; the screen
  can be kept awake with the Wake Lock API. Browsers only allow geolocation on
  HTTPS (or `localhost`), so deploy behind HTTPS before using it on a phone.
  Browsers suspend background tabs, so tracking stops when the screen turns off
  on most phones.
- **Installable (PWA).** The manifest and service worker make every page
  installable to the home screen. The worker caches the app shell only; it
  never caches `/api/*`, map tiles or other origins.
- **Android SDK** (`android-sdk/`) for all-day background tracking inside
  your own app, paired by QR code from `/pair.html`. See
  [android-sdk/README.md](android-sdk/README.md).

## Deploying

The app is a long-running process with open SSE connections and in-memory
state, so serverless platforms (Vercel, Lambda, Workers) do not fit. Run one
container with a persistent volume on Render, Fly.io, Railway or any Docker
host. [docs/DEPLOY.md](docs/DEPLOY.md) has step-by-step guides; `fly.toml` is
ready to use.

**Free, from GitHub:** push the repo, then in Render choose **New > Blueprint**
and pick it. `render.yaml` targets the free plan with `Dockerfile.free` (road
network built into the image). The free plan sleeps when idle and wipes the
database on every restart; `docs/render.starter.yaml` is the paid version
with a persistent disk.

```bash
docker build -t mapmatch .
docker run -d --name mapmatch -p 8080:8080 -v mapmatch-data:/app/data \
  -e NODE_ENV=production -e BOOTSTRAP_ON_START=1 -e TRUST_PROXY=1 \
  -e ADMIN_TOKEN="$(openssl rand -hex 24)" \
  -e INGEST_API_KEYS="$(openssl rand -hex 24)" \
  mapmatch
curl localhost:8080/api/health     # 503 "loading" during the first build, then 200
```

The first boot downloads about 210 MB from Geofabrik and builds the network
(a few minutes); later boots load the cache from the volume. The container
runs as a non-root user, has a `HEALTHCHECK` on `/api/health`, and shuts down
cleanly on `SIGTERM` (stops accepting, flushes SQLite, closes streams).

## Tests and measured accuracy

```bash
npm test                        # 58 tests: matcher, geofence, persistence, security
node tools/validate.js --minutes 20 --vehicles 16 --seed 7 --no-log 1
```

`npm test` covers matcher sanity (right street through a turn at 12 m noise,
unmatched far from roads), geofence enter and exit on exact drives,
hysteresis and dwell, zone validation, SQLite persistence across a restart,
auth on every role, rate limiting, CORS, cookie CSRF, body limits, path
traversal and production error hiding. CI (`.github/workflows/ci.yml`) runs
it on Node 20 and 22, then builds the Docker image and smoke-tests it.

`tools/validate.js` drives simulated vehicles with known ground truth through
the real matcher. On the current Pune test network (242k segments, 20 min, 16
vehicles, 16 m GPS noise, seed 7):

```
segment accuracy     42.9%    (exact segment)
road accuracy        73.2%    (right street; the next segment along counts as right)
match latency        p50 0.17 ms, p95 1.1 ms   (~5,900 fixes/s on one core)
one-way scenario     100% on the correct street    geofence scenario  PASS
```

Accuracy was the same before and after this round of work: the matching
algorithm was not changed. The only matcher-side change is the spatial index
cell size (0.05 to 0.005 degrees in `server/network.js`), which tests the same
candidate segments far faster: p50 latency went from 10.5 ms to 0.17 ms
(about 60x), with segment and road accuracy unchanged to the decimal (a
handful of self-revisions differ, from tie ordering between equally distant
candidates). Road caches built with the old cell size are re-indexed
automatically on load.

Earlier versions of this README quoted 96.7% segment accuracy. That was
measured on the old built-in schematic network (highways between cities,
synthetic streets about 1.5 km apart), which this version no longer ships. On
a dense city grid where parallel streets are closer together than the GPS
error, exact-segment accuracy is much lower; read the confidence score to tell
good matches from ambiguous ones.

## The matcher and the confidence score

`server/matcher.js` is a Newson and Krumm style HMM run online, one fix at a
time: candidates are road segments within the search radius, the emission
term is Gaussian in snap distance, the transition term compares the straight
step with the on-network route (respecting one-way streets and banned turns),
and decoding is Viterbi with a five-fix revision window, so earlier fixes are
corrected when new evidence arrives (shown as revisions on the dashboard).

`confidence` is the probability that a fix is on the right road, from a
logistic model over posterior share, proximity, route continuity, snap
distance, speed ratio and heading agreement, trained on simulator runs
(`tools/train-confidence.js`, weights in `tools/confidence-weights.json`).
Held out, it reaches AUC 0.96 against 0.65 for the old hand-tuned blend.
`CONFIDENCE_MODEL=handtuned` restores the original formula. The training data
is synthetic; retrain on real traces with ground truth before relying on the
numbers.

## Webhooks

Registered endpoints get a signed HTTP POST per event episode (not per fix):
`low_confidence`, `geofence_enter`, `geofence_exit`, `geofence_dwell`,
`device_offline`, `match_error`.

```bash
curl -X POST http://127.0.0.1:4173/api/webhooks -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"url":"https://dispatch.example.com/mapmatch","events":["geofence_enter","device_offline"]}'
```

The response includes the signing `secret` once. Each delivery carries
`x-mapmatch-event`, `x-mapmatch-delivery` and `x-mapmatch-signature:
sha256=<HMAC of the raw body>`; verify it in constant time
(`tools/webhook-test-server.js` shows how). 408, 429, 5xx and network errors
are retried three times (1, 2, 4 s) with the same body, so dedupe on
`deliveryId`. Private and loopback targets are refused in production
(`WEBHOOK_ALLOW_PRIVATE`), checked on the address actually connected to.
Registrations live in `WEBHOOK_FILE`.

## Optional: MySQL history and the Redis scaled setup

- **MySQL** (`DATABASE_URL=mysql://...`, `server/mysql.js`) adds long-term fix
  history, trips split on 5 minute gaps (`/api/devices/:id/trips`,
  `/api/trips/:id`, `/api/trips/:id/replay`), `/api/stats`, and the dashboard's
  History tab with replay. SQLite already keeps recent fixes without it.
- **Redis Streams** (`tools/start-all.sh`) splits ingest, matching workers and
  an SSE gateway into separate processes for more throughput. Geofencing,
  webhooks, the simulator and live tuning run in the single-process server
  only.

`ioredis`, `mysql2`, `osm-pbf-parser-node` and `qrcode` were already
dependencies before this work; `better-sqlite3` is the only new one.

## Changes to existing API behaviour

These change what existing clients see. Everything else keeps its shape.

| Change | Before | Now | Why |
| --- | --- | --- | --- |
| Dashboard URL | `/` | `/dashboard` (`/` is the landing page) | Product landing page |
| Runtime API keys | In memory, lost on restart | Saved (hash only) in SQLite | Keys handed to devices and clients must keep working |
| Revoking an env key | Came back on restart | Stays revoked (saved by hash) until restored; revoking the last admin credential answers 409 | Revocation must mean revocation |
| `/api/metrics` for fleet callers | System-wide numbers | That fleet's numbers only, plus `fleet` | Other fleets' volumes leaked |
| `/login` | One "password or API key" field | Username + password form; the key/dashboard-password field is still accepted (`secret`) | User accounts |
| Stored history for viewers | Dashboard-password viewers got 403 on `/api/devices/:id/history|trips` | Allowed (read-only, like the live map); anonymous visitors still need to sign in | Viewers could see everything live but not the past |
| Navigation page | `/navigation` (turn-by-turn routing) | Removed; `/navigation`, `/navigation.html` and `/dashboard.html` answer 301 to `/dashboard` | Product scope is map matching and analytics |
| `/api/config` | `orsApiKey` carried `ORS_API_KEY` | Same fields, `orsApiKey` is always `null`; the navigation fields are unused | Nothing uses the key any more, so it is no longer exposed |
| CSP `connect-src` / `img-src` | Included map style, OSRM and Nominatim origins | Only the basemap tile origin (plus `MAP_EXTRA_ORIGINS`) | No navigation page to serve |
| Dashboard key link | `/?apiKey=...` in any mode | `/dashboard?apiKey=...` in development only; use `/login` otherwise | Keys in URLs leak into logs and history |
| Read API access | Every `/api` route needed a key | Dashboard read routes are public unless `DASHBOARD_PASSWORD` is set; ingest and writes still need keys | Public read-only demo; set the password to close it |
| Ingest auth | `mm_device_...` keys via Bearer | Also `x-api-key` with any key from `INGEST_API_KEYS` | Simple static keys for devices |
| Geofence writes | Fleet keys could create and delete their fleet's zones | Admin only | Zones fire webhooks and alerts for everyone |
| Zone object | `{id, name, fleetId, polygon: [[lat, lon]]}` | `{id, name, type, geometry, color, active, rules, bbox, ...}` plus the old `fleetId` and `polygon` fields for compatibility | Circles, rules, dwell |
| SSE geofence event | `geofence_event` `{type, deviceId, zone, event, ts}` | `geofence` with `zone` as an object, `fleet`, `lat`, `lon`, `dwellSec`, and `event: "dwell"` | Richer events |
| Zone storage | `geofences.json` | SQLite; an existing file is imported once and renamed `*.imported` | Durability |
| `/api/health` | Always 200 | 503 `{status: "loading"}` until the network is loaded; more fields | Health checks must not route traffic to a booting instance |
| Tuning endpoints | Any number accepted | Clamped to safe ranges, applied values returned; unknown keys rejected with 400 | A bad value could stall the matcher |
| Oversized ingest | 4 MB limit | 1 MB (`INGEST_BODY_LIMIT`), answered with 413, and at most `INGEST_MAX_FIXES` fixes | Memory safety |
| `server/db.js` | MySQL layer | SQLite store; MySQL moved to `server/mysql.js` | SQLite is the default store |

## Known limits

- **Single instance.** No horizontal scaling of the full feature set.
- **Tracker page in background.** Browsers pause geolocation when the tab is
  hidden or the screen is off; use the Android SDK for continuous tracking.
- **Matcher state is not persisted.** After a restart the first fix per device
  starts a new track (zones, events and history do survive).
- **Public tiles.** The live map's basemap defaults to
  `tile.openstreetmap.org`, which is for light use; point `BASEMAP_TILE_URL`
  at your own or a paid tile server for real traffic, or set it to `off`.
- **Accuracy** on dense grids is modest at the exact-segment level (above), and
  the confidence model is trained on simulated data only.
- **Confidence of geofence events** depends on matching: a vehicle on a road
  that runs along a zone edge can be ignored by the confidence gate.

## Repository layout

```
server/
  index.js        HTTP server: API, SSE hub, static files, startup and shutdown
  config.js       every environment variable, parsed and checked in one place
  middleware.js   auth, rate limits, login pages, access rules per route
  security.js     headers, CSP, CORS, rate limiter, safe static paths
  auth.js         key store, admin token, session signing
  limits.js       ranges for live tuning values
  matcher.js      streaming HMM map matcher
  network.js      road graph, spatial index, routing, OSM cache
  geofence.js     zone validation and the enter / exit / dwell engine
  demo-zones.js   demo zones placed on the simulator's routes
  db.js           SQLite store
  mysql.js        optional MySQL history and trips
  webhooks.js     signed webhook delivery
  simulator.js    synthetic fleet posting to /api/ingest
  gateway.js, ingest.js, worker.js   Redis scaled mode
public/
  index.html      landing + analytics, one page (hash routes)
  js/main.js      router, navbar, landing -> app transition
  js/app.js       live stream + live map controller (the only SSE consumer)
  js/map.js       canvas map renderer
  js/ui.js        event bus, formatting, admin requests, sliders
  js/charts.js    canvas line charts
  js/overview.js, simulator.js, validation.js, system.js, landing.js   the views
  css/base.css    design tokens, type, buttons, glass; css/app.css the app
  fonts/          Inter and JetBrains Mono (OFL), self-hosted
  tracker.html, pair.html   phone tracker, device pairing
  sw.js, manifest.webmanifest, icons/   PWA
test/             node:test suites and helpers (synthetic grid, drives, server)
tools/            bootstrap-data.sh, validate.js, train-confidence.js, loadgen.js, ...
android-sdk/      Kotlin client for background tracking
docs/DEPLOY.md    deployment guide
```

See [SECURITY.md](SECURITY.md) for the security model and how to report a
problem. License: see [LICENSE](LICENSE).
