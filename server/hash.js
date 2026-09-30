// Stable partitioning for the scaled pipeline.
//
// Lives here rather than in geo.js (which is frozen): geodesy and hashing
// have nothing to do with each other anyway.

/**
 * 32-bit FNV-1a over the string's UTF-16 code units. Deterministic across
 * processes, machines and Node versions, so a device always lands on the same
 * partition and therefore the same worker, which holds its HMM state.
 * @returns {number} unsigned 32-bit integer
 */
export function hashCode(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** Partition index for a device. */
export function partitionOf(deviceId, numPartitions) {
  return hashCode(deviceId) % numPartitions;
}

export const fixStream = (partition) => `gps:fixes:${partition}`;
export const RESULTS_STREAM = 'gps:results';
export const CONSUMER_GROUP = 'matchers';
