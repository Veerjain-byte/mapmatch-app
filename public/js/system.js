// System: the pipeline as an interactive architecture diagram, plus runtime
// status from GET /api/health (polled only while this view is open).

import { $, el, on, fmt, shared } from './ui.js';

const STAGES = [
  {
    id: 'gps',
    name: 'GPS data',
    what: 'Fixes from phones, trackers and the simulator',
    title: 'GPS data',
    body: 'Fixes arrive at POST /api/ingest as a single object, an array or NDJSON: from the phone tracker, the Android SDK, any HTTP client, or the built-in simulator. Each fix carries a device id and a position; time, speed, heading and reported accuracy improve the match when present.',
    bullets: ['Authenticated with an ingest key (x-api-key)', 'Batched uploads with an offline queue on phones', 'Unknown fields are ignored, never rejected'],
    facts: () => [
      ['Tracked devices', fmt.n0(shared.devices.size)],
      ['Ingest rate', shared.metrics ? `${fmt.n1(shared.metrics.throughput)}/s` : '—'],
      ['Total ingested', shared.metrics ? fmt.compact(shared.metrics.totalIngested) : '—'],
      ['Simulator', shared.sim ? (shared.sim.running ? 'running' : 'paused') : '—'],
    ],
  },
  {
    id: 'pre',
    name: 'Preprocessing',
    what: 'Auth, rate limits, validation',
    title: 'Preprocessing',
    body: 'Before a fix reaches the matcher it is authenticated, rate limited per key and per client, and checked for valid coordinates and time. Body size and batch length are capped so one client cannot starve the rest.',
    bullets: ['Token-bucket rate limits with Retry-After', 'Oversized bodies answered with 413', 'Tracks idle for an hour are evicted from memory'],
    facts: () => [
      ['Auth mode', shared.viewer.authMode || '—'],
      ['Your role', shared.viewer.role || 'viewer'],
      ['Max devices', health ? fmt.n0(health.limits && health.limits.maxDevices) : '—'],
      ['Evicted tracks', health && health.limits ? fmt.n0(health.limits.evictedTracks) : '—'],
    ],
  },
  {
    id: 'matcher',
    name: 'Map matcher',
    what: 'Streaming HMM with calibrated confidence',
    title: 'Map matcher',
    body: 'A hidden Markov model runs online, one fix at a time. Candidates are road segments inside the search radius; the emission term scores snap distance against the expected GPS error (σ), the transition term compares on-road route length with straight-line distance (β). Viterbi decoding keeps a five-fix window, so earlier fixes are revised when new evidence arrives.',
    bullets: ['One-way streets and banned turns respected', 'Confidence from a logistic model over six features', 'No road in range means unmatched, never forced'],
    facts: () => {
      const c = shared.matcherCfg || {};
      const m = shared.metrics;
      return [
        ['GPS sigma', c.gpsSigmaM != null ? `${c.gpsSigmaM} m` : '—'],
        ['Transition β', c.beta != null ? fmt.n1(c.beta) : '—'],
        ['Search radius', c.searchRadiusM != null ? `${c.searchRadiusM} m` : '—'],
        ['Latency p95', m && m.windowPoints ? `${fmt.n2(m.latencyP95)} ms` : '—'],
      ];
    },
  },
  {
    id: 'network',
    name: 'Road network',
    what: 'OpenStreetMap graph with a spatial index',
    title: 'Road network',
    body: 'The road graph is built from an OpenStreetMap extract into a directed graph with one-way streets and turn restrictions, then cached on disk so restarts take seconds. A grid index of roughly 550 m cells finds candidate segments for each fix in well under a millisecond.',
    bullets: ['Built once, reloaded from the cache', 'Street-level detail served per map view', 'Routing between candidates for the transition term'],
    facts: () => {
      const n = (health && health.network) || {};
      const s = shared.network || {};
      return [
        ['Nodes', fmt.compact(n.nodes)],
        ['Segments', fmt.compact(n.edges ?? s.edges)],
        ['Length', n.lengthKm != null ? `${fmt.n0(n.lengthKm)} km` : '—'],
        ['Source', n.source || '—'],
      ];
    },
  },
  {
    id: 'analytics',
    name: 'Analytics',
    what: 'Live stream, geofences, storage, webhooks',
    title: 'Analytics',
    body: 'Matches are pushed to browsers over server-sent events in 300 ms batches, with rolling pipeline metrics. Geofences raise enter, exit and dwell events with hysteresis so GPS jitter at an edge does not flap. SQLite keeps zones, events and recent history across restarts, and signed webhooks notify other systems.',
    bullets: ['Server-sent events with automatic reconnect', 'SQLite in WAL mode on the data volume', 'HMAC-signed webhooks with retries'],
    facts: () => [
      ['Stream clients', health ? fmt.n0(health.streamClients) : '—'],
      ['Geofence events', fmt.n0(shared.geoEvents.length)],
      ['Mean confidence', shared.metrics && shared.metrics.windowPoints ? fmt.n2(shared.metrics.meanConfidence) : '—'],
      ['Matched fixes', shared.metrics ? fmt.compact(shared.metrics.totalMatched) : '—'],
    ],
  },
];

let health = null;
let selected = 'matcher';
const arch = $('arch');
const nodes = [];

STAGES.forEach((stage, i) => {
  if (i) {
    const link = el('span', 'arch-link');
    link.setAttribute('aria-hidden', 'true');
    arch.append(link);
  }
  const btn = el('button', 'arch-node');
  btn.type = 'button';
  btn.id = `arch-${stage.id}`;
  btn.setAttribute('role', 'tab');
  btn.setAttribute('aria-controls', 'archDetail');
  btn.append(el('span', 'step', String(i + 1).padStart(2, '0')), el('span', 'name', stage.name), el('span', 'what', stage.what));
  btn.addEventListener('click', () => select(stage.id));
  nodes.push(btn);
  arch.append(btn);
});
// Arrow keys move between stages (WAI-ARIA tabs pattern).
arch.addEventListener('keydown', (e) => {
  const i = nodes.indexOf(document.activeElement);
  if (i < 0) return;
  const next = { ArrowRight: i + 1, ArrowDown: i + 1, ArrowLeft: i - 1, ArrowUp: i - 1 }[e.key];
  if (next == null) return;
  e.preventDefault();
  const n = nodes[(next + nodes.length) % nodes.length];
  n.focus();
  n.click();
});

function select(id) {
  selected = id;
  nodes.forEach((n, i) => {
    const on = STAGES[i].id === id;
    n.setAttribute('aria-selected', String(on));
    n.tabIndex = on ? 0 : -1;
  });
  renderDetail();
}

function renderDetail() {
  const stage = STAGES.find((s) => s.id === selected);
  const text = el('div');
  const ul = el('ul');
  for (const b of stage.bullets) ul.append(el('li', null, b));
  text.append(el('h3', null, stage.title), el('p', null, stage.body), ul);
  const dl = el('dl', 'facts');
  for (const [k, v] of stage.facts()) {
    const d = el('div');
    d.append(el('dt', null, k), el('dd', null, v));
    dl.append(d);
  }
  $('archDetail').setAttribute('aria-labelledby', `arch-${stage.id}`);
  $('archDetail').replaceChildren(text, dl);
}
select(selected);

// ---- runtime status -----------------------------------------------------------------

async function poll() {
  try {
    const res = await fetch('/api/health');
    health = await res.json();
  } catch {
    health = null;
  }
  render();
}

function render() {
  const pill = $('sysHealth');
  const ok = health && health.status === 'ok';
  pill.querySelector('.dot').className = `dot ${ok ? 'ok' : health ? 'warn' : 'bad'}`;
  pill.querySelector('span').textContent = ok ? 'Healthy' : health ? (health.status === 'loading' ? 'Starting' : 'Degraded') : 'Unreachable';
  $('sysUptime').textContent = health ? fmt.duration(health.uptimeSec) : '—';
  $('sysEdges').textContent = health && health.network ? fmt.compact(health.network.edges) : '—';
  $('sysDevices').textContent = health ? fmt.n0(health.devices) : '—';
  $('sysClients').textContent = health ? fmt.n0(health.streamClients) : '—';
  const facts = [
    ['Auth mode', shared.viewer.authMode === 'open' ? 'open (local development)' : shared.viewer.authMode || '—'],
    ['Signed in as', shared.viewer.role ? shared.viewer.role + (shared.viewer.fleetId ? ` · ${shared.viewer.fleetId}` : '') : 'public viewer'],
    ['Dashboard password', shared.config ? (shared.config.dashboardPasswordRequired ? 'required' : 'not set') : '—'],
    ['Max devices', health && health.limits ? fmt.n0(health.limits.maxDevices) : '—'],
    ['Max stream clients', health && health.limits ? fmt.n0(health.limits.maxStreamClients) : '—'],
    ['Road data', health && health.network ? health.network.source || '—' : '—'],
  ];
  $('sysFacts').replaceChildren(
    ...facts.map(([k, v]) => {
      const d = el('div');
      d.append(el('dt', null, k), el('dd', null, v));
      return d;
    })
  );
  renderDetail();
}

$('sysOrigin').textContent = location.origin;

let timer = null;
export function showSystem(visible) {
  clearInterval(timer);
  if (!visible) return;
  poll();
  timer = setInterval(poll, 10000);
}
on('viewer', () => health && render());
