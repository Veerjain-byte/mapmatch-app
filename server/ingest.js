// Scaled pipeline, stage 1: ingest.
//
//   POST /api/ingest   one fix, a JSON array, or NDJSON  ->  202 { queued, rejected, errors }
//   GET  /api/health
//
// Validates each fix and appends it to a Redis Stream partitioned by device:
//   gps:fixes:<hashCode(deviceId) % NUM_PARTITIONS>
// so every fix of a device is matched, in order, by the one worker that holds
// that device's HMM state. No matching happens here.
//
// Env: PORT (4173), HOST, REDIS_URL (redis://127.0.0.1:6379), NUM_PARTITIONS (8),
//      MAX_BACKLOG (500000 queued fixes per partition before 503),
//      ADMIN_API_KEY / DEVICE_API_KEY / FLEET_API_KEYS (see auth.js).

import http from 'node:http';
import Redis from 'ioredis';
import * as auth from './auth.js';
import { config } from './config.js';
import { authMiddleware } from './middleware.js';
import { applySecurityHeaders, handleCors, resolveStaticPath, internalErrorBody } from './security.js';
import { json, readBody, parseFixes, validateFix, normaliseFix } from './pipeline.js';
import { partitionOf, fixStream } from './hash.js';

const PORT = Number(process.env.PORT || 4173);
const HOST = process.env.HOST || '127.0.0.1';
const REDIS_URL = process.env.REDIS_URL || 'redis://127.0.0.1:6379';
const NUM_PARTITIONS = Number(process.env.NUM_PARTITIONS || 8);
const MAX_BACKLOG = Number(process.env.MAX_BACKLOG || 500000);

if (!Number.isInteger(NUM_PARTITIONS) || NUM_PARTITIONS < 1) {
  console.error('[ingest] NUM_PARTITIONS must be a positive integer');
  process.exit(1);
}
try {
  auth.importEnvKeys();
} catch (err) {
  console.error(`[ingest] ${err.message}`);
  process.exit(1);
}

const redis = new Redis(REDIS_URL, { maxRetriesPerRequest: 2, enableOfflineQueue: false });
redis.on('error', (err) => console.error(`[ingest] redis: ${err.message}`));

// Backlog per partition, refreshed once a second: when workers are down or far
// behind, refuse new fixes (503) instead of letting Redis eat all memory.
const backlog = new Array(NUM_PARTITIONS).fill(0);
setInterval(async () => {
  try {
    const p = redis.pipeline();
    for (let i = 0; i < NUM_PARTITIONS; i++) p.xlen(fixStream(i));
    const out = await p.exec();
    out.forEach(([err, n], i) => {
      if (!err) backlog[i] = n;
    });
  } catch {
    /* redis down; the XADD path reports it */
  }
}, 1000).unref();

let queuedTotal = 0;

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const route = url.pathname;
  applySecurityHeaders(req, res);
  if (handleCors(req, res)) return;
  if (!authMiddleware(req, res, url)) return;
  const who = req.auth || null;

  try {
    if (route === '/api/health' && req.method === 'GET') {
      let redisOk = false;
      try {
        redisOk = (await redis.ping()) === 'PONG';
      } catch {
        /* reported below */
      }
      return json(res, redisOk ? 200 : 503, {
        ok: redisOk,
        role: 'ingest',
        partitions: NUM_PARTITIONS,
        ...(who && who.role === 'admin' ? { queuedTotal, backlog } : {}),
      });
    }

    if (route === '/api/ingest' && req.method === 'POST') {
      let fixes;
      try {
        fixes = parseFixes(await readBody(req, config.ingestBodyLimit), req.headers['content-type'] || '');
      } catch (err) {
        if (err.code === 'ETOOLARGE') return json(res, 413, { error: `body larger than ${config.ingestBodyLimit} bytes` });
        return json(res, 400, { error: 'invalid payload', detail: String(err.message).slice(0, 200) });
      }
      if (!fixes.length) return json(res, 400, { error: 'no fixes in payload' });
      if (fixes.length > 5000) return json(res, 413, { error: 'batch limit is 5000 fixes' });

      const errors = [];
      const pipe = redis.pipeline();
      const now = Date.now();
      let queued = 0;
      for (const fix of fixes) {
        const problem = validateFix(fix);
        if (problem) {
          errors.push({ fix, error: problem });
          continue;
        }
        const f = normaliseFix(fix, who);
        const p = partitionOf(f.deviceId, NUM_PARTITIONS);
        if (backlog[p] >= MAX_BACKLOG) {
          errors.push({ fix, error: 'matching is backlogged, retry later' });
          continue;
        }
        // f: the fix; k: caller's role, so the worker (which owns the device's
        // state) can refuse cross-fleet writes; t: enqueue time for lag stats.
        pipe.xadd(fixStream(p), '*', 'f', JSON.stringify(f), 'k', who ? who.role : '', 't', String(now));
        queued++;
      }
      if (queued) {
        try {
          const out = await pipe.exec();
          const failed = out.filter(([err]) => err).length;
          if (failed) {
            return json(res, 503, { error: 'queue unavailable', queued: queued - failed, failed });
          }
        } catch (err) {
          return json(res, 503, { error: 'queue unavailable', detail: err.message });
        }
      }
      queuedTotal += queued;
      const busy = errors.length && errors.every((e) => e.error.startsWith('matching is backlogged'));
      return json(res, queued ? 202 : busy ? 503 : 400, {
        queued,
        rejected: errors.length,
        errors: errors.slice(0, 10),
      });
    }

    return json(res, 404, {
      error: 'not found',
      hint: 'this is the ingest server (POST /api/ingest only); the dashboard and stream are on the gateway',
    });
  } catch (err) {
    console.error('[ingest]', route, err);
    return json(res, 500, internalErrorBody(err, Date.now().toString(36)));
  }
});

server.listen(PORT, HOST, () => {
  console.log(`[ingest] POST http://${HOST}:${PORT}/api/ingest -> ${NUM_PARTITIONS} partitions on ${REDIS_URL}`);
  console.log(`[ingest] admin ${auth.defaultAdmin.pinned ? `from ${auth.defaultAdmin.from}` : auth.defaultAdmin.key ? `key ${auth.defaultAdmin.key} (generated; set ADMIN_TOKEN to share one)` : 'not needed (open mode)'}`);
});

const stop = () => {
  server.close();
  redis.quit().finally(() => process.exit(0));
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
