// Geofences: operator-defined zones with enter / exit / dwell detection.
//
// A zone:
//   { id, name, type: 'polygon' | 'circle',
//     geometry: polygon  { type: 'Polygon', coordinates: [ring] }, ring = [[lon, lat], ...], closed
//               circle   { center: [lon, lat], radiusM },
//     color: '#rrggbb', active: true,
//     rules: { alertOn: ['enter', 'exit', 'dwell'], dwellSeconds: 300,
//              deviceFilter: [ids] | null, fleetFilter: [fleets] | null },
//     webhookUrl, createdAt, updatedAt }
// Coordinates follow GeoJSON order ([lon, lat]). The older API shape
// ({ name, fleetId, polygon: [[lat, lon], ...] }) is still accepted, and
// polygon zones are also returned with `polygon` and `fleetId` for it.
//
// Which position is judged: the matched (road-snapped) one, or the raw fix
// when the fix did not match a road (a depot yard is often off the road
// network). A matched fix below `minConfidence` is ignored entirely: a wrong
// snap onto a parallel road inside a zone would otherwise fire a false enter.
//
// Boundary flicker: GPS noise makes a position near an edge jitter in and
// out. Two guards, both validated by tools/validate.js:
//   bufferM       hysteresis band: enter only bufferM inside the edge, exit
//                 only bufferM outside it (capped at a quarter of the zone's
//                 smaller side, so small zones still work)
//   confirmFixes  a change must hold for this many consecutive fixes
// Defaults (30 m, 2 fixes): across 100 noisy drives at 12-40 m GPS error they
// gave a clean enter,exit every time; reporting the first fix gave 1-20% clean.
//
// Speed: zones are indexed in a grid of ~1 km cells, so a fix only tests the
// zones whose bounding box touches its cell (plus zones the device is already
// in). 1000 zones cost about the same per fix as ten.

import crypto from 'node:crypto';
import fs from 'node:fs';
import { metresPerDeg, haversine } from './geo.js';

export const MAX_VERTICES = 1000;
export const MIN_AREA_M2 = 100; // 10 m x 10 m
export const MAX_AREA_M2 = 10000e6; // 10,000 km2, a large district
export const MIN_RADIUS_M = 10;
export const MAX_RADIUS_M = 50000;
export const MAX_ZONES = 5000;
export const EVENTS = ['enter', 'exit', 'dwell'];
const CELL_DEG = 0.01; // ~1.1 km
const BIG_ZONE_CELLS = 2500; // bigger zones skip the grid and are always bbox-tested

// ---- geometry ---------------------------------------------------------------------

/**
 * Even-odd ray casting: cast a ray east from the point and count edge
 * crossings. `polygon` is [[lat, lon], ...] (open or closed).
 */
export function pointInPolygon(lat, lon, polygon) {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const [yi, xi] = polygon[i];
    const [yj, xj] = polygon[j];
    // The edge straddles the ray's latitude (half-open, so a vertex exactly on
    // the ray is counted once), and the crossing is east of the point.
    if (yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

/** Distance in metres from a point to the polygon's boundary (local flat projection). */
export function distanceToBoundary(lat, lon, polygon) {
  const m = metresPerDeg(lat);
  let best = Infinity;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const ax = (polygon[j][1] - lon) * m.lon;
    const ay = (polygon[j][0] - lat) * m.lat;
    const bx = (polygon[i][1] - lon) * m.lon;
    const by = (polygon[i][0] - lat) * m.lat;
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    let t = len2 ? -(ax * dx + ay * dy) / len2 : 0;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    const d = Math.hypot(ax + t * dx, ay + t * dy);
    if (d < best) best = d;
  }
  return best;
}

/** Area in m2 of a [[lat, lon]] polygon (shoelace in a local flat projection). */
export function polygonAreaM2(polygon) {
  const lat0 = polygon.reduce((s, p) => s + p[0], 0) / polygon.length;
  const m = metresPerDeg(lat0);
  let a = 0;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    a += polygon[j][1] * m.lon * (polygon[i][0] * m.lat) - polygon[i][1] * m.lon * (polygon[j][0] * m.lat);
  }
  return Math.abs(a / 2);
}

function segmentsCross(p1, p2, p3, p4) {
  const d = (a, b, c) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
  const d1 = d(p3, p4, p1);
  const d2 = d(p3, p4, p2);
  const d3 = d(p1, p2, p3);
  const d4 = d(p1, p2, p4);
  return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0));
}

/** True when two non-adjacent edges cross (a bow-tie has no sensible inside). */
function selfIntersects(poly) {
  const n = poly.length;
  for (let i = 0; i < n; i++) {
    const a1 = poly[i];
    const a2 = poly[(i + 1) % n];
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue; // these two share vertex 0
      if (segmentsCross(a1, a2, poly[j], poly[(j + 1) % n])) return true;
    }
  }
  return false;
}

function checkLatLon(lat, lon, where) {
  if (!Number.isFinite(lat) || lat < -90 || lat > 90) throw new Error(`${where}: latitude out of range`);
  if (!Number.isFinite(lon) || lon < -180 || lon > 180) throw new Error(`${where}: longitude out of range`);
}

/**
 * Validate a [[lat, lon], ...] polygon (open or closed); returns it open.
 * Throws with a readable message.
 */
export function normalisePolygon(polygon) {
  if (!Array.isArray(polygon)) throw new Error('polygon must be an array of points');
  if (polygon.length > MAX_VERTICES + 1) throw new Error(`polygon has more than ${MAX_VERTICES} points`);
  const pts = polygon.map((p, i) => {
    if (!Array.isArray(p) || p.length < 2) throw new Error(`polygon point ${i} must be a coordinate pair`);
    const lat = Number(p[0]);
    const lon = Number(p[1]);
    checkLatLon(lat, lon, `polygon point ${i}`);
    return [lat, lon];
  });
  // Accept closed rings (last point repeating the first) and drop the repeat.
  if (pts.length > 1) {
    const [a, b] = [pts[0], pts[pts.length - 1]];
    if (a[0] === b[0] && a[1] === b[1]) pts.pop();
  }
  const distinct = new Set(pts.map((p) => `${p[0]},${p[1]}`));
  if (distinct.size < 3) throw new Error('polygon needs at least 3 distinct points');
  if (pts.length > MAX_VERTICES) throw new Error(`polygon has more than ${MAX_VERTICES} points`);
  const area = polygonAreaM2(pts);
  if (area < MIN_AREA_M2) throw new Error(`polygon is too small (${area.toFixed(1)} m2; at least ${MIN_AREA_M2} m2) or its points are collinear`);
  if (area > MAX_AREA_M2) throw new Error(`polygon is too large (${(area / 1e6).toFixed(0)} km2; at most ${MAX_AREA_M2 / 1e6} km2)`);
  if (selfIntersects(pts)) throw new Error('polygon edges cross each other; draw the outline without crossing lines');
  return pts;
}

/** GeoJSON ring ([lon, lat], must be closed) -> validated open [[lat, lon]] polygon. */
function ringToPolygon(ring) {
  if (!Array.isArray(ring) || ring.length < 4) {
    throw new Error('geometry.coordinates[0] must be a closed ring of at least 4 [lon, lat] positions (first = last)');
  }
  const first = ring[0];
  const last = ring[ring.length - 1];
  if (!Array.isArray(first) || !Array.isArray(last) || first[0] !== last[0] || first[1] !== last[1]) {
    throw new Error('the polygon ring must be closed: its last position must equal the first');
  }
  return normalisePolygon(ring.map((p, i) => {
    if (!Array.isArray(p) || p.length < 2) throw new Error(`ring position ${i} must be [lon, lat]`);
    return [Number(p[1]), Number(p[0])];
  }));
}

// ---- zone validation ---------------------------------------------------------------

const HEX = /^#[0-9a-f]{6}$/i;

/** Stable colour per id (golden-angle hues), used when none is given. */
export function defaultColor(id) {
  let h = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  const hue = Math.round(((h >>> 0) * 137.508) % 360);
  // HSL(hue, 75%, 60%) -> hex
  const s = 0.75;
  const l = 0.6;
  const k = (n) => (n + hue / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n) => Math.round(255 * (l - a * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1))));
  return `#${[f(0), f(8), f(4)].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
}

function stringList(v, name, max) {
  if (v == null) return null;
  if (!Array.isArray(v)) throw new Error(`rules.${name} must be an array of strings or null`);
  if (v.length > max) throw new Error(`rules.${name} has more than ${max} entries`);
  const out = [...new Set(v.map((x) => String(x).trim().slice(0, 128)).filter(Boolean))];
  return out.length ? out : null;
}

function validateRules(input = {}, legacyFleetId = null) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) throw new Error('rules must be an object');
  const alertOn = input.alertOn == null ? ['enter', 'exit'] : input.alertOn;
  if (!Array.isArray(alertOn) || !alertOn.length || alertOn.some((e) => !EVENTS.includes(e))) {
    throw new Error(`rules.alertOn must be a non-empty array of: ${EVENTS.join(', ')}`);
  }
  let dwellSeconds = input.dwellSeconds == null ? 300 : Number(input.dwellSeconds);
  if (!Number.isFinite(dwellSeconds) || dwellSeconds < 10 || dwellSeconds > 86400) {
    throw new Error('rules.dwellSeconds must be between 10 and 86400');
  }
  dwellSeconds = Math.round(dwellSeconds);
  let fleetFilter = stringList(input.fleetFilter, 'fleetFilter', 100);
  if (!fleetFilter && legacyFleetId) fleetFilter = [String(legacyFleetId).slice(0, 128)];
  return {
    alertOn: [...new Set(alertOn)],
    dwellSeconds,
    deviceFilter: stringList(input.deviceFilter, 'deviceFilter', 1000),
    fleetFilter,
  };
}

/**
 * Validate a zone from the API (new or old shape) into the stored form.
 * @param {object} input
 * @param {object} [existing] the zone being updated (PUT merges into it)
 * @param {(url: string) => string} [checkUrl] webhook URL validator (SSRF policy)
 */
export function validateZone(input, existing = null, checkUrl = null) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('zone must be a JSON object');
  const known = new Set(['id', 'name', 'type', 'geometry', 'color', 'active', 'rules', 'webhookUrl', 'webhookSecret', 'polygon', 'fleetId', 'center', 'radiusM']);
  const unknown = Object.keys(input).filter((k) => !known.has(k));
  if (unknown.length) throw new Error(`unknown field(s): ${unknown.join(', ')}`);

  const base = existing || {};
  const nameIn = input.name ?? base.name;
  const name = typeof nameIn === 'string' ? nameIn.trim().slice(0, 100) : '';
  if (!name) throw new Error('zone needs a name');

  // Geometry: new shape, old polygon shape, or keep the existing one.
  let type = input.type ?? null;
  let geometry;
  let polygon = null; // [[lat, lon]] for polygons
  let circle = null; // { lat, lon, radiusM }
  const geo = input.geometry;
  if (input.polygon != null) {
    type = 'polygon';
    polygon = normalisePolygon(input.polygon);
  } else if (geo != null || input.center != null) {
    if (geo != null && (typeof geo !== 'object' || Array.isArray(geo))) throw new Error('geometry must be an object');
    const g = geo || { center: input.center, radiusM: input.radiusM };
    if (!type) type = g.coordinates ? 'polygon' : g.center ? 'circle' : null;
    if (type === 'polygon') {
      if (!Array.isArray(g.coordinates)) throw new Error('polygon geometry needs coordinates: [[[lon, lat], ...]]');
      polygon = ringToPolygon(g.coordinates[0]);
    } else if (type === 'circle') {
      const c = g.center;
      if (!Array.isArray(c) || c.length < 2) throw new Error('circle geometry needs center: [lon, lat]');
      const lon = Number(c[0]);
      const lat = Number(c[1]);
      checkLatLon(lat, lon, 'circle center');
      const r = Number(g.radiusM);
      if (!Number.isFinite(r) || r < MIN_RADIUS_M || r > MAX_RADIUS_M) {
        throw new Error(`circle radiusM must be between ${MIN_RADIUS_M} and ${MAX_RADIUS_M}`);
      }
      circle = { lat, lon, radiusM: r };
    } else {
      throw new Error("type must be 'polygon' or 'circle'");
    }
  } else if (existing) {
    if (type && type !== existing.type) throw new Error('changing the type needs a new geometry');
    type = existing.type;
    polygon = existing._polygon || null;
    circle = existing._circle || null;
  } else {
    throw new Error('zone needs a geometry (polygon ring or circle center + radiusM)');
  }
  if (type === 'polygon') {
    const ring = polygon.map(([lat, lon]) => [lon, lat]);
    ring.push(ring[0]);
    geometry = { type: 'Polygon', coordinates: [ring] };
  } else {
    geometry = { center: [circle.lon, circle.lat], radiusM: circle.radiusM };
  }

  const id = base.id || (typeof input.id === 'string' && /^[\w-]{1,64}$/.test(input.id) ? input.id : `z_${crypto.randomBytes(5).toString('hex')}`);
  let color = input.color ?? base.color ?? null;
  if (color != null && (typeof color !== 'string' || !HEX.test(color))) throw new Error('color must look like #38bdf8');
  color = color ? color.toLowerCase() : defaultColor(id);
  const activeIn = input.active ?? base.active ?? true;
  if (typeof activeIn !== 'boolean') throw new Error('active must be true or false');
  const rules = validateRules(input.rules ?? base.rules ?? {}, input.fleetId ?? null);

  let webhookUrl = input.webhookUrl === undefined ? base.webhookUrl ?? null : input.webhookUrl || null;
  let webhookSecret = input.webhookSecret === undefined ? base.webhookSecret ?? null : input.webhookSecret || null;
  if (webhookUrl) {
    if (!checkUrl) throw new Error('webhooks are not available here');
    webhookUrl = checkUrl(webhookUrl);
    if (webhookSecret != null && (typeof webhookSecret !== 'string' || webhookSecret.length < 16 || webhookSecret.length > 256)) {
      throw new Error('webhookSecret must be 16 to 256 characters');
    }
    webhookSecret ||= crypto.randomBytes(24).toString('hex');
  } else {
    webhookSecret = null;
  }

  const now = new Date().toISOString();
  return {
    id,
    name,
    type,
    geometry,
    color,
    active: activeIn,
    rules,
    webhookUrl,
    webhookSecret,
    createdAt: base.createdAt || now,
    updatedAt: existing ? now : base.updatedAt || now,
  };
}

// ---- the engine ------------------------------------------------------------------------

export class Geofences {
  /**
   * @param {object} [opts]
   * @param {object} [opts.store] SQLite store (server/db.js)
   * @param {number} [opts.bufferM] hysteresis band in metres around each edge (0 = none)
   * @param {number} [opts.confirmFixes] consecutive fixes a change must hold (1 = immediate)
   * @param {number} [opts.minConfidence] matched fixes below this are ignored
   * @param {(url: string) => string} [opts.checkWebhookUrl] validates zone webhook URLs
   */
  constructor({ store = null, bufferM = 30, confirmFixes = 2, minConfidence = 0.4, checkWebhookUrl = null } = {}) {
    this.store = store;
    this.bufferM = Math.max(0, Number(bufferM) || 0);
    this.confirmFixes = Math.max(1, confirmFixes | 0);
    this.minConfidence = Math.max(0, Math.min(1, Number(minConfidence) || 0));
    this.checkWebhookUrl = checkWebhookUrl;
    this.zones = new Map(); // id -> internal zone
    this.grid = new Map(); // "cx:cy" -> Set<zoneId>
    this.bigZones = new Set(); // too large for the grid
    this.devices = new Map(); // deviceId -> Map<zoneId, { enteredAt, dwellFired }> confirmed membership
    this.pending = new Map(); // deviceId -> Map<zoneId, { inside, count }>
    this.stats = { evaluated: 0, gated: 0, zoneTests: 0 };
    if (store) this.loadStore();
  }

  // ---- zones ---------------------------------------------------------------

  /** Validate and store a new zone (new or old API shape); returns the public zone. */
  addZone(input) {
    if (this.zones.size >= MAX_ZONES) throw new Error(`zone limit reached (${MAX_ZONES})`);
    const z = validateZone(input, null, this.checkWebhookUrl);
    if (this.zones.has(z.id)) throw new Error(`zone ${z.id} already exists`);
    this.index(z);
    if (this.store && !this.loading) this.store.saveZone(z);
    return this.publicZone(this.zones.get(z.id), { admin: true });
  }

  /** Update fields of a zone (PUT); returns the public zone, or null if unknown. */
  updateZone(id, patch) {
    const existing = this.zones.get(id);
    if (!existing) return null;
    if (patch && patch.id != null && patch.id !== id) throw new Error('id cannot be changed');
    const z = validateZone(patch, existing, this.checkWebhookUrl);
    this.unindex(existing);
    this.index(z);
    if (!z.active) this.dropZoneState(id); // switched off: forget who was inside, no exit events
    if (this.store) this.store.saveZone(z);
    return this.publicZone(this.zones.get(id), { admin: true });
  }

  /** Delete a zone. Devices inside it are dropped from it without an exit event. */
  removeZone(id) {
    const zone = this.zones.get(id);
    if (!zone) return null;
    this.unindex(zone);
    this.dropZoneState(id);
    if (this.store) this.store.deleteZone(id);
    return this.publicZone(zone, { admin: true });
  }

  dropZoneState(id) {
    for (const m of this.devices.values()) m.delete(id);
    for (const p of this.pending.values()) p.delete(id);
  }

  /** Internal form: the stored zone plus fast-path geometry. */
  index(z) {
    const zone = { ...z };
    if (z.type === 'polygon') {
      zone._polygon = z.geometry.coordinates[0].slice(0, -1).map(([lon, lat]) => [lat, lon]);
      const b = { minLat: 90, maxLat: -90, minLon: 180, maxLon: -180 };
      for (const [lat, lon] of zone._polygon) {
        if (lat < b.minLat) b.minLat = lat;
        if (lat > b.maxLat) b.maxLat = lat;
        if (lon < b.minLon) b.minLon = lon;
        if (lon > b.maxLon) b.maxLon = lon;
      }
      zone._bbox = b;
      const m = metresPerDeg((b.minLat + b.maxLat) / 2);
      const minSideM = Math.min((b.maxLat - b.minLat) * m.lat, (b.maxLon - b.minLon) * m.lon);
      zone._bufferM = Math.min(this.bufferM, minSideM / 4);
    } else {
      const [lon, lat] = z.geometry.center;
      const r = z.geometry.radiusM;
      zone._circle = { lat, lon, radiusM: r };
      const m = metresPerDeg(lat);
      zone._bbox = { minLat: lat - r / m.lat, maxLat: lat + r / m.lat, minLon: lon - r / m.lon, maxLon: lon + r / m.lon };
      zone._bufferM = Math.min(this.bufferM, r / 2);
    }
    // The grid covers the bbox padded by the buffer: a device just outside
    // must still find the zone to leave it.
    const b = zone._bbox;
    const m = metresPerDeg((b.minLat + b.maxLat) / 2);
    const padLat = zone._bufferM / m.lat;
    const padLon = zone._bufferM / m.lon;
    const cx0 = Math.floor((b.minLon - padLon) / CELL_DEG);
    const cx1 = Math.floor((b.maxLon + padLon) / CELL_DEG);
    const cy0 = Math.floor((b.minLat - padLat) / CELL_DEG);
    const cy1 = Math.floor((b.maxLat + padLat) / CELL_DEG);
    zone._cells = [];
    if ((cx1 - cx0 + 1) * (cy1 - cy0 + 1) > BIG_ZONE_CELLS) {
      this.bigZones.add(z.id);
    } else {
      for (let cx = cx0; cx <= cx1; cx++) {
        for (let cy = cy0; cy <= cy1; cy++) {
          const k = `${cx}:${cy}`;
          let set = this.grid.get(k);
          if (!set) this.grid.set(k, (set = new Set()));
          set.add(z.id);
          zone._cells.push(k);
        }
      }
    }
    this.zones.set(z.id, zone);
  }

  unindex(zone) {
    for (const k of zone._cells || []) {
      const set = this.grid.get(k);
      if (set) {
        set.delete(zone.id);
        if (!set.size) this.grid.delete(k);
      }
    }
    this.bigZones.delete(zone.id);
    this.zones.delete(zone.id);
  }

  getZone(id, opts) {
    const z = this.zones.get(id);
    return z ? this.publicZone(z, opts) : null;
  }

  /** The stored zone including its webhook secret (for delivery). */
  zoneForDelivery(id) {
    return this.zones.get(id) || null;
  }

  /**
   * Zones visible to a fleet (its own plus unfiltered ones); every zone when
   * fleetId is undefined.
   */
  listZones(fleetId, opts) {
    const out = [];
    for (const z of this.zones.values()) {
      const ff = z.rules.fleetFilter;
      if (fleetId === undefined || !ff || ff.includes(fleetId)) out.push(this.publicZone(z, opts));
    }
    return out;
  }

  /**
   * API form. Webhook URLs can carry tokens, so only admins see them; the
   * secret is never returned after creation.
   */
  publicZone(z, { admin = false } = {}) {
    const out = {
      id: z.id,
      name: z.name,
      type: z.type,
      geometry: z.geometry,
      color: z.color,
      active: z.active,
      rules: z.rules,
      createdAt: z.createdAt,
      updatedAt: z.updatedAt,
      bbox: [z._bbox.minLon, z._bbox.minLat, z._bbox.maxLon, z._bbox.maxLat],
      // Older API shape.
      fleetId: z.rules.fleetFilter && z.rules.fleetFilter.length === 1 ? z.rules.fleetFilter[0] : null,
    };
    if (z.type === 'polygon') out.polygon = z._polygon;
    if (admin) out.webhookUrl = z.webhookUrl || null;
    return out;
  }

  // ---- containment ---------------------------------------------------------

  /** Zones whose rules apply to this device. */
  applies(z, deviceId, fleetId) {
    if (!z.active) return false;
    const r = z.rules;
    if (r.fleetFilter && !(fleetId && r.fleetFilter.includes(fleetId))) return false;
    if (r.deviceFilter && !r.deviceFilter.includes(deviceId)) return false;
    return true;
  }

  /** Raw containment, ignoring hysteresis. */
  contains(z, lat, lon) {
    const b = z._bbox;
    if (z._circle) {
      return haversine(lat, lon, z._circle.lat, z._circle.lon) <= z._circle.radiusM;
    }
    if (lat < b.minLat || lat > b.maxLat || lon < b.minLon || lon > b.maxLon) return false;
    return pointInPolygon(lat, lon, z._polygon);
  }

  /** Distance from the zone's edge, metres. */
  edgeDistance(z, lat, lon) {
    if (z._circle) return Math.abs(haversine(lat, lon, z._circle.lat, z._circle.lon) - z._circle.radiusM);
    return distanceToBoundary(lat, lon, z._polygon);
  }

  /** Candidate zone ids near a point (grid cell + big zones). */
  near(lat, lon) {
    const set = this.grid.get(`${Math.floor(lon / CELL_DEG)}:${Math.floor(lat / CELL_DEG)}`);
    if (!this.bigZones.size) return set || [];
    return [...(set || []), ...this.bigZones];
  }

  /** Zones containing a point (for a fleet, when given). */
  checkPoint(lat, lon, fleetId) {
    const out = [];
    for (const id of this.near(lat, lon)) {
      const z = this.zones.get(id);
      if (!z || !z.active) continue;
      if (fleetId !== undefined && z.rules.fleetFilter && !z.rules.fleetFilter.includes(fleetId)) continue;
      if (this.contains(z, lat, lon)) out.push(this.publicZone(z));
    }
    return out;
  }

  /**
   * Update a device's zone membership from one fix and return the events to
   * emit (after hysteresis, filtered by each zone's rules.alertOn).
   * @param {string} deviceId
   * @param {{ lat: number, lon: number, ts: number, matched?: boolean, confidence?: number, fleetId?: string|null }} fix
   * @returns {{ event: 'enter'|'exit'|'dwell', zone: object, ts: number, lat: number, lon: number, dwellSec?: number }[]}
   */
  evaluate(deviceId, { lat, lon, ts, matched = true, confidence = 1, fleetId = null }) {
    this.stats.evaluated++;
    if (matched && confidence < this.minConfidence) {
      this.stats.gated++;
      return [];
    }
    let known = this.devices.get(deviceId);
    const pend = this.pending.get(deviceId);

    // Zones whose state could change: near this position, or already in / pending.
    const candidates = new Set(this.near(lat, lon));
    if (known) for (const id of known.keys()) candidates.add(id);
    if (pend) for (const id of pend.keys()) candidates.add(id);
    if (!candidates.size) return [];

    const events = [];
    for (const id of candidates) {
      const z = this.zones.get(id);
      if (!z || !this.applies(z, deviceId, fleetId)) continue;
      this.stats.zoneTests++;
      const was = known ? known.has(id) : false;
      let inside = this.contains(z, lat, lon);
      // Inside the band around an edge the device keeps its previous state.
      if (inside !== was && z._bufferM > 0 && this.edgeDistance(z, lat, lon) < z._bufferM) inside = was;

      if (inside === was) {
        if (pend) pend.delete(id); // back to the confirmed state: forget the blip
        if (inside) {
          const s = known.get(id);
          if (!s.dwellFired && ts - s.enteredAt >= z.rules.dwellSeconds * 1000) {
            s.dwellFired = true; // once per visit
            if (z.rules.alertOn.includes('dwell')) {
              events.push({ event: 'dwell', zone: this.publicZone(z), ts, lat, lon, dwellSec: Math.round((ts - s.enteredAt) / 1000) });
            }
          }
        }
        continue;
      }
      let p = this.pending.get(deviceId);
      if (!p) this.pending.set(deviceId, (p = new Map()));
      const prev = p.get(id);
      const count = prev && prev.inside === inside ? prev.count + 1 : 1;
      if (count < this.confirmFixes) {
        p.set(id, { inside, count });
        continue;
      }
      p.delete(id);
      if (inside) {
        if (!known) this.devices.set(deviceId, (known = new Map()));
        known.set(id, { enteredAt: ts, dwellFired: false });
        if (z.rules.alertOn.includes('enter')) events.push({ event: 'enter', zone: this.publicZone(z), ts, lat, lon });
      } else {
        const s = known.get(id);
        known.delete(id);
        if (z.rules.alertOn.includes('exit')) {
          events.push({ event: 'exit', zone: this.publicZone(z), ts, lat, lon, dwellSec: Math.round((ts - s.enteredAt) / 1000) });
        }
      }
    }
    return events;
  }

  /**
   * Older API: compare the zones containing this position with the device's
   * last known zones. Returns the zones entered and exited.
   */
  checkDevice(deviceId, lat, lon, fleetId = null) {
    const events = this.evaluate(deviceId, { lat, lon, ts: Date.now(), matched: false, fleetId });
    return {
      entered: events.filter((e) => e.event === 'enter').map((e) => e.zone),
      exited: events.filter((e) => e.event === 'exit').map((e) => e.zone),
    };
  }

  /** Zones a device is currently (confirmed) inside. */
  zonesOf(deviceId) {
    return [...(this.devices.get(deviceId)?.keys() || [])].map((id) => this.getZone(id)).filter(Boolean);
  }

  /** zoneId -> number of devices currently inside (for the map highlight). */
  occupancy(visible = null) {
    const out = {};
    for (const [deviceId, m] of this.devices) {
      if (visible && !visible(deviceId)) continue;
      for (const id of m.keys()) out[id] = (out[id] || 0) + 1;
    }
    return out;
  }

  /** Drop all state for a device (its track was evicted). */
  forgetDevice(deviceId) {
    this.devices.delete(deviceId);
    this.pending.delete(deviceId);
  }

  // ---- persistence ----------------------------------------------------------

  loadStore() {
    this.loading = true;
    try {
      for (const row of this.store.loadZones()) {
        try {
          // Stored rows were validated when written; re-index them as they
          // are, so a later tightening of the rules cannot drop saved zones.
          this.index({ ...row, rules: validateRules(row.rules || {}) });
        } catch (err) {
          console.warn(`[geofence] skipped stored zone ${row.id}: ${err.message}`);
        }
      }
    } finally {
      this.loading = false;
    }
  }

  /**
   * One-time move from the old JSON file into the database: import when the
   * table is empty, then rename the file so it is not imported twice.
   */
  importLegacyFile(file) {
    if (!this.store || !file || !fs.existsSync(file) || this.store.zoneCount() > 0) return 0;
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    let n = 0;
    for (const z of saved.zones || []) {
      try {
        this.addZone({ id: z.id, name: z.name, fleetId: z.fleetId, polygon: z.polygon });
        n++;
      } catch (err) {
        console.warn(`[geofence] skipped legacy zone ${z && z.id}: ${err.message}`);
      }
    }
    fs.renameSync(file, `${file}.imported`);
    return n;
  }
}
