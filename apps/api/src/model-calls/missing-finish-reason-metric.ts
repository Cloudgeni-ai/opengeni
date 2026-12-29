import type { Observability } from "@opengeni/observability";

export type ModelCallAnswerMetricsSink = Pick<Observability, "incrementCounter">;

export const MISSING_FINISH_REASON_METRIC = {
  name: "opengeni_model_call_missing_finish_reason_total",
  help: "Single model calls whose Chat provider gave no finish reason; labels are closed sets.",
} as const;

/** Count one answer that ended without a finish reason. Never throws. */
export function recordMissingFinishReason(
  sink: ModelCallAnswerMetricsSink | null | undefined,
  answer: { stream: boolean; text: boolean },
): void {
  try {
    sink?.incrementCounter({
      ...MISSING_FINISH_REASON_METRIC,
      labels: { stream: String(answer.stream), output: answer.text ? "text" : "empty" },
    });
  } catch {
    // Telemetry must never change the answer.
  }
}
