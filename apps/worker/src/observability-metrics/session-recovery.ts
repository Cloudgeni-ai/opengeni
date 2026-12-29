import { errorMessage } from "@opengeni/contracts/values";
import type { Observability } from "@opengeni/observability";
import { nonnegativeFinite } from "./values";

export type SessionRecoveryBacklogStateSummary = {
  /** Every durable recovering session in this state with no active attempt. */
  count: number;
  /** Of those, sessions still inside the backoff their recovery request recorded. */
  scheduled: number;
  /** Seconds the single oldest candidate has been past its recovery due time; 0 when none is. */
  oldestOverdueSeconds: number;
};

export type SessionRecoveryBacklog = {
  quiescence_missing: SessionRecoveryBacklogStateSummary;
  projection_stale: SessionRecoveryBacklogStateSummary;
};

export function recordSessionRecoveryBacklogGauges(
  observability: Observability,
  backlog: SessionRecoveryBacklog,
): void {
  for (const state of ["quiescence_missing", "projection_stale"] as const) {
    const summary = backlog[state];
    observability.setGauge({
      name: "opengeni_session_recovery_backlog",
      help: "Current durable recovering-session obligations with no active attempt, by bounded reconciliation state. Includes sessions legitimately sleeping in their recorded recovery backoff.",
      labels: { state },
      value: nonnegativeFinite(summary.count),
    });
    observability.setGauge({
      name: "opengeni_session_recovery_scheduled",
      help: "Durable recovering sessions still inside the recovery backoff (provider Retry-After or connectivity pacing) their recovery request recorded, by bounded reconciliation state.",
      labels: { state },
      value: nonnegativeFinite(summary.scheduled),
    });
    observability.setGauge({
      name: "opengeni_session_recovery_oldest_overdue_seconds",
      help: "Seconds the single oldest durable recovering session with no active attempt has been past its recovery due time, by bounded reconciliation state; 0 when none is overdue.",
      labels: { state },
      value: nonnegativeFinite(summary.oldestOverdueSeconds),
    });
  }
}

/** How often the control worker re-reads the durable recovery aggregate. */
export const SESSION_RECOVERY_MONITOR_INTERVAL_MS = 60_000;

export function startSessionRecoveryMonitor(input: {
  observability: Observability;
  read: () => Promise<SessionRecoveryBacklog>;
  intervalMs?: number;
  now?: () => number;
}): { close: () => Promise<void> } {
  const intervalMs = input.intervalMs ?? SESSION_RECOVERY_MONITOR_INTERVAL_MS;
  const now = input.now ?? Date.now;
  const startedAt = now();
  let lastSuccessAt: number | null = null;
  let lastReadSucceeded = false;
  let stopped = false;
  let running: Promise<void> | null = null;
  const recordStatus = () => {
    const observedAt = now();
    const successAgeMs = observedAt - (lastSuccessAt ?? startedAt);
    const set = (name: string, help: string, value: number) =>
      input.observability.setGauge({ name, help, value });
    set(
      "opengeni_session_recovery_monitor_last_read_success",
      "Whether the latest durable session-recovery aggregate read completed successfully.",
      lastReadSucceeded ? 1 : 0,
    );
    set(
      "opengeni_session_recovery_monitor_last_success_timestamp_seconds",
      "Unix timestamp of the latest successful durable session-recovery aggregate read, or zero before one succeeds.",
      lastSuccessAt === null ? 0 : lastSuccessAt / 1_000,
    );
    set(
      "opengeni_session_recovery_monitor_fresh",
      "Whether durable session-recovery backlog gauges have a successful read within three monitor intervals.",
      lastReadSucceeded && lastSuccessAt !== null && successAgeMs <= intervalMs * 3 ? 1 : 0,
    );
  };
  const refresh = () => {
    recordStatus();
    if (stopped || running) return;
    running = input
      .read()
      .then((backlog) => {
        recordSessionRecoveryBacklogGauges(input.observability, backlog);
        lastSuccessAt = now();
        lastReadSucceeded = true;
        recordStatus();
      })
      .catch((error) => {
        lastReadSucceeded = false;
        recordStatus();
        input.observability.warn("session recovery monitor: durable aggregate read failed", {
          error: errorMessage(error),
        });
      })
      .finally(() => {
        running = null;
      });
  };
  refresh();
  const timer = setInterval(refresh, intervalMs);
  timer.unref?.();
  return {
    close: async () => {
      stopped = true;
      clearInterval(timer);
      await running;
    },
  };
}
