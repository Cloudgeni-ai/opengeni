import { MIB } from "./constants";
import { withDeadline } from "./timeouts";
import type { DensityMemorySample, MemorySummary, NumericSummary } from "./types";

/**
 * Linear-interpolation quantile. Keeping this exported makes the release-gate
 * math independently testable without importing the DB-backed runner.
 */
export function quantile(values: number[], percentile: number): number {
  if (values.length === 0) return 0;
  if (!Number.isFinite(percentile) || percentile < 0 || percentile > 1) {
    throw new Error(`percentile must be between 0 and 1; got ${percentile}`);
  }
  const sorted = [...values].sort((left, right) => left - right);
  const position = (sorted.length - 1) * percentile;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  if (lower === upper) return sorted[lower]!;
  const fraction = position - lower;
  return sorted[lower]! + (sorted[upper]! - sorted[lower]!) * fraction;
}

export function summarizeNumbers(values: number[]): NumericSummary {
  if (values.length === 0) {
    return { count: 0, p50: 0, p95: 0, p99: 0, worst: 0 };
  }
  return {
    count: values.length,
    p50: rounded(quantile(values, 0.5)),
    p95: rounded(quantile(values, 0.95)),
    p99: rounded(quantile(values, 0.99)),
    worst: rounded(Math.max(...values)),
  };
}

export function settledGrowth(values: number[]) {
  const first = values[0] ?? 0;
  const last = values.at(-1) ?? first;
  return {
    waveCount: values.length,
    firstSettledRssMiB: rounded(first),
    lastSettledRssMiB: rounded(last),
    deltaMiB: rounded(last - first),
    slopeMiBPerWave: rounded(linearSlope(values)),
  };
}

function linearSlope(values: number[]): number {
  if (values.length < 2) return 0;
  const xMean = (values.length - 1) / 2;
  const yMean = values.reduce((sum, value) => sum + value, 0) / values.length;
  let numerator = 0;
  let denominator = 0;
  for (let index = 0; index < values.length; index += 1) {
    const xDelta = index - xMean;
    numerator += xDelta * (values[index]! - yMean);
    denominator += xDelta * xDelta;
  }
  return denominator === 0 ? 0 : numerator / denominator;
}

export function summarizeMemory(samples: DensityMemorySample[]): MemorySummary {
  const rss = samples.map((sample) => sample.rss / MIB);
  const heap = samples.map((sample) => sample.heapUsed / MIB);
  const external = samples.map((sample) => sample.external / MIB);
  return {
    sampleCount: samples.length,
    rssMiBMedian: rounded(quantile(rss, 0.5)),
    rssMiBP95: rounded(quantile(rss, 0.95)),
    rssMiBP99: rounded(quantile(rss, 0.99)),
    rssMiBMax: rounded(Math.max(...rss)),
    heapUsedMiBMedian: rounded(quantile(heap, 0.5)),
    externalMiBMedian: rounded(quantile(external, 0.5)),
  };
}

export async function sampleMemory(
  count: number,
  intervalMs: number,
  deadlineAt: number,
  label: string,
): Promise<DensityMemorySample[]> {
  const samples: DensityMemorySample[] = [];
  for (let index = 0; index < count; index += 1) {
    samples.push(process.memoryUsage());
    if (index + 1 < count) {
      await withDeadline(Bun.sleep(intervalMs), deadlineAt, `Timed out during ${label}`);
    }
  }
  return samples;
}

export async function settleAndCollect(delayMs: number, deadlineAt: number): Promise<void> {
  Bun.gc(true);
  await withDeadline(Bun.sleep(delayMs), deadlineAt, "Timed out waiting for memory settlement");
  Bun.gc(true);
}

function rounded(value: number): number {
  return Math.round(value * 10) / 10;
}
