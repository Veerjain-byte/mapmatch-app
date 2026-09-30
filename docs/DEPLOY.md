# Deploying MapMatch Analytics

MapMatch is one long-running Node process that holds live vehicle tracks in
memory and pushes updates to browsers over Server-Sent Events (SSE). Deploy it
as **one container with a persistent volume**. The volume holds the road network
cache, the SQLite database (geofences, events, device metadata) and webhook
registrations.

## What will not work: serverless

Vercel, Netlify Functions, AWS Lambda, Cloudflare Workers and similar platforms
are the wrong shape for this app:

- `/api/stream` is an SSE connection that stays open for hours. Serverless
  functions are killed after seconds to minutes.
- Map matching is stateful: each device's HMM column, trail and geofence state
  live in memory between fixes. Serverless instances are short-lived and
  separate, so consecutive fixes land on instances that know nothing about the
  device.
- The road graph takes seconds to load and hundreds of MB of memory, which
  cannot be paid on every cold start.

Use a platform that runs a normal container: Render, Fly.io, Railway, a VPS
with Docker, or Kubernetes.

## Run exactly one instance

Tracks, stream clients and rate-limit buckets are per process. Two instances
behind a load balancer would each see half of every fleet. Scale up (a bigger
machine), not out. For horizontal scale, use the Redis Streams split described
in the README (`tools/start-all.sh`).

## Before the first deploy

1. **Road data.** Pick one:
   - `BOOTSTRAP_ON_START=1` (easiest): on first boot the server downloads the
     Geofabrik Western Zone extract (~210 MB) and builds a cache clipped to
     `OSM_BBOX` (default Pune). This needs outbound internet, about 1 GB of
     memory while it runs, and a few minutes. `/api/health` answers 503
     `loading` until it finishes, so health checks need a long grace period
     (the provided configs use 10 minutes).
   - Build locally with `tools/bootstrap-data.sh` and copy
     `network-cache.json` onto the volume (`fly sftp`, or a Render shell).
2. **Secrets.** Production refuses to start without them:
   - `ADMIN_TOKEN`: bearer token for admin actions (simulator control,
     matcher tuning, geofence writes, key management).
   - `INGEST_API_KEYS`: comma-separated keys devices send as `x-api-key`.
   - `SESSION_SECRET`: signs dashboard login cookies (32+ random bytes).
   - Optional `DASHBOARD_PASSWORD`: makes the dashboard private.

   Generate values with `openssl rand -hex 24`.
3. **Proxy settings.** Set `TRUST_PROXY=1` (both platforms put a proxy in
   front) and `PUBLIC_URL` to the public HTTPS URL. Set `CORS_ORIGINS` only if
   other sites call the API from a browser.

See `.env.example` for every variable.

## Render (free plan, from GitHub)

`render.yaml` in the repo root is a Blueprint for Render's **free** plan:

1. Push the repo to GitHub (a private repo is fine).
2. In Render: **New > Blueprint**, connect GitHub, pick the repo, **Apply**.
3. Render builds `Dockerfile.free`, which downloads the OpenStreetMap extract
   and builds the Pune road network into the image (a few minutes, once per
   deploy). It generates `ADMIN_TOKEN`, `INGEST_API_KEYS` and
   `SESSION_SECRET`; read them under the service's **Environment** tab.
4. Open `https://<service>.onrender.com/login`, choose "Use an admin or fleet
   API key", paste `ADMIN_TOKEN`, and use the Admin page from there.

Every push to `main` redeploys automatically. Links (password reset, phone
pairing) use the address you opened the page at; set `PUBLIC_URL` only when
you add a custom domain.

What the free plan means, measured with the same limits (512 MB, 0.1 CPU):
cold start to healthy in about 40 s, about 150 MB of memory with the
simulator running. The service sleeps after about 15 minutes without
requests, and **the database is wiped on every sleep, restart and deploy**:
users, paired phones, geofences and history are gone; `ADMIN_TOKEN` keeps
working because it lives in Render's settings. Open the site a minute before
a demo so it is awake. Set `SIM_ENABLED=0` when only real phones should
appear.

**Paid plan with a disk.** `docs/render.starter.yaml` is the same service on
the Starter plan with a 1 GB disk at `/app/data`, so data survives. Copy it
over `render.yaml`, push, and sync the Blueprint; on that plan the network is
built on first boot into the disk (`BOOTSTRAP_ON_START=1`).

Render's proxy supports SSE. The server sends a heartbeat comment every 15 s
and `X-Accel-Buffering: no`, so streams are neither buffered nor timed out.

## Fly.io

`fly.toml` in the repo root:

```bash
fly launch --no-deploy            # keep the existing fly.toml; pick an app name
fly volumes create mapmatch_data --size 1 --region bom
fly secrets set \
  ADMIN_TOKEN=$(openssl rand -hex 24) \
  INGEST_API_KEYS=$(openssl rand -hex 24) \
  SESSION_SECRET=$(openssl rand -hex 32)
fly secrets set PUBLIC_URL=https://<app>.fly.dev
fly deploy
fly logs                          # watch the first-boot bootstrap
```

The config keeps exactly one machine running (`auto_stop_machines = "off"`,
`min_machines_running = 1`), since a stopped machine drops every live track and
stream. A volume belongs to one machine in one region; do not `fly scale count 2`.

## Docker anywhere

```bash
docker build -t mapmatch .
docker run -d --name mapmatch -p 8080:8080 \
  -v mapmatch-data:/app/data \
  -e BOOTSTRAP_ON_START=1 \
  -e ADMIN_TOKEN=... -e INGEST_API_KEYS=... -e SESSION_SECRET=... \
  mapmatch
docker logs -f mapmatch
```

Behind Nginx, proxy `/api/stream` without buffering. The server already sends
`X-Accel-Buffering: no`; also raise `proxy_read_timeout` above the 15 s
heartbeat interval (the default 60 s is fine).

```nginx
location / {
  proxy_pass http://127.0.0.1:8080;
  proxy_http_version 1.1;
  proxy_set_header Connection "";
  proxy_set_header Host $host;
  proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
  proxy_set_header X-Forwarded-Proto $scheme;
}
```

Cloudflare: SSE works on proxied (orange-cloud) hostnames. Cloudflare closes
connections idle for 100 s, which the heartbeat prevents.

## Checking a deployment

```bash
curl https://<host>/api/health
# {"ok":true,"status":"ok","network":{"loaded":true,...},"devices":14,...}
curl -X POST https://<host>/api/ingest -H "x-api-key: <one of INGEST_API_KEYS>" \
  -H 'content-type: application/json' -d '{"deviceId":"test-1","lat":18.52,"lon":73.85}'
```

The phone tracker is at `https://<host>/tracker`. Browsers only allow
geolocation on HTTPS pages (and on `localhost`), so the tracker needs the HTTPS
URL.
