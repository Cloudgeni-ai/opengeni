import type { SessionEventAppendPhaseObservation } from "@opengeni/db";
import type { Observability } from "@opengeni/observability";
import { STREAM_IO_BUCKETS } from "./streaming";

/** Latency of the durable `appendSessionEvents` DB write — the write path. A p99
 *  climb here is our Postgres, not the model or NATS. */
export function recordSessionEventAppendLatency(
  observability: Observability,
  input: { durationSeconds: number },
): void {
  observability.observeHistogram({
    name: "opengeni_session_event_append_seconds",
    help: "Duration in seconds of an appendSessionEvents DB write (the durable write path).",
    buckets: STREAM_IO_BUCKETS,
    value: input.durationSeconds,
  });
}

export function sessionEventBatchSizeClass(eventCount: number): string {
  if (!Number.isFinite(eventCount) || eventCount <= 0) return "unknown";
  if (eventCount === 1) return "1";
  if (eventCount <= 5) return "2-5";
  if (eventCount <= 10) return "6-10";
  if (eventCount <= 25) return "11-25";
  if (eventCount <= 50) return "26-50";
  return "51+";
}

/** Bounded database-phase attribution for exact-attempt event appends. */
export function recordSessionEventAppendPhase(
  observability: Observability,
  observation: SessionEventAppendPhaseObservation,
): void {
  observability.observeHistogram({
    name: "opengeni_session_event_append_phase_seconds",
    help: "Duration of one bounded database phase in an exact-attempt session event append.",
    buckets: STREAM_IO_BUCKETS,
    labels: {
      path: "turn_attempt",
      event_class: observation.eventClass,
      batch_size_class: sessionEventBatchSizeClass(observation.eventCount),
      phase: observation.phase,
      outcome: observation.outcome,
    },
    value: Math.max(0, observation.durationSeconds),
  });
}

/** Latency of the best-effort NATS live fan-out — the delivery path. A p99 climb
 *  here (with append healthy) is delivery, not the write path. */
export function recordSessionEventPublishLatency(
  observability: Observability,
  input: { durationSeconds: number },
): void {
  observability.observeHistogram({
    name: "opengeni_session_event_publish_seconds",
    help: "Duration in seconds of the best-effort NATS live fan-out publish (the delivery path).",
    buckets: STREAM_IO_BUCKETS,
    value: input.durationSeconds,
  });
}
