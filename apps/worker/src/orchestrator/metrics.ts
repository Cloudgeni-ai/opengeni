import type { Observability } from "@opengeni/observability";

export type OrchestratorObservability = Partial<
  Pick<
    Observability,
    "observeHistogram" | "warn" | "error" | "info" | "incrementCounter" | "setGauge"
  >
>;

/**
 * Latency of the Postgres orchestrator's stages, in seconds, by a bounded
 * stage name (docs/postgres-orchestrator.md §5):
 *
 * - `wake_to_loop`: a signal committed → the session loop saw it (a live
 *   loop re-reading its counters, or the claim of a loop the signal made due).
 * - `loop_to_dispatch`: the loop saw its last wake → the turn was queued.
 * - `dispatch_to_start`: the turn was queued → a turn worker started it.
 * - `timer_lateness`: a durable or in-memory timer's due time → it fired.
 * - `cancel_to_stop`: cancellation requested → the turn stopped.
 */
export const ORCHESTRATOR_STAGE_METRIC = "opengeni_orchestrator_stage_seconds";
export type OrchestratorStage =
  | "wake_to_loop"
  | "loop_to_dispatch"
  | "dispatch_to_start"
  | "timer_lateness"
  | "cancel_to_stop";

const STAGE_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 300];

export function observeOrchestratorStage(
  observability: OrchestratorObservability | undefined,
  stage: OrchestratorStage,
  durationMs: number,
): void {
  if (!observability?.observeHistogram || !Number.isFinite(durationMs)) return;
  try {
    observability.observeHistogram({
      name: ORCHESTRATOR_STAGE_METRIC,
      help: "Postgres orchestrator latency by stage (signal to loop, loop to dispatch, dispatch to turn start, timer lateness, cancel to stop).",
      labels: { backend: "postgres", stage },
      value: Math.max(0, durationMs) / 1000,
      buckets: STAGE_BUCKETS,
    });
  } catch {
    // Metrics are diagnostics only.
  }
}
