// Landing page motion: a faint field of roads with GPS points drifting along
// them (background), and an abstract "live map matching" illustration: raw
// fixes scatter around a vehicle, the raw trajectory joins them, and the
// matched road lights up behind it. Canvas + requestAnimationFrame only,
// ~30 fps, paused when hidden, a single still frame for reduced motion.
//
// The status card beside the illustration shows this server's real numbers
// (GET /api/metrics, /api/health), never invented ones.

import { $, fmt, reducedMotion } from './ui.js';

const TAU = Math.PI * 2;

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function fit(canvas, maxDpr = 1.5) {
  const dpr = Math.min(maxDpr, window.devicePixelRatio || 1);
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w, h };
}

/** Point at distance `d` along a polyline with cumulative lengths. */
function along(path, d) {
  const { pts, cum } = path;
  const total = cum[cum.length - 1];
  d = Math.max(0, Math.min(total, d));
  let i = 1;
  while (i < cum.length - 1 && cum[i] < d) i++;
  const k = (d - cum[i - 1]) / (cum[i] - cum[i - 1] || 1);
  return [pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * k, pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * k];
}
function measure(pts) {
  const cum = [0];
  for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
  return { pts, cum, len: cum[cum.length - 1] };
}

// ---- background: faint roads, drifting GPS points, occasional pulses ---------------

class Field {
  constructor(canvas) {
    this.canvas = canvas;
    this.seed = 7;
    this.build();
  }
  build() {
    const { w, h } = fit(this.canvas, 1.25);
    this.w = w;
    this.h = h;
    const r = rng(this.seed);
    this.roads = [];
    // Long, gently bending roads crossing the page.
    for (let i = 0; i < 9; i++) {
      const horizontal = i % 3 !== 0;
      const pts = [];
      const steps = 7;
      let off = r();
      for (let s = 0; s <= steps; s++) {
        const t = s / steps;
        off += (r() - 0.5) * 0.08;
        pts.push(horizontal ? [t * w * 1.1 - w * 0.05, (0.08 + off * 0.84) * h] : [(0.1 + off * 0.8) * w, t * h * 1.1 - h * 0.05]);
      }
      this.roads.push(measure(pts));
    }
    this.movers = Array.from({ length: Math.round(Math.min(26, (w * h) / 60000)) }, () => ({
      road: this.roads[Math.floor(r() * this.roads.length)],
      d: r(),
      v: 0.012 + r() * 0.02,
      trail: [],
    }));
    this.pulses = [];
    this.nextPulse = 0;
  }
  frame(now, dt) {
    const { ctx, w, h } = fit(this.canvas, 1.25);
    if (w !== this.w || h !== this.h) this.build();
    ctx.clearRect(0, 0, w, h);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    for (const road of this.roads) {
      ctx.beginPath();
      road.pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
      ctx.strokeStyle = 'rgba(255,255,255,0.035)';
      ctx.lineWidth = 1;
      ctx.stroke();
    }
    for (const m of this.movers) {
      m.d = (m.d + (m.v * dt) / 1000) % 1;
      const [x, y] = along(m.road, m.d * m.road.len);
      m.trail.push([x, y]);
      if (m.trail.length > 14) m.trail.shift();
      if (m.trail.length > 1) {
        ctx.beginPath();
        m.trail.forEach(([tx, ty], i) => (i ? ctx.lineTo(tx, ty) : ctx.moveTo(tx, ty)));
        ctx.strokeStyle = 'rgba(0,229,255,0.12)';
        ctx.lineWidth = 1;
        ctx.stroke();
      }
      ctx.beginPath();
      ctx.arc(x, y, 1.4, 0, TAU);
      ctx.fillStyle = 'rgba(0,229,255,0.55)';
      ctx.fill();
    }
    if (now > this.nextPulse) {
      const road = this.roads[Math.floor(Math.random() * this.roads.length)];
      const [x, y] = along(road, Math.random() * road.len);
      this.pulses.push({ x, y, t0: now });
      this.nextPulse = now + 1400 + Math.random() * 2200;
    }
    this.pulses = this.pulses.filter((p) => now - p.t0 < 2400);
    for (const p of this.pulses) {
      const k = (now - p.t0) / 2400;
      ctx.beginPath();
      ctx.arc(p.x, p.y, 2 + k * 26, 0, TAU);
      ctx.strokeStyle = `rgba(0,229,255,${0.22 * (1 - k)})`;
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(p.x, p.y, 2, 0, TAU);
      ctx.fillStyle = `rgba(0,229,255,${0.5 * (1 - k)})`;
      ctx.fill();
    }
  }
}

// ---- hero illustration: GPS points -> raw trajectory -> matched road ---------------

class MatchViz {
  constructor(canvas) {
    this.canvas = canvas;
    this.t = 0;
    this.fixes = [];
    this.lastFix = 0;
    this.r = rng(42);
  }
  layout(w, h) {
    // Normalised road network: a grid-ish set of streets and one route through it.
    const P = (x, y) => [x * w, y * h];
    this.streets = [
      [P(-0.05, 0.3), P(0.35, 0.28), P(0.62, 0.31), P(1.05, 0.26)],
      [P(-0.05, 0.62), P(0.3, 0.6), P(0.55, 0.64), P(1.05, 0.6)],
      [P(-0.05, 0.86), P(0.4, 0.84), P(1.05, 0.88)],
      [P(0.18, -0.05), P(0.2, 0.4), P(0.16, 1.05)],
      [P(0.45, -0.05), P(0.47, 0.5), P(0.44, 1.05)],
      [P(0.76, -0.05), P(0.74, 0.45), P(0.79, 1.05)],
    ].map(measure);
    this.route = measure([P(-0.04, 0.61), P(0.3, 0.6), P(0.46, 0.62), P(0.47, 0.5), P(0.47, 0.34), P(0.62, 0.31), P(0.75, 0.29), P(0.745, 0.12), P(0.75, -0.04)]);
    this.w = w;
    this.h = h;
  }
  frame(now, dt) {
    const { ctx, w, h } = fit(this.canvas, 2);
    if (w !== this.w || h !== this.h) {
      this.layout(w, h);
      this.fixes = [];
      this.t = 0;
    }
    ctx.clearRect(0, 0, w, h);
    const R = this.route;
    const speed = R.len / 11; // one pass in ~11 s
    this.t += (dt / 1000) * speed;
    if (this.t > R.len + speed * 1.5) {
      this.t = 0;
      this.fixes = [];
    }
    const head = Math.min(this.t, R.len);
    const fade = this.t > R.len ? 1 - (this.t - R.len) / (speed * 1.5) : Math.min(1, this.t / (speed * 0.6));

    // streets
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    for (const s of this.streets) {
      ctx.beginPath();
      s.pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
      ctx.strokeStyle = 'rgba(255,255,255,0.06)';
      ctx.lineWidth = 7;
      ctx.stroke();
      ctx.strokeStyle = 'rgba(255,255,255,0.1)';
      ctx.lineWidth = 1;
      ctx.stroke();
    }
    // intersections
    ctx.fillStyle = 'rgba(255,255,255,0.14)';
    for (const [x, y] of [[0.2, 0.29], [0.47, 0.3], [0.745, 0.28], [0.19, 0.6], [0.465, 0.62], [0.745, 0.61]]) {
      ctx.beginPath();
      ctx.arc(x * w, y * h, 2, 0, TAU);
      ctx.fill();
    }

    // new raw fix every ~420 ms around the true position
    if (this.t <= R.len && now - this.lastFix > 420) {
      this.lastFix = now;
      const [tx, ty] = along(R, head);
      const sigma = Math.min(w, h) * 0.032;
      const g = () => (this.r() + this.r() + this.r() - 1.5) * 1.3;
      this.fixes.push({ x: tx + g() * sigma, y: ty + g() * sigma, mx: tx, my: ty, t: now });
    }

    ctx.globalAlpha = Math.max(0, fade);
    // matched road so far: glow + core
    ctx.beginPath();
    let started = false;
    for (let d = 0; d <= head; d += 4) {
      const [x, y] = along(R, d);
      if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
    }
    const [hx, hy] = along(R, head);
    ctx.lineTo(hx, hy);
    ctx.strokeStyle = 'rgba(0,229,255,0.16)';
    ctx.lineWidth = 9;
    ctx.stroke();
    ctx.strokeStyle = '#00e5ff';
    ctx.lineWidth = 2;
    ctx.shadowColor = 'rgba(0,229,255,0.9)';
    ctx.shadowBlur = 12;
    ctx.stroke();
    ctx.shadowBlur = 0;

    // raw trajectory joining the fixes
    if (this.fixes.length > 1) {
      ctx.beginPath();
      this.fixes.forEach((f, i) => (i ? ctx.lineTo(f.x, f.y) : ctx.moveTo(f.x, f.y)));
      ctx.strokeStyle = 'rgba(207,214,226,0.28)';
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 4]);
      ctx.stroke();
      ctx.setLineDash([]);
    }
    // snap lines + raw fixes
    for (const f of this.fixes) {
      const age = Math.min(1, (now - f.t) / 900);
      ctx.beginPath();
      ctx.moveTo(f.x, f.y);
      ctx.lineTo(f.x + (f.mx - f.x) * age, f.y + (f.my - f.y) * age);
      ctx.strokeStyle = 'rgba(0,229,255,0.25)';
      ctx.lineWidth = 0.8;
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(f.x, f.y, 2.2, 0, TAU);
      ctx.fillStyle = 'rgba(226,232,240,0.85)';
      ctx.fill();
    }
    // current matched position: pulsing cyan point
    if (this.t <= R.len) {
      const ph = (now % 1500) / 1500;
      ctx.beginPath();
      ctx.arc(hx, hy, 6 + ph * 18, 0, TAU);
      ctx.strokeStyle = `rgba(0,229,255,${0.6 * (1 - ph)})`;
      ctx.lineWidth = 1.2;
      ctx.stroke();
      const g = ctx.createRadialGradient(hx, hy, 0, hx, hy, 14);
      g.addColorStop(0, 'rgba(0,229,255,0.5)');
      g.addColorStop(1, 'rgba(0,229,255,0)');
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(hx, hy, 14, 0, TAU);
      ctx.fill();
      ctx.beginPath();
      ctx.arc(hx, hy, 4, 0, TAU);
      ctx.fillStyle = '#eafcff';
      ctx.fill();
      ctx.strokeStyle = '#00e5ff';
      ctx.lineWidth = 1.6;
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
  }
}

// ---- loop -------------------------------------------------------------------------

let field = null;
let viz = null;
let raf = 0;
let running = false;
let last = 0;
// The hero animation only runs while the hero is on screen: once the visitor
// scrolls down, phones get their CPU back for scrolling.
let heroOnScreen = true;
let heroObserver = null;
// Touch devices: the page-sized background is drawn once, not animated; only
// the small illustration moves, so scrolling stays smooth.
const staticField = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
let fieldDrawnFor = '';

function loop(now) {
  if (!running) return;
  raf = requestAnimationFrame(loop);
  if (document.hidden || !heroOnScreen || now - last < 32) return; // ~30 fps is plenty for ambient motion
  const dt = last ? Math.min(100, now - last) : 16;
  last = now;
  if (staticField) {
    const size = `${field.canvas.clientWidth}x${field.canvas.clientHeight}`;
    if (size !== fieldDrawnFor) {
      fieldDrawnFor = size;
      field.frame(now, 16);
    }
  } else {
    field.frame(now, dt);
  }
  viz.frame(now, dt);
}

function still() {
  // Reduced motion: one representative frame, no animation.
  const now = performance.now();
  field.frame(now, 16);
  viz.t = viz.route ? viz.route.len * 0.55 : 0;
  for (let i = 0; i < 16; i++) viz.frame(now + i * 430, 430);
}

export function startLanding() {
  field ||= new Field($('heroBg'));
  viz ||= new MatchViz($('heroViz'));
  if (!heroObserver && 'IntersectionObserver' in window) {
    heroObserver = new IntersectionObserver((entries) => {
      heroOnScreen = entries.some((e) => e.isIntersecting);
    });
    heroObserver.observe($('heroViz'));
  }
  if (reducedMotion.matches) {
    requestAnimationFrame(still);
  } else if (!running) {
    running = true;
    last = 0;
    raf = requestAnimationFrame(loop);
  }
  startStatus();
}

export function stopLanding() {
  running = false;
  cancelAnimationFrame(raf);
  stopStatus();
}

// ---- live status card: this server's real numbers --------------------------------

let statusTimer = null;
async function pollStatus() {
  const set = (id, v) => ($(id).textContent = v);
  try {
    const [mRes, hRes] = await Promise.all([fetch('/api/metrics'), fetch('/api/health')]);
    const health = await hRes.json().catch(() => null);
    if (health && health.network && health.network.edges) {
      set('heroNetwork', `${fmt.compact(health.network.edges)} road segments`);
    }
    if (mRes.status === 401) {
      $('heroDot').className = 'dot warn';
      set('heroState', 'Private server');
      set('heroFoot', 'Sign in to see live matching on this server.');
      return;
    }
    if (!mRes.ok) throw new Error(String(mRes.status));
    const m = await mRes.json();
    const live = m.windowPoints > 0;
    $('heroDot').className = `dot ${live ? 'live' : ''}`;
    set('heroState', live ? 'Live matching' : 'Idle');
    set('heroAcc', m.accuracy == null ? '—' : `${(m.accuracy * 100).toFixed(1)}%`);
    set('heroConf', live ? m.meanConfidence.toFixed(2) : '—');
    set('heroMatched', `${fmt.compact(m.totalMatched)} fixes`);
    if (live) set('heroLatency', `${m.latencyP50.toFixed(2)} ms p50`);
    set(
      'heroFoot',
      live
        ? `This server, last 60 s · ${m.throughput.toFixed(1)} fixes/s${m.accuracy == null ? ' · accuracy needs simulator ground truth' : ''}`
        : 'No traffic right now. Launch the analytics and start the simulator.'
    );
  } catch {
    $('heroDot').className = 'dot bad';
    set('heroState', 'Offline');
    set('heroFoot', 'Cannot reach this server right now.');
  }
}
function startStatus() {
  clearInterval(statusTimer);
  pollStatus();
  statusTimer = setInterval(pollStatus, 4000);
}
function stopStatus() {
  clearInterval(statusTimer);
}
