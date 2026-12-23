import { fatalErrorLogCause } from "./failure-diagnostic";
import type { Observability } from "./observability";

export const PUBLIC_STARTUP_DEPENDENCIES = new Set([
  "Modal private-registry image",
  "NATS",
  "PostgreSQL runtime posture",
  "Postgres orchestrator",
  "Temporal",
  "Temporal client",
  "Temporal schedule (file upload reaper)",
  "Temporal schedule (sandbox reaper)",
  "Temporal schedule (session-workflow wake dispatcher)",
  "Temporal schedule (site auth maintenance)",
]);

export type StartupDependencyRetryEvent = {
  label: string;
  attempt: number;
  attempts: number;
  delayMs: number;
  error: unknown;
};

export function logStartupDependencyRetry(
  observability: Observability,
  event: StartupDependencyRetryEvent,
): void {
  const dependency = PUBLIC_STARTUP_DEPENDENCIES.has(event.label) ? event.label : "Dependency";
  // Closed class and code only: a driver's message can carry a host or a credential.
  const cause = fatalErrorLogCause(event.error, new Map());
  observability.warn(
    `Startup dependency ${dependency} check failed; retrying (${event.attempt}/${event.attempts} in ${event.delayMs}ms); cause_class=${cause.kind}; cause_code=${cause.code}`,
    {
      dependency,
      attempt: event.attempt,
      attempts: event.attempts,
      delayMs: event.delayMs,
      errorClass: "StartupDependencyError",
      errorCode: "startup_dependency_retry",
      origin: "observability",
    },
  );
}

export type StartupDependencyWaitingEvent = { label: string; waitedMs: number };

/** A dependency that has neither answered nor failed yet, so no retry line is coming. */
export function logStartupDependencyWaiting(
  observability: Observability,
  event: StartupDependencyWaitingEvent,
): void {
  const dependency = PUBLIC_STARTUP_DEPENDENCIES.has(event.label) ? event.label : "Dependency";
  observability.warn(
    `Startup dependency ${dependency} has not answered for ${Math.round(event.waitedMs / 1000)}s; still waiting. Check that it is running and that its address and credentials are right`,
    {
      dependency,
      errorClass: "StartupDependencyError",
      errorCode: "startup_dependency_waiting",
      origin: "observability",
    },
  );
}
