// Demo zones: a few geofences near the network's first city, placed on
// roads the simulator's vehicles actually drive, so a fresh install shows
// enter / exit / dwell events without any setup.
//
// Created at startup only when the simulator is on, SIM_DEMO_ZONES is not 0
// and there are no zones yet; or on demand with POST /api/sim/demo-zones.
// Their ids start with "demo-" so they are easy to find and delete.

import { metresPerDeg } from './geo.js';

/** Square-ish polygon ring ([lon, lat], closed) of `wM` x `hM` metres around a point. */
function box(lat, lon, wM, hM, skew = 0) {
  const m = metresPerDeg(lat);
  const dx = wM / 2 / m.lon;
  const dy = hM / 2 / m.lat;
  const s = (skew * hM) / m.lon; // a little irregularity so it does not look synthetic
  const ring = [
    [lon - dx, lat - dy],
    [lon + dx, lat - dy],
    [lon + dx + s, lat + dy],
    [lon - dx + s, lat + dy],
  ];
  ring.push(ring[0]);
  return ring;
}

/** Nearest road node to a point offset `eastM`/`northM` from (lat, lon). */
function nodeNear(net, lat, lon, eastM, northM) {
  const m = metresPerDeg(lat);
  const id = net.nearestNode(lat + northM / m.lat, lon + eastM / m.lon);
  const n = net.nodes[id];
  return n ? { lat: n.lat, lon: n.lon } : { lat: lat + northM / m.lat, lon: lon + eastM / m.lon };
}

/**
 * A point about `alongM` from the centre on the shortest path from a spot
 * `eastM`/`northM` away into the centre node (or null without a path).
 */
function onRouteIn(net, center, eastM, northM, alongM = 1200) {
  const target = net.nearestNode(center.lat, center.lon);
  const m = metresPerDeg(center.lat);
  const start = net.nearestNode(center.lat + northM / m.lat, center.lon + eastM / m.lon);
  const path = typeof net.shortestPath === 'function' ? net.shortestPath(start, target) : null;
  if (!path || path.length < 3) return null;
  // Walk back from the centre along the path.
  let d = 0;
  for (let i = path.length - 1; i > 0; i--) {
    const a = net.nodes[path[i]];
    const b = net.nodes[path[i - 1]];
    d += Math.hypot((b.lat - a.lat) * m.lat, (b.lon - a.lon) * m.lon);
    if (d >= alongM) return { lat: b.lat, lon: b.lon };
  }
  return null;
}

export function demoZones(net) {
  let center;
  const city = net.cities[0];
  if (city && net.cityNode.has(city.name)) {
    const n = net.nodes[net.cityNode.get(city.name)];
    center = { lat: n.lat, lon: n.lon };
  } else {
    const b = net.bounds();
    center = nodeNear(net, (b.minLat + b.maxLat) / 2, (b.minLon + b.maxLon) / 2, 0, 0);
  }
  // Put the two polygons on roads traffic actually uses: the simulator's
  // vehicles keep routing into the city node, so take the shortest paths in
  // from a few kilometres east and west and sit each zone ~1.2 km out on one.
  const depot = onRouteIn(net, center, 4000, 600) || nodeNear(net, center.lat, center.lon, 1400, 900);
  const market = onRouteIn(net, center, -4000, -600) || nodeNear(net, center.lat, center.lon, -1500, -1100);
  const name = city ? city.name : 'City';
  return [
    {
      id: 'demo-centre',
      name: `${name} centre (demo)`,
      type: 'circle',
      geometry: { center: [center.lon, center.lat], radiusM: 700 },
      color: '#38bdf8',
      // Highway fleets keep returning to the city node, so vehicles linger
      // here long enough for dwell alerts.
      rules: { alertOn: ['enter', 'exit', 'dwell'], dwellSeconds: 120 },
    },
    {
      id: 'demo-depot',
      name: 'Depot (demo)',
      type: 'polygon',
      geometry: { type: 'Polygon', coordinates: [box(depot.lat, depot.lon, 700, 500, 0.15)] },
      color: '#34d399',
      rules: { alertOn: ['enter', 'exit'] },
    },
    {
      id: 'demo-market',
      name: 'Market yard (demo)',
      type: 'polygon',
      geometry: { type: 'Polygon', coordinates: [box(market.lat, market.lon, 600, 600, -0.2)] },
      color: '#fbbf24',
      rules: { alertOn: ['enter', 'exit'] },
    },
  ];
}
