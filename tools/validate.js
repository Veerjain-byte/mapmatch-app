// Offline accuracy harness.
//
//   node tools/validate.js [--minutes 30] [--vehicles 20] [--noise 16] [--sigma 22] [--beta 5]
//   node tools/validate.js --oneway-only 1      # just the one-way scenario test
//   node tools/validate.js --geofence-only 1    # just the geofence tests
//   --uturn 1.5 --uturnmin 40                   # U-turn penalty settings
//   --seed 7                                    # simulator seed (vary it between runs)
//   --no-log 1                                  # don't write training samples
//
// Every matched fix is also logged as a confidence-model training sample to
// tools/training-data.jsonl (one JSON object per line). Samples are tagged with
// the run's seed; re-running a seed replaces that seed's samples, so collecting
// several seeds builds one larger training set. Then run
// tools/train-confidence.js. The report ends with hand-tuned vs trained
// confidence on this run; evaluate on a seed the model was NOT trained on.
//
// First runs the fixed scenario tests (one-way streets, geofencing; exit code 1
// if any fails). Then
// drives the simulator on a virtual clock, feeds every fix through the matcher
// in-process, and reports segment accuracy against the simulator's ground
// truth. This is the run an analyst uses to sign off on a config change.

import { RoadNetwork } from '../server/network.js';
import { MapMatcher } from '../server/matcher.js';
import { Geofences, pointInPolygon } from '../server/geofence.js';
import { FleetSimulator } from '../server/simulator.js';
import { haversine, mulberry32, gauss, metresPerDeg } from '../server/geo.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { handTunedScore, loadConfidenceModel } from '../server/confidence.js';
import { scoreMetrics, calibration } from './confidence-metrics.js';

const args = new Map();
for (let i = 2; i < process.argv.length; i += 2) {
  args.set(process.argv[i].replace(/^--/, ''), Number(process.argv[i + 1]));
}

// ---- one-way scenario ---------------------------------------------------------
//
// Two parallel one-way streets 30 m apart: the north one runs east, the south
// one runs west. A vehicle drives east along the north street, but its GPS is
// biased 18 m south, so every fix is closer to the wrong (south) street. Snap
// distance alone picks the wrong street; only knowing that the south street
// cannot be driven eastwards gets it right. The same fixes are also matched on
// a copy of the network with the one-way flags cleared, to show the test
// actually depends on direction handling.

function oneWayScenario({ oneway }) {
  const lat0 = 18.52;
  const m = metresPerDeg(lat0);
  const gapM = 30;
  const segM = 100;
  const segs = 20; // 2 km
  const latS = lat0 - gapM / m.lat;
  const lat = [];
  const lon = [];
  for (let i = 0; i <= segs; i++) {
    lat.push(lat0);
    lon.push(73.8 + (i * segM) / m.lon);
  }
  for (let i = 0; i <= segs; i++) {
    lat.push(latS);
    lon.push(73.8 + (i * segM) / m.lon);
  }
  const N = (i) => i;
  const S = (i) => segs + 1 + i;
  const a = [];
  const b = [];
  const ow = [];
  for (let i = 0; i < segs; i++) {
    a.push(N(i)); b.push(N(i + 1)); ow.push(1); // north: west -> east only
  }
  for (let i = 0; i < segs; i++) {
    a.push(S(i + 1)); b.push(S(i)); ow.push(1); // south: east -> west only
  }
  a.push(N(0), N(segs)); b.push(S(0), S(segs)); ow.push(0, 0); // two-way end links
  const k = a.length;
  const net = new RoadNetwork({
    lat: Float64Array.from(lat),
    lon: Float64Array.from(lon),
    a: Int32Array.from(a),
    b: Int32Array.from(b),
    kind: new Uint8Array(k).fill(2),
    hw: new Uint8Array(k).fill(11),
    oneway: Uint8Array.from(oneway ? ow : ow.map(() => 0)),
    name: Int32Array.from(a.map((_, i) => (i < segs ? 0 : i < 2 * segs ? 1 : 2))),
    ref: new Int32Array(k).fill(-1),
    strings: ['North St (one-way east)', 'South St (one-way west)', 'Link'],
  });
  const northEdges = new Set(Array.from({ length: segs }, (_, i) => i));

  const matcher = new MapMatcher(net);
  const rng = mulberry32(42);
  const speed = 12; // m/s
  const every = 2000; // ms between fixes
  const biasM = 18; // GPS pulled south, toward the wrong street
  const t0 = Date.UTC(2026, 8, 5, 6, 0, 0);
  const results = [];
  for (let t = 0, x = 50; x < segs * segM - 50; t += every, x += (speed * every) / 1000) {
    const fix = {
      deviceId: 'ONEWAY-TEST',
      ts: t0 + t,
      lat: lat0 + (-biasM + gauss(rng) * 5) / m.lat,
      lon: 73.8 + (x + gauss(rng) * 5) / m.lon,
    };
    results.push(matcher.match(fix));
  }
  // Judge the final trail (after self-revision), skipping the first fix,
  // which has no motion to go on yet.
  const trail = matcher.track('ONEWAY-TEST').trail.slice(1);
  const right = trail.filter((p) => northEdges.has(p.edgeId)).length;
  return { fixes: results.length, judged: trail.length, right, share: right / trail.length };
}

let onewayFailed = false;
{
  const withOneway = oneWayScenario({ oneway: true });
  const without = oneWayScenario({ oneway: false });
  const pass = withOneway.share >= 0.9;
  onewayFailed = !pass;
  const pct1 = (v) => `${(v * 100).toFixed(1)}%`;
  console.log('=== one-way scenario ======================================');
  console.log('  correct street is one-way east; GPS biased 18 m toward a parallel one-way west street');
  console.log(`  ${'with one-way support'.padEnd(26)} ${pct1(withOneway.share)} on the correct street (${withOneway.right}/${withOneway.judged})`);
  console.log(`  ${'one-way flags ignored'.padEnd(26)} ${pct1(without.share)} on the correct street (${without.right}/${without.judged})`);
  console.log(`  ${'result'.padEnd(26)} ${pass ? 'PASS' : 'FAIL'} (needs >= 90%)\n`);
}
if (args.get('oneway-only')) process.exit(onewayFailed ? 1 : 0);

// ---- geofence scenario ----------------------------------------------------------
//
// A straight two-way road running east, 2 km long. A 400 m x 120 m zone sits
// around its middle (x = 800..1200 m). A vehicle drives the road with GPS
// noise; every fix goes through the matcher and the matched position through
// the geofence check. Expected: exactly one "enter" then one "exit", near the
// zone edges. Repeated over many noise seeds to measure boundary flapping.

function straightRoad() {
  const lat0 = 18.52;
  const m = metresPerDeg(lat0);
  const segs = 20;
  const lat = [];
  const lon = [];
  for (let i = 0; i <= segs; i++) {
    lat.push(lat0);
    lon.push(73.8 + (i * 100) / m.lon);
  }
  const a = Array.from({ length: segs }, (_, i) => i);
  const b = a.map((i) => i + 1);
  const net = new RoadNetwork({
    lat: Float64Array.from(lat),
    lon: Float64Array.from(lon),
    a: Int32Array.from(a),
    b: Int32Array.from(b),
    kind: new Uint8Array(segs).fill(2),
    hw: new Uint8Array(segs).fill(11),
    oneway: new Uint8Array(segs),
    name: new Int32Array(segs),
    ref: new Int32Array(segs).fill(-1),
    strings: ['Test Road'],
  });
  // x metres east / y metres north of the road start -> [lat, lon]
  const at = (x, y) => [lat0 + y / m.lat, 73.8 + x / m.lon];
  return { net, at, m, lat0 };
}

function driveThroughZone({ seed, noiseM, bufferM, confirmFixes, zoneM = 400 }) {
  const { net, at, m, lat0 } = straightRoad();
  const fences = new Geofences({ bufferM, confirmFixes });
  const x0 = 1000 - zoneM / 2;
  const x1 = 1000 + zoneM / 2;
  const zone = fences.addZone({
    name: 'Test Depot',
    fleetId: 'Test fleet',
    polygon: [at(x0, -60), at(x1, -60), at(x1, 60), at(x0, 60)],
  });
  // A zone for another fleet over the same spot must stay silent.
  fences.addZone({ name: 'Other fleet yard', fleetId: 'Other', polygon: [at(700, -80), at(1300, -80), at(1300, 80), at(700, 80)] });

  const matcher = new MapMatcher(net);
  const rng = mulberry32(seed);
  const events = [];
  const t0 = Date.UTC(2026, 8, 5, 6);
  for (let t = 0, x = 50; x < 1950; t += 1000, x += 12) {
    const fix = {
      deviceId: 'GEO-1',
      ts: t0 + t,
      lat: lat0 + (gauss(rng) * noiseM) / m.lat,
      lon: 73.8 + (x + gauss(rng) * noiseM) / m.lon,
    };
    const r = matcher.match(fix);
    if (!r.matched) continue;
    const { entered, exited } = fences.checkDevice(fix.deviceId, r.matched.lat, r.matched.lon, 'Test fleet');
    for (const z of entered) events.push({ event: 'enter', zone: z.name, x, ts: fix.ts });
    for (const z of exited) events.push({ event: 'exit', zone: z.name, x, ts: fix.ts });
  }
  return { zone, events };
}

let geofenceFailed = false;
{
  const pct1 = (v) => `${(v * 100).toFixed(1)}%`;
  const checks = [];
  const ok = (name, cond) => {
    checks.push([name, cond]);
    if (!cond) geofenceFailed = true;
  };
  // Ray casting on shapes where naive implementations go wrong.
  const square = [[0, 0], [0, 10], [10, 10], [10, 0]];
  const cShape = [[0, 0], [0, 10], [3, 10], [3, 3], [7, 3], [7, 10], [10, 10], [10, 0]]; // concave
  ok('inside a square', pointInPolygon(5, 5, square));
  ok('outside a square', !pointInPolygon(15, 5, square));
  ok('concave: inside the arm', pointInPolygon(5, 1, cShape));
  ok('concave: in the notch is outside', !pointInPolygon(5, 6, cShape));
  ok('ray through a vertex counts once', pointInPolygon(3, 1, cShape) && !pointInPolygon(3, 11, cShape));
  const g = new Geofences();
  let threw = 0;
  for (const bad of [[[0, 0], [1, 1]], [[0, 0], [1, 1], [2, 2]], [[0, 0], [1, 1], [0, 0]], [[0, 0], [95, 1], [1, 0]]]) {
    try {
      g.addZone({ name: 'bad', polygon: bad });
    } catch {
      threw++;
    }
  }
  ok('rejects <3 points, collinear, repeated and out-of-range polygons', threw === 4);
  // A real-sized ring (~1 km square); the abstract 10-degree square above
  // would exceed the zone size limit.
  const block = [[18.5, 73.8], [18.5, 73.81], [18.51, 73.81], [18.51, 73.8]];
  ok('accepts a closed ring', g.addZone({ name: 'ring', polygon: [...block, block[0]] }).polygon.length === 4);

  // One clean drive: exactly enter then exit, at the right places.
  const one = driveThroughZone({ seed: 1, noiseM: 12 }); // server defaults
  const seq = one.events.map((e) => e.event).join(',');
  ok('drive-through fires enter then exit, once each', seq === 'enter,exit');
  ok('only the fleet\'s own zone fires', one.events.every((e) => e.zone === 'Test Depot'));
  ok('enter just past the west edge, exit just past the east edge (within 80 m)',
    one.events.length === 2 && one.events[0].x >= 800 && one.events[0].x - 800 <= 80 &&
      one.events[1].x >= 1200 && one.events[1].x - 1200 <= 80);
  const small = driveThroughZone({ seed: 2, noiseM: 12, zoneM: 40 });
  ok('a 40 m zone (narrower than the band) still fires enter,exit',
    small.events.map((e) => e.event).join(',') === 'enter,exit');
  ok('enter happens before exit', one.events.length === 2 && one.events[0].ts < one.events[1].ts);

  // Flapping: across many noisy drives, how often is the sequence not a clean enter,exit?
  const runs = 100;
  const flap = {};
  const modes = { naive: { bufferM: 0, confirmFixes: 1 }, defaults: {} };
  for (const [mode, opts] of Object.entries(modes)) {
    let clean = 0;
    let extra = 0;
    for (let seed = 1; seed <= runs; seed++) {
      const ev = driveThroughZone({ seed, noiseM: 25, ...opts }).events;
      if (ev.map((e) => e.event).join(',') === 'enter,exit') clean++;
      extra += Math.max(0, ev.length - 2);
    }
    flap[mode] = { clean, extra };
  }
  ok('with the default guards, >= 95% of noisy drives are a clean enter,exit', flap.defaults.clean >= 95);

  console.log('=== geofence ==============================================');
  for (const [name, cond] of checks) console.log(`  ${cond ? 'PASS' : 'FAIL'}  ${name}`);
  console.log(`  drive-through events       ${one.events.map((e) => `${e.event}@${e.x}m`).join(', ')}`);
  console.log(`  25 m GPS noise, ${runs} drives:`);
  console.log(`    report on first fix      ${pct1(flap.naive.clean / runs)} clean, ${flap.naive.extra} spurious events`);
  console.log(`    30 m band + 2 fixes      ${pct1(flap.defaults.clean / runs)} clean, ${flap.defaults.extra} spurious events (defaults)`);
  console.log(`  result                     ${geofenceFailed ? 'FAIL' : 'PASS'}\n`);
}
if (args.get('geofence-only')) process.exit(geofenceFailed || onewayFailed ? 1 : 0);

const minutes = args.get('minutes') ?? 20;
const seed = args.get('seed') ?? 7;
const vehicles = args.get('vehicles') ?? 16;
const noiseM = args.get('noise') ?? 16;

const net = new RoadNetwork();
const matcherCfg = {};
if (args.has('sigma')) matcherCfg.gpsSigmaM = args.get('sigma');
if (args.has('beta')) matcherCfg.beta = args.get('beta');
if (args.has('radius')) matcherCfg.searchRadiusM = args.get('radius');
if (args.has('uturn')) matcherCfg.uturnPenalty = args.get('uturn');
if (args.has('uturnmin')) matcherCfg.uturnMinM = args.get('uturnmin');
const matcher = new MapMatcher(net, matcherCfg);

let clock = Date.UTC(2026, 8, 5, 6, 0, 0);
const sim = new FleetSimulator(net, { vehicles, noiseM, seed, now: () => clock });
sim.config.timeScale = 1;
sim.ensureVehicles();

const fixes = [];
sim.post = (p) => fixes.push(p);

const TICK = sim.tickMs;
const ticks = Math.round((minutes * 60 * 1000) / TICK);
for (let i = 0; i < ticks; i++) {
  sim.tick();
  clock += TICK;
}

console.log(`network   ${JSON.stringify(net.stats())}`);
const rs = matcher.restrictionStats;
console.log(`simulated ${minutes} min, ${vehicles} vehicles, ${fixes.length} fixes, GPS sigma ${noiseM} m, seed ${seed}`);
console.log(`confidence ${matcher.confidence.source}${matcher.confidence.trainedOn ? ` (trained on ${matcher.confidence.trainedOn} samples)` : ''}`);
console.log(`matcher   ${JSON.stringify(matcher.cfg)}\n`);

const byClass = new Map();
const latencies = [];
let matched = 0;
let unmatched = 0;
let correct = 0;
let confSum = 0;
let snapSum = 0;
let posErrSum = 0;
let posErrSq = 0;
let revisions = 0;
let rawErrSum = 0;
let rawErrSq = 0;
let outliers = 0;
let outliersCorrect = 0;
let roadCorrect = 0;
const samples = []; // confidence-model training samples, one per matched fix

/**
 * "Right road": the matched segment is the true one, or the next/previous
 * segment of the same named road. OSM segments are only tens of metres long,
 * so snapping one segment early or late on the right street is not a
 * mis-match, and that is the question confidence should answer.
 */
function onRightRoad(matchedId, truthId) {
  if (matchedId === truthId) return true;
  const a = net.edges[matchedId];
  const b = net.edges[truthId];
  if (!a || !b || a.name !== b.name) return false;
  return a.a === b.a || a.a === b.b || a.b === b.a || a.b === b.b;
}

for (const fix of fixes) {
  const r = matcher.match(fix);
  latencies.push(r.latencyMs);
  revisions += r.revisions ? r.revisions.length : 0;
  if (!r.matched) {
    unmatched++;
    continue;
  }
  matched++;
  confSum += r.confidence;
  snapSum += r.matched.snapM;
  const truthKind = net.edges[fix.meta.truthEdgeId].kind;
  const hit = r.matched.edgeId === fix.meta.truthEdgeId;
  if (hit) correct++;
  const right = onRightRoad(r.matched.edgeId, fix.meta.truthEdgeId);
  if (right) roadCorrect++;
  const f = matcher.track(fix.deviceId).lastFeatures;
  samples.push({
    seed,
    device: fix.deviceId,
    posterior: f.posterior,
    proximity: f.proximity,
    continuity: f.continuity,
    snapDist: f.snapDist,
    speedRatio: f.speedRatio,
    headingDelta: f.headingDelta,
    candidateCount: f.candidateCount,
    snapDistNorm: f.snapDistNorm,
    headingDeltaNorm: f.headingDeltaNorm,
    correct: right,
    exactEdge: hit,
  });
  const rawErr = haversine(fix.meta.truthLat, fix.meta.truthLon, fix.lat, fix.lon);
  rawErrSum += rawErr;
  rawErrSq += rawErr * rawErr;
  const posErr = haversine(fix.meta.truthLat, fix.meta.truthLon, r.matched.lat, r.matched.lon);
  posErrSum += posErr;
  posErrSq += posErr * posErr;
  const bucket = byClass.get(truthKind) || { n: 0, correct: 0, err: 0 };
  bucket.n++;
  if (hit) bucket.correct++;
  bucket.err += posErr;
  byClass.set(truthKind, bucket);
  if (fix.meta.outlier) {
    outliers++;
    if (hit) outliersCorrect++;
  }
}

latencies.sort((a, b) => a - b);
const pct = (p) => latencies[Math.min(latencies.length - 1, Math.floor(p * latencies.length))];
const pc = (v) => `${(v * 100).toFixed(1)}%`;

console.log('=== match quality =========================================');
row('fixes ingested', fixes.length);
row('matched', `${matched} (${pc(matched / fixes.length)})`);
row('unmatched (off-network)', `${unmatched} (${pc(unmatched / fixes.length)})`);
row('segment accuracy', pc(correct / matched));
row('road accuracy', `${pc(roadCorrect / matched)}  (right street; segment accuracy counts the next segment as wrong)`);
row('mean confidence', (confSum / matched).toFixed(3));
row('mean snap distance', `${(snapSum / matched).toFixed(1)} m`);
row('raw position error', `${(rawErrSum / matched).toFixed(1)} m mean, ${Math.sqrt(rawErrSq / matched).toFixed(1)} m rmse`);
row('matched position error', `${(posErrSum / matched).toFixed(1)} m mean, ${Math.sqrt(posErrSq / matched).toFixed(1)} m rmse`);
row('error reduction', `${(((rawErrSum - posErrSum) / rawErrSum) * 100).toFixed(1)}% mean, ${((1 - Math.sqrt(posErrSq / matched) / Math.sqrt(rawErrSq / matched)) * 100).toFixed(1)}% rmse`);
row('self-revisions', `${revisions} (${pc(revisions / matched)} of fixes)`);
row('outlier fixes', `${outliers}, ${pc(outliersCorrect / (outliers || 1))} still correct`);
row('U-turn penalised winners', `${rs.uturnPenalties}`);
row('banned turns decided', `${rs.overrides} fixes (routing hit a banned turn on ${rs.fixesWithBannedTurns})`);

console.log('\n=== accuracy by road class ================================');
for (const [kind, b] of [...byClass.entries()].sort((a, b) => b[1].n - a[1].n)) {
  row(kind, `${pc(b.correct / b.n)}  (n=${b.n}, mean err ${(b.err / b.n).toFixed(1)} m)`);
}

// ---- confidence: hand-tuned vs trained, on this run -----------------------------
// Confidence does not change which road is picked, so match accuracy is the
// same either way; compare how well each score predicts "on the right road".
{
  const y = samples.map((x) => (x.correct ? 1 : 0));
  const hand = samples.map((x) => handTunedScore(x));
  const trainedModel = loadConfidenceModel(undefined, { log: { warn() {} } });
  const trained = trainedModel.source === 'trained' ? samples.map((x) => trainedModel.score(x)) : null;
  const mh = scoreMetrics(hand, y);
  const mt = trained ? scoreMetrics(trained, y) : null;
  const f3 = (v) => (Number.isFinite(v) ? v.toFixed(3) : '—');
  const better = (a, b, lowerIsBetter) => (b == null ? '' : (lowerIsBetter ? b < a : b > a) ? '  trained better' : '  hand-tuned better');

  console.log('\n=== confidence model: hand-tuned vs trained =====================');
  if (!trained) {
    console.log('  no trained weights (tools/confidence-weights.json); run tools/train-confidence.js');
  } else if ((trainedModel.trainingSeeds || []).includes(seed)) {
    console.log(`  WARNING: seed ${seed} was used to train this model, so these numbers are optimistic.`);
    console.log('  Re-run with a seed it has not seen, e.g. --seed 1001.');
  }
  console.log(`  ${'metric'.padEnd(22)} ${'hand-tuned'.padStart(11)} ${'trained'.padStart(9)}`);
  const line = (name, key, lower, note = '') =>
    console.log(`  ${name.padEnd(22)} ${f3(mh[key]).padStart(11)} ${(mt ? f3(mt[key]) : '—').padStart(9)}${mt ? better(mh[key], mt[key], lower) : ''}${note}`);
  line('AUC (ranking)', 'auc', false, '   higher = better');
  line('log-loss', 'logLoss', true, '   lower = better');
  line('Brier score', 'brier', true, '   lower = better');
  line('calibration error', 'ece', true, '   lower = better');
  line('accuracy @ 0.5', 'accuracy', false);
  console.log(`  (${samples.length} matched fixes; ${pc(mh.positiveRate)} on the right road; match accuracy is identical under both)`);

  console.log('\n  calibration: when a score says X, how often is the match right?');
  console.log(`  ${'score'.padEnd(10)} ${'hand-tuned'.padStart(20)} ${'trained'.padStart(20)}`);
  const ch = calibration(hand, y, 5).bins;
  const ct = trained ? calibration(trained, y, 5).bins : null;
  for (let i = 0; i < ch.length; i++) {
    const cell = (b) => (b && b.n ? `${pc(b.hitRate).padStart(6)} (n=${String(b.n).padStart(4)})` : '—'.padStart(18));
    console.log(`  ${`${ch[i].lo.toFixed(1)}-${ch[i].hi.toFixed(1)}`.padEnd(10)} ${cell(ch[i]).padStart(20)} ${(ct ? cell(ct[i]) : '—').padStart(20)}`);
  }
}

// ---- training samples ------------------------------------------------------------
if (!args.get('no-log')) {
  const out = path.join(path.dirname(fileURLToPath(import.meta.url)), 'training-data.jsonl');
  let kept = [];
  if (fs.existsSync(out)) {
    kept = fs
      .readFileSync(out, 'utf8')
      .split('\n')
      .filter((l) => l.trim() && JSON.parse(l).seed !== seed); // replace this seed's samples
  }
  fs.writeFileSync(out, [...kept, ...samples.map((x) => JSON.stringify(x))].join('\n') + '\n');
  const seeds = new Set([...kept.map((l) => JSON.parse(l).seed), seed]);
  console.log(`\ntraining  ${samples.length} samples for seed ${seed} -> tools/training-data.jsonl (${kept.length + samples.length} samples, seeds ${[...seeds].sort((a, b) => a - b).join(', ')})`);
}

console.log('\n=== throughput ============================================');
row('latency p50', `${pct(0.5).toFixed(2)} ms`);
row('latency p95', `${pct(0.95).toFixed(2)} ms`);
row('latency p99', `${pct(0.99).toFixed(2)} ms`);
row('max sustained rate', `${Math.round(1000 / (pct(0.5) || 0.01))} fixes/s single-threaded`);

function row(label, value) {
  console.log(`  ${label.padEnd(26)} ${value}`);
}

if (onewayFailed || geofenceFailed) process.exitCode = 1;
