export function overLimit(actual: number, maximum: number, label: string): string[] {
  return actual <= maximum ? [] : [`${label}: ${actual.toFixed(2)} > ${maximum.toFixed(2)}`];
}

export function distribution(values: number[]) {
  const ordered = [...values].sort((left, right) => left - right);
  const percentile = (value: number) =>
    ordered[Math.min(ordered.length - 1, Math.ceil(value * ordered.length) - 1)]!;
  return {
    samples: ordered.length,
    min: ordered[0]!,
    p50: percentile(0.5),
    p95: percentile(0.95),
    p99: percentile(0.99),
    max: ordered.at(-1)!,
  };
}

export async function samples(count: number, run: () => Promise<unknown>): Promise<number[]> {
  const values: number[] = [];
  for (let index = 0; index < count; index += 1) {
    const started = performance.now();
    await run();
    values.push(performance.now() - started);
  }
  return values;
}

export function numberEnvironment(name: string, fallback: number): number {
  const environmentValue = process.env[name];
  if (!environmentValue) return fallback;
  const parsed = Number(environmentValue);
  if (!Number.isFinite(parsed) || parsed <= 0) throw new Error(`${name} must be positive`);
  return parsed;
}
