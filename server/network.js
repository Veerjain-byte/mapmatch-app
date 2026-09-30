// Road network: a routable graph built from OpenStreetMap drivable ways, plus a
// uniform grid index used to find snap candidates for a fix.
//
// Every edge is one straight OSM segment (node -> node), so snapping projects
// onto the real road geometry. Build it with RoadNetwork.fromOSM() (slow, parses
// a .osm.pbf) or RoadNetwork.fromJSON() (fast, from a cache written by toJSON()).

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CITIES } from './cities.js';
import { haversine, projectOnSegment, bearing, metresPerDeg } from './geo.js';
import { loadOSM, HIGHWAY_TYPES, LOADER_VERSION } from './osm-loader.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ~550 m cells; a fix probes the 3x3 block around it. 0.05 deg (5.5 km) cells
// made each fix test tens of thousands of segments in a dense city (~10 ms per
// fix); at 0.005 deg the candidate set is identical (same radius test on the
// same segments) and matching is tens of times faster. Caches built with the
// old size are re-indexed on load (see fromJSON).
const CELL_DEG = 0.005;
// Largest box geometryInBox() serves, in square degrees (about 2.5 x 2.5 deg).
const MAX_BOX_DEG2 = 6.25;
const CACHE_FORMAT = 'mapmatch-osm-graph';
const CACHE_VERSION = 2; // 2: turn restrictions, strongly connected graph
const COORD_SCALE = 1e7;
const KINDS = ['highway', 'arterial', 'street'];

export const DEFAULT_CACHE_PATH = path.join(__dirname, '..', 'network-cache.json');

export const ROAD_CLASS = {
  highway: { speedKph: 82, label: 'Motorway / trunk' },
  arterial: { speedKph: 48, label: 'Arterial' },
  street: { speedKph: 27, label: 'Street' },
};

class MinHeap {
  constructor() {
    this.a = [];
  }
  get size() {
    return this.a.length;
  }
  push(key, prio) {
    const a = this.a;
    a.push({ key, prio });
    let i = a.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (a[p].prio <= a[i].prio) break;
      [a[p], a[i]] = [a[i], a[p]];
      i = p;
    }
  }
  pop() {
    const a = this.a;
    const top = a[0];
    const last = a.pop();
    if (a.length) {
      a[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let s = i;
        if (l < a.length && a[l].prio < a[s].prio) s = l;
        if (r < a.length && a[r].prio < a[s].prio) s = r;
        if (s === i) break;
        [a[s], a[i]] = [a[i], a[s]];
        i = s;
      }
    }
    return top;
  }
}

// ---- typed-array <-> base64 (cache encoding) -------------------------------

function enc(typed) {
  return Buffer.from(typed.buffer, typed.byteOffset, typed.byteLength).toString('base64');
}

function dec(str, Type) {
  const buf = Buffer.from(str, 'base64');
  // Copy into a fresh, aligned buffer: Buffer.from may hand back a pooled slice.
  const out = new Type(buf.byteLength / Type.BYTES_PER_ELEMENT);
  new Uint8Array(out.buffer).set(buf);
  return out;
}

// ---- graph construction from parsed OSM ------------------------------------

/**
 * Douglas-Peucker over refs[lo..hi] (store indices), marking survivors in
 * `keep`. Only ever called between two junctions, so topology is untouched.
 */
function simplifyRun(store, idx, keep, lo, hi, tolM) {
  const stack = [lo, hi];
  while (stack.length) {
    const b = stack.pop();
    const a = stack.pop();
    if (b - a < 2) continue;
    const aLat = store.lat(idx[a]);
    const aLon = store.lon(idx[a]);
    const m = metresPerDeg(aLat);
    const bx = (store.lon(idx[b]) - aLon) * m.lon;
    const by = (store.lat(idx[b]) - aLat) * m.lat;
    const len2 = bx * bx + by * by;
    let worst = -1;
    let worstD = tolM;
    for (let i = a + 1; i < b; i++) {
      const px = (store.lon(idx[i]) - aLon) * m.lon;
      const py = (store.lat(idx[i]) - aLat) * m.lat;
      let t = len2 === 0 ? 0 : (px * bx + py * by) / len2;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const d = Math.hypot(px - t * bx, py - t * by);
      if (d > worstD) {
        worstD = d;
        worst = i;
      }
    }
    if (worst > 0) {
      keep[worst] = 1;
      stack.push(a, worst, worst, b);
    }
  }
}

/**
 * Turn loader output into flat graph columns, keeping only the largest
 * connected component (isolated fragments cannot be routed to and only make
 * the simulator and the matcher's transition scoring misbehave).
 */
function buildColumns(parsed, { simplifyM = 0, log = () => {} } = {}) {
  const store = parsed.nodes;
  const span = store.indexSpan;

  // Resolve refs to store indices once and count how often each node is used.
  const use = new Uint8Array(span);
  const wayIdx = []; // push, not new Array(n): large preallocated arrays go dictionary-mode in V8
  parsed.ways.forEach((w, k) => {
    const idx = new Int32Array(w.refs.length);
    for (let i = 0; i < idx.length; i++) {
      idx[i] = store.find(w.refs[i]);
      if (use[idx[i]] < 250) use[idx[i]]++;
    }
    // Endpoints are always graph nodes.
    use[idx[0]] = Math.min(255, use[idx[0]] + 2);
    use[idx[idx.length - 1]] = Math.min(255, use[idx[idx.length - 1]] + 2);
    wayIdx.push(idx);
  });

  const gid = new Int32Array(span).fill(-1);
  const lat = [];
  const lon = [];
  const ea = [];
  const eb = [];
  const ekind = [];
  const ehw = [];
  const eoneway = [];
  const ename = [];
  const eref = [];
  const ewid = []; // OSM way id per edge, to resolve turn restrictions
  const strings = [];
  const stringIdx = new Map();
  const str = (s) => {
    if (s == null) return -1;
    let i = stringIdx.get(s);
    if (i === undefined) {
      i = strings.length;
      strings.push(s);
      stringIdx.set(s, i);
    }
    return i;
  };
  const nodeFor = (si) => {
    if (gid[si] < 0) {
      gid[si] = lat.length;
      lat.push(store.lat(si));
      lon.push(store.lon(si));
    }
    return gid[si];
  };

  let rawSegments = 0;
  parsed.ways.forEach((w, k) => {
    const idx = wayIdx[k];
    rawSegments += idx.length - 1;
    const keep = new Uint8Array(idx.length);
    if (simplifyM > 0) {
      let prev = 0;
      keep[0] = 1;
      for (let i = 1; i < idx.length; i++) {
        if (use[idx[i]] >= 2 || i === idx.length - 1) {
          keep[i] = 1;
          simplifyRun(store, idx, keep, prev, i, simplifyM);
          prev = i;
        }
      }
    } else {
      keep.fill(1);
    }
    const kind = KINDS.indexOf(w.kind);
    const hw = HIGHWAY_TYPES.indexOf(w.highway);
    const name = str(w.name || w.ref || `Unnamed ${w.highway.replace('_', ' ')}`);
    const ref = str(w.ref);
    let prev = nodeFor(idx[0]);
    for (let i = 1; i < idx.length; i++) {
      if (!keep[i]) continue;
      const cur = nodeFor(idx[i]);
      if (cur !== prev) {
        ea.push(prev);
        eb.push(cur);
        ekind.push(kind);
        ehw.push(hw);
        eoneway.push(w.oneway ? 1 : 0);
        ename.push(name);
        eref.push(ref);
        ewid.push(w.id);
      }
      prev = cur;
    }
  });

  const n = lat.length;

  // Turn restrictions -> banned (fromEdge, toEdge) pairs, before any renumbering.
  const bans = resolveRestrictions(parsed.restrictions || {}, store, gid, ea, eb, eoneway, ewid, log);

  // Keep the largest strongly connected component: with one-way streets a
  // merely connected graph still has places you can drive into but not out of,
  // which strand simulated vehicles and make routes silently unreachable.
  const comp = largestSCC(n, ea, eb, eoneway);
  const remap = new Int32Array(n).fill(-1);
  let kept = 0;
  for (let i = 0; i < n; i++) if (comp[i]) remap[i] = kept++;

  const out = {
    lat: new Float64Array(kept),
    lon: new Float64Array(kept),
  };
  for (let i = 0; i < n; i++) {
    if (remap[i] >= 0) {
      out.lat[remap[i]] = lat[i];
      out.lon[remap[i]] = lon[i];
    }
  }
  let m = 0;
  for (let j = 0; j < ea.length; j++) if (remap[ea[j]] >= 0 && remap[eb[j]] >= 0) m++;
  out.a = new Int32Array(m);
  out.b = new Int32Array(m);
  out.kind = new Uint8Array(m);
  out.hw = new Uint8Array(m);
  out.oneway = new Uint8Array(m);
  out.name = new Int32Array(m);
  out.ref = new Int32Array(m);
  const emap = new Int32Array(ea.length).fill(-1);
  let e = 0;
  for (let j = 0; j < ea.length; j++) {
    if (remap[ea[j]] < 0 || remap[eb[j]] < 0) continue;
    emap[j] = e;
    out.a[e] = remap[ea[j]];
    out.b[e] = remap[eb[j]];
    out.kind[e] = ekind[j];
    out.hw[e] = ehw[j];
    out.oneway[e] = eoneway[j];
    out.name[e] = ename[j];
    out.ref[e] = eref[j];
    e++;
  }
  out.strings = strings;

  const rf = [];
  const rt = [];
  for (let k = 0; k < bans.from.length; k++) {
    const f = emap[bans.from[k]];
    const t = emap[bans.to[k]];
    if (f >= 0 && t >= 0) {
      rf.push(f);
      rt.push(t);
    }
  }
  out.rFrom = Int32Array.from(rf);
  out.rTo = Int32Array.from(rt);

  let oneways = 0;
  for (let k = 0; k < m; k++) oneways += out.oneway[k];
  log(
    `[network] ${rawSegments.toLocaleString()} OSM segments -> ${ea.length.toLocaleString()} after ` +
      `${simplifyM} m simplification -> ${m.toLocaleString()} edges in the largest strongly connected ` +
      `component (dropped ${(n - kept).toLocaleString()} nodes); ${oneways.toLocaleString()} one-way edges, ` +
      `${rf.length.toLocaleString()} banned turns`
  );
  return out;
}

/**
 * Nodes of the largest strongly connected component of the directed road
 * graph (a->b always, b->a unless one-way), as a 0/1 mask. Iterative Kosaraju
 * on CSR arrays so it copes with millions of nodes.
 */
function largestSCC(n, ea, eb, oneway) {
  const csr = (reverse) => {
    const start = new Int32Array(n + 1);
    for (let j = 0; j < ea.length; j++) {
      start[(reverse ? eb[j] : ea[j]) + 1]++;
      if (!oneway[j]) start[(reverse ? ea[j] : eb[j]) + 1]++;
    }
    for (let i = 0; i < n; i++) start[i + 1] += start[i];
    const adj = new Int32Array(start[n]);
    const fill = start.slice(0, n);
    for (let j = 0; j < ea.length; j++) {
      const [u, v] = reverse ? [eb[j], ea[j]] : [ea[j], eb[j]];
      adj[fill[u]++] = v;
      if (!oneway[j]) adj[fill[v]++] = u;
    }
    return { start, adj };
  };

  // Pass 1: finishing order on the forward graph.
  const g = csr(false);
  const order = new Int32Array(n);
  const it = new Int32Array(n);
  const stack = new Int32Array(n);
  const seen = new Uint8Array(n);
  let k = 0;
  for (let s0 = 0; s0 < n; s0++) {
    if (seen[s0]) continue;
    let sp = 0;
    stack[sp++] = s0;
    seen[s0] = 1;
    it[s0] = g.start[s0];
    while (sp) {
      const v = stack[sp - 1];
      if (it[v] < g.start[v + 1]) {
        const w = g.adj[it[v]++];
        if (!seen[w]) {
          seen[w] = 1;
          it[w] = g.start[w];
          stack[sp++] = w;
        }
      } else {
        sp--;
        order[k++] = v;
      }
    }
  }

  // Pass 2: components on the reverse graph in reverse finishing order.
  const r = csr(true);
  const comp = new Int32Array(n).fill(-1);
  let bestComp = -1;
  let bestSize = 0;
  let c = 0;
  for (let i = n - 1; i >= 0; i--) {
    const s0 = order[i];
    if (comp[s0] >= 0) continue;
    let size = 0;
    let sp = 0;
    stack[sp++] = s0;
    comp[s0] = c;
    while (sp) {
      const v = stack[--sp];
      size++;
      for (let p = r.start[v]; p < r.start[v + 1]; p++) {
        const w = r.adj[p];
        if (comp[w] < 0) {
          comp[w] = c;
          stack[sp++] = w;
        }
      }
    }
    if (size > bestSize) {
      bestSize = size;
      bestComp = c;
    }
    c++;
  }
  const mask = new Uint8Array(n);
  for (let i = 0; i < n; i++) mask[i] = comp[i] === bestComp ? 1 : 0;
  return mask;
}

/**
 * Turn OSM restrictions (via node -> from way -> to way -> type) into banned
 * edge-to-edge turns at the via node.
 *   no_*   ban every (arriving edge of `from`) -> (leaving edge of `to`)
 *   only_* ban every (arriving edge of `from`) -> (any leaving edge NOT on `to`)
 * A restriction whose ways do not meet at the via node (simplified away, or
 * clipped by the bbox) is counted as unresolved and ignored.
 */
function resolveRestrictions(restrictions, store, gid, ea, eb, oneway, ewid, log) {
  const viaByNode = new Map(); // graph node -> OSM via node id (as key into restrictions)
  for (const v of Object.keys(restrictions)) {
    const si = store.find(Number(v));
    if (si < 0 || gid[si] < 0) continue;
    viaByNode.set(gid[si], v);
  }
  const from = [];
  const to = [];
  if (!viaByNode.size) return { from, to };

  const at = new Map(); // graph node -> incident edge indices
  const addAt = (nd, j) => {
    let list = at.get(nd);
    if (!list) at.set(nd, (list = []));
    list.push(j);
  };
  for (let j = 0; j < ea.length; j++) {
    if (viaByNode.has(ea[j])) addAt(ea[j], j);
    if (viaByNode.has(eb[j])) addAt(eb[j], j);
  }
  const arrives = (j, nd) => eb[j] === nd || (ea[j] === nd && !oneway[j]);
  const leaves = (j, nd) => ea[j] === nd || (eb[j] === nd && !oneway[j]);
  const seen = new Set();
  const ban = (f, t) => {
    if (f === t) return; // re-entering the same edge is never expanded anyway
    const k = `${f},${t}`;
    if (seen.has(k)) return;
    seen.add(k);
    from.push(f);
    to.push(t);
  };

  let resolved = 0;
  let unresolved = 0;
  for (const [nd, v] of viaByNode) {
    const edges = at.get(nd) || [];
    for (const [fromWay, targets] of Object.entries(restrictions[v])) {
      const fw = Number(fromWay);
      const inEdges = edges.filter((j) => ewid[j] === fw && arrives(j, nd));
      for (const [toWay, type] of Object.entries(targets)) {
        const tw = Number(toWay);
        const outEdges = edges.filter((j) => ewid[j] === tw && leaves(j, nd));
        if (!inEdges.length || !outEdges.length) {
          unresolved++;
          continue;
        }
        resolved++;
        if (type.startsWith('no_')) {
          // no_u_turn back onto the same way only forbids reversing along it,
          // which the router never does; banning its other half would block
          // going straight through.
          if (fw === tw) continue;
          for (const f of inEdges) for (const t of outEdges) ban(f, t);
        } else {
          const allowed = new Set(outEdges);
          for (const f of inEdges) {
            for (const t of edges) if (leaves(t, nd) && !allowed.has(t)) ban(f, t);
          }
        }
      }
    }
  }
  log(`[network] turn restrictions: ${resolved} resolved to ${from.length} banned turns, ${unresolved} unresolved`);
  return { from, to };
}

// ---- the network -----------------------------------------------------------

/** Binary min-heap of integer states keyed by float priority, in typed arrays. */
class StateHeap {
  constructor(capacity = 1024) {
    this.keys = new Int32Array(capacity);
    this.prio = new Float64Array(capacity);
    this.size = 0;
  }
  push(key, p) {
    if (this.size === this.keys.length) {
      const k = new Int32Array(this.size * 2);
      k.set(this.keys);
      this.keys = k;
      const q = new Float64Array(this.size * 2);
      q.set(this.prio);
      this.prio = q;
    }
    let i = this.size++;
    const keys = this.keys;
    const prio = this.prio;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (prio[parent] <= p) break;
      keys[i] = keys[parent];
      prio[i] = prio[parent];
      i = parent;
    }
    keys[i] = key;
    prio[i] = p;
  }
  pop() {
    const keys = this.keys;
    const prio = this.prio;
    const top = keys[0];
    const n = --this.size;
    if (n > 0) {
      const k = keys[n];
      const p = prio[n];
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        if (l >= n) break;
        const r = l + 1;
        const c = r < n && prio[r] < prio[l] ? r : l;
        if (prio[c] >= p) break;
        keys[i] = keys[c];
        prio[i] = prio[c];
        i = c;
      }
      keys[i] = k;
      prio[i] = p;
    }
    return top;
  }
}

export class RoadNetwork {
  /**
   * @param {object} [columns] flat graph columns (internal). With no argument
   *   the network is loaded from the cache at $OSM_CACHE or network-cache.json,
   *   so `new RoadNetwork()` keeps working for tools/validate.js.
   * @param {object} [meta] provenance stored alongside the cache
   * @param {object} [cells] prebuilt spatial index (from the cache)
   */
  constructor(columns, meta = {}, cells = null) {
    this.nodes = []; // { lat, lon, edges: number[] }
    this.edges = []; // { id, a, b, len, kind, highway, name, ref, oneway, bearingAB }
    this.cells = new Map(); // "cx:cy" -> edge ids
    this.cities = [];
    this.cityNode = new Map(); // city name -> node id
    // Banned turns: restrictions[fromEdge][toEdge] = true (edge ids).
    this.restrictions = Object.create(null);
    this.meta = meta;

    if (columns === undefined) {
      const loaded = RoadNetwork.loadCacheSync(process.env.OSM_CACHE || DEFAULT_CACHE_PATH);
      Object.assign(this, loaded);
      return;
    }
    this.hydrate(columns, cells);
    this.placeCities();
  }

  /** Parse a .osm.pbf and build the graph. Takes minutes for a whole state. */
  static async fromOSM(file, { bbox = null, simplifyM = 2, log = () => {} } = {}) {
    const parsed = await loadOSM(file, { bbox, log });
    const t0 = Date.now();
    const columns = buildColumns(parsed, { simplifyM, log });
    const stat = fs.statSync(file);
    const meta = {
      source: path.basename(file),
      bytes: stat.size,
      mtimeMs: Math.round(stat.mtimeMs),
      bbox,
      simplifyM,
      loaderVersion: LOADER_VERSION,
      builtAt: new Date().toISOString(),
    };
    parsed.ways.length = 0; // let the parse result go before hydrating
    const net = new RoadNetwork(columns, meta);
    log(`[network] graph built in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
    return net;
  }

  static loadCacheSync(file) {
    if (!fs.existsSync(file)) {
      throw new Error(
        `No road network cache at ${file}. Boot the server once with OSM_PBF=<file.osm.pbf> to build it.`
      );
    }
    return RoadNetwork.fromJSON(JSON.parse(fs.readFileSync(file, 'utf8')));
  }

  // ---- construction -------------------------------------------------------

  hydrate(c, cells) {
    const n = c.lat.length;
    const m = c.a.length;
    // Size each node's edge list up front; growing millions of small arrays
    // by push() is most of the load time on a state-sized graph.
    const degree = new Int32Array(n);
    for (let id = 0; id < m; id++) {
      degree[c.a[id]]++;
      degree[c.b[id]]++;
    }
    // Built with push(): new Array(n) past ~100k elements makes V8 fall back to
    // slow dictionary-mode storage, which would also slow every lookup later.
    const nodes = [];
    for (let i = 0; i < n; i++) {
      nodes.push({ lat: c.lat[i], lon: c.lon[i], edges: new Array(degree[i]) });
    }
    this.nodes = nodes;
    const fill = degree.fill(0); // reused as the per-node write cursor

    const edges = [];
    for (let id = 0; id < m; id++) {
      const n1 = nodes[c.a[id]];
      const n2 = nodes[c.b[id]];
      edges.push({
        id,
        a: c.a[id],
        b: c.b[id],
        len: haversine(n1.lat, n1.lon, n2.lat, n2.lon),
        kind: KINDS[c.kind[id]],
        highway: HIGHWAY_TYPES[c.hw[id]],
        name: c.strings[c.name[id]],
        ref: c.ref[id] >= 0 ? c.strings[c.ref[id]] : null,
        // One-way edges may only be driven a -> b (reverse ways are flipped at load).
        oneway: c.oneway[id] === 1,
        bearingAB: bearing(n1.lat, n1.lon, n2.lat, n2.lon),
      });
      n1.edges[fill[c.a[id]]++] = id;
      n2.edges[fill[c.b[id]]++] = id;
    }
    this.edges = edges;

    const rFrom = c.rFrom || [];
    const rTo = c.rTo || [];
    for (let k = 0; k < rFrom.length; k++) {
      (this.restrictions[rFrom[k]] ??= Object.create(null))[rTo[k]] = true;
    }
    this.restrictionCount = rFrom.length;

    if (cells && cells.cellDeg === CELL_DEG) {
      for (let k = 0; k < cells.keys.length; k++) {
        this.cells.set(cells.keys[k], cells.ids.subarray(cells.offsets[k], cells.offsets[k + 1]));
      }
    } else {
      for (let id = 0; id < m; id++) this.indexEdge(id);
    }
  }

  /**
   * Pin the metros from cities.js that this extract actually covers to their
   * nearest graph node; the simulator spawns and routes between these.
   */
  placeCities() {
    for (const city of CITIES) {
      const c = this.candidates(city.lat, city.lon, 5000, 1)[0];
      if (!c) continue;
      const e = this.edges[c.edge];
      this.cities.push(city);
      this.cityNode.set(city.name, c.t < 0.5 ? e.a : e.b);
    }
    if (this.cities.length || !this.nodes.length) return;
    // Extract covers none of the listed metros: use the node nearest the middle.
    let sLat = 0;
    let sLon = 0;
    const step = Math.max(1, Math.floor(this.nodes.length / 5000));
    let k = 0;
    for (let i = 0; i < this.nodes.length; i += step, k++) {
      sLat += this.nodes[i].lat;
      sLon += this.nodes[i].lon;
    }
    const lat = sLat / k;
    const lon = sLon / k;
    let best = 0;
    let bestD = Infinity;
    for (let i = 0; i < this.nodes.length; i++) {
      const d = haversine(lat, lon, this.nodes[i].lat, this.nodes[i].lon);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
    const node = this.nodes[best];
    const city = { name: 'Network centre', lat: node.lat, lon: node.lon, tier: 2, radiusKm: 5 };
    this.cities.push(city);
    this.cityNode.set(city.name, best);
  }

  // ---- cache --------------------------------------------------------------

  /** Compact cache: typed arrays as base64 so JSON.parse stays fast. */
  toJSON() {
    const n = this.nodes.length;
    const m = this.edges.length;
    const lat = new Int32Array(n);
    const lon = new Int32Array(n);
    for (let i = 0; i < n; i++) {
      lat[i] = Math.round(this.nodes[i].lat * COORD_SCALE);
      lon[i] = Math.round(this.nodes[i].lon * COORD_SCALE);
    }
    const strings = [];
    const sIdx = new Map();
    const str = (s) => {
      if (s == null) return -1;
      let i = sIdx.get(s);
      if (i === undefined) {
        i = strings.length;
        strings.push(s);
        sIdx.set(s, i);
      }
      return i;
    };
    const a = new Int32Array(m);
    const b = new Int32Array(m);
    const kind = new Uint8Array(m);
    const hw = new Uint8Array(m);
    const oneway = new Uint8Array(m);
    const name = new Int32Array(m);
    const ref = new Int32Array(m);
    const rf = [];
    const rt = [];
    for (const f of Object.keys(this.restrictions)) {
      for (const t of Object.keys(this.restrictions[f])) {
        rf.push(Number(f));
        rt.push(Number(t));
      }
    }
    for (let i = 0; i < m; i++) {
      const e = this.edges[i];
      a[i] = e.a;
      b[i] = e.b;
      kind[i] = KINDS.indexOf(e.kind);
      hw[i] = HIGHWAY_TYPES.indexOf(e.highway);
      oneway[i] = e.oneway ? 1 : 0;
      name[i] = str(e.name);
      ref[i] = str(e.ref);
    }
    const keys = [...this.cells.keys()];
    const offsets = new Int32Array(keys.length + 1);
    let total = 0;
    keys.forEach((k, i) => {
      offsets[i] = total;
      total += this.cells.get(k).length;
    });
    offsets[keys.length] = total;
    const ids = new Int32Array(total);
    keys.forEach((k, i) => ids.set(this.cells.get(k), offsets[i]));

    return {
      format: CACHE_FORMAT,
      version: CACHE_VERSION,
      meta: this.meta,
      strings,
      nodes: { count: n, lat: enc(lat), lon: enc(lon) },
      edges: {
        count: m,
        a: enc(a),
        b: enc(b),
        kind: enc(kind),
        hw: enc(hw),
        oneway: enc(oneway),
        name: enc(name),
        ref: enc(ref),
        rFrom: enc(Int32Array.from(rf)),
        rTo: enc(Int32Array.from(rt)),
      },
      cells: { cellDeg: CELL_DEG, keys, offsets: enc(offsets), ids: enc(ids) },
    };
  }

  static fromJSON(obj) {
    if (!obj || obj.format !== CACHE_FORMAT || obj.version !== CACHE_VERSION) {
      throw new Error('network cache has an unknown format or version; delete it and rebuild');
    }
    const latI = dec(obj.nodes.lat, Int32Array);
    const lonI = dec(obj.nodes.lon, Int32Array);
    const lat = new Float64Array(latI.length);
    const lon = new Float64Array(lonI.length);
    for (let i = 0; i < lat.length; i++) {
      lat[i] = latI[i] / COORD_SCALE;
      lon[i] = lonI[i] / COORD_SCALE;
    }
    const e = obj.edges;
    const columns = {
      lat,
      lon,
      a: dec(e.a, Int32Array),
      b: dec(e.b, Int32Array),
      kind: dec(e.kind, Uint8Array),
      hw: dec(e.hw, Uint8Array),
      oneway: dec(e.oneway, Uint8Array),
      name: dec(e.name, Int32Array),
      ref: dec(e.ref, Int32Array),
      rFrom: e.rFrom ? dec(e.rFrom, Int32Array) : new Int32Array(0),
      rTo: e.rTo ? dec(e.rTo, Int32Array) : new Int32Array(0),
      strings: obj.strings,
    };
    const cells = obj.cells
      ? {
          cellDeg: obj.cells.cellDeg,
          keys: obj.cells.keys,
          offsets: dec(obj.cells.offsets, Int32Array),
          ids: dec(obj.cells.ids, Int32Array),
        }
      : null;
    return new RoadNetwork(columns, obj.meta || {}, cells);
  }

  // ---- spatial index ------------------------------------------------------

  indexEdge(id) {
    const e = this.edges[id];
    const a = this.nodes[e.a];
    const b = this.nodes[e.b];
    const steps = Math.max(
      1,
      Math.ceil(Math.max(Math.abs(a.lat - b.lat), Math.abs(a.lon - b.lon)) / CELL_DEG)
    );
    let last = '';
    for (let s = 0; s <= steps; s++) {
      const t = s / steps;
      const cx = Math.floor((a.lon + (b.lon - a.lon) * t) / CELL_DEG);
      const cy = Math.floor((a.lat + (b.lat - a.lat) * t) / CELL_DEG);
      const k = `${cx}:${cy}`;
      if (k === last) continue;
      last = k;
      let bucket = this.cells.get(k);
      if (!bucket) this.cells.set(k, (bucket = []));
      // A straight segment never re-enters a cell, so checking the tail is
      // enough (a full includes() scan is quadratic in dense city cells).
      if (bucket[bucket.length - 1] !== id) bucket.push(id);
    }
  }

  /**
   * Snap candidates for a fix: every edge whose perpendicular distance is
   * within `radius` metres, best-first, capped at `limit`.
   */
  candidates(lat, lon, radius = 90, limit = 8) {
    const cx = Math.floor(lon / CELL_DEG);
    const cy = Math.floor(lat / CELL_DEG);
    const span = Math.ceil(radius / 111000 / CELL_DEG);
    const seen = new Set();
    const out = [];
    for (let i = cx - span; i <= cx + span; i++) {
      for (let j = cy - span; j <= cy + span; j++) {
        const bucket = this.cells.get(`${i}:${j}`);
        if (!bucket) continue;
        for (const id of bucket) {
          if (seen.has(id)) continue;
          seen.add(id);
          const e = this.edges[id];
          const a = this.nodes[e.a];
          const b = this.nodes[e.b];
          const p = projectOnSegment(lat, lon, a.lat, a.lon, b.lat, b.lon);
          if (p.dist > radius) continue;
          out.push({
            edge: id,
            lat: p.lat,
            lon: p.lon,
            t: p.t,
            dist: p.dist,
            offset: p.t * e.len, // metres from node a
            // Direction a vehicle can travel here: 1 = only a->b (one-way),
            // 0 = either way (two-way; the actual direction comes from routing).
            dir: e.oneway ? 1 : 0,
          });
        }
      }
    }
    out.sort((x, y) => x.dist - y.dist);
    return out.slice(0, limit);
  }

  // ---- routing ------------------------------------------------------------
  //
  // Search is edge-based: a state is "just drove edge e in direction d and am
  // at its end node", keyed e*2+d (d 0 = a->b, 1 = b->a). Turn restrictions are
  // about the edge you arrive on, which a node-based search cannot represent
  // (it keeps one label per node, so a banned approach can hide a legal one).
  // One-way edges only produce d = 0 states. U-turns back onto the edge just
  // driven are never expanded.

  /**
   * Shortest network distance from one snap candidate to a set of others,
   * abandoned past `maxDist`. Respects one-way edges and banned turns.
   *
   * @param {object} [restrictions] restrictions[fromEdge][toEdge] = true bans
   *   that turn; defaults to the network's own, pass null to ignore them.
   * @returns {number[]} distance per target, Infinity when unreachable in
   *   budget. The array also carries, per target, `depart[i]` (direction the
   *   vehicle left the source edge: 1 forward a->b, -1 backward, 0 unknown) and
   *   `arrive[i]` (direction of travel on the target edge), plus
   *   `restrictionHits` (expansions a banned turn skipped).
   */
  routeDistances(from, targets, maxDist, restrictions = this.restrictions) {
    const n = targets.length;
    const results = new Array(n).fill(Infinity);
    results.depart = new Array(n).fill(0);
    results.arrive = new Array(n).fill(0);
    results.restrictionHits = 0;
    const src = this.edges[from.edge];
    const pending = new Set();
    targets.forEach((to, idx) => {
      if (to.edge === from.edge) {
        const d = to.offset - from.offset;
        // Along the edge in the permitted direction: direct.
        if (d >= 0 || !src.oneway) {
          results[idx] = Math.abs(d);
          const dir = d > 0 ? 1 : d < 0 ? -1 : 0;
          results.depart[idx] = dir;
          results.arrive[idx] = dir;
          return;
        }
        // Backwards on a one-way: has to go round the block.
      }
      pending.add(idx);
    });
    if (!pending.size) return results;

    // Targets by edge, so an expansion onto that edge can reach them.
    const byEdge = new Map();
    for (const idx of pending) {
      const e = targets[idx].edge;
      if (!byEdge.has(e)) byEdge.set(e, []);
      byEdge.get(e).push(idx);
    }

    const dist = new Map(); // state -> cost
    const depart = new Map(); // state -> direction the source edge was left in
    const settled = new Set();
    const heap = new MinHeap();
    // Heap keys >= 0 are edge states; -1 - idx is "reached target idx".
    const bestTarget = new Array(n).fill(Infinity);
    const push = (state, cost, dep) => {
      if (cost > maxDist) return;
      if (!(dist.get(state) <= cost)) {
        dist.set(state, cost);
        depart.set(state, dep);
        heap.push(state, cost);
      }
    };
    const offerTarget = (idx, cost, dep, arr) => {
      if (cost > maxDist || cost >= bestTarget[idx]) return;
      bestTarget[idx] = cost;
      results.depart[idx] = dep;
      results.arrive[idx] = arr;
      heap.push(-1 - idx, cost);
    };

    // Leave the source edge: forward through b, or (two-way) backward through a.
    push(from.edge * 2, src.len - from.offset, 1);
    if (!src.oneway) push(from.edge * 2 + 1, from.offset, -1);

    let remaining = pending.size;
    while (heap.size && remaining > 0) {
      const { key, prio: cost } = heap.pop();
      if (cost > maxDist) break;
      if (key < 0) {
        const idx = -1 - key;
        if (pending.has(idx) && cost <= bestTarget[idx]) {
          results[idx] = cost;
          pending.delete(idx);
          remaining--;
        }
        continue;
      }
      if (settled.has(key)) continue;
      settled.add(key);
      const e = key >> 1;
      const edge = this.edges[e];
      const node = key & 1 ? edge.a : edge.b;
      const dep = depart.get(key);
      const banned = restrictions ? restrictions[e] : undefined;
      for (const fid of this.nodes[node].edges) {
        if (fid === e) continue; // no U-turn onto the edge just driven
        const f = this.edges[fid];
        const forward = f.a === node;
        if (!forward && f.oneway) continue; // against a one-way
        if (banned && banned[fid]) {
          results.restrictionHits++;
          continue;
        }
        // Targets part-way along f.
        const onF = byEdge.get(fid);
        if (onF) {
          for (const idx of onF) {
            if (!pending.has(idx)) continue;
            const t = targets[idx];
            offerTarget(idx, cost + (forward ? t.offset : f.len - t.offset), dep, forward ? 1 : -1);
          }
        }
        push(fid * 2 + (forward ? 0 : 1), cost + f.len, dep);
      }
    }
    for (const idx of pending) {
      results.depart[idx] = 0;
      results.arrive[idx] = 0;
    }
    return results;
  }

  /**
   * Node-to-node shortest path, returned as a node id list (used by the
   * simulator). Same edge-based state space, so simulated vehicles obey one-way
   * streets and banned turns. A* with a straight-line (haversine) heuristic,
   * which never overestimates road distance, so the path is still optimal; on
   * a state-sized graph a cross-state route explores a narrow corridor instead
   * of a disc of millions of states. State bookkeeping lives in reusable typed
   * arrays stamped per search, so no Map grows to millions of entries.
   */
  shortestPath(startNode, goalNode, maxDist = 900000, restrictions = this.restrictions) {
    if (startNode === goalNode) return [startNode];
    const S = this.searchBuffers();
    const gen = S.nextGen();
    const nodes = this.nodes;
    const goal = nodes[goalNode];
    const h = (node) => haversine(nodes[node].lat, nodes[node].lon, goal.lat, goal.lon);
    const heap = new StateHeap();
    const relax = (state, cost, from, node) => {
      if (cost > maxDist) return;
      if (S.seen[state] === gen && S.dist[state] <= cost) return;
      S.seen[state] = gen;
      S.dist[state] = cost;
      S.prev[state] = from;
      heap.push(state, cost + h(node));
    };
    for (const fid of nodes[startNode].edges) {
      const f = this.edges[fid];
      const forward = f.a === startNode;
      if (!forward && f.oneway) continue;
      relax(fid * 2 + (forward ? 0 : 1), f.len, -1, forward ? f.b : f.a);
    }
    let found = -1;
    while (heap.size) {
      const state = heap.pop();
      if (S.done[state] === gen) continue;
      S.done[state] = gen;
      const cost = S.dist[state];
      const e = state >> 1;
      const edge = this.edges[e];
      const node = state & 1 ? edge.a : edge.b;
      if (node === goalNode) {
        found = state;
        break;
      }
      const banned = restrictions ? restrictions[e] : undefined;
      for (const fid of nodes[node].edges) {
        if (fid === e) continue;
        const f = this.edges[fid];
        const forward = f.a === node;
        if (!forward && f.oneway) continue;
        if (banned && banned[fid]) continue;
        relax(fid * 2 + (forward ? 0 : 1), cost + f.len, state, forward ? f.b : f.a);
      }
    }
    if (found < 0) return null;
    const path = [];
    for (let st = found; st !== -1; st = S.prev[st]) {
      const edge = this.edges[st >> 1];
      path.push(st & 1 ? edge.a : edge.b);
    }
    path.push(startNode);
    return path.reverse();
  }

  /** Per-state scratch arrays for shortestPath, allocated once (2 states per edge). */
  searchBuffers() {
    const n = this.edges.length * 2;
    if (!this._search || this._search.size !== n) {
      const S = {
        size: n,
        gen: 0,
        seen: new Uint32Array(n),
        done: new Uint32Array(n),
        dist: new Float64Array(n),
        prev: new Int32Array(n),
        nextGen() {
          if (++this.gen === 0xffffffff) {
            this.seen.fill(0);
            this.done.fill(0);
            this.gen = 1;
          }
          return this.gen;
        },
      };
      this._search = S;
    }
    return this._search;
  }

  /** Edge joining two nodes, preferring one that may be driven nodeA -> nodeB. */
  edgeBetween(nodeA, nodeB) {
    let fallback = null;
    for (const eid of this.nodes[nodeA].edges) {
      const e = this.edges[eid];
      if (e.a === nodeA && e.b === nodeB) return e;
      if (e.b === nodeA && e.a === nodeB) {
        if (!e.oneway) return e;
        fallback = fallback || e;
      }
    }
    return fallback;
  }

  nearestNode(lat, lon) {
    const cands = this.candidates(lat, lon, 4000, 4);
    if (!cands.length) return 0;
    const e = this.edges[cands[0].edge];
    return cands[0].t < 0.5 ? e.a : e.b;
  }

  /**
   * Compact wire format for the client renderer. A whole-state OSM graph has
   * millions of segments, far more than the canvas renderer can stroke per
   * frame, so classes are added in importance order (motorway first, service
   * last) until `limit` segments are reached; a class that does not fit whole
   * is left out rather than drawn with holes.
   */
  toGeometry(limit = Number(process.env.GEOMETRY_LIMIT || 400000)) {
    const perHw = new Array(HIGHWAY_TYPES.length).fill(0);
    for (const e of this.edges) perHw[HIGHWAY_TYPES.indexOf(e.highway)]++;
    const include = new Array(HIGHWAY_TYPES.length).fill(false);
    const omitted = {};
    let budget = limit;
    HIGHWAY_TYPES.forEach((hw, i) => {
      if (perHw[i] <= budget) {
        include[i] = true;
        budget -= perHw[i];
      } else {
        omitted[hw] = perHw[i];
        budget = 0; // keep the priority order strict
      }
    });
    const chosen = this.edges.filter((e) => include[HIGHWAY_TYPES.indexOf(e.highway)]);
    const coords = [];
    const cls = [];
    const r5 = (v) => Math.round(v * 1e5) / 1e5;
    chosen.forEach((e, i) => {
      const a = this.nodes[e.a];
      const b = this.nodes[e.b];
      coords.push(r5(a.lon), r5(a.lat), r5(b.lon), r5(b.lat));
      cls.push(KINDS.indexOf(e.kind));
    });
    return { kinds: KINDS, count: chosen.length, coords, cls, omitted };
  }

  /** Lat/lon extent of the graph, used to frame the map on load. */
  bounds() {
    if (!this._bounds) {
      const b = { minLat: 90, minLon: 180, maxLat: -90, maxLon: -180 };
      for (const n of this.nodes) {
        if (n.lat < b.minLat) b.minLat = n.lat;
        if (n.lat > b.maxLat) b.maxLat = n.lat;
        if (n.lon < b.minLon) b.minLon = n.lon;
        if (n.lon > b.maxLon) b.maxLon = n.lon;
      }
      this._bounds = b;
    }
    return this._bounds;
  }

  /**
   * Every segment inside a lat/lon box whose OSM highway type ranks at or
   * above `maxRank` (index into HIGHWAY_TYPES), in the same wire format as
   * toGeometry(). Served per viewport so the map can show every street at
   * city zoom without shipping the whole state up front.
   */
  geometryInBox(box, maxRank = HIGHWAY_TYPES.length - 1, limit = 150000) {
    const cx0 = Math.floor(box.minLon / CELL_DEG);
    const cx1 = Math.floor(box.maxLon / CELL_DEG);
    const cy0 = Math.floor(box.minLat / CELL_DEG);
    const cy1 = Math.floor(box.maxLat / CELL_DEG);
    if ((box.maxLon - box.minLon) * (box.maxLat - box.minLat) > MAX_BOX_DEG2) {
      return { kinds: KINDS, count: 0, coords: [], cls: [], truncated: true };
    }
    const rank = (e) => HIGHWAY_TYPES.indexOf(e.highway);
    const seen = new Set();
    const picked = [];
    for (let i = cx0; i <= cx1; i++) {
      for (let j = cy0; j <= cy1; j++) {
        const bucket = this.cells.get(`${i}:${j}`);
        if (!bucket) continue;
        for (const id of bucket) {
          if (seen.has(id)) continue;
          seen.add(id);
          const e = this.edges[id];
          if (rank(e) > maxRank) continue;
          const a = this.nodes[e.a];
          const b = this.nodes[e.b];
          if (
            (a.lat < box.minLat && b.lat < box.minLat) ||
            (a.lat > box.maxLat && b.lat > box.maxLat) ||
            (a.lon < box.minLon && b.lon < box.minLon) ||
            (a.lon > box.maxLon && b.lon > box.maxLon)
          )
            continue;
          picked.push(e);
        }
      }
    }
    let truncated = false;
    if (picked.length > limit) {
      // Keep the most important roads when the box is too dense.
      picked.sort((x, y) => rank(x) - rank(y));
      picked.length = limit;
      truncated = true;
    }
    const coords = [];
    const cls = [];
    const r5 = (v) => Math.round(v * 1e5) / 1e5;
    for (const e of picked) {
      const a = this.nodes[e.a];
      const b = this.nodes[e.b];
      coords.push(r5(a.lon), r5(a.lat), r5(b.lon), r5(b.lat));
      cls.push(KINDS.indexOf(e.kind));
    }
    return { kinds: KINDS, count: picked.length, coords, cls, truncated };
  }

  stats() {
    const byKind = {};
    let lengthKm = 0;
    for (const e of this.edges) {
      byKind[e.kind] = (byKind[e.kind] || 0) + 1;
      lengthKm += e.len / 1000;
    }
    return {
      nodes: this.nodes.length,
      edges: this.edges.length,
      byKind,
      lengthKm: Math.round(lengthKm),
      cities: this.cities.length,
      oneway: this.edges.reduce((n, e) => n + (e.oneway ? 1 : 0), 0),
      restrictions: this.restrictionCount || 0,
      source: this.meta.source || null,
      bbox: this.meta.bbox || null,
    };
  }
}
