// Shared UI plumbing for every view: a tiny event bus (the live stream is
// consumed once, in app.js, and re-published here), formatting helpers,
// admin requests with readable errors, toasts, and small canvas drawings.

export const $ = (id) => document.getElementById(id);

// ---- event bus -------------------------------------------------------------
// Events: hello, tick, metrics, sim, viewer, status, geoEvents, network, config
const bus = new EventTarget();
export function on(type, fn) {
  bus.addEventListener(type, (e) => fn(e.detail));
}
export function emit(type, detail) {
  bus.dispatchEvent(new CustomEvent(type, { detail }));
}

// Latest values, for views that open after the data arrived.
export const shared = {
  metrics: null,
  sim: null,
  matcherCfg: null,
  viewer: { role: null },
  status: 'connecting',
  devices: new Map(),
  geoEvents: [],
  network: null,
  config: null,
};
on('metrics', (m) => (shared.metrics = m));
on('sim', (s) => (shared.sim = s));
on('viewer', (v) => (shared.viewer = v || { role: null }));
on('status', (s) => (shared.status = s));
on('network', (n) => (shared.network = n));
on('config', (c) => (shared.config = c));

export const isAdmin = () => shared.viewer && shared.viewer.role === 'admin';

// ---- formatting --------------------------------------------------------------
export const fmt = {
  n0: (v) => (v == null || !Number.isFinite(v) ? '—' : Math.round(v).toLocaleString()),
  n1: (v) => (v == null || !Number.isFinite(v) ? '—' : v.toFixed(1)),
  n2: (v) => (v == null || !Number.isFinite(v) ? '—' : v.toFixed(2)),
  pct: (v) => (v == null || !Number.isFinite(v) ? '—' : `${(v * 100).toFixed(1)}%`),
  conf: (v) => (v == null || !Number.isFinite(v) ? '—' : v.toFixed(2)),
  compact: (v) => {
    if (v == null || !Number.isFinite(v)) return '—';
    if (Math.abs(v) >= 1e6) return `${(v / 1e6).toFixed(1)}M`;
    if (Math.abs(v) >= 1e4) return `${(v / 1e3).toFixed(1)}k`;
    return Math.round(v).toLocaleString();
  },
  duration: (sec) => {
    if (sec == null) return '—';
    const d = Math.floor(sec / 86400);
    const h = Math.floor((sec % 86400) / 3600);
    const m = Math.floor((sec % 3600) / 60);
    if (d) return `${d}d ${h}h`;
    if (h) return `${h}h ${m}m`;
    return `${m}m ${Math.floor(sec % 60)}s`;
  },
};

/** Text is always set with textContent: names come from operators and devices. */
export function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = text;
  return node;
}
export const esc = (s) =>
  String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

export const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');

// ---- animated numbers ----------------------------------------------------------
// Numbers ease to their new value (350 ms) so updates read as change, not flicker.
const tweens = new WeakMap();
export function animateNumber(node, value, format) {
  if (value == null || !Number.isFinite(value)) {
    tweens.delete(node);
    node.textContent = format(value);
    return;
  }
  const prev = tweens.get(node);
  const from = prev ? prev.current : value;
  if (reducedMotion.matches || !prev || document.hidden) {
    tweens.set(node, { current: value });
    node.textContent = format(value);
    return;
  }
  const t0 = performance.now();
  const rec = { current: from, target: value };
  tweens.set(node, rec);
  const step = (now) => {
    if (tweens.get(node) !== rec) return;
    const k = Math.min(1, (now - t0) / 350);
    const e = 1 - (1 - k) ** 3;
    rec.current = from + (value - from) * e;
    node.textContent = format(rec.current);
    if (k < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

// ---- toasts and admin requests ---------------------------------------------------
export function notice(text, ms = 5000) {
  const host = $('toasts');
  const toast = el('div', 'toast notice', text);
  host.prepend(toast);
  setTimeout(() => toast.remove(), ms);
}

/**
 * Call an admin endpoint; explains a 401/403/429 instead of failing silently.
 * With `quiet`, other errors are left to the caller (a form shows them inline).
 */
export async function adminFetch(method, url, body, { quiet = false } = {}) {
  let res;
  try {
    res = await fetch(url, {
      method,
      headers: body ? { 'content-type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    notice('Cannot reach the server. Check your connection and try again.');
    return new Response(null, { status: 599 });
  }
  if (res.status === 401 || res.status === 403) {
    notice('Admin sign-in required for that. Use "Admin sign in" at the top.');
    emit('auth-lost');
  } else if (res.status === 429) {
    notice('Slow down: rate limit reached. Try again in a moment.');
  } else if (!res.ok && !quiet) {
    const e = await res.clone().json().catch(() => ({}));
    notice(e.error || `Request failed (HTTP ${res.status}).`);
  }
  return res;
}
export const adminPost = (url, body) => adminFetch('POST', url, body);

// ---- small drawings ------------------------------------------------------------------
export function drawHistogram(host, values, hot = () => false, unit = 'fixes') {
  const max = Math.max(1, ...values);
  if (host.children.length !== values.length) host.replaceChildren(...values.map(() => el('div')));
  values.forEach((v, i) => {
    const bar = host.children[i];
    bar.style.height = `${Math.max(1.5, (v / max) * 100)}%`;
    bar.dataset.hot = hot(i) && v > 0 ? '1' : '0';
    bar.title = `${v} ${unit}`;
  });
}

export function hexA(hex, a) {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
}

export function drawSparkline(canvas, values, color, opts = {}) {
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  // CSS size only. While the view is hidden this is 0 and there is nothing
  // to draw. (Falling back to canvas.width here once made hidden canvases
  // double in size on every update until the phone's browser tab crashed.)
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  if (!w || !h) return;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  if (!values.length) return;
  const min = opts.min ?? Math.min(...values, 0);
  const max = opts.max ?? Math.max(...values, min + 1e-6);
  const x = (i) => (i / Math.max(1, values.length - 1)) * w;
  const y = (v) => h - 2 - ((v - min) / (max - min || 1)) * (h - 4);
  ctx.beginPath();
  values.forEach((v, i) => (i ? ctx.lineTo(x(i), y(v)) : ctx.moveTo(x(i), y(v))));
  ctx.lineTo(x(values.length - 1), h);
  ctx.lineTo(0, h);
  ctx.closePath();
  const grad = ctx.createLinearGradient(0, 0, 0, h);
  grad.addColorStop(0, hexA(color, 0.22));
  grad.addColorStop(1, hexA(color, 0));
  ctx.fillStyle = grad;
  ctx.fill();
  ctx.beginPath();
  values.forEach((v, i) => (i ? ctx.lineTo(x(i), y(v)) : ctx.moveTo(x(i), y(v))));
  ctx.strokeStyle = color;
  ctx.lineWidth = 1.3;
  ctx.lineJoin = 'round';
  ctx.stroke();
}

// ---- sliders -------------------------------------------------------------------------
/**
 * A labelled range input with a live value readout and a cyan fill.
 * spec: { id, label, min, max, step, value, format(v), hint }
 */
export function makeSlider(spec, onInput) {
  const wrap = el('div', 'slider');
  const top = el('div', 'slider-top');
  const label = el('label', null, spec.label);
  label.htmlFor = spec.id;
  if (spec.hint) label.append(el('span', 'hint-inline', spec.hint));
  const out = el('output', 'num');
  out.htmlFor = spec.id;
  top.append(label, out);
  const input = el('input', 'range');
  Object.assign(input, { type: 'range', id: spec.id, min: spec.min, max: spec.max, step: spec.step });
  const scale = el('div', 'slider-scale');
  scale.append(el('span', null, spec.format(spec.min)), el('span', null, spec.format(spec.max)));
  wrap.append(top, input, scale);
  const paint = () => {
    const v = Number(input.value);
    out.textContent = spec.format(v);
    input.style.setProperty('--pct', `${((v - spec.min) / (spec.max - spec.min)) * 100}%`);
  };
  const set = (v) => {
    if (document.activeElement === input) return; // never yank a thumb the user is holding
    input.value = String(Math.min(spec.max, Math.max(spec.min, v)));
    paint();
  };
  input.addEventListener('input', () => {
    paint();
    onInput(Number(input.value));
  });
  set(spec.value);
  return { wrap, input, set };
}
