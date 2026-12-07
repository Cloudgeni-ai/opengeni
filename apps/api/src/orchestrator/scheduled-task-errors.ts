/**
 * Errors of the Postgres orchestrator's schedule path that the HTTP layer
 * maps. Kept free of imports so the API's error mapping can name them without
 * loading the orchestrator on the default (Temporal-only) path.
 */

export const SCHEDULED_TASK_ORCHESTRATION_UNAVAILABLE_CODE =
  "scheduled_task_orchestration_grant_missing";

/**
 * The Postgres engine is this install's only scheduler, but its database role
 * may not run the scheduled-task tick yet (migration 1875 withholds the grant;
 * the following Opengeni release grants it). An active schedule would never
 * fire, so the write is refused instead of accepted silently.
 */
export class ScheduledTaskOrchestrationUnavailableError extends Error {
  readonly code = SCHEDULED_TASK_ORCHESTRATION_UNAVAILABLE_CODE;

  constructor(readonly taskId: string) {
    super(
      "Scheduled tasks cannot run on this Opengeni install yet: it runs without Temporal " +
        "(OPENGENI_ORCHESTRATOR=postgres), and its database has not received the scheduled-task " +
        "grant migration that follows migration 1875. Upgrade Opengeni to the release that " +
        "contains it; paused and manual tasks can still be saved.",
    );
    this.name = "ScheduledTaskOrchestrationUnavailableError";
  }
}

/** Whether `error`, or the cause it wraps, is a ScheduledTaskOrchestrationUnavailableError. */
export function scheduledTaskOrchestrationUnavailable(
  error: unknown,
): ScheduledTaskOrchestrationUnavailableError | null {
  for (let current = error, depth = 0; current && depth < 4; depth += 1) {
    if (
      current instanceof Error &&
      (current as { code?: unknown }).code === SCHEDULED_TASK_ORCHESTRATION_UNAVAILABLE_CODE
    ) {
      return current as ScheduledTaskOrchestrationUnavailableError;
    }
    current = current instanceof Error ? current.cause : undefined;
  }
  return null;
}
