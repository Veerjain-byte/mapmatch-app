// Allowed ranges for the live-tuning endpoints. Values outside a range are
// clamped (and reported back), unknown keys and non-numbers are rejected:
// a typo should fail loudly, not be silently ignored, and no request can
// push the matcher into a setting that makes every fix take seconds.

export const MATCHER_LIMITS = {
  // GPS error standard deviation assumed for fixes without an accuracy.
  gpsSigmaM: { min: 3, max: 100 },
  // Transition scale: how much straight-line vs route distance may differ.
  beta: { min: 0.5, max: 50 },
  // Candidate search radius. Cost grows with its square, hence the cap.
  searchRadiusM: { min: 20, max: 300 },
};

export const SIM_LIMITS = {
  vehicles: { min: 1, max: 60, int: true },
  timeScale: { min: 0.1, max: 20 },
  sampleMs: { min: 250, max: 60000, int: true },
  noiseM: { min: 0, max: 100 },
  outlierRate: { min: 0, max: 0.5 },
  dropoutRate: { min: 0, max: 0.5 },
  urbanCanyon: { type: 'boolean' },
};

/**
 * Validate a config patch against `limits`.
 * @returns {{ ok: true, patch: object, clamped: object } | { ok: false, error: string }}
 */
export function clampPatch(body, limits) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, error: 'body must be a JSON object' };
  }
  const unknown = Object.keys(body).filter((k) => !Object.hasOwn(limits, k));
  if (unknown.length) {
    return { ok: false, error: `unknown setting(s): ${unknown.join(', ')}; allowed: ${Object.keys(limits).join(', ')}` };
  }
  const patch = {};
  const clamped = {};
  for (const [k, v] of Object.entries(body)) {
    const rule = limits[k];
    if (rule.type === 'boolean') {
      if (typeof v !== 'boolean') return { ok: false, error: `${k} must be true or false` };
      patch[k] = v;
      continue;
    }
    if (typeof v !== 'number' || !Number.isFinite(v)) return { ok: false, error: `${k} must be a finite number` };
    let applied = Math.min(rule.max, Math.max(rule.min, v));
    if (rule.int) applied = Math.round(applied);
    if (applied !== v) clamped[k] = { requested: v, applied, min: rule.min, max: rule.max };
    patch[k] = applied;
  }
  return { ok: true, patch, clamped };
}
