/** Small, deterministic statistics for eval reports. No dependency, no randomness between runs. */

/** Seeded generator, so a report of the same records never changes. */
export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function mean(values: readonly number[]): number | null {
  return values.length === 0 ? null : values.reduce((sum, value) => sum + value, 0) / values.length;
}

export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? (sorted[middle] ?? null)
    : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
}

/**
 * 95% percentile bootstrap interval of a mean. Pass one value per case:
 * trials of one case are not independent, so the case is what is resampled.
 * Null with fewer than two values, which have no spread to resample.
 */
export function bootstrapMeanInterval(
  values: readonly number[],
  resamples = 2000,
): [number, number] | null {
  if (values.length < 2) return null;
  const random = mulberry32(values.length * 7919 + 17);
  const means: number[] = [];
  for (let round = 0; round < resamples; round += 1) {
    let sum = 0;
    for (let draw = 0; draw < values.length; draw += 1) {
      sum += values[Math.floor(random() * values.length)] ?? 0;
    }
    means.push(sum / values.length);
  }
  means.sort((a, b) => a - b);
  return [
    means[Math.floor(0.025 * (resamples - 1))] ?? 0,
    means[Math.ceil(0.975 * (resamples - 1))] ?? 0,
  ];
}
