// OpenStreetMap .osm.pbf reader for the road network.
//
// Two streaming passes over the file:
//   1. nodes      - every node id -> lat/lon, kept in compact typed arrays
//   2. ways       - only drivable highways, with their ordered node refs,
//      relations  - then turn restrictions (type=restriction, via a node)
//
// Nodes are held in chunked typed arrays rather than a Map: a state extract has
// tens of millions of nodes, which is past V8's Map size limit (~16.7M entries)
// and would cost several GB as JS objects. Lookup is a binary search, which
// relies on the PBF being sorted by id (Geofabrik extracts always are).

import fs from 'node:fs';
import { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { OSMTransform } from 'osm-pbf-parser-node';

export const LOADER_VERSION = 2; // 2: turn restrictions

/** OSM highway tag -> road class used by the matcher and simulator. */
export const DRIVABLE = {
  motorway: 'highway',
  trunk: 'highway',
  primary: 'arterial',
  secondary: 'arterial',
  tertiary: 'arterial',
  residential: 'street',
  unclassified: 'street',
  service: 'street',
  // Links are the ramps that join the classes above. Without them the
  // motorways and trunks are islands and fall out of the connected graph.
  motorway_link: 'highway',
  trunk_link: 'highway',
  primary_link: 'arterial',
  secondary_link: 'arterial',
  tertiary_link: 'arterial',
};

/** Stable ordering of highway tags; also the render priority (lowest first). */
export const HIGHWAY_TYPES = [
  'motorway',
  'motorway_link',
  'trunk',
  'trunk_link',
  'primary',
  'primary_link',
  'secondary',
  'secondary_link',
  'tertiary',
  'tertiary_link',
  'unclassified',
  'residential',
  'service',
];

const WAY_TAGS = ['highway', 'name', 'name:en', 'ref', 'oneway', 'junction', 'area', 'access'];
const RELATION_TAGS = ['type', 'restriction', 'restriction:motorcar', 'except'];

/** Turn restriction values this loader understands (OSM "restriction" tag). */
export const RESTRICTION_TYPES = new Set([
  'no_left_turn',
  'no_right_turn',
  'no_u_turn',
  'no_straight_on',
  'only_straight_on',
  'only_right_turn',
  'only_left_turn',
]);
const CHUNK_BITS = 20;
const CHUNK = 1 << CHUNK_BITS; // 1M nodes per chunk
const COORD_SCALE = 1e7; // OSM's native precision (~1 cm)

/** id -> lat/lon store. Index = (chunk << 20) | offset. */
export class NodeStore {
  constructor() {
    this.ids = []; // Float64Array per chunk (OSM ids exceed 2^32)
    this.lats = []; // Int32Array per chunk, degrees * 1e7
    this.lons = [];
    this.first = []; // first id per chunk, for the chunk-level search
    this.fill = 0; // entries used in the last chunk
    this.size = 0;
    this.lastId = -Infinity;
  }

  add(id, lat, lon) {
    if (id <= this.lastId) {
      throw new Error(
        `PBF nodes are not sorted by id (saw ${id} after ${this.lastId}). ` +
          'Sort it first: osmium sort in.osm.pbf -o sorted.osm.pbf'
      );
    }
    this.lastId = id;
    if (!this.ids.length || this.fill === CHUNK) {
      this.ids.push(new Float64Array(CHUNK));
      this.lats.push(new Int32Array(CHUNK));
      this.lons.push(new Int32Array(CHUNK));
      this.first.push(id);
      this.fill = 0;
    }
    const c = this.ids.length - 1;
    this.ids[c][this.fill] = id;
    this.lats[c][this.fill] = Math.round(lat * COORD_SCALE);
    this.lons[c][this.fill] = Math.round(lon * COORD_SCALE);
    this.fill++;
    this.size++;
  }

  /** Store index for an OSM node id, or -1 when the node is not present. */
  find(id) {
    const first = this.first;
    let lo = 0;
    let hi = first.length - 1;
    if (hi < 0 || id < first[0]) return -1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (first[mid] <= id) lo = mid;
      else hi = mid - 1;
    }
    const ids = this.ids[lo];
    let a = 0;
    let b = (lo === first.length - 1 ? this.fill : CHUNK) - 1;
    while (a <= b) {
      const m = (a + b) >> 1;
      const v = ids[m];
      if (v === id) return (lo << CHUNK_BITS) | m;
      if (v < id) a = m + 1;
      else b = m - 1;
    }
    return -1;
  }

  lat(idx) {
    return this.lats[idx >>> CHUNK_BITS][idx & (CHUNK - 1)] / COORD_SCALE;
  }

  lon(idx) {
    return this.lons[idx >>> CHUNK_BITS][idx & (CHUNK - 1)] / COORD_SCALE;
  }

  /** Upper bound (exclusive) on store indices, for sizing per-node side arrays. */
  get indexSpan() {
    return this.ids.length ? ((this.ids.length - 1) << CHUNK_BITS) + this.fill : 0;
  }
}

/** Thrown to stop a pass early once the section it needs has been read. */
class StopPass extends Error {}

async function streamPass(file, osmopts, onItems) {
  const sink = new Writable({
    objectMode: true,
    highWaterMark: 4,
    write(items, _enc, done) {
      try {
        done(onItems(items) === false ? new StopPass() : null);
      } catch (err) {
        done(err);
      }
    },
  });
  try {
    await pipeline(
      fs.createReadStream(file, { highWaterMark: 1 << 20 }),
      new OSMTransform(osmopts),
      sink
    );
  } catch (err) {
    if (!(err instanceof StopPass)) throw err;
  }
}

function parseOneway(tags) {
  const v = tags.oneway;
  if (v === 'yes' || v === 'true' || v === '1') return 1;
  if (v === '-1' || v === 'reverse') return -1;
  if (v === 'no' || v === 'false' || v === '0') return 0;
  if (tags.junction === 'roundabout' || tags.junction === 'circular') return 1;
  if (tags.highway === 'motorway') return 1;
  return 0;
}

/**
 * Parse a .osm.pbf into node coordinates plus drivable ways.
 *
 * @param {string} file path to the .osm.pbf
 * @param {object} [opts]
 * @param {number[]} [opts.bbox] [minLon, minLat, maxLon, maxLat] - keep only
 *   nodes inside; ways leaving the box are split into the pieces that remain.
 * @param {(msg: string) => void} [opts.log]
 * @returns {Promise<{ nodes: NodeStore, restrictions: object, ways: Array<{id:number, refs:number[],
 *   name:string|null, ref:string|null, kind:string, highway:string, oneway:boolean}>,
 *   stats: object }>}
 */
export async function loadOSM(file, opts = {}) {
  const log = opts.log || (() => {});
  const bbox = opts.bbox || null;
  const t0 = Date.now();
  const size = fs.statSync(file).size;

  // ---- pass 1: nodes ------------------------------------------------------
  const nodes = new NodeStore();
  let nodesSeen = 0;
  let nextLog = 5e6;
  await streamPass(file, { withTags: { node: false, way: false, relation: false } }, (items) => {
    for (const it of items) {
      if (it.type !== 'node') {
        // Nodes come first in a sorted PBF, so the first way ends the pass.
        if (it.type === 'way' || it.type === 'relation') return false;
        continue;
      }
      nodesSeen++;
      if (
        bbox &&
        (it.lon < bbox[0] || it.lat < bbox[1] || it.lon > bbox[2] || it.lat > bbox[3])
      )
        continue;
      nodes.add(it.id, it.lat, it.lon);
    }
    if (nodesSeen >= nextLog) {
      log(`[osm] pass 1: ${(nodesSeen / 1e6).toFixed(0)}M nodes read`);
      nextLog += 5e6;
    }
    return true;
  });
  const t1 = Date.now();
  log(`[osm] pass 1: ${nodes.size.toLocaleString()} nodes kept of ${nodesSeen.toLocaleString()} in ${((t1 - t0) / 1000).toFixed(1)} s`);

  // ---- pass 2: drivable ways ---------------------------------------------
  const ways = [];
  const strings = new Map(); // intern repeated names / refs
  const intern = (s) => {
    if (s == null || s === '') return null;
    let v = strings.get(s);
    if (v === undefined) strings.set(s, (v = s));
    return v;
  };
  let waysSeen = 0;
  let drivable = 0;
  let split = 0;

  // Turn restrictions, keyed by via node: restrictions[via][fromWay][toWay] = type.
  // Relations come after all ways in a sorted PBF, so they are read in the
  // same pass. Only via-node restrictions are kept; via-way ones are counted.
  const restrictions = {};
  const rstats = { relations: 0, kept: 0, viaWay: 0, unsupported: 0, malformed: 0, outside: 0, exempt: 0 };
  function addRestriction(rel) {
    const tags = rel.tags;
    if (!tags || tags.type !== 'restriction') return;
    rstats.relations++;
    const type = tags['restriction:motorcar'] || tags.restriction;
    if (!RESTRICTION_TYPES.has(type)) {
      rstats.unsupported++;
      return;
    }
    if (tags.except && /(^|;)\s*motorcar\s*(;|$)/.test(tags.except)) {
      rstats.exempt++;
      return;
    }
    const from = rel.members.filter((m) => m.role === 'from' && m.type === 'way');
    const to = rel.members.filter((m) => m.role === 'to' && m.type === 'way');
    const via = rel.members.filter((m) => m.role === 'via');
    if (via.some((m) => m.type === 'way')) {
      rstats.viaWay++;
      return;
    }
    if (from.length !== 1 || to.length !== 1 || via.length !== 1) {
      rstats.malformed++;
      return;
    }
    const v = via[0].ref;
    if (nodes.find(v) < 0) {
      rstats.outside++;
      return;
    }
    const byFrom = (restrictions[v] ??= {});
    (byFrom[from[0].ref] ??= {})[to[0].ref] = type;
    rstats.kept++;
  }
  await streamPass(file, { withTags: { node: false, way: WAY_TAGS, relation: RELATION_TAGS } }, (items) => {
    for (const it of items) {
      if (it.type === 'relation') {
        addRestriction(it);
        continue;
      }
      if (it.type !== 'way') continue;
      waysSeen++;
      const tags = it.tags;
      if (!tags) continue;
      const kind = DRIVABLE[tags.highway];
      if (!kind) continue;
      if (tags.area === 'yes') continue;
      if (tags.access === 'no' || tags.access === 'private') continue;
      drivable++;

      let oneway = parseOneway(tags);
      let refs = it.refs;
      if (oneway === -1) {
        refs = refs.slice().reverse();
        oneway = 1;
      }
      const base = {
        id: it.id,
        name: intern(tags.name || tags['name:en']),
        ref: intern(tags.ref),
        kind,
        highway: tags.highway,
        oneway: oneway === 1,
      };
      // Keep only refs we have coordinates for; a gap (way leaving the bbox)
      // splits the way so we never draw a chord across the missing part.
      let run = [];
      let pieces = 0;
      for (const r of refs) {
        if (nodes.find(r) >= 0) {
          run.push(r);
        } else {
          if (run.length >= 2) {
            ways.push({ ...base, refs: run });
            pieces++;
          }
          run = [];
        }
      }
      if (run.length >= 2) {
        ways.push({ ...base, refs: run });
        pieces++;
      }
      if (pieces > 1) split++;
    }
    return true;
  });
  const t2 = Date.now();
  log(
    `[osm] restrictions: ${rstats.kept.toLocaleString()} kept of ${rstats.relations.toLocaleString()} ` +
      `(via-way ${rstats.viaWay}, unsupported type ${rstats.unsupported}, malformed ${rstats.malformed}, ` +
      `outside ${rstats.outside}, motorcar-exempt ${rstats.exempt})`
  );
  log(`[osm] pass 2: ${ways.length.toLocaleString()} drivable ways (of ${waysSeen.toLocaleString()} ways) in ${((t2 - t1) / 1000).toFixed(1)} s`);

  return {
    nodes,
    ways,
    restrictions,
    stats: {
      file,
      bytes: size,
      nodesSeen,
      nodesKept: nodes.size,
      waysSeen,
      drivableWays: drivable,
      wayPieces: ways.length,
      splitWays: split,
      restrictions: rstats,
      ms: t2 - t0,
    },
  };
}
