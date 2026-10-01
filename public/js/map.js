// Map renderer: a raster basemap (OpenStreetMap's own tiles, recoloured dark
// in the browser, for buildings, labels, water and land use) with the matcher's own road graph and
// the live tracks drawn over it on a canvas, all in Web Mercator.
//
// The road graph comes in two levels: a country/state overview loaded once from
// /api/network, and every street inside the current view from /api/roads once
// the map is zoomed to city scale. Untick "basemap" for a fully offline map.

const TAU = Math.PI * 2;
// Honoured live: people who ask the OS for less motion get instant jumps
// instead of fly animations, and no pulsing zone outlines.
const reducedMotion = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : { matches: false };
const D2R = Math.PI / 180;

// OpenStreetMap's standard tiles: no API key. They are light, so each tile is
// recoloured once on load (invert + hue shift + navy tint) to keep the
// dashboard's dark look. Mind the usage policy for anything beyond light use:
// https://operations.osmfoundation.org/policies/tiles/
const TILE_URL = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
const TILE_MAX_ZOOM = 19;
const TILE_FILTER = 'invert(1) hue-rotate(180deg) brightness(0.78) contrast(0.9) saturate(0.15)';
const TILE_TINT = 'rgba(5,7,13,0.52)'; // pulls the grey toward PALETTE.bg
// Phones and small-memory devices: a decoded 256 px tile costs ~256 KB, so a
// big cache is what makes mobile Chrome kill the tab ("Aw, Snap!").
const LOW_MEMORY =
  (typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches) ||
  (typeof navigator !== 'undefined' && navigator.deviceMemory && navigator.deviceMemory <= 4);
const TILE_CACHE = LOW_MEMORY ? 60 : 240;
// Street segments requested per view; the server keeps the most important.
const DETAIL_LIMIT = LOW_MEMORY ? 25000 : 120000;
// Required by the OpenStreetMap licence (ODbL); kept small and unobtrusive.
const TILE_ATTRIBUTION = '\u00a9 OpenStreetMap contributors';
const DETAIL_MIN_ZOOM = 11; // below this the overview geometry is enough

const ZONE_FLASH_MS = 1600;

/** Last element of a time-ordered array with p.t <= t (binary search). */
function latestAtOrBefore(arr, t) {
  if (!arr.length || arr[0].t > t) return null;
  let lo = 0;
  let hi = arr.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (arr[mid].t <= t) lo = mid;
    else hi = mid - 1;
  }
  return arr[lo];
}

const round6 = (v) => Math.round(v * 1e6) / 1e6;

function haversineM(lat1, lon1, lat2, lon2) {
  const dLat = (lat2 - lat1) * D2R;
  const dLon = (lon2 - lon1) * D2R;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * D2R) * Math.cos(lat2 * D2R) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371008.8 * Math.asin(Math.sqrt(a));
}

/** Even-odd test against a closed GeoJSON ring of [lon, lat]. */
function pointInRing(lat, lon, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if (yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function detailTier(z) {
  return z >= 14 ? 3 : z >= 12.5 ? 2 : 1;
}

function boxContains(outer, inner) {
  return (
    outer.minLat <= inner.minLat &&
    outer.maxLat >= inner.maxLat &&
    outer.minLon <= inner.minLon &&
    outer.maxLon >= inner.maxLon
  );
}

// Neutral slate roads so the cyan matched trajectory is the brightest thing
// on screen; raw GPS stays a muted near-white.
export const PALETTE = {
  bg: '#05070d',
  land: '#0a0e16',
  landEdge: '#1b2434',
  neighbour: '#080b12',
  grid: 'rgba(255,255,255,0.03)',
  highway: '#2b3548',
  highwayHi: '#48566f',
  arterial: '#222b3b',
  street: '#1a212e',
  city: '#8b95a7',
  raw: '#cfd6e2',
  matched: '#00e5ff',
  low: '#f43f5e',
  mid: '#f59e0b',
  high: '#00e5ff',
};
const FONT_MONO = '"JetBrains Mono", "JetBrains Mono", ui-monospace, Menlo, Consolas, monospace';

export function confidenceColor(c) {
  if (c >= 0.85) return PALETTE.high;
  if (c >= 0.65) return '#38bdf8';
  if (c >= 0.5) return PALETTE.mid;
  return PALETTE.low;
}

export class MapView {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.center = { lat: 22.0, lon: 80.0 };
    this.zoom = 4.6;
    this.minZoom = 3.2;
    this.maxZoom = 17;
    this.dpr = 1; // set in resize() via pixelRatio()
    this.width = 0;
    this.height = 0;
    this.geometry = null;
    this.cities = [];
    this.outline = [];
    this.neighbours = [];
    this.devices = new Map();
    this.selected = null;
    this.hover = null;
    this.dirty = true;
    this.userMoved = false;
    // Roughly the national bounding box; the default view frames this.
    this.homeBounds = { minLat: 6.4, minLon: 67.8, maxLat: 35.6, maxLon: 97.6 };
    this.inset = { left: 292, right: 322, top: 16, bottom: 58 };
    this.bottomInset = 0; // height of the phone layout's bottom sheet
    this.tiles = new Map(); // "z/x/y" -> Image, in LRU order
    this.detail = null; // { box, tier, geometry } street-level roads for the view
    this.detailTimer = null;
    this.detailSeq = 0;
    this.replay = null; // { path, raw, t } while a stored trip is being replayed
    this.zones = []; // geofences from the server (see server/geofence.js)
    this.zoneFlash = new Map(); // zone id -> { until, kind }
    this.zoneOccupancy = {}; // zone id -> devices inside
    this.hiddenZones = new Set(); // zone ids the viewer switched off
    this.draw = null; // zone being drawn: { kind, points, center, radiusM, cursor }
    this.layers = {
      basemap: true,
      zones: true,
      roads: true,
      raw: true,
      matched: true,
      snapVectors: true,
      labels: true,
      confidence: false, // matched trails are cyan; the legend can colour them by confidence
    };
    this.pulseAt = 0;
    // Static layers (basemap, roads, place labels) are drawn into an offscreen
    // canvas and reused: a state-wide network is ~350k segments, far too many
    // to redraw on every live update (3/s) or pulse frame. The cache is
    // rebuilt when the view or the data behind it changes; while the view is
    // moving, the old image is shifted/scaled as a preview and the sharp
    // redraw happens once the motion settles.
    this.base = document.createElement('canvas');
    this.baseCtx = this.base.getContext('2d');
    this.baseKey = '';
    this.baseView = null; // { ox, oy, zoom, w, h } the cache was drawn at
    this.baseVersion = 0; // bumped when tiles, detail roads or the network change
    this.viewKey = '';
    this.viewChangedAt = 0;
    this.prevViewChangedAt = 0;
    this.settleTimer = null;
    this.tileBumpTimer = null;
    this.onHover = () => {};
    this.onSelect = () => {};
    this.bindEvents();
    this.resize();
  }

  // ---- projection ---------------------------------------------------------

  get scale() {
    return 256 * Math.pow(2, this.zoom);
  }

  worldX(lon, scale = this.scale) {
    return ((lon + 180) / 360) * scale;
  }

  worldY(lat, scale = this.scale) {
    const s = Math.sin(Math.max(-85.05, Math.min(85.05, lat)) * D2R);
    return (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * scale;
  }

  toScreen(lat, lon) {
    return [
      this.worldX(lon) - this.originX,
      this.worldY(lat) - this.originY,
    ];
  }

  toLatLon(x, y) {
    const scale = this.scale;
    const wx = x + this.originX;
    const wy = y + this.originY;
    const lon = (wx / scale) * 360 - 180;
    const n = Math.PI - TAU * (wy / scale);
    const lat = (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
    return { lat, lon };
  }

  updateOrigin() {
    this.originX = this.worldX(this.center.lon) - this.width / 2;
    this.originY = this.worldY(this.center.lat) - this.height / 2;
  }

  metresPerPixel() {
    return (Math.cos(this.center.lat * D2R) * 40075016.686) / this.scale;
  }

  // ---- interaction --------------------------------------------------------

  bindEvents() {
    const c = this.canvas;
    // Every active pointer (mouse, pen, or each finger): id -> { x, y }.
    const pointers = new Map();
    let drag = null; // one-pointer pan: { x, y, moved, t0, type }
    let pinch = null; // two-finger zoom: { d0, z0, anchor }
    let lastTap = null; // for double-tap zoom on touch

    const local = (e) => {
      const rect = c.getBoundingClientRect();
      return [e.clientX - rect.left, e.clientY - rect.top];
    };
    const midpoint = () => {
      const [a, b] = [...pointers.values()];
      const rect = c.getBoundingClientRect();
      return { x: (a.x + b.x) / 2 - rect.left, y: (a.y + b.y) / 2 - rect.top, d: Math.hypot(a.x - b.x, a.y - b.y) };
    };
    const startPinch = () => {
      const m = midpoint();
      pinch = { d0: Math.max(1, m.d), z0: this.zoom, anchor: this.toLatLon(m.x, m.y) };
      drag = null;
      if (this.draw && this.draw.kind === 'circle' && this.draw.dragging) {
        // A second finger means "zoom", not "draw": abandon the circle drag.
        this.draw.dragging = false;
        this.draw.center = null;
      }
    };

    c.addEventListener('pointerdown', (e) => {
      try {
        c.setPointerCapture(e.pointerId); // keep receiving moves outside the canvas
      } catch {
        /* not an active pointer (synthetic event); capture is only a nicety */
      }
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pointers.size === 2) {
        startPinch();
        return;
      }
      if (pointers.size > 2) return;
      // Circle drawing uses press-and-drag, so it takes the pointer from panning.
      if (this.draw && this.draw.kind === 'circle' && this.drawPointer('down', ...local(e))) return;
      drag = { x: e.clientX, y: e.clientY, moved: 0, t0: performance.now(), type: e.pointerType };
      if (!this.draw && e.pointerType === 'mouse') c.style.cursor = 'grabbing';
    });

    c.addEventListener('pointermove', (e) => {
      const p = pointers.get(e.pointerId);
      if (p) {
        p.x = e.clientX;
        p.y = e.clientY;
      }
      if (pinch && pointers.size >= 2) {
        const m = midpoint();
        this.userMoved = true;
        // Zoom by the change in finger spread, keeping the point that was
        // under the fingers under their midpoint (which also pans).
        this.setZoom(pinch.z0 + Math.log2(Math.max(1, m.d) / pinch.d0), pinch.anchor, m.x, m.y);
        return;
      }
      const [px, py] = local(e);
      if (this.draw && this.drawPointer('move', px, py)) return;
      if (drag && p) {
        const dx = e.clientX - drag.x;
        const dy = e.clientY - drag.y;
        drag.moved += Math.abs(dx) + Math.abs(dy);
        drag.x = e.clientX;
        drag.y = e.clientY;
        this.originX -= dx;
        this.originY -= dy;
        this.center = this.toLatLon(this.width / 2, this.height / 2);
        this.userMoved = true;
        this.dirty = true;
        return;
      }
      if (e.pointerType === 'mouse') {
        const hit = this.pick(px, py);
        if ((hit && hit.id) !== (this.hover && this.hover.id)) {
          this.hover = hit;
          this.dirty = true;
        }
        this.onHover(hit, { x: px, y: py, ...this.toLatLon(px, py) });
        c.style.cursor = this.draw ? 'crosshair' : hit ? 'pointer' : 'grab';
      }
    });

    const up = (e) => {
      pointers.delete(e.pointerId);
      if (pinch) {
        if (pointers.size < 2) pinch = null;
        // The remaining finger continues as a pan, but never counts as a tap.
        if (pointers.size === 1) {
          const [q] = pointers.values();
          drag = { x: q.x, y: q.y, moved: 99, t0: 0, type: 'touch' };
        } else drag = null;
        return;
      }
      if (this.draw && this.draw.kind === 'circle' && this.drawPointer('up', ...local(e))) return;
      const d = drag;
      drag = null;
      if (!d) return;
      c.style.cursor = this.draw ? 'crosshair' : 'grab';
      // A tap: little movement (fingers wobble more than mice).
      const slop = d.type === 'touch' ? 10 : 4;
      if (d.moved >= slop) return;
      const [px, py] = local(e);
      if (this.draw) {
        this.addDrawPoint(px, py);
        return;
      }
      if (d.type === 'touch') {
        const now = performance.now();
        if (lastTap && now - lastTap.t < 320 && Math.hypot(px - lastTap.x, py - lastTap.y) < 30) {
          lastTap = null;
          this.userMoved = true;
          this.setZoom(this.zoom + 1, this.toLatLon(px, py), px, py); // double-tap: zoom in here
          return;
        }
        lastTap = { t: now, x: px, y: py };
      }
      const hit = this.pick(px, py, d.type === 'touch' ? 26 : 15);
      this.onSelect(hit ? hit.id : null, hit ? null : this.pickZone(px, py));
    };
    c.addEventListener('pointerup', up);
    c.addEventListener('pointercancel', (e) => {
      pointers.delete(e.pointerId);
      if (pointers.size < 2) pinch = null;
      drag = null;
    });

    // Double-click closes a polygon. Its two clicks have each added a vertex
    // at the same spot; drop the duplicate first.
    c.addEventListener('dblclick', (e) => {
      if (!this.draw || this.draw.kind !== 'polygon') return;
      e.preventDefault();
      const pts = this.draw.points;
      while (pts.length > 1) {
        const [ax, ay] = this.toScreen(pts[pts.length - 1].lat, pts[pts.length - 1].lon);
        const [bx, by] = this.toScreen(pts[pts.length - 2].lat, pts[pts.length - 2].lon);
        if (Math.hypot(ax - bx, ay - by) > 4) break;
        pts.pop();
      }
      this.finishDraw();
    });

    c.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        const [px, py] = local(e);
        const before = this.toLatLon(px, py);
        // Trackpad pinch arrives as a wheel event with ctrlKey and small deltas.
        const k = e.deltaMode === 1 ? 0.05 : e.ctrlKey ? 0.01 : 0.0022;
        this.userMoved = true;
        this.setZoom(this.zoom - e.deltaY * k, before, px, py);
      },
      { passive: false }
    );

    // Keyboard access for people who cannot drag: arrows pan a quarter of
    // the view (shift: a whole view), +/- zoom, 0 returns to the home view.
    c.addEventListener('keydown', (e) => {
      if (e.altKey || e.ctrlKey || e.metaKey) return;
      const stepX = this.width * (e.shiftKey ? 0.9 : 0.25);
      const stepY = this.height * (e.shiftKey ? 0.9 : 0.25);
      const pan = { ArrowLeft: [-stepX, 0], ArrowRight: [stepX, 0], ArrowUp: [0, -stepY], ArrowDown: [0, stepY] }[e.key];
      if (pan) {
        this.center = this.toLatLon(this.width / 2 + pan[0], this.height / 2 + pan[1]);
        this.updateOrigin();
        this.userMoved = true;
        this.dirty = true;
      } else if (e.key === '+' || e.key === '=') {
        this.userMoved = true;
        this.zoomBy(1);
      } else if (e.key === '-' || e.key === '_') {
        this.userMoved = true;
        this.zoomBy(-1);
      } else if (e.key === '0') {
        this.resetView();
      } else if (e.key === 'Escape' && this.draw) {
        return; // the draw bar owns Escape
      } else return;
      e.preventDefault();
      e.stopPropagation(); // the page-wide +/- shortcuts would zoom a second time
    });

    window.addEventListener('resize', () => this.resize());
  }

  /**
   * Device pixel ratio to render at. Retina-sharp on capable machines; capped
   * lower on phones with little memory or few cores, where a full-resolution
   * canvas redraw per frame costs more than the extra sharpness is worth.
   */
  pixelRatio() {
    const dpr = window.devicePixelRatio || 1;
    const coarse = window.matchMedia && window.matchMedia('(pointer: coarse)').matches;
    const weak = (navigator.deviceMemory && navigator.deviceMemory <= 4) || (navigator.hardwareConcurrency && navigator.hardwareConcurrency <= 4);
    return Math.min(dpr, coarse && weak ? 1.5 : 2);
  }

  setZoom(z, anchorLatLon, px, py) {
    this.zoom = Math.max(this.minZoom, Math.min(this.maxZoom, z));
    this.updateOrigin();
    if (anchorLatLon && px != null) {
      const after = this.toLatLon(px, py);
      this.center = {
        lat: this.center.lat + (anchorLatLon.lat - after.lat),
        lon: this.center.lon + (anchorLatLon.lon - after.lon),
      };
      this.updateOrigin();
    }
    this.dirty = true;
  }

  zoomBy(delta) {
    this.setZoom(this.zoom + delta, this.toLatLon(this.width / 2, this.height / 2), this.width / 2, this.height / 2);
  }

  flyTo(lat, lon, zoom) {
    if (reducedMotion.matches) {
      this.center = { lat, lon };
      this.zoom = zoom ?? this.zoom;
      this.dirty = true;
      return;
    }
    const from = { ...this.center, zoom: this.zoom };
    const to = { lat, lon, zoom: zoom ?? this.zoom };
    const t0 = performance.now();
    const dur = 520;
    const step = () => {
      const k = Math.min(1, (performance.now() - t0) / dur);
      const e = k < 0.5 ? 2 * k * k : 1 - (-2 * k + 2) ** 2 / 2;
      this.center = {
        lat: from.lat + (to.lat - from.lat) * e,
        lon: from.lon + (to.lon - from.lon) * e,
      };
      this.zoom = from.zoom + (to.zoom - from.zoom) * e;
      this.dirty = true;
      if (k < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }

  /**
   * Frame a lat/lon box inside the map area that the floating panels leave
   * free, so the country is never hidden behind the stream list.
   */
  fitBounds(b = this.homeBounds, animate = true) {
    const inset = this.width < 1024
      ? { left: 16, right: 16, top: 16, bottom: Math.max(120, this.bottomInset + 24) }
      : this.inset;
    const w = Math.max(160, this.width - inset.left - inset.right);
    const h = Math.max(160, this.height - inset.top - inset.bottom);
    const unit = 256;
    const dx = this.worldX(b.maxLon, unit) - this.worldX(b.minLon, unit);
    const dy = this.worldY(b.minLat, unit) - this.worldY(b.maxLat, unit);
    const zoom = Math.min(
      this.maxZoom,
      Math.max(this.minZoom, Math.min(Math.log2(w / dx), Math.log2(h / dy)))
    );
    // Centre the box on the free area rather than on the whole canvas.
    const prev = { zoom: this.zoom, center: this.center };
    this.zoom = zoom;
    this.center = {
      lat: (b.minLat + b.maxLat) / 2,
      lon: (b.minLon + b.maxLon) / 2,
    };
    this.updateOrigin();
    const target = this.toLatLon(
      this.width / 2 - (inset.left + w / 2 - this.width / 2),
      this.height / 2 - (inset.top + h / 2 - this.height / 2)
    );
    this.zoom = prev.zoom;
    this.center = prev.center;
    this.updateOrigin();
    if (animate) this.flyTo(target.lat, target.lon, zoom);
    else {
      this.zoom = zoom;
      this.center = target;
      this.updateOrigin();
      this.dirty = true;
    }
  }

  resetView() {
    this.userMoved = false;
    this.fitBounds(this.homeBounds, true);
  }

  resize() {
    this.dpr = this.pixelRatio();
    const rect = this.canvas.getBoundingClientRect();
    this.width = rect.width;
    this.height = rect.height;
    this.canvas.width = Math.round(rect.width * this.dpr);
    this.canvas.height = Math.round(rect.height * this.dpr);
    this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    this.updateOrigin();
    if (!this.userMoved) this.fitBounds(this.homeBounds, false);
    this.dirty = true;
  }

  /** Nearest device marker within `radius` px (larger for fingers). */
  pick(x, y, radius = 15) {
    let best = null;
    let bestD = radius;
    for (const d of this.devices.values()) {
      if (!d.last) continue;
      const [sx, sy] = this.toScreen(d.last.lat, d.last.lon);
      const dist = Math.hypot(sx - x, sy - y);
      if (dist < bestD) {
        bestD = dist;
        best = d;
      }
    }
    return best;
  }

  // ---- data ---------------------------------------------------------------

  setNetwork(payload) {
    this.geometry = payload.geometry;
    this.cities = payload.cities;
    this.outline = payload.outline;
    this.neighbours = payload.neighbours || [];
    this.baseVersion++;
    if (payload.bounds && payload.bounds.maxLat > payload.bounds.minLat) {
      // Frame the area the road network actually covers, not all of India.
      this.homeBounds = payload.bounds;
      if (!this.userMoved) this.fitBounds(this.homeBounds, false);
    }
    this.dirty = true;
  }

  device(id) {
    let d = this.devices.get(id);
    if (!d) {
      d = { id, trail: [], raw: [], last: null, confidence: 0, fleet: null };
      this.devices.set(id, d);
    }
    return d;
  }

  pushMatch(m) {
    const d = this.device(m.d);
    d.fleet = m.fleet || d.fleet;
    d.confidence = m.c;
    if (m.m) {
      d.trail.push({ lat: m.m[0], lon: m.m[1], c: m.c, seq: m.s });
      d.last = { lat: m.m[0], lon: m.m[1] };
      if (d.trail.length > 400) d.trail.shift();
    }
    d.raw.push({ lat: m.r[0], lon: m.r[1], seq: m.s, matched: !!m.m, out: m.out });
    if (d.raw.length > 400) d.raw.shift();
    this.dirty = true;
  }

  clearDevices() {
    this.devices.clear();
    this.dirty = true;
  }

  // ---- drawing ------------------------------------------------------------

  /** Keep redrawing (about 20 fps, plenty for a soft pulse) so the selected vehicle's marker pulses. */
  pulse() {
    if (reducedMotion.matches) return;
    const now = performance.now();
    if (now - this.pulseAt > 50) {
      this.pulseAt = now;
      this.dirty = true;
    }
  }

  render() {
    if (!this.dirty) return;
    this.dirty = false;
    this.updateOrigin();
    const ctx = this.ctx;
    const { width: w, height: h } = this;
    const now = performance.now();

    const viewKey = `${this.zoom.toFixed(5)}|${this.originX.toFixed(1)}|${this.originY.toFixed(1)}|${w}|${h}`;
    if (viewKey !== this.viewKey) {
      this.viewKey = viewKey;
      this.prevViewChangedAt = this.viewChangedAt;
      this.viewChangedAt = now;
    }
    const L = this.layers;
    const baseKey = `${viewKey}|${this.dpr}|${this.baseVersion}|${L.basemap}${L.roads}${L.labels}`;
    if (baseKey !== this.baseKey) {
      const moving = this.baseView && now - this.prevViewChangedAt < 220;
      if (moving) {
        this.drawBasePreview();
        clearTimeout(this.settleTimer);
        this.settleTimer = setTimeout(() => {
          this.prevViewChangedAt = 0;
          this.dirty = true;
        }, 180);
      } else {
        this.drawBase(baseKey);
        ctx.drawImage(this.base, 0, 0, w, h);
      }
    } else {
      ctx.drawImage(this.base, 0, 0, w, h);
    }
    if (L.roads) this.scheduleDetail();

    if (L.zones) this.drawZones();
    this.drawTracks();
    if (this.replay) this.drawReplay();
    if (this.draw) this.drawDraft();
    this.drawScaleBar();
    if (L.basemap) this.drawAttribution();
  }

  /** Redraw the static layers into the offscreen cache. */
  drawBase(key) {
    const { width: w, height: h, dpr } = this;
    const b = this.base;
    if (b.width !== Math.round(w * dpr) || b.height !== Math.round(h * dpr)) {
      b.width = Math.round(w * dpr);
      b.height = Math.round(h * dpr);
    }
    const onscreen = this.ctx;
    this.ctx = this.baseCtx;
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.ctx.fillStyle = PALETTE.bg;
    this.ctx.fillRect(0, 0, w, h);
    try {
      if (this.layers.basemap) this.drawTiles();
      else {
        this.drawGraticule();
        this.drawOutlines();
      }
      if (this.layers.roads) this.drawRoads();
      if (this.layers.labels) this.drawCities();
    } finally {
      this.ctx = onscreen;
    }
    this.baseKey = key;
    this.baseView = { ox: this.originX, oy: this.originY, zoom: this.zoom, w, h };
  }

  /** While panning or zooming: the last cache, moved and scaled to the new view. */
  drawBasePreview() {
    const ctx = this.ctx;
    const v = this.baseView;
    const f = Math.pow(2, this.zoom - v.zoom);
    ctx.fillStyle = PALETTE.bg;
    ctx.fillRect(0, 0, this.width, this.height);
    ctx.drawImage(this.base, v.ox * f - this.originX, v.oy * f - this.originY, v.w * f, v.h * f);
  }

  // ---- trip replay ----------------------------------------------------------

  /**
   * Show a stored trip. `points` are { t, lat, lon, rawLat, rawLon } in time
   * order; lat/lon (matched) are null for fixes that did not match a road.
   */
  startReplay(points, { fit = true } = {}) {
    const path = points.filter((p) => p.lat != null);
    const raw = points.filter((p) => p.rawLat != null);
    this.replay = { path, raw, t: points.length ? points[0].t : 0 };
    if (fit && path.length) {
      const b = { minLat: 90, maxLat: -90, minLon: 180, maxLon: -180 };
      for (const p of [...path, ...raw]) {
        const lat = p.lat ?? p.rawLat;
        const lon = p.lon ?? p.rawLon;
        b.minLat = Math.min(b.minLat, lat);
        b.maxLat = Math.max(b.maxLat, lat);
        b.minLon = Math.min(b.minLon, lon);
        b.maxLon = Math.max(b.maxLon, lon);
      }
      const padLat = Math.max(0.002, (b.maxLat - b.minLat) * 0.12);
      const padLon = Math.max(0.002, (b.maxLon - b.minLon) * 0.12);
      this.userMoved = true;
      this.fitBounds({ minLat: b.minLat - padLat, maxLat: b.maxLat + padLat, minLon: b.minLon - padLon, maxLon: b.maxLon + padLon });
    }
    this.dirty = true;
  }

  setReplayTime(t) {
    if (!this.replay) return;
    this.replay.t = t;
    this.dirty = true;
  }

  stopReplay() {
    this.replay = null;
    this.dirty = true;
  }

  /** Matched position and heading at time t, interpolated between fixes. */
  replayPosition(t) {
    const path = this.replay.path;
    if (!path.length) return null;
    if (t <= path[0].t) return { lat: path[0].lat, lon: path[0].lon, i: 0, frac: 0 };
    const last = path.length - 1;
    if (t >= path[last].t) return { lat: path[last].lat, lon: path[last].lon, i: last, frac: 0 };
    let lo = 0;
    let hi = last;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (path[mid].t <= t) lo = mid;
      else hi = mid;
    }
    const a = path[lo];
    const b = path[hi];
    const frac = b.t > a.t ? (t - a.t) / (b.t - a.t) : 0;
    return { lat: a.lat + (b.lat - a.lat) * frac, lon: a.lon + (b.lon - a.lon) * frac, i: lo, frac };
  }

  drawReplay() {
    const ctx = this.ctx;
    const { path, raw, t } = this.replay;
    const pad = 20;
    const onScreen = (x, y) => x > -pad && y > -pad && x < this.width + pad && y < this.height + pad;
    ctx.save();

    // The whole matched path, faded.
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.beginPath();
    path.forEach((p, i) => {
      const [x, y] = this.toScreen(p.lat, p.lon);
      if (i) ctx.lineTo(x, y);
      else ctx.moveTo(x, y);
    });
    ctx.strokeStyle = 'rgba(0,229,255,0.3)';
    ctx.lineWidth = 3.5;
    ctx.stroke();

    // Raw GPS scatter in grey, over the path: how far the receiver strayed
    // from the road before matching. A dark rim keeps dots readable on lines.
    ctx.beginPath();
    for (const p of raw) {
      const [x, y] = this.toScreen(p.rawLat, p.rawLon);
      if (!onScreen(x, y)) continue;
      ctx.moveTo(x + 2.2, y);
      ctx.arc(x, y, 2.2, 0, TAU);
    }
    ctx.fillStyle = 'rgba(203,213,225,0.78)';
    ctx.strokeStyle = 'rgba(5,7,13,0.85)';
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.fill();

    const pos = this.replayPosition(t);
    if (pos) {
      // The part already driven, bright.
      ctx.beginPath();
      for (let i = 0; i <= pos.i; i++) {
        const [x, y] = this.toScreen(path[i].lat, path[i].lon);
        if (i) ctx.lineTo(x, y);
        else ctx.moveTo(x, y);
      }
      const [vx, vy] = this.toScreen(pos.lat, pos.lon);
      ctx.lineTo(vx, vy);
      ctx.strokeStyle = 'rgba(0,229,255,0.95)';
      ctx.lineWidth = 2.6;
      ctx.stroke();

      // The latest raw fix at this moment, joined to where it was matched.
      const rawNow = latestAtOrBefore(raw, t);
      if (rawNow) {
        const [rx, ry] = this.toScreen(rawNow.rawLat, rawNow.rawLon);
        if (rawNow.lat != null) {
          const [mx, my] = this.toScreen(rawNow.lat, rawNow.lon);
          ctx.beginPath();
          ctx.moveTo(rx, ry);
          ctx.lineTo(mx, my);
          ctx.strokeStyle = 'rgba(207,214,226,0.55)';
          ctx.lineWidth = 1;
          ctx.setLineDash([3, 3]);
          ctx.stroke();
          ctx.setLineDash([]);
        }
        ctx.beginPath();
        ctx.arc(rx, ry, 4, 0, TAU);
        ctx.strokeStyle = 'rgba(203,213,225,0.9)';
        ctx.lineWidth = 1.2;
        ctx.stroke();
      }

      // Vehicle: an arrow pointing along the direction of travel.
      const a = path[pos.i];
      const b = path[Math.min(path.length - 1, pos.i + 1)];
      const [ax, ay] = this.toScreen(a.lat, a.lon);
      const [bx, by] = this.toScreen(b.lat, b.lon);
      let heading = Math.atan2(by - ay, bx - ax);
      if (a === b && pos.i > 0) {
        const [px, py] = this.toScreen(path[pos.i - 1].lat, path[pos.i - 1].lon);
        heading = Math.atan2(ay - py, ax - px);
      }
      ctx.translate(vx, vy);
      ctx.rotate(heading);
      ctx.shadowColor = 'rgba(0,229,255,0.8)';
      ctx.shadowBlur = 14;
      ctx.beginPath();
      ctx.moveTo(11, 0);
      ctx.lineTo(-7, 7);
      ctx.lineTo(-3.5, 0);
      ctx.lineTo(-7, -7);
      ctx.closePath();
      ctx.fillStyle = '#eafcff';
      ctx.fill();
      ctx.shadowBlur = 0;
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = '#00b8d4';
      ctx.stroke();
    }
    ctx.restore();
  }

  // ---- geofences -------------------------------------------------------------

  /** Zone list from the server. */
  setZones(zones) {
    this.zones = zones;
    this.dirty = true;
  }

  setOccupancy(occ) {
    this.zoneOccupancy = occ || {};
    this.dirty = true;
  }

  /** Pulse a zone for a moment when a vehicle enters, exits or dwells. */
  flashZone(id, kind) {
    this.zoneFlash.set(id, { until: performance.now() + ZONE_FLASH_MS, kind });
    this.dirty = true;
  }

  /** Metres per CSS pixel at a latitude, at the current zoom. */
  metresPerPixelAt(lat) {
    return (Math.cos(lat * D2R) * 40075016.686) / this.scale;
  }

  /** Trace a zone's outline into the current path; returns its screen bbox. */
  zonePath(z) {
    const ctx = this.ctx;
    ctx.beginPath();
    if (z.type === 'circle') {
      const [lon, lat] = z.geometry.center;
      const [x, y] = this.toScreen(lat, lon);
      const r = z.geometry.radiusM / this.metresPerPixelAt(lat);
      ctx.arc(x, y, r, 0, TAU);
      return { minX: x - r, maxX: x + r, minY: y - r, maxY: y + r, cx: x, cy: y };
    }
    const ring = z.geometry.coordinates[0];
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (let i = 0; i < ring.length - 1; i++) {
      const [x, y] = this.toScreen(ring[i][1], ring[i][0]);
      if (i) ctx.lineTo(x, y);
      else ctx.moveTo(x, y);
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    ctx.closePath();
    return { minX, maxX, minY, maxY, cx: (minX + maxX) / 2, cy: (minY + maxY) / 2 };
  }

  drawZones() {
    if (!this.zones.length) return;
    const ctx = this.ctx;
    const now = performance.now();
    let animating = false;
    ctx.save();
    ctx.lineJoin = 'round';
    for (const z of this.zones) {
      if (this.hiddenZones.has(z.id)) continue;
      // Cheap reject before tracing the outline.
      const [w, sLat, e, nLat] = z.bbox;
      const [x0, y0] = this.toScreen(nLat, w);
      const [x1, y1] = this.toScreen(sLat, e);
      if (x1 < 0 || y1 < 0 || x0 > this.width || y0 > this.height) continue;

      const f = this.zoneFlash.get(z.id);
      let pulse = 0;
      if (f) {
        const left = f.until - now;
        if (left <= 0 || reducedMotion.matches) this.zoneFlash.delete(z.id);
        else {
          pulse = left / ZONE_FLASH_MS;
          animating = true;
        }
      }
      const occupied = this.zoneOccupancy[z.id] || 0;
      const color = z.color || '#a78bfa';
      const box = this.zonePath(z);
      // Translucent fill; stronger while a vehicle is inside.
      ctx.globalAlpha = z.active === false ? 0.05 : occupied ? 0.24 + 0.2 * pulse : 0.1 + 0.3 * pulse;
      ctx.fillStyle = color;
      ctx.fill();
      ctx.globalAlpha = z.active === false ? 0.45 : 0.85;
      ctx.lineWidth = (occupied ? 2.4 : 1.4) + 2.6 * pulse;
      ctx.strokeStyle = color;
      if (z.active === false) ctx.setLineDash([5, 4]);
      if (pulse > 0) {
        ctx.shadowColor = f.kind === 'exit' ? 'rgba(245,158,11,0.9)' : f.kind === 'dwell' ? 'rgba(124,58,237,0.9)' : 'rgba(34,197,94,0.9)';
        ctx.shadowBlur = 18 * pulse;
      }
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.shadowBlur = 0;
      ctx.globalAlpha = 1;

      // Name (and how many vehicles are inside), once the zone is big enough on screen.
      if (box.maxX - box.minX > 60 && box.maxY - box.minY > 24) {
        const label = occupied ? `${z.name} · ${occupied}` : z.name;
        ctx.font = '600 11px "JetBrains Mono", "JetBrains Mono", ui-monospace, Menlo, Consolas, monospace';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.lineWidth = 3;
        ctx.strokeStyle = 'rgba(5,7,13,0.85)';
        ctx.strokeText(label, box.cx, box.cy);
        ctx.fillStyle = '#f1f5f9';
        ctx.fillText(label, box.cx, box.cy);
        ctx.textAlign = 'left';
      }
    }
    ctx.restore();
    if (animating) this.dirty = true; // keep redrawing until the pulse fades
  }

  /** Zone under a screen point (topmost first), for tap-to-select. */
  pickZone(x, y) {
    const ll = this.toLatLon(x, y);
    for (let i = this.zones.length - 1; i >= 0; i--) {
      const z = this.zones[i];
      if (this.hiddenZones.has(z.id)) continue;
      if (z.type === 'circle') {
        const [lon, lat] = z.geometry.center;
        const [cx, cy] = this.toScreen(lat, lon);
        if (Math.hypot(x - cx, y - cy) <= z.geometry.radiusM / this.metresPerPixelAt(lat)) return z;
      } else if (pointInRing(ll.lat, ll.lon, z.geometry.coordinates[0])) {
        return z;
      }
    }
    return null;
  }

  // ---- drawing a new zone ----------------------------------------------------------
  //
  // Polygon: click (tap) to add a vertex; double-click, tapping the first
  // vertex, Enter or the Finish button closes it; dragging still pans.
  // Circle: press at the centre and drag out the radius.

  startDraw(kind, { onChange = () => {}, onDone = () => {} } = {}) {
    this.draw = { kind, points: [], center: null, radiusM: 0, cursor: null, onChange, onDone };
    this.canvas.style.cursor = 'crosshair';
    this.dirty = true;
    onChange(this.draw);
  }

  cancelDraw() {
    this.draw = null;
    this.canvas.style.cursor = 'grab';
    this.dirty = true;
  }

  undoDrawPoint() {
    if (!this.draw || this.draw.kind !== 'polygon') return;
    this.draw.points.pop();
    this.dirty = true;
    this.draw.onChange(this.draw);
  }

  /** Close the shape; returns a zone geometry, or null when it is not a shape yet. */
  finishDraw() {
    const d = this.draw;
    if (!d) return null;
    let result = null;
    if (d.kind === 'polygon' && d.points.length >= 3) {
      const ring = d.points.map((p) => [round6(p.lon), round6(p.lat)]);
      ring.push(ring[0]);
      result = { type: 'polygon', geometry: { type: 'Polygon', coordinates: [ring] } };
    } else if (d.kind === 'circle' && d.center && d.radiusM >= 10) {
      result = { type: 'circle', geometry: { center: [round6(d.center.lon), round6(d.center.lat)], radiusM: Math.round(d.radiusM) } };
    }
    if (!result) return null;
    const done = d.onDone;
    this.cancelDraw();
    done(result);
    return result;
  }

  /** Pointer handling while drawing. Returns true when the event was used. */
  drawPointer(type, px, py) {
    const d = this.draw;
    if (!d) return false;
    const ll = this.toLatLon(px, py);
    if (d.kind === 'circle') {
      if (type === 'down') {
        d.center = ll;
        d.radiusM = 0;
        d.dragging = true;
      } else if (type === 'move' && d.dragging) {
        d.radiusM = haversineM(d.center.lat, d.center.lon, ll.lat, ll.lon);
      } else if (type === 'up' && d.dragging) {
        d.dragging = false;
        if (d.radiusM >= 10) this.finishDraw();
        else d.center = null; // a tap, not a drag: start again
      } else if (type === 'move') {
        d.cursor = ll;
      }
      this.dirty = true;
      d.onChange && d.onChange(d);
      return type !== 'move' || d.dragging;
    }
    // Polygon: vertices are added on click (tap) only, in app via addDrawPoint.
    d.cursor = ll;
    this.dirty = true;
    return false;
  }

  /** A click/tap while drawing a polygon. */
  addDrawPoint(px, py) {
    const d = this.draw;
    if (!d || d.kind !== 'polygon') return;
    // Tapping the first vertex closes the shape.
    if (d.points.length >= 3) {
      const [fx, fy] = this.toScreen(d.points[0].lat, d.points[0].lon);
      if (Math.hypot(px - fx, py - fy) < 14) {
        this.finishDraw();
        return;
      }
    }
    d.points.push(this.toLatLon(px, py));
    this.dirty = true;
    d.onChange(d);
  }

  drawDraft() {
    const d = this.draw;
    if (!d) return;
    const ctx = this.ctx;
    ctx.save();
    ctx.strokeStyle = '#a78bfa';
    ctx.fillStyle = 'rgba(124,58,237,0.16)';
    ctx.lineWidth = 2;
    ctx.setLineDash([6, 4]);
    if (d.kind === 'circle' && d.center) {
      const [x, y] = this.toScreen(d.center.lat, d.center.lon);
      const r = d.radiusM / this.metresPerPixelAt(d.center.lat);
      ctx.beginPath();
      ctx.arc(x, y, r, 0, TAU);
      ctx.fill();
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.beginPath();
      ctx.arc(x, y, 3.5, 0, TAU);
      ctx.fillStyle = '#a78bfa';
      ctx.fill();
      if (r > 30) {
        ctx.font = '600 11px "JetBrains Mono", ui-monospace, Menlo, Consolas, monospace';
        ctx.fillStyle = '#ede9fe';
        ctx.fillText(d.radiusM >= 1000 ? `${(d.radiusM / 1000).toFixed(2)} km` : `${Math.round(d.radiusM)} m`, x + 8, y - 8);
      }
    } else if (d.kind === 'polygon' && d.points.length) {
      const pts = d.points.map((p) => this.toScreen(p.lat, p.lon));
      ctx.beginPath();
      pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
      if (d.cursor) {
        const [cx, cy] = this.toScreen(d.cursor.lat, d.cursor.lon);
        ctx.lineTo(cx, cy);
      }
      if (pts.length >= 3) ctx.closePath();
      ctx.fill();
      ctx.stroke();
      ctx.setLineDash([]);
      pts.forEach(([x, y], i) => {
        ctx.beginPath();
        ctx.arc(x, y, i === 0 && pts.length >= 3 ? 6 : 4, 0, TAU);
        ctx.fillStyle = i === 0 ? '#a78bfa' : '#ede9fe';
        ctx.fill();
        ctx.strokeStyle = '#05070d';
        ctx.lineWidth = 1.5;
        ctx.stroke();
      });
    }
    ctx.restore();
  }

  // ---- basemap tiles --------------------------------------------------------

  tileUrl(z, x, y) {
    return (this.tileTemplate || TILE_URL).replace('{z}', z).replace('{x}', x).replace('{y}', y);
  }

  /** Raster basemap from server config (BASEMAP_TILE_URL); null turns it off. */
  setBasemap(template, attribution) {
    this.tileTemplate = template || null;
    this.attribution = attribution || TILE_ATTRIBUTION;
    this.tiles.clear();
    this.baseVersion++;
    if (!template) this.layers.basemap = false;
    this.dirty = true;
  }

  /**
   * Cached tile; starts loading it when `load` is set. `tile.dark` is the
   * recoloured copy (a canvas), ready once the image has loaded.
   */
  tile(z, x, y, load = true) {
    const key = `${z}/${x}/${y}`;
    let img = this.tiles.get(key);
    if (img) {
      this.tiles.delete(key); // refresh LRU position
      this.tiles.set(key, img);
      return img;
    }
    if (!load) return null;
    img = new Image();
    const entry = { dark: null, failed: false };
    img.onload = () => {
      // Recolour once here rather than filtering every frame.
      const c = document.createElement('canvas');
      c.width = img.naturalWidth;
      c.height = img.naturalHeight;
      const cx = c.getContext('2d');
      cx.filter = TILE_FILTER;
      cx.drawImage(img, 0, 0);
      cx.filter = 'none';
      cx.fillStyle = TILE_TINT;
      cx.fillRect(0, 0, c.width, c.height);
      entry.dark = c;
      // Only the recoloured copy is drawn: let the decoded image go.
      img.onload = img.onerror = null;
      img.src = '';
      // Tiles arrive in bursts; rebuild the cache once per burst.
      clearTimeout(this.tileBumpTimer);
      this.tileBumpTimer = setTimeout(() => {
        this.baseVersion++;
        this.dirty = true;
      }, 60);
    };
    img.onerror = () => {
      entry.failed = true;
    };
    img.src = this.tileUrl(z, x, y);
    this.tiles.set(key, entry);
    while (this.tiles.size > TILE_CACHE) {
      const oldest = this.tiles.keys().next().value;
      const old = this.tiles.get(oldest);
      if (old.dark) old.dark.width = old.dark.height = 0; // free the pixels now, not at GC
      this.tiles.delete(oldest);
    }
    return entry;
  }

  drawTiles() {
    const ctx = this.ctx;
    const tz = Math.max(1, Math.min(TILE_MAX_ZOOM, Math.round(this.zoom)));
    const n = 2 ** tz;
    const size = 256 * Math.pow(2, this.zoom - tz);
    const x0 = Math.max(0, Math.floor(this.originX / size));
    const x1 = Math.min(n - 1, Math.floor((this.originX + this.width) / size));
    const y0 = Math.max(0, Math.floor(this.originY / size));
    const y1 = Math.min(n - 1, Math.floor((this.originY + this.height) / size));
    ctx.imageSmoothingEnabled = true;
    for (let x = x0; x <= x1; x++) {
      for (let y = y0; y <= y1; y++) {
        const sx = x * size - this.originX;
        const sy = y * size - this.originY;
        const img = this.tile(tz, x, y);
        if (img.dark) {
          ctx.drawImage(img.dark, sx, sy, size + 0.5, size + 0.5);
          continue;
        }
        // Not loaded yet: stretch an already-loaded ancestor so the map does
        // not flash empty while zooming in.
        for (let k = 1; k <= 5 && tz - k >= 0; k++) {
          const p = this.tile(tz - k, x >> k, y >> k, false);
          if (!p || !p.dark) continue;
          const sub = p.dark.width / 2 ** k;
          const ox = (x - ((x >> k) << k)) * sub;
          const oy = (y - ((y >> k) << k)) * sub;
          ctx.drawImage(p.dark, ox, oy, sub, sub, sx, sy, size + 0.5, size + 0.5);
          break;
        }
      }
    }
  }

  drawAttribution() {
    const ctx = this.ctx;
    const inset = this.width < 1024 ? { left: 16, right: 16 } : this.inset;
    const x = (inset.left + this.width - inset.right) / 2;
    ctx.font = '10px "JetBrains Mono", "JetBrains Mono", ui-monospace, Menlo, Consolas, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = 'rgba(148,163,184,0.7)';
    // Above the phone bottom sheet; the licence requires it to stay visible.
    ctx.fillText(this.attribution || TILE_ATTRIBUTION, x, this.height - this.bottomInset - 8);
    ctx.textAlign = 'left';
  }

  // ---- street-level road detail ----------------------------------------------

  viewBox() {
    const tl = this.toLatLon(0, 0);
    const br = this.toLatLon(this.width, this.height);
    return { minLat: br.lat, maxLat: tl.lat, minLon: tl.lon, maxLon: br.lon };
  }

  /** Fetch every road in (a padded) view once zoomed in; debounced while panning. */
  scheduleDetail() {
    if (this.zoom < DETAIL_MIN_ZOOM) return;
    const view = this.viewBox();
    const tier = detailTier(this.zoom);
    const d = this.detail;
    if (d && d.tier === tier && boxContains(d.box, view)) return;
    clearTimeout(this.detailTimer);
    this.detailTimer = setTimeout(() => this.fetchDetail(view, tier), 220);
  }

  async fetchDetail(view, tier) {
    const padLat = (view.maxLat - view.minLat) * 0.5;
    const padLon = (view.maxLon - view.minLon) * 0.5;
    const box = {
      minLat: view.minLat - padLat,
      maxLat: view.maxLat + padLat,
      minLon: view.minLon - padLon,
      maxLon: view.maxLon + padLon,
    };
    const seq = ++this.detailSeq;
    const q = new URLSearchParams({
      minLat: box.minLat.toFixed(5),
      minLon: box.minLon.toFixed(5),
      maxLat: box.maxLat.toFixed(5),
      maxLon: box.maxLon.toFixed(5),
      z: this.zoom.toFixed(2),
      limit: String(DETAIL_LIMIT),
    });
    try {
      const res = await fetch(`/api/roads?${q}`);
      if (!res.ok) return;
      const geometry = await res.json();
      if (seq !== this.detailSeq) return; // a newer view superseded this one
      this.detail = { box, tier, geometry };
      this.baseVersion++;
      this.dirty = true;
    } catch {
      // Server busy or gone; the overview geometry still draws.
    }
  }

  drawGraticule() {
    const ctx = this.ctx;
    const stepDeg = this.zoom < 5 ? 5 : this.zoom < 7 ? 2 : this.zoom < 9 ? 1 : this.zoom < 12 ? 0.2 : 0.05;
    const tl = this.toLatLon(0, 0);
    const br = this.toLatLon(this.width, this.height);
    ctx.strokeStyle = PALETTE.grid;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let lon = Math.floor(tl.lon / stepDeg) * stepDeg; lon < br.lon; lon += stepDeg) {
      const x = Math.round(this.worldX(lon) - this.originX) + 0.5;
      ctx.moveTo(x, 0);
      ctx.lineTo(x, this.height);
    }
    for (let lat = Math.ceil(tl.lat / stepDeg) * stepDeg; lat > br.lat; lat -= stepDeg) {
      const y = Math.round(this.worldY(lat) - this.originY) + 0.5;
      ctx.moveTo(0, y);
      ctx.lineTo(this.width, y);
    }
    ctx.stroke();
  }

  polygonPath(ring) {
    const ctx = this.ctx;
    ctx.beginPath();
    ring.forEach(([lon, lat], i) => {
      const [x, y] = this.toScreen(lat, lon);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.closePath();
  }

  drawOutlines() {
    const ctx = this.ctx;
    for (const ring of this.neighbours) {
      this.polygonPath(ring);
      ctx.fillStyle = PALETTE.neighbour;
      ctx.fill();
    }
    if (!this.outline.length) return;
    this.polygonPath(this.outline);
    ctx.fillStyle = PALETTE.land;
    ctx.fill();
    ctx.save();
    ctx.strokeStyle = PALETTE.landEdge;
    ctx.lineWidth = 1.2;
    ctx.shadowColor = 'rgba(0,229,255,0.35)';
    ctx.shadowBlur = 12;
    ctx.stroke();
    ctx.restore();
  }

  drawRoads() {
    const useDetail =
      this.zoom >= DETAIL_MIN_ZOOM && this.detail && boxContains(this.detail.box, this.viewBox());
    const g = useDetail ? this.detail.geometry : this.geometry;
    if (!g) return;
    const ctx = this.ctx;
    const z = this.zoom;
    // Level of detail: local streets only once the view is city-scale.
    const show = [true, z >= 6.2, z >= 8.4];
    const widths = [z < 6 ? 0.8 : z < 9 ? 1.2 : 2.2, z < 9 ? 0.7 : 1.3, z < 11 ? 0.6 : 1.1];
    // Streets only appear at city zoom, so they can afford to be brighter there
    // without muddying the country-scale view.
    const close = z >= 9.5;
    const colors = close
      ? ['#3b475d', '#2f394b', '#252d3c']
      : [PALETTE.highway, PALETTE.arterial, PALETTE.street];
    const pad = 40;
    const n = g.count;

    for (let kind = 2; kind >= 0; kind--) {
      if (!show[kind]) continue;
      ctx.beginPath();
      for (let i = 0; i < n; i++) {
        if (g.cls[i] !== kind) continue;
        const x1 = this.worldX(g.coords[i * 4]) - this.originX;
        const y1 = this.worldY(g.coords[i * 4 + 1]) - this.originY;
        const x2 = this.worldX(g.coords[i * 4 + 2]) - this.originX;
        const y2 = this.worldY(g.coords[i * 4 + 3]) - this.originY;
        if (
          (x1 < -pad && x2 < -pad) ||
          (x1 > this.width + pad && x2 > this.width + pad) ||
          (y1 < -pad && y2 < -pad) ||
          (y1 > this.height + pad && y2 > this.height + pad)
        )
          continue;
        ctx.moveTo(x1, y1);
        ctx.lineTo(x2, y2);
      }
      ctx.strokeStyle = colors[kind];
      ctx.lineWidth = widths[kind];
      ctx.stroke();
      if (kind === 0 && z >= 7) {
        ctx.save();
        ctx.strokeStyle = PALETTE.highwayHi;
        ctx.lineWidth = widths[0] * 0.4;
        ctx.stroke();
        ctx.restore();
      }
    }
  }

  drawCities() {
    const ctx = this.ctx;
    const z = this.zoom;
    ctx.textBaseline = 'middle';
    for (const c of this.cities) {
      if (c.tier === 3 && z < 5.6) continue;
      if (c.tier === 2 && z < 4.2) continue;
      const [x, y] = this.toScreen(c.lat, c.lon);
      if (x < -60 || y < -30 || x > this.width + 60 || y > this.height + 30) continue;
      const r = c.tier === 1 ? 3 : c.tier === 2 ? 2.2 : 1.6;
      ctx.beginPath();
      ctx.arc(x, y, r, 0, TAU);
      ctx.fillStyle = 'rgba(148,163,184,0.75)';
      ctx.fill();
      ctx.font = `${c.tier === 1 ? 11 : 10}px "JetBrains Mono", ui-monospace, Menlo, Consolas, monospace`;
      ctx.fillStyle = c.tier === 1 ? 'rgba(203,213,225,0.92)' : 'rgba(148,163,184,0.66)';
      ctx.fillText(c.name.toUpperCase(), x + 6, y + 0.5);
    }
  }

  drawTracks() {
    const ctx = this.ctx;
    const sel = this.selected;
    const now = performance.now();
    for (const d of this.devices.values()) {
      const isSel = sel === d.id && !this.replay;
      // During a replay the live traffic steps back so the trip stands out.
      const dim = this.replay ? true : sel && !isSel;

      // raw GPS: small muted near-white points
      if (this.layers.raw && d.raw.length) {
        ctx.fillStyle = dim ? 'rgba(207,214,226,0.1)' : isSel ? 'rgba(226,232,240,0.78)' : 'rgba(207,214,226,0.42)';
        const r = isSel ? 1.4 : 1.1;
        for (const p of d.raw) {
          const [x, y] = this.toScreen(p.lat, p.lon);
          if (x < 0 || y < 0 || x > this.width || y > this.height) continue;
          ctx.fillRect(x - r, y - r, r * 2, r * 2);
        }
      }

      // raw -> matched snap vectors for the selected vehicle
      if (this.layers.snapVectors && isSel && this.zoom > 9) {
        ctx.strokeStyle = 'rgba(207,214,226,0.28)';
        ctx.lineWidth = 0.8;
        ctx.setLineDash([2, 3]);
        ctx.beginPath();
        const n = Math.min(d.raw.length, d.trail.length);
        for (let i = 1; i <= n; i++) {
          const r = d.raw[d.raw.length - i];
          const m = d.trail[d.trail.length - i];
          if (!r || !m || r.seq !== m.seq) continue;
          const [rx, ry] = this.toScreen(r.lat, r.lon);
          const [mx, my] = this.toScreen(m.lat, m.lon);
          ctx.moveTo(rx, ry);
          ctx.lineTo(mx, my);
        }
        ctx.stroke();
        ctx.setLineDash([]);
      }

      // matched trajectory: cyan, with a soft glow underlay
      if (this.layers.matched && d.trail.length > 1) {
        ctx.lineJoin = 'round';
        ctx.lineCap = 'round';
        const trace = () => {
          ctx.beginPath();
          d.trail.forEach((p, i) => {
            const [x, y] = this.toScreen(p.lat, p.lon);
            if (i === 0) ctx.moveTo(x, y);
            else ctx.lineTo(x, y);
          });
        };
        if (!dim) {
          trace();
          ctx.strokeStyle = isSel ? 'rgba(0,229,255,0.22)' : 'rgba(0,229,255,0.1)';
          ctx.lineWidth = isSel ? 8 : 5;
          ctx.stroke();
        }
        if (this.layers.confidence && !dim) {
          ctx.lineWidth = isSel ? 2.4 : 1.6;
          for (let i = 1; i < d.trail.length; i++) {
            const a = d.trail[i - 1];
            const b = d.trail[i];
            const [x1, y1] = this.toScreen(a.lat, a.lon);
            const [x2, y2] = this.toScreen(b.lat, b.lon);
            if (Math.hypot(x2 - x1, y2 - y1) > this.width) continue;
            ctx.beginPath();
            ctx.moveTo(x1, y1);
            ctx.lineTo(x2, y2);
            ctx.strokeStyle = confidenceColor(b.c);
            ctx.globalAlpha = 0.4 + 0.6 * (i / d.trail.length);
            ctx.stroke();
          }
          ctx.globalAlpha = 1;
        } else {
          trace();
          ctx.strokeStyle = dim ? 'rgba(0,229,255,0.14)' : isSel ? '#5ff1ff' : 'rgba(0,229,255,0.85)';
          ctx.lineWidth = isSel ? 2.4 : 1.5;
          if (isSel) {
            ctx.shadowColor = 'rgba(0,229,255,0.8)';
            ctx.shadowBlur = 10;
          }
          ctx.stroke();
          ctx.shadowBlur = 0;
        }
      }

      // current position: bright cyan point; the selected vehicle pulses
      if (d.last) {
        const [x, y] = this.toScreen(d.last.lat, d.last.lon);
        if (x < -20 || y < -20 || x > this.width + 20 || y > this.height + 20) continue;
        const col = this.layers.confidence ? confidenceColor(d.confidence) : PALETTE.matched;
        if (!dim) {
          const halo = ctx.createRadialGradient(x, y, 0, x, y, isSel ? 16 : 9);
          halo.addColorStop(0, isSel ? 'rgba(0,229,255,0.45)' : 'rgba(0,229,255,0.28)');
          halo.addColorStop(1, 'rgba(0,229,255,0)');
          ctx.fillStyle = halo;
          ctx.beginPath();
          ctx.arc(x, y, isSel ? 16 : 9, 0, TAU);
          ctx.fill();
        }
        if (isSel && !reducedMotion.matches) {
          const ph = (now % 1600) / 1600;
          ctx.beginPath();
          ctx.arc(x, y, 5 + ph * 16, 0, TAU);
          ctx.strokeStyle = `rgba(0,229,255,${(1 - ph) * 0.7})`;
          ctx.lineWidth = 1.2;
          ctx.stroke();
        } else if (isSel || this.hover === d) {
          ctx.beginPath();
          ctx.arc(x, y, 9, 0, TAU);
          ctx.strokeStyle = 'rgba(0,229,255,0.6)';
          ctx.lineWidth = 1;
          ctx.stroke();
        }
        ctx.beginPath();
        ctx.arc(x, y, isSel ? 4.2 : 3, 0, TAU);
        ctx.fillStyle = dim ? 'rgba(139,149,167,0.35)' : isSel ? '#eafcff' : col;
        ctx.fill();
        if (isSel) {
          ctx.strokeStyle = PALETTE.matched;
          ctx.lineWidth = 1.6;
          ctx.stroke();
        }

        if ((isSel || this.hover === d) && this.zoom > 5) {
          ctx.font = `500 10.5px ${FONT_MONO}`;
          ctx.fillStyle = 'rgba(245,247,250,0.95)';
          ctx.fillText(d.id, x + 10, y - 9);
        }
      }
    }
  }

  drawScaleBar() {
    const ctx = this.ctx;
    const mpp = this.metresPerPixel();
    const targetPx = 110;
    const raw = mpp * targetPx;
    const pow = Math.pow(10, Math.floor(Math.log10(raw)));
    const nice = [1, 2, 5, 10].map((v) => v * pow).find((v) => v >= raw) || pow * 10;
    const px = nice / mpp;
    const x = this.bottomInset ? 14 : this.width - px - 22;
    const y = this.height - this.bottomInset - 26;
    ctx.strokeStyle = 'rgba(148,163,184,0.75)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(x, y - 4);
    ctx.lineTo(x, y);
    ctx.lineTo(x + px, y);
    ctx.lineTo(x + px, y - 4);
    ctx.stroke();
    ctx.font = '10px "JetBrains Mono", ui-monospace, Menlo, Consolas, monospace';
    ctx.fillStyle = 'rgba(148,163,184,0.85)';
    ctx.textAlign = 'center';
    ctx.fillText(nice >= 1000 ? `${nice / 1000} km` : `${nice} m`, x + px / 2, y - 8);
    ctx.textAlign = 'left';
  }
}
