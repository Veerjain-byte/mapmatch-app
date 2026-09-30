// Train the match-confidence model.
//
//   node tools/validate.js --seed 1 && node tools/validate.js --seed 2 && ...   # collect samples
//   node tools/train-confidence.js [--epochs 4000] [--lr 0.5] [--l2 0.0001]
//                                  [--heading-dropout 0.3] [--heading-noise 20]
//
// Logistic regression, fitted from scratch with full-batch gradient descent:
//   P(right road) = sigmoid(w0 + w1*posterior + w2*proximity + w3*continuity
//                           + w4*snapDistNorm + w5*speedRatio + w6*headingDeltaNorm)
// Features are standardised for training (so one learning rate suits all of
// them) and the weights are converted back to raw feature units before
// saving, so the matcher applies the formula above directly.
//
// Held-out split: 20% of *vehicle tracks* (not individual fixes) are held
// out. Consecutive fixes of one vehicle are nearly identical, so a random
// per-fix split would put near-duplicates on both sides and overstate how
// well the model generalises.
//
// Missing features (null, e.g. a device that reports no heading) are filled
// with their training mean, both here and in the matcher; the means are saved
// with the weights.
//
// Heading robustness: the simulator's reported heading is the true direction
// +/- 8 degrees, far cleaner than real receivers (noisy at low speed, useless
// when stopped, often absent). A model trained on it leans on heading heavily.
// --heading-dropout P hides the heading on a fraction P of training samples
// and --heading-noise D adds up to +/-D degrees of extra error, so the model
// learns not to trust heading more than real devices deserve.
//
// Reads tools/training-data.jsonl, writes tools/confidence-weights.json.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FEATURES, sigmoid, handTunedScore } from '../server/confidence.js';
import { hashCode } from '../server/hash.js';
import { scoreMetrics, calibration } from './confidence-metrics.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const IN = path.join(here, 'training-data.jsonl');
const OUT = path.join(here, 'confidence-weights.json');

const args = new Map();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i].replace(/^--/, ''), Number(process.argv[i + 1]));
const EPOCHS = args.get('epochs') ?? 4000;
const LR = args.get('lr') ?? 0.5;
const L2 = args.get('l2') ?? 1e-4;
const HOLDOUT = 0.2;
const HEADING_DROPOUT = args.get('heading-dropout') ?? 0;
const HEADING_NOISE = args.get('heading-noise') ?? 0;

if (!fs.existsSync(IN)) {
  console.error(`No ${path.relative(process.cwd(), IN)}. Collect samples first: node tools/validate.js --seed 1`);
  process.exit(1);
}
const rows = fs
  .readFileSync(IN, 'utf8')
  .split('\n')
  .filter((l) => l.trim())
  .map((l) => JSON.parse(l));
if (rows.length < 200) {
  console.error(`Only ${rows.length} samples; collect more (several validate runs with different --seed).`);
  process.exit(1);
}

// ---- split by vehicle track ------------------------------------------------------
const isHeldOut = (r) => hashCode(`${r.seed}|${r.device}`) % 1000 < HOLDOUT * 1000;
let train = rows.filter((r) => !isHeldOut(r));
const test = rows.filter(isHeldOut);

// Optional heading augmentation (training side only; the held-out set is untouched).
if (HEADING_DROPOUT > 0 || HEADING_NOISE > 0) {
  let state = 12345;
  const rnd = () => (state = (state * 16807) % 2147483647) / 2147483647;
  train = train.map((r) => {
    if (r.headingDeltaNorm == null) return r;
    if (rnd() < HEADING_DROPOUT) return { ...r, headingDelta: null, headingDeltaNorm: null };
    if (!HEADING_NOISE) return r;
    const d = Math.min(90, Math.abs(r.headingDelta + (rnd() * 2 - 1) * HEADING_NOISE));
    return { ...r, headingDelta: d, headingDeltaNorm: d / 90 };
  });
}

// Training means, used to fill missing features.
const impute = {};
for (const k of FEATURES) {
  const vals = train.map((r) => r[k]).filter((v) => v != null);
  impute[k] = vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : 0;
}
const seeds = [...new Set(rows.map((r) => r.seed))].sort((a, b) => a - b);

// ---- standardise -----------------------------------------------------------------
const X = (set) => set.map((r) => FEATURES.map((k) => r[k] ?? impute[k]));
const Y = (set) => set.map((r) => (r.correct ? 1 : 0));
const Xtr = X(train);
const Ytr = Y(train);
const d = FEATURES.length;
const mean = new Array(d).fill(0);
const std = new Array(d).fill(0);
for (const x of Xtr) for (let j = 0; j < d; j++) mean[j] += x[j] / Xtr.length;
for (const x of Xtr) for (let j = 0; j < d; j++) std[j] += (x[j] - mean[j]) ** 2 / Xtr.length;
for (let j = 0; j < d; j++) std[j] = Math.sqrt(std[j]) || 1;
const Z = Xtr.map((x) => x.map((v, j) => (v - mean[j]) / std[j]));

// ---- full-batch gradient descent on the L2-regularised log-loss -------------------
let w = new Array(d).fill(0);
let b = Math.log((Ytr.reduce((a, c) => a + c, 0) + 1) / (Ytr.length - Ytr.reduce((a, c) => a + c, 0) + 1)); // start at the base rate
let prevLoss = Infinity;
let epochsRun = 0;
for (let epoch = 0; epoch < EPOCHS; epoch++) {
  const gw = new Array(d).fill(0);
  let gb = 0;
  let loss = 0;
  for (let i = 0; i < Z.length; i++) {
    let z = b;
    for (let j = 0; j < d; j++) z += w[j] * Z[i][j];
    const p = sigmoid(z);
    const err = p - Ytr[i];
    gb += err;
    for (let j = 0; j < d; j++) gw[j] += err * Z[i][j];
    const q = Math.min(1 - 1e-12, Math.max(1e-12, p));
    loss -= Ytr[i] ? Math.log(q) : Math.log(1 - q);
  }
  const n = Z.length;
  loss = loss / n + (L2 / 2) * w.reduce((a, c) => a + c * c, 0);
  b -= (LR * gb) / n;
  w = w.map((wj, j) => wj - LR * (gw[j] / n + L2 * wj));
  epochsRun = epoch + 1;
  if (Math.abs(prevLoss - loss) < 1e-10) break; // converged
  prevLoss = loss;
}

// Back to raw feature units: w_raw = w / std, bias_raw = b - sum(w * mean / std).
const weights = { bias: b };
FEATURES.forEach((k, j) => {
  weights[k] = w[j] / std[j];
  weights.bias -= (w[j] * mean[j]) / std[j];
});
const predict = (r) => {
  let z = weights.bias;
  for (const k of FEATURES) z += weights[k] * (r[k] ?? impute[k]);
  return sigmoid(z);
};

// ---- evaluate on the held-out tracks ------------------------------------------------
const yTest = Y(test);
const trainedHeld = scoreMetrics(test.map(predict), yTest);
const handHeld = scoreMetrics(test.map(handTunedScore), yTest);
const trainedTrain = scoreMetrics(train.map(predict), Ytr);

const r3 = (v) => Math.round(v * 1000) / 1000;
const model = {
  version: 1,
  features: FEATURES,
  formula: 'sigmoid(bias + sum(weights[f] * f))',
  normalisation: {
    snapDistNorm: 'min(snapDist_m / 100, 2)',
    headingDeltaNorm: 'headingDelta_deg (0-90, either direction of the road) / 90',
    speedRatio: 'route speed since previous fix / reported speed (or road-class speed), capped at 5',
  },
  label: 'correct = matched to the right road (the true segment, or an adjacent segment of the same named road)',
  weights,
  impute,
  augmentation: { headingDropout: HEADING_DROPOUT, headingNoiseDeg: HEADING_NOISE },
  trainedOn: train.length,
  heldOutSamples: test.length,
  totalSamples: rows.length,
  trainingSeeds: seeds,
  trainedAt: new Date().toISOString(),
  training: { epochs: epochsRun, learningRate: LR, l2: L2 },
  heldOut: {
    trained: Object.fromEntries(Object.entries(trainedHeld).map(([k, v]) => [k, r3(v)])),
    handTuned: Object.fromEntries(Object.entries(handHeld).map(([k, v]) => [k, r3(v)])),
  },
};
fs.writeFileSync(OUT, JSON.stringify(model, null, 2) + '\n');

// ---- report ---------------------------------------------------------------------------
const f3 = (v) => v.toFixed(3);
const pc = (v) => `${(v * 100).toFixed(1)}%`;
console.log(`samples   ${rows.length} from seeds ${seeds.join(', ')}: ${train.length} train / ${test.length} held out (20% of vehicle tracks)`);
console.log(`labels    ${pc(rows.filter((r) => r.correct).length / rows.length)} on the right road`);
console.log(`training  ${epochsRun} epochs of gradient descent (lr ${LR}, L2 ${L2}); train log-loss ${f3(trainedTrain.logLoss)}\n`);
console.log('weights (raw feature units)');
console.log(`  bias               ${weights.bias >= 0 ? ' ' : ''}${weights.bias.toFixed(4)}`);
for (const k of FEATURES) console.log(`  ${k.padEnd(18)} ${weights[k] >= 0 ? ' ' : ''}${weights[k].toFixed(4)}`);
console.log('\nheld-out tracks        hand-tuned   trained');
const line = (name, key) => console.log(`  ${name.padEnd(20)} ${f3(handHeld[key]).padStart(10)} ${f3(trainedHeld[key]).padStart(9)}`);
line('accuracy @ 0.5', 'accuracy');
line('AUC', 'auc');
line('log-loss', 'logLoss');
line('Brier score', 'brier');
line('calibration error', 'ece');
console.log('\n  held-out calibration      hand-tuned            trained');
const ch = calibration(test.map(handTunedScore), yTest, 5).bins;
const ct = calibration(test.map(predict), yTest, 5).bins;
for (let i = 0; i < ch.length; i++) {
  const cell = (x) => (x.n ? `${pc(x.hitRate).padStart(6)} (n=${String(x.n).padStart(4)})` : '—'.padStart(17));
  console.log(`  score ${ch[i].lo.toFixed(1)}-${ch[i].hi.toFixed(1)}   ${cell(ch[i])}   ${cell(ct[i])}`);
}
// How the model copes when devices send no heading (filled with the training mean).
const noHeading = test.map((r) => ({ ...r, headingDelta: null, headingDeltaNorm: null }));
const nh = scoreMetrics(noHeading.map(predict), yTest);
const nhHand = scoreMetrics(noHeading.map(handTunedScore), yTest);
console.log('\nsame held-out tracks, devices sending NO heading');
console.log(`  AUC ${f3(nhHand.auc)} -> ${f3(nh.auc)}, log-loss ${f3(nhHand.logLoss)} -> ${f3(nh.logLoss)}, calibration error ${f3(nhHand.ece)} -> ${f3(nh.ece)}  (hand-tuned -> trained)`);
model.heldOut.trainedNoHeading = Object.fromEntries(Object.entries(nh).map(([k, v]) => [k, r3(v)]));
fs.writeFileSync(OUT, JSON.stringify(model, null, 2) + '\n');

console.log(`\nwrote ${path.relative(process.cwd(), OUT)}; the server and workers load it on their next start`);
