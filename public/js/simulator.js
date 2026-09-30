// Trajectory Simulator: start / pause / reset the built-in fleet and tune how
// it generates GPS (vehicles, speed-up, noise, sampling, outliers, dropouts,
// urban multipath). Values go to the existing POST /api/sim/* endpoints; the
// server clamps them to server/limits.js SIM_LIMITS.

import { $, el, on, fmt, animateNumber, adminPost, isAdmin, makeSlider, shared } from './ui.js';
import { LineChart } from './charts.js';
import { clearTracks } from './app.js';

// Slider ranges stay inside SIM_LIMITS so what you set is what runs.
const SPECS = [
  { key: 'vehicles', id: 'simRngVehicles', label: 'Vehicles', min: 1, max: 48, step: 1, format: (v) => `${Math.round(v)}`, toApi: (v) => v, fromApi: (v) => v },
  { key: 'timeScale', id: 'simRngSpeed', label: 'Speed', hint: 'simulated time vs wall clock', min: 0.5, max: 20, step: 0.5, format: (v) => `${v.toFixed(1)}×`, toApi: (v) => v, fromApi: (v) => v },
  { key: 'noiseM', id: 'simRngNoise', label: 'GPS noise', hint: 'σ', min: 0, max: 60, step: 1, format: (v) => `${Math.round(v)} m`, toApi: (v) => v, fromApi: (v) => v },
  { key: 'sampleMs', id: 'simRngSample', label: 'Sampling interval', min: 500, max: 10000, step: 250, format: (v) => `${(v / 1000).toFixed(v % 1000 ? 2 : 0)} s`, toApi: (v) => v, fromApi: (v) => v },
  { key: 'outlierRate', id: 'simRngOutlier', label: 'Outlier fixes', hint: 'multipath jumps', min: 0, max: 25, step: 1, format: (v) => `${Math.round(v)}%`, toApi: (v) => v / 100, fromApi: (v) => v * 100 },
  { key: 'dropoutRate', id: 'simRngDropout', label: 'Dropouts', hint: 'fixes lost', min: 0, max: 25, step: 1, format: (v) => `${Math.round(v)}%`, toApi: (v) => v / 100, fromApi: (v) => v * 100 },
];

const sliders = new Map();
let pending = {};
let timer = null;

function queue(key, value) {
  pending[key] = value;
  clearTimeout(timer);
  timer = setTimeout(flush, 220);
}
async function flush() {
  const body = pending;
  pending = {};
  if (!Object.keys(body).length) return;
  const res = await adminPost('/api/sim/config', body);
  if (res.ok) {
    const out = await res.json().catch(() => null);
    if (out && out.sim) render(out.sim);
  }
}

const host = $('simSliders');
for (const spec of SPECS) {
  const s = makeSlider({ ...spec, value: spec.min }, (v) => queue(spec.key, spec.toApi(v)));
  sliders.set(spec.key, { ...s, spec });
  host.append(s.wrap);
}
$('simUrban').addEventListener('change', (e) => queue('urbanCanyon', e.target.checked));

async function action(name, btn) {
  btn.disabled = true;
  try {
    const res = await adminPost(`/api/sim/${name}`);
    if (!res.ok) return;
    const out = await res.json().catch(() => null);
    if (name === 'reset') clearTracks();
    if (out && out.sim) render(out.sim);
  } finally {
    btn.disabled = false;
    syncButtons();
  }
}
$('simStart').addEventListener('click', (e) => action('start', e.currentTarget));
$('simPause').addEventListener('click', (e) => action('stop', e.currentTarget));
$('simReset').addEventListener('click', (e) => {
  if (!window.confirm('Reset clears every track on the map and the matcher state. Continue?')) return;
  action('reset', e.currentTarget);
});

function syncButtons() {
  const admin = isAdmin();
  const running = !!(shared.sim && shared.sim.running);
  $('simStart').disabled = !admin || running;
  $('simPause').disabled = !admin || !running;
  $('simReset').disabled = !admin;
  $('simUrban').disabled = !admin;
  for (const s of sliders.values()) s.input.disabled = !admin;
  $('simAdminNote').hidden = admin || shared.viewer.authMode === 'open';
}

function render(sim) {
  if (!sim) return;
  shared.sim = sim;
  const pill = $('simState');
  pill.querySelector('.dot').className = `dot ${sim.running ? 'live' : ''}`;
  pill.querySelector('span').textContent = sim.running ? 'Running' : 'Paused';
  animateNumber($('simVehicles'), sim.vehicles, (v) => fmt.n0(v));
  animateNumber($('simSent'), sim.sent, (v) => fmt.compact(v));
  animateNumber($('simFailures'), sim.failures, (v) => fmt.n0(v));
  const cfg = sim.config || {};
  for (const [key, s] of sliders) if (cfg[key] != null) s.set(s.spec.fromApi(cfg[key]));
  if (document.activeElement !== $('simUrban')) $('simUrban').checked = !!cfg.urbanCanyon;
  const fleets = sim.fleets || [];
  const list = $('simFleets');
  if (list.children.length !== fleets.length || list.dataset.v !== fleets.join('|')) {
    list.dataset.v = fleets.join('|');
    list.replaceChildren(...(fleets.length ? fleets.map((f) => el('li', null, f)) : [el('li', 'faint', '—')]));
  }
  syncButtons();
}

const chart = new LineChart($('chSimThroughput'), {
  label: 'Simulated throughput',
  series: [{ key: 'v', label: 'fixes/s', color: '#00e5ff' }],
  floor: 0,
  minSpan: 1,
  format: (v) => v.toFixed(1),
  empty: 'Start the simulation to see fixes flow.',
});
let lastT = 0;
on('metrics', (m) => {
  animateNumber($('simRate'), m.throughput, (v) => `${fmt.n1(v)}/s`);
  if (Date.now() - lastT > 1000) {
    lastT = Date.now();
    chart.setData((m.throughputSeries || []).map((p) => ({ t: p.t, v: p.v })));
  }
});

let lastRender = 0;
on('sim', (sim) => {
  // Ticks arrive ~3 times a second; the counters do not need more than 1 Hz.
  if (Date.now() - lastRender < 900) return;
  lastRender = Date.now();
  render(sim);
});
on('hello', (d) => render(d.sim));
on('viewer', syncButtons);
syncButtons();
