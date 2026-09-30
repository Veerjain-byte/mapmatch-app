// Validation: how well the matcher is doing, over time. Each point is the
// server's rolling 60 s window, taken from the live stream (no polling),
// sampled every 2 s while the app is open, kept for 10 minutes. Segment
// accuracy needs ground truth, which the built-in simulator supplies as
// meta.truthEdgeId; real devices have none, so that chart stays empty for them.

import { $, on, drawHistogram, adminFetch, isAdmin, makeSlider, shared, notice } from './ui.js';
import { LineChart } from './charts.js';

const SAMPLE_MS = 2000;
const KEEP = 300; // 10 minutes
const samples = [];

const CYAN = '#00e5ff';
const VIOLET = '#a78bfa';
const MUTED = '#8b95a7';

const defs = {
  accuracy: {
    series: [{ key: 'acc', label: 'accuracy', color: CYAN }],
    min: 0, max: 100, format: (v) => `${v.toFixed(0)}%`,
    now: (p) => (p.acc == null ? 'no ground truth' : `${p.acc.toFixed(1)}%`),
    empty: 'Needs simulator ground truth',
  },
  snap: {
    series: [{ key: 'snapMean', label: 'mean', color: CYAN }, { key: 'snapRmse', label: 'RMSE', color: VIOLET, fill: false }],
    floor: 0, format: (v) => `${v.toFixed(0)} m`,
    now: (p) => (p.snapMean == null ? '—' : `${p.snapMean.toFixed(1)} m`),
  },
  confidence: {
    series: [{ key: 'conf', label: 'mean', color: CYAN }, { key: 'low', label: 'below 0.5', color: MUTED, fill: false, dash: [3, 3] }],
    min: 0, max: 1, format: (v) => v.toFixed(2),
    now: (p) => (p.conf == null ? '—' : p.conf.toFixed(2)),
  },
  latency: {
    series: [{ key: 'p95', label: 'p95', color: CYAN }, { key: 'p50', label: 'p50', color: VIOLET, fill: false }],
    floor: 0, minSpan: 1, format: (v) => (v < 10 ? v.toFixed(1) : v.toFixed(0)),
    now: (p) => (p.p95 == null ? '—' : `${p.p95.toFixed(2)} ms`),
  },
  throughput: {
    series: [{ key: 'tput', label: 'fixes/s', color: CYAN }],
    floor: 0, minSpan: 1, format: (v) => v.toFixed(1),
    now: (p) => `${p.tput.toFixed(1)}/s`,
  },
  unmatched: {
    series: [{ key: 'unm', label: 'unmatched', color: CYAN }],
    min: 0, format: (v) => `${v.toFixed(1)}%`, minSpan: 2,
    now: (p) => (p.unm == null ? '—' : `${p.unm.toFixed(2)}%`),
  },
};

const charts = {};
document.querySelectorAll('#view-validation .chart-card').forEach((card) => {
  const key = card.dataset.series;
  const d = defs[key];
  charts[key] = {
    chart: new LineChart(card.querySelector('.chart'), { label: card.querySelector('h2').textContent, empty: 'Collecting samples…', ...d }),
    value: card.querySelector('.card-value'),
    now: d.now,
  };
});

let lastSample = 0;
on('metrics', (m) => {
  const now = Date.now();
  // histogram + headline always track the latest window
  $('snapMean').textContent = m.windowPoints ? `μ ${m.meanSnapM.toFixed(1)} m · rmse ${m.rmseSnapM.toFixed(1)} m` : '—';
  drawHistogram($('histSnap'), m.snapHistogram, () => false);
  if (now - lastSample < SAMPLE_MS) return;
  lastSample = now;
  const has = m.windowPoints > 0;
  samples.push({
    t: now,
    acc: m.accuracy == null ? null : m.accuracy * 100,
    snapMean: has ? m.meanSnapM : null,
    snapRmse: has ? m.rmseSnapM : null,
    conf: has ? m.meanConfidence : null,
    low: has ? m.lowConfidenceRate : null,
    p50: has ? m.latencyP50 : null,
    p95: has ? m.latencyP95 : null,
    tput: m.throughput,
    unm: has ? (1 - m.matchRate) * 100 : null,
  });
  if (samples.length > KEEP) samples.shift();
  const last = samples[samples.length - 1];
  for (const c of Object.values(charts)) {
    c.chart.setData(samples);
    c.value.textContent = c.now(last);
  }
  const span = Math.round((last.t - samples[0].t) / 1000);
  $('valWindow').textContent = samples.length < 2 ? 'Collecting' : `Last ${span >= 60 ? `${Math.round(span / 60)} min` : `${span} s`}`;
  $('valDot').className = 'dot live';
  const note = $('valNote');
  if (m.accuracy == null && has) {
    note.hidden = false;
    note.textContent = 'Segment accuracy needs ground truth. It is measured on simulated vehicles (the simulator knows the true road); real devices contribute to every other chart.';
  } else if (!(shared.viewer && shared.viewer.fleetId)) note.hidden = true;
});
on('viewer', (v) => {
  if (v && v.fleetId) {
    $('valNote').hidden = false;
    $('valNote').textContent = `These charts cover your fleet (${v.fleetId}) only.`;
  }
});
on('status', (s) => {
  if (s !== 'live') $('valDot').className = 'dot warn';
});
on('metrics-hidden', () => {
  const note = $('valNote');
  note.hidden = false;
  note.textContent = 'Pipeline metrics are hidden for fleet keys. Sign in as admin, or use the dashboard password, to see validation charts.';
});

// ---- matcher parameters (admin) ----------------------------------------------------

const MATCHER = [
  { key: 'gpsSigmaM', id: 'mtSigma', label: 'GPS sigma', hint: 'expected fix error', min: 5, max: 60, step: 1, format: (v) => `${Math.round(v)} m` },
  { key: 'beta', id: 'mtBeta', label: 'Transition β', hint: 'route vs straight-line tolerance', min: 1, max: 30, step: 0.5, format: (v) => v.toFixed(1) },
  { key: 'searchRadiusM', id: 'mtRadius', label: 'Search radius', hint: 'candidate roads', min: 30, max: 250, step: 5, format: (v) => `${Math.round(v)} m` },
];
const msliders = new Map();
let pending = {};
let timer = null;
for (const spec of MATCHER) {
  const s = makeSlider({ ...spec, value: spec.min }, (v) => {
    pending[spec.key] = v;
    clearTimeout(timer);
    timer = setTimeout(async () => {
      const body = pending;
      pending = {};
      const res = await adminFetch('POST', '/api/matcher/config', body);
      if (res.ok) {
        const out = await res.json().catch(() => null);
        if (out && out.config) applyCfg(out.config);
        const adj = out && out.clamped ? Object.keys(out.clamped) : [];
        if (adj.length) notice(`Adjusted to the allowed range: ${adj.join(', ')}.`);
      }
    }, 220);
  });
  msliders.set(spec.key, s);
  $('matcherSliders').append(s.wrap);
}
function applyCfg(cfg) {
  if (!cfg) return;
  shared.matcherCfg = cfg;
  for (const [key, s] of msliders) if (cfg[key] != null) s.set(cfg[key]);
}
function syncAdmin() {
  const admin = isAdmin();
  for (const s of msliders.values()) s.input.disabled = !admin;
}
on('hello', (d) => applyCfg(d.matcher));
on('viewer', syncAdmin);
syncAdmin();

export function showValidation() {
  for (const c of Object.values(charts)) c.chart.draw();
}
