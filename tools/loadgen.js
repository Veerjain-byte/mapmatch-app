// Load generator and end-to-end benchmark for the scaled pipeline.
//
//   DEVICE_API_KEY=mm_device_... node tools/loadgen.js \
//     [--vehicles 200] [--interval 1000] [--seconds 60] [--batch 200] \
//     [--url http://127.0.0.1:4173] [--redis redis://127.0.0.1:6379]
//
// Drives the fleet simulator in real time (each vehicle reports every
// --interval ms, on real roads of the cached network), POSTs the fixes to the
// ingest server in batches, and reads gps:results to measure what actually
// comes out the other end: matched fixes per second and ingest-to-match
// latency. Vehicle ids are LG-0001... so they never collide.

import Redis from 'ioredis';
import { RoadNetwork } from '../server/network.js';
import { FleetSimulator } from '../server/simulator.js';
import { RESULTS_STREAM } from '../server/hash.js';

const args = new Map();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i].replace(/^--/, ''), process.argv[i + 1]);
const vehicles = Number(args.get('vehicles') ?? 200);
const intervalMs = Number(args.get('interval') ?? 1000);
const seconds = Number(args.get('seconds') ?? 60);
const batchSize = Number(args.get('batch') ?? 200);
const url = `${args.get('url') ?? 'http://127.0.0.1:4173'}/api/ingest`;
const redisUrl = args.get('redis') ?? process.env.REDIS_URL ?? 'redis://127.0.0.1:6379';
const key = process.env.DEVICE_API_KEY;
if (!key) {
  console.error('Set DEVICE_API_KEY (tools/start-all.sh prints it and saves it in logs/keys.env).');
  process.exit(1);
}

const net = new RoadNetwork();
const sim = new FleetSimulator(net, { vehicles, now: () => Date.now() });
sim.config.timeScale = 1;
sim.config.sampleMs = intervalMs;
sim.config.outlierRate = 0.02;
process.stdout.write(`spawning ${vehicles} vehicles... `);
sim.ensureVehicles();
sim.vehicles.forEach((v, i) => (v.id = `LG-${String(i + 1).padStart(4, '0')}`));
console.log('done');

let queue = [];
sim.post = (p) => queue.push(p);
const sent = { fixes: 0, accepted: 0, requests: 0, httpErrors: 0, rejected: 0 };
let inflight = 0;

async function flush() {
  while (queue.length) {
    const batch = queue.splice(0, batchSize);
    inflight++;
    sent.requests++;
    sent.fixes += batch.length;
    fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify(batch),
    })
      .then(async (res) => {
        const body = await res.json().catch(() => ({}));
        if (!res.ok && res.status !== 202) sent.httpErrors++;
        sent.accepted += body.queued || 0;
        sent.rejected += body.rejected || 0;
      })
      .catch(() => sent.httpErrors++)
      .finally(() => inflight--);
  }
}

// Results side: count and time everything that comes out of the workers.
const reader = new Redis(redisUrl, { maxRetriesPerRequest: null });
const got = { n: 0, e2e: [], match: [] };
let reading = true;
(async () => {
  let last = '$';
  while (reading) {
    const reply = await reader.xread('COUNT', 1000, 'BLOCK', 500, 'STREAMS', RESULTS_STREAM, last).catch(() => null);
    if (!reply) continue;
    const now = Date.now();
    for (const [id, fields] of reply[0][1]) {
      last = id;
      const r = JSON.parse(fields[1]);
      if (!String(r.deviceId).startsWith('LG-')) continue;
      got.n++;
      if (r.pipeline && r.pipeline.queuedAt) got.e2e.push(now - r.pipeline.queuedAt);
      got.match.push(r.latencyMs);
    }
  }
})();

const pct = (arr, p) => {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(p * s.length))];
};

const offered = (vehicles * 1000) / intervalMs;
console.log(`offering ${offered.toFixed(0)} fixes/s (${vehicles} vehicles x 1 fix per ${intervalMs} ms) for ${seconds} s -> ${url}`);
const start = Date.now();
let lastReport = { t: start, n: 0, sent: 0 };
const tickTimer = setInterval(() => {
  sim.tick();
  flush();
}, sim.tickMs);
const report = setInterval(() => {
  const now = Date.now();
  const dt = (now - lastReport.t) / 1000;
  console.log(
    `  t=${Math.round((now - start) / 1000)}s sent ${((sent.fixes - lastReport.sent) / dt).toFixed(0)}/s, ` +
      `matched ${((got.n - lastReport.n) / dt).toFixed(0)}/s, ingest->match p50 ${pct(got.e2e.slice(-5000), 0.5)} ms`
  );
  lastReport = { t: now, n: got.n, sent: sent.fixes };
}, 5000);

setTimeout(async () => {
  clearInterval(tickTimer);
  flush();
  // Let the workers drain what was already queued.
  const sentAtStop = sent.accepted;
  const drainStart = Date.now();
  while (Date.now() - drainStart < 30000 && (inflight || got.n < sent.accepted)) {
    await new Promise((r) => setTimeout(r, 250));
  }
  clearInterval(report);
  reading = false;
  const wall = (Date.now() - start) / 1000;
  console.log('\n=== summary ===============================================');
  console.log(`  offered load             ${offered.toFixed(0)} fixes/s for ${seconds} s`);
  console.log(`  POSTed                   ${sent.fixes} fixes in ${sent.requests} requests (${sent.httpErrors} HTTP errors, ${sent.rejected} rejected)`);
  console.log(`  queued by ingest         ${sent.accepted}`);
  console.log(`  matched (gps:results)    ${got.n} (${((got.n / (sentAtStop || 1)) * 100).toFixed(1)}%)`);
  console.log(`  sustained match rate     ${(got.n / wall).toFixed(0)} fixes/s over ${wall.toFixed(0)} s incl. drain`);
  console.log(`  ingest -> match latency  p50 ${pct(got.e2e, 0.5)} ms, p95 ${pct(got.e2e, 0.95)} ms, p99 ${pct(got.e2e, 0.99)} ms`);
  console.log(`  matcher time per fix     p50 ${pct(got.match, 0.5).toFixed(2)} ms, p95 ${pct(got.match, 0.95).toFixed(2)} ms`);
  reader.disconnect();
  process.exit(0);
}, seconds * 1000);
