// Seed the database with simulated traffic so the history endpoints have data.
//
//   DATABASE_URL=mysql://... node tools/seed-db.js [--minutes 10] [--vehicles 12] [--gap 6] [--reset]
//
// Drives the fleet simulator on a virtual clock through the real matcher and
// writes every result through the same writer the server uses. The run ends
// "now", and vehicles park for --gap minutes halfway through, so each device
// gets two trips (the trip detector splits on gaps over 5 minutes).
// Seeded devices are prefixed "SEED-" so they never mix with live ones;
// --reset deletes previous seed data first.
//
// Needs the road network cache (boot the server once with OSM_PBF first).

import { RoadNetwork } from '../server/network.js';
import { MapMatcher } from '../server/matcher.js';
import { FleetSimulator } from '../server/simulator.js';
import * as mysql from '../server/mysql.js';
import { refreshTrips, listTrips } from '../server/trips.js';

const args = new Map();
for (let i = 2; i < process.argv.length; i++) {
  const k = process.argv[i].replace(/^--/, '');
  const v = process.argv[i + 1];
  if (v !== undefined && !v.startsWith('--')) {
    args.set(k, Number(v));
    i++;
  } else args.set(k, true);
}
const minutes = args.get('minutes') ?? 10;
const vehicles = args.get('vehicles') ?? 12;
const gapMin = args.get('gap') ?? 6;

if (!mysql.enabled) {
  console.error('Set DATABASE_URL first, e.g. DATABASE_URL=mysql://root:pass@localhost:3306/mapmatch');
  process.exit(1);
}

await mysql.migrate();
if (args.get('reset')) {
  await mysql.query(`DELETE FROM fixes WHERE device_id LIKE 'SEED-%'`);
  await mysql.query(`DELETE FROM trips WHERE device_id LIKE 'SEED-%'`);
  await mysql.query(`DELETE FROM devices WHERE device_id LIKE 'SEED-%'`);
  console.log('removed previous seed data');
}

let t0 = Date.now();
const net = new RoadNetwork(); // from network-cache.json / $OSM_CACHE
console.log(`network   ${net.stats().edges.toLocaleString()} edges loaded in ${Date.now() - t0} ms`);

const matcher = new MapMatcher(net);
const writer = new mysql.FixWriter();

// Virtual clock that ends at the current time.
const totalMs = (minutes + gapMin) * 60000;
let clock = Date.now() - totalMs;
const sim = new FleetSimulator(net, { vehicles, seed: 20260929, now: () => clock });
sim.config.timeScale = 1;
sim.ensureVehicles();

let fixes = 0;
let matched = 0;
sim.post = (p) => {
  const fix = {
    deviceId: `SEED-${p.deviceId}`,
    lat: p.lat,
    lon: p.lon,
    ts: p.ts,
    speed: p.speed,
    heading: p.heading,
    accuracy: p.accuracy,
    meta: p.meta,
  };
  const result = matcher.match(fix);
  const track = matcher.track(fix.deviceId);
  writer.record(fix, result, track, p.meta && p.meta.fleet);
  fixes++;
  if (result.matched) matched++;
};

const TICK = sim.tickMs;
const half = Math.round((minutes / 2) * 60000 / TICK);
const run = async (ticks) => {
  for (let i = 0; i < ticks; i++) {
    sim.tick();
    clock += TICK;
    if (writer.pending >= 2000) await writer.flush();
  }
};

t0 = Date.now();
await run(half);
clock += gapMin * 60000; // parked: no fixes during the gap
sim.simTime = clock;
await run(half);
await writer.flush();
if (writer.pending) {
  console.error(`write failed: ${writer.stats.lastError}`);
  process.exit(1);
}

const devices = [...matcher.tracks.keys()];
const { rows } = await mysql.query(
  `SELECT COUNT(*) AS n, MIN(ts) AS first, MAX(ts) AS last
   FROM fixes WHERE device_id LIKE 'SEED-%'`
);
console.log(
  `seeded    ${fixes} fixes (${matched} matched, ${writer.stats.revised} revisions applied) ` +
    `for ${devices.length} devices in ${Date.now() - t0} ms`
);
console.log(`in db     ${rows[0].n} seed fixes from ${rows[0].first.toISOString()} to ${rows[0].last.toISOString()}`);
await refreshTrips(devices[0]);
const trips = await listTrips(devices[0]);
console.log(`\ntry:      curl http://127.0.0.1:4173/api/devices/${devices[0]}/history?limit=50`);
console.log(`          curl http://127.0.0.1:4173/api/devices/${devices[0]}/trips   (${trips.length} trips)`);
console.log('          curl http://127.0.0.1:4173/api/stats');
await mysql.close();
