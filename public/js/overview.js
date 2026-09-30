// Overview: headline KPIs, throughput, confidence distribution, the vehicles
// that need attention and the latest geofence events. Everything here is
// derived from the live stream (app.js publishes it on the bus).

import { $, el, on, fmt, animateNumber, drawHistogram, shared } from './ui.js';
import { LineChart } from './charts.js';
import { confidenceColor } from './map.js';
import { showVehicle } from './app.js';

// KPI definitions: value from a metrics snapshot, formatting, and which
// direction counts as "better" for the trend arrow.
const KPIS = {
  accuracy: { get: (m) => (m.accuracy == null ? null : m.accuracy * 100), fmt: (v) => fmt.n1(v), better: 'up', warn: (v) => v < 70 },
  matched: { get: (m) => m.totalMatched, fmt: (v) => fmt.compact(v), better: 'up' },
  snap: { get: (m) => (m.windowPoints ? m.meanSnapM : null), fmt: (v) => fmt.n1(v), better: 'down' },
  confidence: { get: (m) => (m.windowPoints ? m.meanConfidence : null), fmt: (v) => fmt.n2(v), better: 'up', warn: (v) => v < 0.6 },
  latency: { get: (m) => (m.windowPoints ? m.latencyP95 : null), fmt: (v) => fmt.n2(v), better: 'down', warn: (v) => v > 25 },
};

const cards = new Map();
document.querySelectorAll('#kpiGrid [data-kpi]').forEach((card) => {
  cards.set(card.dataset.kpi, { card, v: card.querySelector('.v'), trend: card.querySelector('.trend') });
  card.classList.add('loading');
  card.querySelector('.v').classList.add('skeleton');
});

// Values from about 60 s ago, for the trend arrows.
const past = [];

const throughput = new LineChart($('chOvThroughput'), {
  label: 'Throughput, fixes per second',
  series: [{ key: 'v', label: 'fixes/s', color: '#00e5ff' }],
  floor: 0,
  minSpan: 1,
  format: (v) => v.toFixed(1),
  empty: 'Waiting for fixes…',
});

let lastChartT = 0;

on('metrics', (m) => {
  $('metricsHint').hidden = true;
  const now = Date.now();
  past.push({ t: now, m });
  while (past.length > 2 && now - past[1].t > 60000) past.shift();
  const old = past[0] && now - past[0].t > 20000 ? past[0].m : null;

  for (const [key, def] of Object.entries(KPIS)) {
    const c = cards.get(key);
    const v = def.get(m);
    c.card.classList.remove('loading');
    c.v.classList.remove('skeleton');
    animateNumber(c.v, v, def.fmt);
    c.card.classList.toggle('warn', v != null && !!def.warn && def.warn(v));
    const o = old ? def.get(old) : null;
    if (v == null || o == null || key === 'matched') {
      c.trend.textContent = key === 'matched' && old ? `+${fmt.compact(m.totalMatched - old.totalMatched)}` : '';
      c.trend.className = `trend ${key === 'matched' ? 'up' : 'flat'}`;
      continue;
    }
    const d = v - o;
    const rel = Math.abs(o) > 1e-9 ? d / Math.abs(o) : 0;
    if (Math.abs(rel) < 0.02) {
      c.trend.textContent = '→ steady';
      c.trend.className = 'trend flat';
    } else {
      const good = (d > 0) === (def.better === 'up');
      c.trend.textContent = `${d > 0 ? '↑' : '↓'} ${Math.abs(rel * 100).toFixed(0)}%`;
      c.trend.className = `trend ${good ? 'up' : 'down'}`;
    }
  }

  $('ovThroughput').textContent = `${m.throughput.toFixed(1)} /s`;
  $('confWindow').textContent = m.windowPoints ? `μ ${m.meanConfidence.toFixed(2)}` : '—';
  drawHistogram($('histConfidence'), m.confidenceHistogram, (i) => i < 5);

  // The server keeps a 1 s throughput series; show its last few minutes.
  if (now - lastChartT > 1000) {
    lastChartT = now;
    const series = (m.throughputSeries || []).slice(-180).map((p) => ({ t: p.t, v: p.v }));
    throughput.setData(series);
  }
});

// Fleet viewers get their own fleet's numbers (the server scopes them).
on('viewer', (v) => {
  const tag = $('ovScope');
  tag.hidden = !(v && v.fleetId);
  if (v && v.fleetId) tag.textContent = v.fleetId;
});

on('metrics-hidden', () => {
  const hint = $('metricsHint');
  hint.hidden = false;
  hint.textContent = 'Pipeline-wide metrics are hidden for fleet keys, because they would describe other fleets. Vehicles and events below are your fleet only.';
});

// ---- vehicles needing attention (lowest confidence first) -------------------------

on('devices', (devices) => {
  const list = $('ovVehicles');
  $('ovVehicleCount').textContent = String(devices.size);
  if (!devices.size) {
    list.replaceChildren(el('li', 'empty', 'No vehicles reporting yet. Start the simulator or connect a device.'));
    return;
  }
  const top = [...devices.values()].sort((a, b) => a.confidence - b.confidence).slice(0, 6);
  list.replaceChildren(
    ...top.map((d) => {
      const li = el('li');
      const btn = el('button', 'veh-row');
      btn.type = 'button';
      btn.setAttribute('aria-label', `${d.id}, confidence ${fmt.conf(d.confidence)}. Show on the live map.`);
      const conf = el('span', 'veh-conf');
      const bar = el('span', 'bar');
      const fill = el('i');
      fill.style.width = `${Math.round(d.confidence * 100)}%`;
      fill.style.background = confidenceColor(d.confidence);
      bar.append(fill);
      const val = el('span', null, fmt.conf(d.confidence));
      val.style.color = confidenceColor(d.confidence);
      conf.append(bar, val);
      btn.append(
        el('span', 'veh-id', d.id),
        el('span', 'veh-road', d.road || 'off network'),
        conf,
        el('span', 'veh-speed', d.speedKph == null ? '—' : `${Math.round(d.speedKph)} km/h`)
      );
      btn.addEventListener('click', () => showVehicle(d.id));
      li.append(btn);
      return li;
    })
  );
});

// ---- geofence events -------------------------------------------------------------

const clock = (ts) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });

on('geoEvents', (events) => {
  const list = $('ovEvents');
  if (!events.length) {
    list.replaceChildren(el('li', 'empty', 'No enter, exit or dwell events yet.'));
    return;
  }
  list.replaceChildren(
    ...events.slice(0, 7).map((evt) => {
      const li = el('li', evt.event);
      const btn = el('button', 'geo-row');
      btn.type = 'button';
      btn.title = 'Show this vehicle on the live map';
      const what = el('span', 'geo-what');
      what.append(el('span', 'geo-device', evt.deviceId), ` ${evt.event === 'exit' ? 'left' : evt.event === 'dwell' ? 'dwelling in' : 'entered'} `, el('span', 'geo-zone', evt.zone.name));
      btn.append(el('span', 'geo-kind', evt.event), what, el('time', null, clock(evt.ts)));
      btn.addEventListener('click', () => showVehicle(evt.deviceId));
      li.append(btn);
      return li;
    })
  );
});

/** Called when the Overview becomes visible: redraw canvases at their real size. */
export function showOverview() {
  if (shared.metrics) throughput.draw();
}
