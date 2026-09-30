// Match confidence: the probability that a fix was matched to the right road.
//
// Two scorers share one feature definition, so what the trainer learns from
// is exactly what the matcher computes at run time:
//   hand-tuned  0.50 * posterior + 0.25 * proximity + 0.25 * continuity
//   trained     sigmoid(w0 + w1*posterior + w2*proximity + w3*continuity
//                       + w4*snapDistNorm + w5*speedRatio + w6*headingDeltaNorm)
// The trained weights come from tools/train-confidence.js and are loaded from
// tools/confidence-weights.json (or $CONFIDENCE_WEIGHTS) when present;
// CONFIDENCE_MODEL=handtuned forces the fallback.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { angleDelta } from './geo.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_WEIGHTS_PATH = path.join(__dirname, '..', 'tools', 'confidence-weights.json');

/** Model inputs, in weight order (w1..w6). */
export const FEATURES = ['posterior', 'proximity', 'continuity', 'snapDistNorm', 'speedRatio', 'headingDeltaNorm'];

export const HAND_TUNED = { posterior: 0.5, proximity: 0.25, continuity: 0.25 };

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

/**
 * Features for one match.
 *   snapDist        metres from the raw fix to the matched point
 *   speedRatio      speed implied by the on-network route since the last fix,
 *                   over the device's reported speed (or the road class speed
 *                   when the device reports none); 1 when unknown; capped at 5
 *   headingDelta    degrees between the reported heading and the matched road
 *                   (either direction, 0-90); null when no heading is reported.
 *                   A missing value is filled with the training mean at scoring
 *                   time: 0 would read as "perfect agreement" and make every
 *                   heading-less device look far more certain than it is.
 *   candidateCount  road segments that were considered
 */
export function extractFeatures({
  posterior,
  proximity,
  continuity,
  snapDist,
  routeM = null,
  dtSec = 0,
  reportedSpeedMs = null,
  roadSpeedKph = null,
  heading = null,
  edgeBearing = null,
  candidateCount = 0,
}) {
  let speedRatio = 1;
  if (routeM != null && Number.isFinite(routeM) && dtSec > 0) {
    const implied = routeM / dtSec;
    const ref =
      reportedSpeedMs != null && reportedSpeedMs > 0.5
        ? reportedSpeedMs
        : roadSpeedKph
          ? roadSpeedKph / 3.6
          : null;
    if (ref) speedRatio = clamp(implied / ref, 0, 5);
  }
  let headingDelta = null;
  if (heading != null && Number.isFinite(heading) && edgeBearing != null) {
    headingDelta = Math.min(angleDelta(heading, edgeBearing), angleDelta(heading, (edgeBearing + 180) % 360));
  }
  return {
    posterior,
    proximity,
    continuity,
    snapDist,
    snapDistNorm: clamp(snapDist / 100, 0, 2),
    speedRatio,
    headingDelta,
    headingDeltaNorm: headingDelta == null ? null : headingDelta / 90,
    candidateCount,
  };
}

export function handTunedScore(f) {
  return clamp(HAND_TUNED.posterior * f.posterior + HAND_TUNED.proximity * f.proximity + HAND_TUNED.continuity * f.continuity, 0, 1);
}

export const sigmoid = (z) => 1 / (1 + Math.exp(-z));

/**
 * Trained score for a feature object, given weights { bias, posterior, ... }.
 * Missing features (null) take their training mean from `impute`.
 */
export function trainedScore(weights, f, impute = {}) {
  let z = weights.bias;
  for (const k of FEATURES) z += weights[k] * (f[k] ?? impute[k] ?? 0);
  return sigmoid(z);
}

/** The fallback "model": the original hand-tuned blend. */
export const FALLBACK_MODEL = Object.freeze({
  source: 'hand-tuned',
  weights: { ...HAND_TUNED },
  formula: 'clamp(0.50*posterior + 0.25*proximity + 0.25*continuity, 0, 1)',
  score: handTunedScore,
});

/**
 * Load trained weights. Returns the fallback when the file is missing,
 * unreadable, or not a model for these exact features.
 */
export function loadConfidenceModel(file = process.env.CONFIDENCE_WEIGHTS || DEFAULT_WEIGHTS_PATH, { log = console } = {}) {
  if (process.env.CONFIDENCE_MODEL === 'handtuned') return { ...FALLBACK_MODEL, note: 'forced by CONFIDENCE_MODEL=handtuned' };
  if (!fs.existsSync(file)) return { ...FALLBACK_MODEL, note: `no trained weights at ${file}` };
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    const w = saved.weights || {};
    const ok =
      JSON.stringify(saved.features) === JSON.stringify(FEATURES) &&
      [...FEATURES, 'bias'].every((k) => Number.isFinite(w[k]));
    if (!ok) throw new Error('weights file does not match the current feature set');
    return {
      source: 'trained',
      file,
      weights: w,
      formula: `sigmoid(bias + ${FEATURES.map((k) => `w_${k}*${k}`).join(' + ')})`,
      trainedOn: saved.trainedOn ?? null,
      trainedAt: saved.trainedAt ?? null,
      trainingSeeds: saved.trainingSeeds ?? [],
      impute: saved.impute ?? {},
      heldOut: saved.heldOut ?? null,
      score: (f) => trainedScore(w, f, saved.impute ?? {}),
    };
  } catch (err) {
    log.warn?.(`[confidence] ignoring ${file}: ${err.message}; using hand-tuned weights`);
    return { ...FALLBACK_MODEL, note: `could not use ${file}: ${err.message}` };
  }
}

/** JSON-safe description of a model, for the API. */
export function describeModel(m) {
  const { score, ...rest } = m;
  return { trained: m.source === 'trained', trainedOn: 0, ...rest };
}
