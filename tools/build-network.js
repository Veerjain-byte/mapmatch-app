// Build the road network cache that workers load (same cache the
// single-process server writes on first boot).
//
//   OSM_PBF=data/maharashtra.osm.pbf [OSM_BBOX=minLon,minLat,maxLon,maxLat] \
//   [OSM_CACHE=network-cache.json] [OSM_SIMPLIFY_M=2] node tools/build-network.js

import fs from 'node:fs';
import path from 'node:path';
import { RoadNetwork, DEFAULT_CACHE_PATH } from '../server/network.js';

const pbf = process.env.OSM_PBF;
if (!pbf || !fs.existsSync(pbf)) {
  console.error('Set OSM_PBF to an existing .osm.pbf file (see tools/download-osm.sh).');
  process.exit(1);
}
const cache = path.resolve(process.env.OSM_CACHE || DEFAULT_CACHE_PATH);
const bbox = process.env.OSM_BBOX ? process.env.OSM_BBOX.split(',').map(Number) : null;
const simplifyM = Number(process.env.OSM_SIMPLIFY_M ?? 2);

const t0 = Date.now();
const net = await RoadNetwork.fromOSM(path.resolve(pbf), { bbox, simplifyM, log: (m) => console.log(m) });
fs.mkdirSync(path.dirname(cache), { recursive: true });
const tmp = `${cache}.tmp`;
fs.writeFileSync(tmp, JSON.stringify(net));
fs.renameSync(tmp, cache);
const s = net.stats();
console.log(`wrote ${cache}: ${s.nodes.toLocaleString()} nodes, ${s.edges.toLocaleString()} edges in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
