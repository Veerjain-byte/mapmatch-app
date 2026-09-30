// Streaming map matcher.
//
// Hidden Markov model in the style of Newson & Krumm (2009): road segments near
// a fix are the hidden states, the perpendicular snap distance gives the
// emission probability, and the disagreement between straight-line travel and
// on-network route distance gives the transition probability. Viterbi is run
// one column at a time so a fix can be matched the moment it lands on the
// ingest endpoint, and each candidate carries a short tail of its own history
// so the model can revise the last few emitted points when new evidence
// contradicts them.

import { haversine, bearing, angleDelta } from './geo.js';
import { ROAD_CLASS } from './network.js';
import { extractFeatures, loadConfidenceModel } from './confidence.js';

// Confidence model, loaded once per process: trained weights from
// tools/confidence-weights.json when present, else the hand-tuned blend.
let defaultConfidenceModel = null;
export function confidenceModel() {
  if (!defaultConfidenceModel) defaultConfidenceModel = loadConfidenceModel();
  return defaultConfidenceModel;
}

export const DEFAULTS = {
  searchRadiusM: 95,     // candidate search radius around a fix
  gpsSigmaM: 22,         // emission noise model, overridden by reported accuracy
  beta: 5.0,             // transition scale: metres of route/straight discrepancy
  maxCandidates: 8,
  breakGapMs: 90_000,    // longer than this and the track is restarted
  breakJumpM: 6_000,     // implausible jump -> restart
  revisionWindow: 5,     // how far back the model may correct itself
  trailLimit: 600,
  uturnPenalty: 1.5,     // log-prob cost of reversing direction between consecutive matches
  uturnMinM: 40,         // reversals shorter than this (or 2 sigma) are GPS jitter, not U-turns
};

const LN_MIN = -1e9;

export class DeviceTrack {
  constructor(id, cfg) {
    this.id = id;
    this.cfg = cfg;
    this.column = null;    // [{ cand, logp, tail }]
    this.lastFix = null;
    this.seq = 0;
    this.trail = [];       // emitted matched points
    this.raw = [];         // raw fixes, same indices as trail
    this.stats = {
      points: 0,
      matched: 0,
      unmatched: 0,
      breaks: 0,
      revisions: 0,
      truthChecked: 0,
      truthCorrect: 0,
      snapSum: 0,
      snapSqSum: 0,
      confSum: 0,
      lastTs: 0,
      firstTs: 0,
      distanceM: 0,
      confHistory: [],
      snapHistogram: new Array(10).fill(0), // 0-10m .. 90m+
    };
    this.current = null;
  }

  get meanConfidence() {
    return this.stats.matched ? this.stats.confSum / this.stats.matched : 0;
  }

  get meanSnap() {
    return this.stats.matched ? this.stats.snapSum / this.stats.matched : 0;
  }

  get accuracy() {
    return this.stats.truthChecked ? this.stats.truthCorrect / this.stats.truthChecked : null;
  }
}

export class MapMatcher {
  constructor(network, config = {}) {
    this.net = network;
    const { confidenceModel: model, ...cfg } = config;
    this.cfg = { ...DEFAULTS, ...cfg };
    this.confidence = model || confidenceModel();
    this.tracks = new Map();
    // How often banned turns change the outcome, across all devices.
    this.restrictionStats = {
      fixesWithBannedTurns: 0, // a banned turn was skipped while routing this fix
      overrides: 0, // ...and the winner differs from the unrestricted model's
      uturnPenalties: 0,
      lastLog: 0,
      loggedOverrides: 0,
    };
  }

  /** Counters for banned-turn overrides; logged at most once a minute. */
  noteRestrictions(hits, overridden) {
    const st = this.restrictionStats;
    if (!hits) return;
    st.fixesWithBannedTurns++;
    if (overridden) st.overrides++;
    const now = Date.now();
    if (st.overrides !== st.loggedOverrides && now - st.lastLog > 60_000) {
      st.lastLog = now;
      st.loggedOverrides = st.overrides;
      console.log(
        `[matcher] turn restrictions: ${st.overrides} fixes matched differently because a banned turn ` +
          `ruled out the unrestricted winner (${st.fixesWithBannedTurns} fixes routed past a banned turn)`
      );
    }
  }

  configure(patch) {
    for (const [k, v] of Object.entries(patch)) {
      if (k in this.cfg && typeof v === 'number' && Number.isFinite(v)) this.cfg[k] = v;
    }
    return this.cfg;
  }

  track(id) {
    let t = this.tracks.get(id);
    if (!t) {
      t = new DeviceTrack(id, this.cfg);
      this.tracks.set(id, t);
    }
    return t;
  }

  reset(id) {
    if (id) this.tracks.delete(id);
    else this.tracks.clear();
  }

  /**
   * Match a single fix.
   * @param {{deviceId:string, lat:number, lon:number, ts:number, speed?:number,
   *          heading?:number, accuracy?:number, meta?:object}} fix
   */
  match(fix) {
    const t0 = process.hrtime.bigint();
    const track = this.track(fix.deviceId);
    const cfg = this.cfg;
    const st = track.stats;
    const seq = track.seq++;
    st.points++;
    if (!st.firstTs) st.firstTs = fix.ts;
    st.lastTs = fix.ts;

    const sigma = clamp(fix.accuracy || cfg.gpsSigmaM, 4, 120);
    const radius = Math.max(cfg.searchRadiusM, sigma * 3);
    const cands = this.net.candidates(fix.lat, fix.lon, radius, cfg.maxCandidates);

    const prevFix = track.lastFix;
    let straight = 0;
    let dtSec = 0;
    if (prevFix) {
      straight = haversine(prevFix.lat, prevFix.lon, fix.lat, fix.lon);
      dtSec = Math.max(0.001, (fix.ts - prevFix.ts) / 1000);
    }
    const restart =
      !track.column ||
      !prevFix ||
      fix.ts - prevFix.ts > cfg.breakGapMs ||
      straight > cfg.breakJumpM;
    if (restart && track.column) st.breaks++;

    track.lastFix = { lat: fix.lat, lon: fix.lon, ts: fix.ts };

    if (!cands.length) {
      // Off-network: hold the previous column so the track can resume, but this
      // fix produces no matched position.
      st.unmatched++;
      const out = {
        deviceId: fix.deviceId,
        seq,
        ts: fix.ts,
        raw: { lat: fix.lat, lon: fix.lon },
        matched: null,
        confidence: 0,
        reason: 'no-candidate',
        latencyMs: elapsedMs(t0),
      };
      track.raw.push({ lat: fix.lat, lon: fix.lon, ts: fix.ts, seq });
      trim(track.raw, cfg.trailLimit);
      track.current = out;
      return out;
    }

    // ---- emission ---------------------------------------------------------
    const emission = cands.map((c) => -0.5 * (c.dist / sigma) ** 2);

    // ---- transition -------------------------------------------------------
    let column;
    let bestTransitionDelta = null;
    let routeToBest = null;

    if (restart) {
      // A one-way candidate already tells us the direction of travel.
      column = cands.map((c, i) => ({ cand: c, logp: emission[i], tail: [], arrive: c.dir || 0 }));
    } else {
      const budget = straight * 3 + 800;
      const beta = Math.max(cfg.beta, straight * 0.06);
      // A fix that lands behind the last one is usually noise: only a reversal
      // longer than the GPS error can plausibly be a real U-turn.
      const uturnMin = Math.max(cfg.uturnMinM, 2 * sigma);
      // One Viterbi column. `restrictions` undefined = the network's banned
      // turns, null = ignore them (used only to measure their effect).
      const scoreColumn = (restrictions) => {
        let hits = 0;
        let uturns = 0;
        const col = cands.map(() => ({ cand: null, logp: LN_MIN, tail: null, delta: null, route: null, arrive: 0 }));
        for (const prev of track.column) {
          const routes = this.net.routeDistances(prev.cand, cands, budget, restrictions);
          hits += routes.restrictionHits || 0;
          for (let j = 0; j < cands.length; j++) {
            const route = routes[j];
            let trans;
            let delta = null;
            let uturn = false;
            // Direction of travel on candidate j (1 = along a->b, -1 = against).
            let arrive = (routes.arrive && routes.arrive[j]) || cands[j].dir || 0;
            if (!Number.isFinite(route)) {
              // Unreachable inside the budget: heavily penalised but not banned,
              // so a track can survive a genuine network gap.
              trans = -12;
            } else {
              delta = Math.abs(straight - route);
              trans = -delta / beta;
              // Speed sanity: a route implying a wildly impossible speed is bad.
              const kph = (route / dtSec) * 3.6;
              if (kph > 160) trans -= (kph - 160) / 40;
              // U-turn: leaving the previous edge opposite to how we arrived on it.
              const dep = routes.depart ? routes.depart[j] : 0;
              if (prev.arrive && dep && dep !== prev.arrive) {
                if (route >= uturnMin) {
                  if (cfg.uturnPenalty > 0) {
                    trans -= cfg.uturnPenalty;
                    uturn = true;
                  }
                } else if (routes.arrive && routes.arrive[j]) {
                  // A short step backwards is GPS noise: the vehicle is still
                  // heading the way it was, i.e. opposite to this displacement.
                  // Without this, jitter flips the stored direction and the next
                  // genuine forward move looks like a U-turn.
                  arrive = -routes.arrive[j];
                }
              }
            }
            // Heading agreement, when the device reports one.
            if (fix.heading != null && Number.isFinite(fix.heading)) {
              const e = this.net.edges[cands[j].edge];
              const off = Math.min(
                angleDelta(fix.heading, e.bearingAB),
                angleDelta(fix.heading, (e.bearingAB + 180) % 360)
              );
              trans -= off / 90;
            }
            const score = prev.logp + trans;
            if (score > col[j].logp) {
              col[j] = {
                cand: cands[j],
                logp: score,
                tail: prev.tail,
                delta,
                route,
                arrive,
                uturn,
              };
            }
          }
        }
        for (let j = 0; j < cands.length; j++) {
          if (!col[j].cand) col[j] = { cand: cands[j], logp: LN_MIN, tail: [], delta: null, route: null, arrive: cands[j].dir || 0 };
          col[j].logp += emission[j];
          if (col[j].uturn) uturns++;
        }
        return { col, hits, uturns };
      };
      const argmax = (col) => col.reduce((b, c, i) => (c.logp > col[b].logp ? i : b), 0);

      const scored = scoreColumn(undefined);
      column = scored.col;
      if (column[argmax(column)].uturn) this.restrictionStats.uturnPenalties++;
      // Only when a banned turn was actually skipped: would the unrestricted
      // model have picked a different road?
      if (scored.hits) {
        const free = scoreColumn(null).col;
        this.noteRestrictions(scored.hits, argmax(free) !== argmax(column));
      }
    }

    // ---- normalise + posterior -------------------------------------------
    const maxLogp = Math.max(...column.map((c) => c.logp));
    let sumExp = 0;
    for (const c of column) {
      c.logp -= maxLogp;
      sumExp += Math.exp(c.logp);
    }
    let bestIdx = 0;
    for (let i = 1; i < column.length; i++) if (column[i].logp > column[bestIdx].logp) bestIdx = i;
    const best = column[bestIdx];
    const posterior = Math.exp(best.logp) / sumExp;
    bestTransitionDelta = best.delta ?? null;
    routeToBest = best.route ?? null;

    // ---- confidence -------------------------------------------------------
    const proximity = Math.exp(-(best.cand.dist ** 2) / (2 * (2 * sigma) ** 2));
    const continuity =
      bestTransitionDelta == null ? 0.7 : Math.exp(-bestTransitionDelta / 60);
    const edge = this.net.edges[best.cand.edge];
    const features = extractFeatures({
      posterior,
      proximity,
      continuity,
      snapDist: best.cand.dist,
      routeM: routeToBest,
      dtSec,
      reportedSpeedMs: fix.speed ?? null,
      roadSpeedKph: ROAD_CLASS[edge.kind] ? ROAD_CLASS[edge.kind].speedKph : null,
      heading: fix.heading ?? null,
      edgeBearing: edge.bearingAB,
      candidateCount: cands.length,
    });
    // Probability the match is on the right road (trained model or fallback).
    const confidence = clamp(this.confidence.score(features), 0, 1);
    track.lastFeatures = features; // for tools/validate.js; not part of the result
    const matched = {
      lat: round5(best.cand.lat),
      lon: round5(best.cand.lon),
      edgeId: edge.id,
      road: edge.name,
      ref: edge.ref,
      roadClass: edge.kind,
      snapM: round1(best.cand.dist),
    };

    // ---- carry the tail forward, and revise if the model changed its mind --
    const point = { seq, ts: fix.ts, ...matched, confidence: round3(confidence) };
    const newTail = [...(best.tail || []), point].slice(-cfg.revisionWindow);
    for (const c of column) c.tail = c === best ? newTail : [...(c.tail || []), pointFor(c, seq, fix.ts, this.net)].slice(-cfg.revisionWindow);

    const revisions = this.applyTail(track, newTail);
    st.revisions += revisions.length;

    track.column = column.map((c) => ({ cand: c.cand, logp: c.logp, tail: c.tail, arrive: c.arrive || 0 }));

    // ---- bookkeeping ------------------------------------------------------
    st.matched++;
    st.confSum += confidence;
    st.snapSum += best.cand.dist;
    st.snapSqSum += best.cand.dist ** 2;
    st.snapHistogram[Math.min(9, Math.floor(best.cand.dist / 10))]++;
    st.confHistory.push(round3(confidence));
    trim(st.confHistory, 120);
    if (routeToBest != null && Number.isFinite(routeToBest)) st.distanceM += routeToBest;

    // Optional ground truth, supplied by validation harnesses only.
    const truth = fix.meta && fix.meta.truthEdgeId;
    let truthHit = null;
    if (truth != null) {
      st.truthChecked++;
      truthHit = truth === edge.id;
      if (truthHit) st.truthCorrect++;
    }

    track.raw.push({ lat: fix.lat, lon: fix.lon, ts: fix.ts, seq });
    trim(track.raw, cfg.trailLimit);

    const speedKph =
      routeToBest != null && Number.isFinite(routeToBest) && dtSec > 0
        ? (routeToBest / dtSec) * 3.6
        : fix.speed != null
          ? fix.speed * 3.6
          : null;

    const out = {
      deviceId: fix.deviceId,
      seq,
      ts: fix.ts,
      raw: { lat: round5(fix.lat), lon: round5(fix.lon) },
      matched,
      confidence: round3(confidence),
      components: {
        posterior: round3(posterior),
        proximity: round3(proximity),
        continuity: round3(continuity),
      },
      candidates: column
        .map((c, i) => ({
          edgeId: c.cand.edge,
          road: this.net.edges[c.cand.edge].name,
          snapM: round1(c.cand.dist),
          posterior: round3(Math.exp(c.logp) / sumExp),
          chosen: i === bestIdx,
        }))
        .sort((a, b) => b.posterior - a.posterior),
      routeM: routeToBest != null && Number.isFinite(routeToBest) ? round1(routeToBest) : null,
      straightM: prevFix ? round1(straight) : null,
      speedKph: speedKph == null ? null : round1(speedKph),
      heading: fix.heading ?? null,
      restart,
      revisions: revisions.map((r) => r.seq),
      truthHit,
      latencyMs: elapsedMs(t0),
    };
    track.current = out;
    return out;
  }

  /**
   * Splice the winning candidate's tail into the emitted trail. Anything that
   * changes is a revision - the model correcting a fix it already published.
   */
  applyTail(track, tail) {
    const revised = [];
    for (const p of tail) {
      const existing = track.trail.find((x) => x.seq === p.seq);
      if (!existing) {
        track.trail.push({ ...p });
      } else if (existing.edgeId !== p.edgeId) {
        Object.assign(existing, p);
        revised.push(p);
      }
    }
    track.trail.sort((a, b) => a.seq - b.seq);
    trim(track.trail, this.cfg.trailLimit);
    return revised;
  }
}

function pointFor(entry, seq, ts, net) {
  const edge = net.edges[entry.cand.edge];
  return {
    seq,
    ts,
    lat: round5(entry.cand.lat),
    lon: round5(entry.cand.lon),
    edgeId: edge.id,
    road: edge.name,
    ref: edge.ref,
    roadClass: edge.kind,
    snapM: round1(entry.cand.dist),
    confidence: 0,
  };
}

function elapsedMs(t0) {
  return Number(process.hrtime.bigint() - t0) / 1e6;
}
function trim(arr, n) {
  if (arr.length > n) arr.splice(0, arr.length - n);
}
function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}
const round1 = (v) => Math.round(v * 10) / 10;
const round3 = (v) => Math.round(v * 1000) / 1000;
const round5 = (v) => Math.round(v * 1e5) / 1e5;
