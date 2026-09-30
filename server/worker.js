// Scaled pipeline, stage 2: matching worker.
//
//   PARTITION=0 node server/worker.js          # one partition
//   PARTITION=0,4 node server/worker.js        # several (4 workers x 2 = 8 partitions)
//
// Consumes gps:fixes:<p> as consumer group "matchers", runs every fix through
// the unchanged MapMatcher, appends the full result to gps:results, then ACKs
// and deletes the fix. Each partition must have exactly one worker: the HMM
// state of a device lives in the memory of the worker that owns its partition.
//
// Delivery is at-least-once: a worker that dies mid-batch re-reads its own
// un-ACKed fixes on restart (same consumer name), so a few fixes can be
// matched twice after a crash; none are lost.
//
// Env: PARTITION (required), NUM_PARTITIONS (8, for validation), REDIS_URL,
//      OSM_CACHE (road network cache, built by the single-process server or
//      tools/build-network.js), RESULTS_MAXLEN (50000), DATABASE_URL (optional,
//      MySQL persistence exactly as in the single-process server).

import os from 'node:os';
import Redis from 'ioredis';
import { RoadNetwork } from './network.js';
import { MapMatcher } from './matcher.js';
import { INDIA_OUTLINE, NEIGHBOUR_OUTLINES } from './cities.js';
import * as mysql from './mysql.js';
import { fleetConflict, annotate, deviceSummary } from './pipeline.js';
import { fixStream, RESULTS_STREAM, CONSUMER_GROUP } from './hash.js';

const REDIS_URL = process.env.REDIS_URL || 'redis://127.0.0.1:6379';
const NUM_PARTITIONS = Number(process.env.NUM_PARTITIONS || 8);
const RESULTS_MAXLEN = Number(process.env.RESULTS_MAXLEN || 50000);
const BATCH = 20;
const BLOCK_MS = 1000;

const partitions = String(process.env.PARTITION ?? '')
  .split(',')
  .filter((x) => x.trim() !== '')
  .map(Number);
if (!partitions.length || partitions.some((p) => !Number.isInteger(p) || p < 0 || p >= NUM_PARTITIONS)) {
  console.error(`[worker] PARTITION must be a list of integers in 0..${NUM_PARTITIONS - 1}, e.g. PARTITION=0 or PARTITION=0,4`);
  process.exit(1);
}
const streams = partitions.map(fixStream);
// Stable across restarts, so a restarted worker reclaims its own pending fixes.
const consumer = `worker-${partitions.join('-')}`;
const tag = `[worker ${partitions.join(',')}]`;

// ---- setup ---------------------------------------------------------------------

let t0 = Date.now();
let net;
try {
  net = new RoadNetwork(); // from OSM_CACHE / network-cache.json
} catch (err) {
  console.error(`${tag} ${err.message}`);
  process.exit(1);
}
const matcher = new MapMatcher(net);
{
  const cm = matcher.confidence;
  console.log(`[confidence] ${cm.source === 'trained' ? `trained model (${cm.trainedOn} samples, ${cm.trainedAt})` : `hand-tuned weights: ${cm.note || 'fallback'}`}`);
}
console.log(`${tag} road network ${net.stats().edges.toLocaleString()} edges loaded in ${Date.now() - t0} ms`);

let writer = null;
if (mysql.enabled) {
  await mysql.migrate();
  writer = new mysql.FixWriter();
  console.log(`${tag} persistence ON`);
}

const cmd = new Redis(REDIS_URL); // pipelines, publishing
const reader = new Redis(REDIS_URL); // blocking XREADGROUP only
for (const c of [cmd, reader]) c.on('error', (err) => console.error(`${tag} redis: ${err.message}`));

for (const s of streams) {
  try {
    // From 0 so fixes queued before any worker existed are still matched.
    await cmd.xgroup('CREATE', s, CONSUMER_GROUP, '0', 'MKSTREAM');
  } catch (err) {
    if (!String(err.message).includes('BUSYGROUP')) throw err;
  }
}

// The gateway has no road network of its own; the worker owning partition 0
// publishes the map geometry and matcher settings for it.
if (partitions.includes(0)) {
  t0 = Date.now();
  const stats = net.stats();
  await cmd.set(
    'mm:network',
    JSON.stringify({
      stats,
      geometry: net.toGeometry(),
      cities: net.cities.map((c) => ({ name: c.name, lat: c.lat, lon: c.lon, tier: c.tier })),
      bounds: net.bounds(),
      outline: INDIA_OUTLINE,
      neighbours: NEIGHBOUR_OUTLINES,
    })
  );
  await cmd.set('mm:network:stats', JSON.stringify(stats));
  await cmd.set('mm:matcher', JSON.stringify(matcher.cfg));
  console.log(`${tag} published map geometry for the gateway in ${Date.now() - t0} ms`);
}

// ---- processing -----------------------------------------------------------------

const stats = { fixes: 0, latencySum: 0, lagSum: 0, rejected: 0, poison: 0, errors: 0 };
let window = { fixes: 0, latencySum: 0, lagSum: 0, since: Date.now() };
const dirtyDevices = new Set();
let stopping = false;

/** ioredis field list -> object */
function fieldsOf(list) {
  const o = {};
  for (let i = 0; i < list.length; i += 2) o[list[i]] = list[i + 1];
  return o;
}

async function processBatch(reply) {
  if (!reply) return 0;
  let n = 0;
  const pipe = cmd.pipeline();
  for (const [stream, entries] of reply) {
    const ids = [];
    for (const [id, list] of entries) {
      ids.push(id);
      if (!list) continue; // deleted while pending
      const msg = fieldsOf(list);
      let fix;
      try {
        fix = JSON.parse(msg.f);
      } catch {
        stats.poison++; // unparseable: ack and drop rather than redeliver forever
        continue;
      }
      try {
        if (fleetConflict(matcher.tracks.get(fix.deviceId), fix, msg.k || 'admin')) {
          stats.rejected++;
          continue;
        }
        const result = matcher.match(fix);
        const track = matcher.track(fix.deviceId);
        annotate(result, track, fix);
        const matchedAt = Date.now();
        result.pipeline = { partition: Number(stream.split(':').pop()), queuedAt: Number(msg.t) || null, matchedAt };
        pipe.xadd(RESULTS_STREAM, 'MAXLEN', '~', RESULTS_MAXLEN, '*', 'r', JSON.stringify(result));
        if (writer) writer.record(fix, result, track, track.fleet);
        dirtyDevices.add(fix.deviceId);
        stats.fixes++;
        window.fixes++;
        window.latencySum += result.latencyMs;
        if (msg.t) window.lagSum += matchedAt - Number(msg.t);
        n++;
      } catch (err) {
        stats.errors++;
        console.error(`${tag} failed to match ${id}: ${err.message}`);
      }
    }
    if (ids.length) {
      // ACK and delete in the same round trip as the results: XACK alone
      // leaves the entry in the stream forever.
      pipe.xack(stream, CONSUMER_GROUP, ...ids);
      pipe.xdel(stream, ...ids);
    }
  }
  const out = await pipe.exec();
  const failed = out.filter(([err]) => err);
  if (failed.length) throw failed[0][0];
  return n;
}

async function run() {
  // 1. Anything this consumer was handed before a crash and never ACKed.
  for (;;) {
    const reply = await reader.xreadgroup(
      'GROUP', CONSUMER_GROUP, consumer, 'COUNT', BATCH, 'STREAMS', ...streams, ...streams.map(() => '0')
    );
    const pendingCount = reply ? reply.reduce((s, [, e]) => s + e.length, 0) : 0;
    if (!pendingCount) break;
    await processBatch(reply);
    console.log(`${tag} recovered ${pendingCount} un-ACKed fixes from before a restart`);
  }
  // 2. New fixes.
  while (!stopping) {
    let reply;
    try {
      reply = await reader.xreadgroup(
        'GROUP', CONSUMER_GROUP, consumer, 'COUNT', BATCH, 'BLOCK', BLOCK_MS,
        'STREAMS', ...streams, ...streams.map(() => '>')
      );
    } catch (err) {
      if (stopping) break;
      console.error(`${tag} read failed: ${err.message}; retrying`);
      await new Promise((r) => setTimeout(r, 1000));
      continue;
    }
    try {
      await processBatch(reply);
    } catch (err) {
      // Results or ACKs did not reach Redis; these fixes stay pending and are
      // re-read after a restart.
      console.error(`${tag} publish/ack failed: ${err.message}`);
    }
  }
}

// ---- periodic work ----------------------------------------------------------------

// Device summaries for the gateway's stream list, once a second.
setInterval(async () => {
  if (!dirtyDevices.size) return;
  const args = [];
  for (const id of dirtyDevices) {
    const t = matcher.tracks.get(id);
    if (t) args.push(id, JSON.stringify({ ...deviceSummary(t), publishedAt: Date.now() }));
  }
  dirtyDevices.clear();
  if (args.length) await cmd.hset('mm:devices', ...args).catch(() => {});
}, 1000).unref();

// Throughput log every 10 s.
setInterval(async () => {
  const secs = (Date.now() - window.since) / 1000;
  const rate = window.fixes / secs;
  const lat = window.fixes ? window.latencySum / window.fixes : 0;
  const lag = window.fixes ? window.lagSum / window.fixes : 0;
  let depth = '?';
  try {
    const p = cmd.pipeline();
    for (const s of streams) p.xlen(s);
    depth = (await p.exec()).map(([, v]) => v).join('/');
  } catch {
    /* ignore */
  }
  console.log(
    `${tag} ${rate.toFixed(1)} fixes/s, match latency ${lat.toFixed(2)} ms avg, ` +
      `queue-to-match ${lag.toFixed(0)} ms avg, backlog ${depth}, total ${stats.fixes}` +
      (stats.rejected + stats.poison + stats.errors
        ? ` (rejected ${stats.rejected}, unparseable ${stats.poison}, errors ${stats.errors})`
        : '')
  );
  window = { fixes: 0, latencySum: 0, lagSum: 0, since: Date.now() };
}, 10000).unref();

async function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  console.log(`${tag} ${signal}: stopping`);
  reader.disconnect(); // breaks the blocking read
  if (writer) await Promise.race([writer.flush(), new Promise((r) => setTimeout(r, 5000))]);
  await mysql.close().catch(() => {});
  await cmd.quit().catch(() => {});
  process.exit(0);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

console.log(`${tag} consuming ${streams.join(', ')} as ${CONSUMER_GROUP}/${consumer} on ${REDIS_URL} (${os.cpus().length} cores)`);
run().catch((err) => {
  if (!stopping) {
    console.error(`${tag} fatal: ${err.stack || err.message}`);
    process.exit(1);
  }
});
