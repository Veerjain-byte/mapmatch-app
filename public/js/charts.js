// Minimal time-series line chart on canvas: thin grid, cyan primary line,
// soft area fill, hover crosshair with values. No library, ~4 kB. Updates
// ease from the previous shape so live data reads as motion, not jumps.

import { el, hexA, reducedMotion } from './ui.js';

const GRID = 'rgba(255,255,255,0.055)';
const AXIS_TEXT = 'rgba(139,149,167,0.9)';
const FONT = '500 10px "JetBrains Mono", ui-monospace, monospace';

export class LineChart {
  /**
   * @param {HTMLElement} host   element the canvas fills (needs a height)
   * @param {object} opts
   *   series: [{ key, label, color, fill? (bool), dash? }]
   *   min / max: fixed y-range ends (else from data, padded)
   *   format(v): y tick and tooltip format
   *   empty: text shown before there is data
   */
  constructor(host, opts) {
    this.host = host;
    this.opts = { format: (v) => v.toFixed(1), empty: 'Waiting for data…', ...opts };
    this.canvas = el('canvas');
    this.canvas.setAttribute('role', 'img');
    this.canvas.setAttribute('aria-label', opts.label || 'Chart');
    this.emptyNode = el('div', 'chart-empty', this.opts.empty);
    this.tip = el('div', 'chart-tip');
    this.tip.hidden = true;
    host.append(this.canvas, this.emptyNode, this.tip);
    if (opts.series.length > 1) {
      const legend = el('div', 'chart-legend');
      for (const s of opts.series) {
        const item = el('span');
        const sw = el('i');
        sw.style.background = s.color;
        item.append(sw, s.label);
        legend.append(item);
      }
      host.after(legend);
    }
    this.points = [];
    this.shown = null;
    this.slideT0 = 0;
    this.anim = 0;
    this.hoverX = null;
    new ResizeObserver(() => this.draw()).observe(host);
    this.canvas.addEventListener('pointermove', (e) => {
      const r = this.canvas.getBoundingClientRect();
      this.hoverX = e.clientX - r.left;
      this.draw();
    });
    this.canvas.addEventListener('pointerleave', () => {
      this.hoverX = null;
      this.tip.hidden = true;
      this.draw();
    });
  }

  /** points: [{ t, [key]: number|null }] oldest first */
  setData(points) {
    const prevLast = this.points.length ? this.points[this.points.length - 1].t : null;
    this.points = points;
    this.shown = null;
    this.emptyNode.hidden = points.length > 1;
    if (this.host.offsetParent === null) return; // hidden view: drawn when shown
    const newLast = points.length ? points[points.length - 1].t : null;
    // A new sample slides the line one step left instead of redrawing in place.
    if (prevLast != null && newLast !== prevLast && points.length > 2 && !reducedMotion.matches) {
      this.slideT0 = performance.now();
      cancelAnimationFrame(this.anim);
      const step = () => {
        this.draw();
        if (this.slide() > 0) this.anim = requestAnimationFrame(step);
      };
      this.anim = requestAnimationFrame(step);
    } else this.draw();
  }

  /** Remaining slide offset in steps (1 -> 0 over 420 ms). */
  slide() {
    if (!this.slideT0) return 0;
    const k = Math.min(1, (performance.now() - this.slideT0) / 420);
    return 1 - (1 - (1 - k) ** 3);
  }

  values() {
    return this.opts.series.map((s) => this.points.map((p) => (p[s.key] == null || !Number.isFinite(p[s.key]) ? null : p[s.key])));
  }

  range(vals) {
    let lo = Infinity;
    let hi = -Infinity;
    for (const arr of vals) for (const v of arr) if (v != null) { lo = Math.min(lo, v); hi = Math.max(hi, v); }
    if (!Number.isFinite(lo)) { lo = 0; hi = 1; }
    const pad = (hi - lo) * 0.15 || Math.abs(hi) * 0.1 || 1;
    let min = this.opts.min ?? Math.max(this.opts.floor ?? -Infinity, lo - pad);
    let max = this.opts.max ?? hi + pad;
    if (max - min < (this.opts.minSpan || 0)) max = min + this.opts.minSpan;
    return { min, max };
  }

  draw() {
    const { canvas, host } = this;
    const w = host.clientWidth;
    const h = host.clientHeight;
    if (!w || !h) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    const vals = this.shown || this.values();
    const n = this.points.length;
    const { min, max } = this.range(vals);
    const padL = 4;
    const padR = 44; // y labels on the right keep the line's start clear
    const padT = 8;
    const padB = 18;
    const iw = w - padL - padR;
    const ih = h - padT - padB;
    const off = this.slide();
    const x = (i) => padL + (n <= 1 ? iw : ((i + off) / (n - 1)) * iw);
    const y = (v) => padT + ih - ((v - min) / (max - min || 1)) * ih;

    // grid + y ticks
    ctx.font = FONT;
    ctx.textBaseline = 'middle';
    ctx.lineWidth = 1;
    for (let k = 0; k <= 3; k++) {
      const v = min + ((max - min) * k) / 3;
      const yy = Math.round(y(v)) + 0.5;
      ctx.strokeStyle = GRID;
      ctx.beginPath();
      ctx.moveTo(padL, yy);
      ctx.lineTo(padL + iw, yy);
      ctx.stroke();
      ctx.fillStyle = AXIS_TEXT;
      ctx.fillText(this.opts.format(v), padL + iw + 8, yy);
    }
    // x labels: span of the window
    if (n > 1) {
      const span = (this.points[n - 1].t - this.points[0].t) / 1000;
      ctx.textBaseline = 'alphabetic';
      ctx.fillStyle = AXIS_TEXT;
      ctx.fillText(span >= 120 ? `-${Math.round(span / 60)}m` : `-${Math.round(span)}s`, padL, h - 4);
      ctx.textAlign = 'right';
      ctx.fillText('now', padL + iw, h - 4);
      ctx.textAlign = 'left';
    }
    if (n < 2) return;

    // series, clipped so the sliding line never spills over the labels
    ctx.save();
    ctx.beginPath();
    ctx.rect(padL, 0, iw, h);
    ctx.clip();
    this.opts.series.forEach((s, si) => {
      const arr = vals[si];
      const path = () => {
        ctx.beginPath();
        let pen = false;
        arr.forEach((v, i) => {
          if (v == null) { pen = false; return; }
          const px = x(i);
          const py = y(Math.min(max, Math.max(min, v)));
          if (!pen) { ctx.moveTo(px, py); pen = true; } else ctx.lineTo(px, py);
        });
      };
      if (s.fill !== false && si === 0) {
        path();
        const last = arr.map((v, i) => (v == null ? -1 : i)).filter((i) => i >= 0);
        if (last.length > 1) {
          ctx.lineTo(x(last[last.length - 1]), padT + ih);
          ctx.lineTo(x(last[0]), padT + ih);
          ctx.closePath();
          const g = ctx.createLinearGradient(0, padT, 0, padT + ih);
          g.addColorStop(0, hexA(s.color, 0.2));
          g.addColorStop(1, hexA(s.color, 0));
          ctx.fillStyle = g;
          ctx.fill();
        }
      }
      path();
      ctx.setLineDash(s.dash || []);
      ctx.strokeStyle = s.color;
      ctx.lineWidth = si === 0 ? 1.6 : 1.2;
      ctx.lineJoin = 'round';
      if (si === 0) {
        ctx.shadowColor = hexA(s.color, 0.5);
        ctx.shadowBlur = 6;
      }
      ctx.stroke();
      ctx.shadowBlur = 0;
      ctx.setLineDash([]);
      // end dot
      const lastI = arr.length - 1;
      if (arr[lastI] != null) {
        ctx.beginPath();
        ctx.arc(x(lastI), y(Math.min(max, Math.max(min, arr[lastI]))), si === 0 ? 2.6 : 2, 0, Math.PI * 2);
        ctx.fillStyle = s.color;
        ctx.fill();
      }
    });

    ctx.restore();

    // hover crosshair + tooltip
    if (this.hoverX != null && this.hoverX >= padL && this.hoverX <= padL + iw) {
      const i = Math.min(n - 1, Math.max(0, Math.round(((this.hoverX - padL) / iw) * (n - 1) - off)));
      const px = x(i);
      ctx.strokeStyle = 'rgba(255,255,255,0.18)';
      ctx.beginPath();
      ctx.moveTo(px + 0.5, padT);
      ctx.lineTo(px + 0.5, padT + ih);
      ctx.stroke();
      const p = this.points[i];
      const ago = Math.round((this.points[n - 1].t - p.t) / 1000);
      const rows = this.opts.series.map((s) => `${s.label}: ${p[s.key] == null ? '—' : this.opts.format(p[s.key])}`);
      this.tip.textContent = `${ago ? `${ago}s ago` : 'now'} · ${rows.join(' · ')}`;
      this.tip.hidden = false;
      this.tip.style.left = `${Math.min(Math.max(px, 90), w - 90)}px`;
      this.tip.style.top = `${padT + 4}px`;
    }
  }
}
