import {
  acknowledgeScheduledTaskScheduleReconciliation,
  deferScheduledTaskScheduleReconciliation,
  listExhaustedScheduledTasks,
  listScheduledTaskScheduleReconciliations,
  parkScheduledTaskScheduleReconciliation,
  QUEUE_DUE_WAKE_TRIGGERS,
  queueEarliestDueInMs,
  retireExhaustedScheduledTask,
  sessionListChangesFor,
  type Database,
} from "@opengeni/db";
import type { ScheduledTask } from "@opengeni/contracts";
import { ScheduledTaskScheduleRejectedError } from "@opengeni/core";
import type { EventBus } from "@opengeni/events";
import type { Observability } from "@opengeni/observability";
import {
  reviewScheduledTaskBlockerInventory,
  type CardTrialUsedUp,
} from "./scheduled-task-blockers";
import { errorMessage } from "@opengeni/contracts/values";
import { queueWakeTriggersReady, startWakeablePump } from "./queue-wake-pump";

/**
 * The longest an idle lifecycle pump waits while it hears hints. Runs
 * finishing, tasks changing and reconciliation times hint (migration 1714);
 * a schedule that only the clock exhausts (a day after its end) waits for this.
 */
const SCHEDULED_TASK_LIFECYCLE_IDLE_MAX_MS = 5 * 60_000;
/**
 * Hints only shorten an idle wait: a pass reads the whole lifecycle
 * inventory and every replica hears every finished run, so passes come no
 * more often than the old 30 s poll, however many runs finish.
 */
export const SCHEDULED_TASK_LIFECYCLE_WAKE_GAP_MS = 30_000;
/** Spreads replicas woken by the same hints, so they don't review at once. */
export const SCHEDULED_TASK_LIFECYCLE_WAKE_JITTER_MS = 5_000;

type Dependencies = {
  db: Database;
  sync(task: Pick<ScheduledTask, "id" | "workspaceId" | "temporalScheduleId">): Promise<void>;
  /** Enables blocked-schedule review: self-pause and the owner notice it posts. */
  bus?: EventBus;
  /** Lets that review pause a schedule that keeps failing for want of a verified card. */
  cardTrialUsedUp?: CardTrialUsedUp;
  observability?: Pick<Observability, "error"> &
    Partial<Pick<Observability, "warn" | "incrementCounter">>;
};

/**
 * One lifecycle pass. True when more may be due at once: a full inventory
 * page or a review that failed (a failed reconciliation sets its own retry).
 */
export async function reconcileExhaustedScheduledTasks(deps: Dependencies): Promise<boolean> {
  let more = false;
  // Review before retiring, so a schedule's failed last run is told to its
  // owner in the same pass (retirement waits for that review), and before
  // Temporal reconciliation, so a schedule that paused itself stops firing.
  if (deps.bus) {
    more = await reviewScheduledTaskBlockerInventory({
      db: deps.db,
      bus: deps.bus,
      observability: deps.observability,
      cardTrialUsedUp: deps.cardTrialUsedUp,
    });
  }
  const exhausted = await listExhaustedScheduledTasks(deps.db);
  for (const candidate of exhausted) {
    await retireExhaustedScheduledTask(deps.db, candidate.workspace_id, candidate.id);
  }
  const reconciliations = await listScheduledTaskScheduleReconciliations(deps.db);
  for (const pending of reconciliations) {
    try {
      // The synchronizer takes the shared external-write lock and rereads the
      // current task, including edits/deletion committed since retirement.
      await deps.sync({
        id: pending.task_id,
        workspaceId: pending.workspace_id,
        temporalScheduleId: pending.temporal_schedule_id,
      });
      await acknowledgeScheduledTaskScheduleReconciliation(
        deps.db,
        pending.workspace_id,
        pending.id,
      );
    } catch (error) {
      if (error instanceof ScheduledTaskScheduleRejectedError) {
        // Retrying the same schedule every minute fails the same way: park
        // it (retried rarely), said once per try, until a change to the
        // task's schedule or status queues it again.
        await parkScheduledTaskScheduleReconciliation(
          deps.db,
          pending.workspace_id,
          pending.id,
        ).catch(() =>
          deferScheduledTaskScheduleReconciliation(deps.db, pending.workspace_id, pending.id),
        );
        deps.observability?.warn?.(
          "Scheduled task schedule rejected; retried rarely until it changes",
          {
            taskId: pending.task_id,
            error: errorMessage(error),
          },
        );
        continue;
      }
      await deferScheduledTaskScheduleReconciliation(deps.db, pending.workspace_id, pending.id);
      deps.observability?.error("Exhausted schedule reconciliation will retry", {
        taskId: pending.task_id,
        error: errorMessage(error),
      });
    }
  }
  return more || exhausted.length >= 32 || reconciliations.length >= 32;
}

export function startScheduledTaskLifecyclePump(
  deps: Dependencies,
  intervalMs = 30_000,
): () => Promise<void> {
  return startWakeablePump({
    name: "scheduled_task_lifecycle",
    queues: ["scheduled_task_lifecycle"],
    source: sessionListChangesFor(deps.db),
    intervalMs,
    idleMaxMs: SCHEDULED_TASK_LIFECYCLE_IDLE_MAX_MS,
    minWakeGapMs: SCHEDULED_TASK_LIFECYCLE_WAKE_GAP_MS,
    wakeJitterMs: SCHEDULED_TASK_LIFECYCLE_WAKE_JITTER_MS,
    hintsReady: queueWakeTriggersReady(deps.db, QUEUE_DUE_WAKE_TRIGGERS.scheduled_task_lifecycle),
    earliestDueInMs: () => queueEarliestDueInMs(deps.db, "scheduled_task_lifecycle"),
    observability: deps.observability,
    pass: async () => {
      try {
        return await reconcileExhaustedScheduledTasks(deps);
      } catch (error) {
        deps.observability?.error("Exhausted schedule inventory failed", {
          error: errorMessage(error),
        });
        return "failed";
      }
    },
  });
}
