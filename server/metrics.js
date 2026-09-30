// Rolling pipeline metrics. Everything is a bounded window so a long-running
// session cannot drift or grow without limit.
//
// Each event carries the device's fleet, so the same numbers can be computed
// for one fleet (snapshot(fleetId)): fleet users and keys get their own
// KPIs without seeing anything about other fleets.

const MAX_FLEETS = 500; // per-fleet totals and series kept for at most this many fleets

export class Metrics {
  constructor(windowMs = 60_000) {
    this.windowMs = windowMs;
    this.events = []; // { t, latency, conf, snap, matched, truthHit, revised }
    this.startedAt = Date.now();
    this.totalIngested = 0;
    this.totalMatched = 0;
    this.totalUnmatched = 0;
    this.totalRevisions = 0;
    this.throughputSeries = []; // { t, v }
    this.confidenceSeries = []; // { t, v }
    this.lastRollup = 0;
    // fleet -> { totalIngested, totalMatched, totalUnmatched, totalRevisions, throughputSeries, confidenceSeries }
    this.fleets = new Map();
  }

  fleetRec(fleet) {
    let f = this.fleets.get(fleet);
    if (!f) {
      if (this.fleets.size >= MAX_FLEETS) return null;
      f = { totalIngested: 0, totalMatched: 0, totalUnmatched: 0, totalRevisions: 0, throughputSeries: [], confidenceSeries: [] };
      this.fleets.set(fleet, f);
    }
    return f;
  }

  record(result, fleet = null) {
    const now = Date.now();
    this.totalIngested++;
    const matched = !!result.matched;
    if (matched) this.totalMatched++;
    else this.totalUnmatched++;
    const revs = result.revisions ? result.revisions.length : 0;
    this.totalRevisions += revs;
    const f = fleet ? this.fleetRec(fleet) : null;
    if (f) {
      f.totalIngested++;
      if (matched) f.totalMatched++;
      else f.totalUnmatched++;
      f.totalRevisions += revs;
    }
    this.events.push({
      fleet: fleet || null,
      t: now,
      latency: result.latencyMs,
      conf: matched ? result.confidence : 0,
      snap: matched ? result.matched.snapM : null,
      matched,
      truthHit: result.truthHit,
      revised: result.revisions ? result.revisions.length : 0,
    });
    this.prune(now);
    if (now - this.lastRollup >= 2000) this.rollup(now);
  }

  prune(now) {
    const cutoff = now - this.windowMs;
    let i = 0;
    while (i < this.events.length && this.events[i].t < cutoff) i++;
    if (i) this.events.splice(0, i);
  }

  rollup(now) {
    this.lastRollup = now;
    const push = (target, s) => {
      target.throughputSeries.push({ t: now, v: s.throughput });
      target.confidenceSeries.push({ t: now, v: s.meanConfidence });
      if (target.throughputSeries.length > 90) target.throughputSeries.shift();
      if (target.confidenceSeries.length > 90) target.confidenceSeries.shift();
    };
    push(this, this.snapshot());
    for (const [fleet, f] of this.fleets) push(f, this.snapshot(fleet));
  }

  /** Metrics for everything, or for one fleet's devices only. */
  snapshot(fleet = null) {
    const now = Date.now();
    this.prune(now);
    const f = fleet ? this.fleets.get(fleet) || { totalIngested: 0, totalMatched: 0, totalUnmatched: 0, totalRevisions: 0, throughputSeries: [], confidenceSeries: [] } : this;
    const ev = fleet ? this.events.filter((e) => e.fleet === fleet) : this.events;
    const n = ev.length;
    if (!n) {
      return {
        throughput: 0,
        latencyP50: 0,
        latencyP95: 0,
        latencyMax: 0,
        meanConfidence: 0,
        lowConfidenceRate: 0,
        meanSnapM: 0,
        rmseSnapM: 0,
        matchRate: 0,
        accuracy: null,
        revisionRate: 0,
        windowPoints: 0,
        totalIngested: f.totalIngested,
        totalMatched: f.totalMatched,
        totalUnmatched: f.totalUnmatched,
        totalRevisions: f.totalRevisions,
        uptimeSec: Math.round((now - this.startedAt) / 1000),
        throughputSeries: f.throughputSeries,
        confidenceSeries: f.confidenceSeries,
        snapHistogram: new Array(10).fill(0),
        confidenceHistogram: new Array(10).fill(0),
      };
    }
    const span = Math.max(1000, now - ev[0].t);
    const lat = ev.map((e) => e.latency).sort((a, b) => a - b);
    const matchedEv = ev.filter((e) => e.matched);
    const snaps = matchedEv.map((e) => e.snap);
    const truth = ev.filter((e) => e.truthHit !== null && e.truthHit !== undefined);
    const snapHistogram = new Array(10).fill(0);
    for (const s of snaps) snapHistogram[Math.min(9, Math.floor(s / 10))]++;
    const confidenceHistogram = new Array(10).fill(0);
    for (const e of matchedEv) confidenceHistogram[Math.min(9, Math.floor(e.conf * 10))]++;

    const meanConf = matchedEv.length
      ? matchedEv.reduce((a, e) => a + e.conf, 0) / matchedEv.length
      : 0;
    const meanSnap = snaps.length ? snaps.reduce((a, b) => a + b, 0) / snaps.length : 0;
    const rmse = snaps.length
      ? Math.sqrt(snaps.reduce((a, b) => a + b * b, 0) / snaps.length)
      : 0;

    return {
      throughput: r2((n / span) * 1000),
      latencyP50: r2(pct(lat, 0.5)),
      latencyP95: r2(pct(lat, 0.95)),
      latencyMax: r2(lat[lat.length - 1]),
      meanConfidence: r3(meanConf),
      lowConfidenceRate: r3(matchedEv.filter((e) => e.conf < 0.6).length / (matchedEv.length || 1)),
      meanSnapM: r1(meanSnap),
      rmseSnapM: r1(rmse),
      matchRate: r3(matchedEv.length / n),
      accuracy: truth.length ? r3(truth.filter((e) => e.truthHit).length / truth.length) : null,
      revisionRate: r3(ev.reduce((a, e) => a + e.revised, 0) / n),
      windowPoints: n,
      totalIngested: f.totalIngested,
      totalMatched: f.totalMatched,
      totalUnmatched: f.totalUnmatched,
      totalRevisions: f.totalRevisions,
      uptimeSec: Math.round((now - this.startedAt) / 1000),
      throughputSeries: f.throughputSeries,
      confidenceSeries: f.confidenceSeries,
      snapHistogram,
      confidenceHistogram,
    };
  }
}

function pct(sorted, p) {
  if (!sorted.length) return 0;
  const i = Math.min(sorted.length - 1, Math.floor(p * sorted.length));
  return sorted[i];
}
const r1 = (v) => Math.round(v * 10) / 10;
const r2 = (v) => Math.round(v * 100) / 100;
const r3 = (v) => Math.round(v * 1000) / 1000;
