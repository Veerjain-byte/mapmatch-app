// Fleet simulator: drives synthetic vehicles along the road graph and posts
// noisy fixes to the public ingest endpoint over HTTP, exactly as a real device
// would. It is deliberately kept outside the matcher - the matcher never sees
// anything the API would not receive.

import { ROAD_CLASS } from './network.js';
import { haversine, bearing, mulberry32, gauss, metresPerDeg } from './geo.js';

const FLEETS = [
  { prefix: 'TRK', label: 'Long-haul freight', bias: 'highway', accuracy: [8, 18] },
  { prefix: 'CAB', label: 'Ride hailing', bias: 'urban', accuracy: [12, 34] },
  { prefix: 'DLV', label: 'Last-mile delivery', bias: 'urban', accuracy: [16, 42] },
  { prefix: 'BUS', label: 'Intercity coach', bias: 'highway', accuracy: [9, 20] },
];

export class FleetSimulator {
  constructor(network, options = {}) {
    this.net = network;
    this.rng = mulberry32(options.seed ?? 7);
    this.endpoint = options.endpoint || 'http://127.0.0.1:4173/api/ingest';
    this.apiKey = options.apiKey || null;
    this.vehicles = [];
    this.timer = null;
    this.tickMs = 250;
    this.config = {
      vehicles: options.vehicles ?? 14,
      timeScale: options.timeScale ?? 5,     // wall-clock speed-up
      sampleMs: options.sampleMs ?? 2500,    // device reporting interval
      noiseM: options.noiseM ?? 16,          // baseline GPS sigma
      outlierRate: options.outlierRate ?? 0.03,
      urbanCanyon: options.urbanCanyon ?? true,
      dropoutRate: options.dropoutRate ?? 0.01,
    };
    this.now = options.now || (() => Date.now());
    // Vehicles move `timeScale` times faster than the wall clock, so fixes are
    // stamped on a matching virtual clock - otherwise every device would look
    // like it was doing 400 km/h.
    this.simTime = this.now();
    this.sent = 0;
    this.failures = 0;
  }

  start() {
    if (this.timer) return;
    this.ensureVehicles();
    this.timer = setInterval(() => this.tick(), this.tickMs);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  get running() {
    return !!this.timer;
  }

  setConfig(patch) {
    for (const [k, v] of Object.entries(patch)) {
      if (!(k in this.config)) continue;
      if (typeof this.config[k] === 'boolean' ? typeof v === 'boolean' : Number.isFinite(v)) this.config[k] = v;
    }
    this.config.vehicles = Math.max(1, Math.min(60, Math.round(this.config.vehicles)));
    this.ensureVehicles();
    return this.config;
  }

  ensureVehicles() {
    while (this.vehicles.length < this.config.vehicles) this.vehicles.push(this.spawn(this.vehicles.length));
    if (this.vehicles.length > this.config.vehicles) this.vehicles.length = this.config.vehicles;
  }

  spawn(index) {
    const rng = this.rng;
    const fleet = FLEETS[index % FLEETS.length];
    const city = this.net.cities[Math.floor(rng() * this.net.cities.length)];
    const startNode = this.net.nearestNode(
      city.lat + (rng() - 0.5) * 0.05,
      city.lon + (rng() - 0.5) * 0.05
    );
    const id = `${fleet.prefix}-${String(1000 + Math.floor(rng() * 8999))}`;
    const v = {
      id,
      fleet: fleet.label,
      bias: fleet.bias,
      accuracy: fleet.accuracy[0] + rng() * (fleet.accuracy[1] - fleet.accuracy[0]),
      node: startNode,
      path: null,
      pathIdx: 0,
      edge: null,
      offset: 0,
      nextEmit: 0,
      home: city.name,
    };
    this.route(v);
    return v;
  }

  /** Pick a destination and a path; highway fleets aim further afield. */
  route(vehicle) {
    const rng = this.rng;
    const net = this.net;
    for (let attempt = 0; attempt < 6; attempt++) {
      let target;
      if (vehicle.bias === 'highway' && rng() < 0.75) {
        const city = net.cities[Math.floor(rng() * net.cities.length)];
        target = net.cityNode.get(city.name);
      } else {
        const here = net.nodes[vehicle.node];
        const spread = 0.12 + rng() * 0.12;
        target = net.nearestNode(
          here.lat + (rng() - 0.5) * spread,
          here.lon + (rng() - 0.5) * spread
        );
      }
      if (target === vehicle.node) continue;
      const path = net.shortestPath(vehicle.node, target);
      if (path && path.length > 2) {
        vehicle.path = path;
        vehicle.pathIdx = 0;
        vehicle.edge = net.edgeBetween(path[0], path[1]);
        vehicle.forward = vehicle.edge.a === path[0];
        vehicle.offset = 0;
        return true;
      }
    }
    // Stuck: teleport to a fresh city rather than stalling the stream.
    const city = net.cities[Math.floor(rng() * net.cities.length)];
    vehicle.node = net.cityNode.get(city.name);
    vehicle.path = null;
    return false;
  }

  tick() {
    const dtSec = (this.tickMs / 1000) * this.config.timeScale;
    this.simTime += dtSec * 1000;
    const now = this.simTime;
    for (const v of this.vehicles) {
      this.advance(v, dtSec);
      if (now >= v.nextEmit) {
        v.nextEmit = now + this.config.sampleMs * this.config.timeScale;
        if (this.rng() < this.config.dropoutRate) continue; // device dropout
        this.emit(v, now);
      }
    }
    this.flush();
  }

  advance(vehicle, dtSec) {
    const net = this.net;
    if (!vehicle.path || !vehicle.edge) {
      this.route(vehicle);
      return;
    }
    let remaining = (ROAD_CLASS[vehicle.edge.kind].speedKph / 3.6) * dtSec;
    // Traffic: urban vehicles crawl a little.
    if (vehicle.edge.kind !== 'highway') remaining *= 0.6 + this.rng() * 0.5;
    while (remaining > 0) {
      const left = vehicle.edge.len - vehicle.offset;
      if (remaining < left) {
        vehicle.offset += remaining;
        remaining = 0;
      } else {
        remaining -= left;
        vehicle.pathIdx++;
        vehicle.node = vehicle.path[vehicle.pathIdx];
        if (vehicle.pathIdx >= vehicle.path.length - 1) {
          if (!this.route(vehicle)) return;
          continue;
        }
        vehicle.edge = net.edgeBetween(vehicle.path[vehicle.pathIdx], vehicle.path[vehicle.pathIdx + 1]);
        if (!vehicle.edge) {
          this.route(vehicle);
          return;
        }
        vehicle.forward = vehicle.edge.a === vehicle.path[vehicle.pathIdx];
        vehicle.offset = 0;
      }
    }
  }

  truePosition(vehicle) {
    const net = this.net;
    const e = vehicle.edge;
    const a = net.nodes[vehicle.forward ? e.a : e.b];
    const b = net.nodes[vehicle.forward ? e.b : e.a];
    const t = Math.min(1, vehicle.offset / e.len);
    return {
      lat: a.lat + (b.lat - a.lat) * t,
      lon: a.lon + (b.lon - a.lon) * t,
      heading: bearing(a.lat, a.lon, b.lat, b.lon),
      edgeId: e.id,
      kind: e.kind,
    };
  }

  emit(vehicle, now) {
    const rng = this.rng;
    const truth = this.truePosition(vehicle);
    let sigma = this.config.noiseM * (vehicle.accuracy / 20);
    // Multipath in dense grids: streets get a worse, slightly biased fix.
    if (this.config.urbanCanyon && truth.kind === 'street') sigma *= 1.9;
    const outlier = rng() < this.config.outlierRate;
    if (outlier) sigma *= 7;

    const m = metresPerDeg(truth.lat);
    const lat = truth.lat + (gauss(rng) * sigma) / m.lat;
    const lon = truth.lon + (gauss(rng) * sigma) / m.lon;

    const speedMs = (ROAD_CLASS[truth.kind].speedKph / 3.6) * (0.75 + rng() * 0.35);
    const payload = {
      deviceId: vehicle.id,
      ts: now,
      lat,
      lon,
      speed: speedMs,
      heading: (truth.heading + gauss(rng) * 8 + 360) % 360,
      accuracy: Math.round(sigma * 10) / 10,
      meta: {
        fleet: vehicle.fleet,
        truthEdgeId: truth.edgeId, // validation only; the matcher never uses it
        truthLat: Math.round(truth.lat * 1e5) / 1e5,
        truthLon: Math.round(truth.lon * 1e5) / 1e5,
        outlier,
      },
    };

    this.post(payload);
  }

  /** Queue one fix; flush() sends the tick's fixes as one batch. */
  post(payload) {
    (this.outbox ||= []).push(payload);
  }

  /**
   * One request per tick instead of one per fix: at 48 vehicles that is 4
   * requests a second instead of ~100, which keeps the simulator from
   * dominating the server's own rate limits and logs.
   */
  flush() {
    if (!this.outbox || !this.outbox.length) return;
    const batch = this.outbox;
    this.outbox = [];
    this.send(batch);
  }

  async send(payload) {
    const n = Array.isArray(payload) ? payload.length : 1;
    try {
      const headers = { 'content-type': 'application/json' };
      // Read per request so a key set after construction (index.js creates
      // one for the built-in simulator when none is configured) is picked up.
      const key = this.apiKey || process.env.DEVICE_API_KEY;
      if (key) headers['x-api-key'] = key;
      const res = await fetch(this.endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        this.failures += n;
        if ((res.status === 401 || res.status === 403) && !this.authWarned) {
          this.authWarned = true;
          console.warn(
            `[sim] ingest rejected with ${res.status}: set DEVICE_API_KEY to a valid device key`
          );
        }
      } else this.sent += n;
      // Drain the body so sockets are released.
      await res.arrayBuffer();
    } catch {
      this.failures += n;
    }
  }

  status() {
    return {
      running: this.running,
      config: this.config,
      vehicles: this.vehicles.length,
      sent: this.sent,
      failures: this.failures,
      fleets: FLEETS.map((f) => f.label),
    };
  }
}
