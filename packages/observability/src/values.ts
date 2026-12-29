import type { Observability } from "./observability";

export type AttributeValue = string | number | boolean | null | undefined;

export type Attributes = Record<string, AttributeValue>;

export type MetricLabels = Record<string, AttributeValue>;

export function boundedMetricEnum(allowed: ReadonlySet<string>, value: string): string {
  return allowed.has(value) ? value : "unknown";
}

export function boundedMetricDuration(durationMs: number): number {
  return Number.isFinite(durationMs) ? Math.max(0, durationMs) / 1_000 : 0;
}

export function recordObserverFailure(observability: Observability, observer: string): void {
  try {
    observability.incrementCounter({
      name: "opengeni_observability_observer_errors_total",
      help: "Observability observer failures isolated from product execution.",
      labels: { observer },
    });
  } catch {
    // The metrics registry itself is unhealthy. Product execution remains
    // authoritative and must not inherit an observability failure.
  }
}

export function normalizeLabels(labels: MetricLabels = {}): Record<string, string> {
  return Object.fromEntries(
    Object.entries(labels)
      .filter(([, value]) => value !== undefined && value !== null)
      .map(([key, value]): [string, string] => [key, String(value)])
      .sort((left, right) => left[0].localeCompare(right[0])),
  );
}

export function cleanAttributes(
  attributes: Attributes,
): Record<string, string | number | boolean | null> {
  return Object.fromEntries(
    Object.entries(attributes).filter(([, value]) => value !== undefined),
  ) as Record<string, string | number | boolean | null>;
}
