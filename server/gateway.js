// Scaled pipeline, stage 3: gateway for the dashboard and live stream.
//
//   GET /                  dashboard (static files from public/, key prompt as before)
//   GET /api/stream        SSE: match results, in the dashboard's hello/tick format
//   GET /api/network       map geometry (published to Redis by the partition-0 worker)
//   GET /api/devices       latest device summaries (published by the workers)
//   GET /api/health
//
// Each SSE client gets its own Redis connection that XREADs gps:results from
// "$" (only results produced after it connected). Results are batched into a
// "tick" event every 300 ms, which is what the dashboard listens for; admin
// clients also get rolling pipeline metrics computed from what they receive.
// Fleet keys only ever see their own fleet's results and devices.
//
// Not available in the scaled setup (they need a worker's in-memory state):
// street-level /api/roads, /api/devices/:id trails, live matcher tuning and
// the built-in simulator. Use tools/loadgen.js to generate traffic.
//
// Env: PORT (4174), HOST, REDIS_URL, ADMIN_API_KEY / FLEET_API_KEYS.

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Redis from 'ioredis';
import * as auth from './auth.js';
import { config } from './config.js';
import { authMiddleware } from './middleware.js';
import { applySecurityHeaders, handleCors, resolveStaticPath, internalErrorBody } from './security.js';
import { Metrics } from './metrics.js';
import { MIME, json, compact } from './pipeline.js';
import { RESULTS_STREAM } from './hash.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const PORT = Number(process.env.PORT || 4174);
const HOST = process.env.HOST || '127.0.0.1';
const REDIS_URL = process.env.REDIS_URL || 'redis://127.0.0.1:6379';
const TICK_MS = 300;
const DEVICE_TTL_MS = 10 * 60 * 1000;

try {
  auth.importEnvKeys();
} catch (err) {
  console.error(`[gateway] ${err.message}`);
  process.exit(1);
}

const redis = new Redis(REDIS_URL, { maxRetriesPerRequest: 2 });
redis.on('error', (err) => console.error(`[gateway] redis: ${err.message}`));

const clients = new Set();
const scopeOf = (a) => (a && a.role === 'fleet' ? a.fleetId : null);

// ---- shared device summaries (one poll for all clients) -------------------------

let devices = [];
async function refreshDevices() {
  try {
    const all = await redis.hgetall('mm:devices');
    const now = Date.now();
    const list = [];
    for (const v of Object.values(all)) {
      const d = JSON.parse(v);
      if (now - d.publishedAt > DEVICE_TTL_MS) continue;
      d.stale = now - d.publishedAt > 20000;
      list.push(d);
    }
    list.sort((a, b) => a.id.localeCompare(b.id));
    devices = list;
  } catch {
    /* keep the last list */
  }
}
setInterval(() => {
  if (clients.size) refreshDevices();
}, 1000).unref();
const devicesFor = (scope) => (scope ? devices.filter((d) => d.fleet === scope) : devices);

// ---- map geometry cache ------------------------------------------------------------

let network = { body: null, at: 0 };
async function networkBody() {
  if (!network.body || Date.now() - network.at > 60000) {
    const body = await redis.get('mm:network');
    if (body) network = { body, at: Date.now() };
  }
  return network.body;
}

// ---- SSE -----------------------------------------------------------------------------

async function openStream(req, res, who) {
  const scope = scopeOf(who);
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  res.write(': connected\n\n');

  if (!devices.length) await refreshDevices();
  const [statsRaw, cfgRaw] = await Promise.all([
    redis.get('mm:network:stats').catch(() => null),
    redis.get('mm:matcher').catch(() => null),
  ]);
  res.write(
    `event: hello\ndata: ${JSON.stringify({
      network: statsRaw ? JSON.parse(statsRaw) : null,
      matcher: cfgRaw ? JSON.parse(cfgRaw) : null,
      sim: null,
      metrics: null,
      devices: devicesFor(scope),
    })}\n\n`
  );

  // This client's own reader. Blocking reads need a dedicated connection.
  const reader = new Redis(REDIS_URL, { maxRetriesPerRequest: null });
  reader.on('error', () => {});
  const client = { res, scope, reader, buffer: [], metrics: scope ? null : new Metrics(), closed: false };
  clients.add(client);

  const tick = setInterval(() => {
    if (res.writableEnded) return;
    const batch = client.buffer;
    client.buffer = [];
    res.write(
      `event: tick\ndata: ${JSON.stringify({
        matches: batch,
        metrics: client.metrics ? client.metrics.snapshot() : null,
        devices: devicesFor(scope),
        sim: null,
      })}\n\n`
    );
  }, TICK_MS);
  const keepAlive = setInterval(() => {
    if (!res.writableEnded) res.write(': ping\n\n');
  }, 15000);

  req.on('close', () => {
    client.closed = true;
    clearInterval(tick);
    clearInterval(keepAlive);
    clients.delete(client);
    reader.disconnect(); // also aborts a pending blocking XREAD
  });

  // "$" = only results newer than now; afterwards continue from the last id
  // seen so nothing between two reads is skipped.
  let last = '$';
  while (!client.closed) {
    let reply;
    try {
      reply = await reader.xread('COUNT', 500, 'BLOCK', 1000, 'STREAMS', RESULTS_STREAM, last);
    } catch {
      if (client.closed) break;
      await new Promise((r) => setTimeout(r, 1000));
      continue;
    }
    if (!reply) continue;
    for (const [id, fields] of reply[0][1]) {
      last = id;
      let result;
      try {
        result = JSON.parse(fields[1]);
      } catch {
        continue;
      }
      if (scope && result.fleet !== scope) continue;
      if (client.metrics) client.metrics.record(result);
      if (client.buffer.length < 4000) client.buffer.push(compact(result));
    }
  }
}

// ---- HTTP ------------------------------------------------------------------------------

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const route = url.pathname;
  applySecurityHeaders(req, res);
  if (handleCors(req, res)) return;
  if (!authMiddleware(req, res, url)) return;
  const who = req.auth || null;

  try {
    if (route === '/api/stream' && req.method === 'GET') return openStream(req, res, who);

    if (route === '/api/network' && req.method === 'GET') {
      const body = await networkBody();
      if (!body) return json(res, 503, { error: 'map not published yet: start the partition-0 worker' });
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': Buffer.byteLength(body),
        'cache-control': 'no-store',
      });
      return res.end(body);
    }

    if (route === '/api/devices' && req.method === 'GET') {
      await refreshDevices();
      return json(res, 200, { devices: devicesFor(scopeOf(who)) });
    }

    if (route === '/api/health' && req.method === 'GET') {
      let redisOk = false;
      try {
        redisOk = (await redis.ping()) === 'PONG';
      } catch {
        /* reported below */
      }
      return json(res, redisOk ? 200 : 503, {
        ok: redisOk,
        role: 'gateway',
        ...(who && who.role === 'admin' ? { streamClients: clients.size, devices: devices.length } : {}),
      });
    }

    if (route.startsWith('/api/')) {
      return json(res, 404, {
        error: 'not available in the scaled setup',
        hint: 'fixes go to the ingest server; per-device trails, street detail, tuning and the simulator need the single-process server',
      });
    }

    if (req.method === 'GET') {
      const pages = { '/': '/index.html', '/dashboard': '/index.html', '/tracker': '/tracker.html' };
      const file = resolveStaticPath(PUBLIC_DIR, pages[route] || route);
      if (!file) return json(res, 404, { error: 'not found' });
      try {
        const body = await fs.promises.readFile(file);
        res.writeHead(200, {
          'content-type': MIME[path.extname(file)] || 'application/octet-stream',
          'cache-control': 'no-cache',
        });
        return res.end(body);
      } catch {
        return json(res, 404, { error: 'not found' });
      }
    }
    return json(res, 405, { error: 'method not allowed' });
  } catch (err) {
    console.error('[gateway]', route, err);
    if (!res.headersSent) return json(res, 500, internalErrorBody(err, Date.now().toString(36)));
  }
});

server.listen(PORT, HOST, () => {
  const key = auth.defaultAdmin.key;
  console.log(`[gateway] dashboard http://${HOST}:${PORT}/dashboard${key ? `?apiKey=${key}` : ""}`);
  if (!auth.defaultAdmin.pinned && key) console.log('[gateway] (admin key generated; set ADMIN_TOKEN to share one with ingest)');
});

const stop = () => {
  for (const c of clients) c.reader.disconnect();
  server.close();
  redis.quit().finally(() => process.exit(0));
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
