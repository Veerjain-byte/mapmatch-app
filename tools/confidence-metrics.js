// How good is a confidence score? Shared by tools/validate.js and
// tools/train-confidence.js so both report the same numbers.
//
// Confidence never changes which road the matcher picks, so "match accuracy"
// is the same under any confidence model. What differs is whether the number
// can be trusted:
//   AUC        ranking: does a higher score mean more likely correct? (0.5 = coin flip)
//   log-loss   probability quality; lower is better
//   Brier      mean squared error of the probability; lower is better
//   ECE        expected calibration error: average gap between the stated
//              confidence and the observed hit rate, over 10 bins; lower is better
//   accuracy   treating score >= 0.5 as "correct"

const EPS = 1e-12;

/** @param {number[]} p scores in [0,1]  @param {(0|1)[]} y labels */
export function scoreMetrics(p, y) {
  const n = p.length;
  let ll = 0;
  let brier = 0;
  let acc = 0;
  for (let i = 0; i < n; i++) {
    const q = Math.min(1 - EPS, Math.max(EPS, p[i]));
    ll -= y[i] ? Math.log(q) : Math.log(1 - q);
    brier += (p[i] - y[i]) ** 2;
    if ((p[i] >= 0.5 ? 1 : 0) === y[i]) acc++;
  }
  return {
    n,
    auc: auc(p, y),
    logLoss: ll / n,
    brier: brier / n,
    ece: calibration(p, y).ece,
    accuracy: acc / n,
    positiveRate: y.reduce((a, b) => a + b, 0) / n,
  };
}

/** ROC AUC via the rank-sum formulation (ties get average ranks). */
export function auc(p, y) {
  const idx = p.map((v, i) => i).sort((a, b) => p[a] - p[b]);
  const ranks = new Array(p.length);
  for (let i = 0; i < idx.length; ) {
    let j = i;
    while (j + 1 < idx.length && p[idx[j + 1]] === p[idx[i]]) j++;
    const r = (i + j) / 2 + 1;
    for (let k = i; k <= j; k++) ranks[idx[k]] = r;
    i = j + 1;
  }
  let pos = 0;
  let sum = 0;
  for (let i = 0; i < y.length; i++) {
    if (y[i]) {
      pos++;
      sum += ranks[i];
    }
  }
  const neg = y.length - pos;
  if (!pos || !neg) return NaN;
  return (sum - (pos * (pos + 1)) / 2) / (pos * neg);
}

/** Reliability table over `bins` equal-width bins, plus the expected calibration error. */
export function calibration(p, y, bins = 10) {
  const b = Array.from({ length: bins }, (_, i) => ({ lo: i / bins, hi: (i + 1) / bins, n: 0, sumP: 0, hits: 0 }));
  for (let i = 0; i < p.length; i++) {
    const k = Math.min(bins - 1, Math.floor(p[i] * bins));
    b[k].n++;
    b[k].sumP += p[i];
    b[k].hits += y[i];
  }
  let ece = 0;
  for (const x of b) {
    if (!x.n) continue;
    x.meanP = x.sumP / x.n;
    x.hitRate = x.hits / x.n;
    ece += (x.n / p.length) * Math.abs(x.meanP - x.hitRate);
  }
  return { bins: b, ece };
}
