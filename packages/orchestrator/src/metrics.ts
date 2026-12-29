import type { Observability } from "@opengeni/observability";

export type OrchestratorObservability = Partial<
  Pick<
    Observability,
    "observeHistogram" | "warn" | "error" | "info" | "incrementCounter" | "setGauge"
  >
>;

/**
 * A log message carrying its details as `key=value` text. Plain logs print
 * only the message, and structured logs publish only reviewed attribute names
 * (PUBLIC_TELEMETRY_ATTRIBUTE_KEYS in packages/observability), dropping any
 * other key: ids, counts and error descriptions go here. Never user content
 * (an activity's error message, for one: see jobStepErrorFacts).
 */
export function orchestratorLogMessage(
  message: string,
  details: Record<string, string | number | boolean | null | undefined>,
): string {
  const text = Object.entries(details)
    .filter(([, value]) => value !== undefined && value !== null && value !== "")
    .map(([key, value]) => `${key}=${value}`)
    .join(" ");
  return text ? `${message} (${text})` : message;
}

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
 * - `takeover`: what made a session due → a coordinator took over the loop a
 *   crashed or partitioned owner left (lease expiry dominates it, so it is
 *   kept out of `wake_to_loop` and `timer_lateness`).
 * - `settle_to_loop`: a turn settled while its loop was parked → a coordinator
 *   claimed the session again to process the outcome.
 */
const ORCHESTRATOR_STAGE_METRIC = "opengeni_orchestrator_stage_seconds";
export type OrchestratorStage =
  | "wake_to_loop"
  | "loop_to_dispatch"
  | "dispatch_to_start"
  | "timer_lateness"
  | "cancel_to_stop"
  | "takeover"
  | "settle_to_loop";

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
      help: "Postgres orchestrator latency by stage (signal to loop, loop to dispatch, dispatch to turn start, timer lateness, cancel to stop, lease takeover, turn settled to loop).",
      labels: { backend: "postgres", stage },
      value: Math.max(0, durationMs) / 1000,
      buckets: STAGE_BUCKETS,
    });
  } catch {
    // Metrics are diagnostics only.
  }
}

/**
 * Postgres orchestrator events, by a bounded `event` name:
 * `lost_dispatch` (a dispatch committed as lost), `turn_lease_expired`
 * (a turn worker stopped a turn whose lease renewals failed for a lease past its last renewal), `purged_dispatch`,
 * `takeover` (an expired session lease was taken over),
 * `claim_error`, `renew_error`, `turn_renew_error`, `sweep_error`,
 * `read_error` (database failures of those paths), and `session_failed`
 * (one session's run or loop failed; it does not affect readiness).
 */
const ORCHESTRATOR_EVENTS_METRIC = "opengeni_orchestrator_events_total";
export type OrchestratorEvent =
  | "lost_dispatch"
  | "turn_lease_expired"
  | "purged_dispatch"
  | "takeover"
  | "claim_error"
  | "renew_error"
  | "turn_renew_error"
  | "sweep_error"
  | "read_error"
  | "session_failed";

export function countOrchestratorEvent(
  observability: OrchestratorObservability | undefined,
  event: OrchestratorEvent,
  amount = 1,
): void {
  // A zero sample at worker startup makes the first loss visible to increase().
  if (!observability?.incrementCounter || amount < 0) return;
  try {
    observability.incrementCounter({
      name: ORCHESTRATOR_EVENTS_METRIC,
      help: "Postgres orchestrator events: lost and purged turn dispatches, lease takeovers, database errors by path, and failed session runs.",
      labels: { event },
      amount,
    });
  } catch {
    // Metrics are diagnostics only.
  }
}

export const ORCHESTRATOR_PARKED_SESSIONS_METRIC = "opengeni_orchestrator_parked_sessions";
export const ORCHESTRATOR_LISTEN_CONNECTED_METRIC = "opengeni_orchestrator_listen_connected";
export const ORCHESTRATOR_PURGE_BACKLOG_METRIC = "opengeni_orchestrator_purge_backlog";
