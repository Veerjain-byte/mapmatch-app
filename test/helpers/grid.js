// A small synthetic road grid near Pune for tests: no OSM download needed.
//
//   rows x cols intersections `spacingM` apart; every neighbouring pair is
//   joined by a two-way street. Row roads are named "Row <i> Rd", column
//   roads "Col <j> Rd"; row 0 and column 0 are arterials.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RoadNetwork } from '../../server/network.js';
import { metresPerDeg } from '../../server/geo.js';

export const ORIGIN = { lat: 18.52, lon: 73.85 };

export function buildGrid({ rows = 12, cols = 12, spacingM = 150, origin = ORIGIN } = {}) {
  const m = metresPerDeg(origin.lat);
  const lat = [];
  const lon = [];
  const id = (r, c) => r * cols + c;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      lat.push(origin.lat + (r * spacingM) / m.lat);
      lon.push(origin.lon + (c * spacingM) / m.lon);
    }
  }
  const strings = [];
  const name = (s) => {
    let i = strings.indexOf(s);
    if (i < 0) i = strings.push(s) - 1;
    return i;
  };
  const a = [];
  const b = [];
  const kind = [];
  const names = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      if (c + 1 < cols) {
        a.push(id(r, c));
        b.push(id(r, c + 1));
        kind.push(r === 0 ? 1 : 2);
        names.push(name(`Row ${r} Rd`));
      }
      if (r + 1 < rows) {
        a.push(id(r, c));
        b.push(id(r + 1, c));
        kind.push(c === 0 ? 1 : 2);
        names.push(name(`Col ${c} Rd`));
      }
    }
  }
  const k = a.length;
  const net = new RoadNetwork(
    {
      lat: Float64Array.from(lat),
      lon: Float64Array.from(lon),
      a: Int32Array.from(a),
      b: Int32Array.from(b),
      kind: Uint8Array.from(kind),
      hw: Uint8Array.from(kind.map((x) => (x === 1 ? 8 : 11))),
      oneway: new Uint8Array(k),
      name: Int32Array.from(names),
      ref: new Int32Array(k).fill(-1),
      strings,
    },
    { source: 'test-grid', builtAt: new Date().toISOString() }
  );
  return { net, point: (r, c) => ({ lat: origin.lat + (r * spacingM) / m.lat, lon: origin.lon + (c * spacingM) / m.lon }), m };
}

/** Write a grid cache to a temp file; returns its path. */
export function writeGridCache(opts) {
  const { net } = buildGrid(opts);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mapmatch-test-'));
  const file = path.join(dir, 'network-cache.json');
  fs.writeFileSync(file, JSON.stringify(net));
  return file;
}
