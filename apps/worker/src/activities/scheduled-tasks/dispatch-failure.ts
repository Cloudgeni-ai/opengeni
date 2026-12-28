import {
  type Database,
  ObsoleteScheduledTaskFire,
  SCHEDULED_TASK_DISPATCH_EXHAUSTED,
  WorkspaceNotFoundError,
  recordScheduledTaskAdmissionRefusal,
  reviewScheduledTaskBlockers,
} from "@opengeni/db";
import type { DispatchScheduledTaskRunInput } from "../types";
import { scheduledTaskRunProducerKey } from "./occurrence";

/** Records that every attempt to start a run failed, and tells the schedule's owner. */
export async function recordScheduledTaskDispatchFailure(
  db: Database,
  input: Extract<DispatchScheduledTaskRunInput, { triggerType: "scheduled" | "event" }>,
): Promise<void> {
  try {
    await recordScheduledTaskAdmissionRefusal(db, {
      ...(input.triggerType === "scheduled" ? { clockRevision: input.clockRevision ?? 0 } : {}),
      workspaceId: input.workspaceId,
      taskId: input.taskId,
      triggerType: input.triggerType,
      producerKey: scheduledTaskRunProducerKey(input),
      reason: SCHEDULED_TASK_DISPATCH_EXHAUSTED,
      retryable: true,
      onRecorded: async (tx, run, ownerSubjectId) => {
        if (ownerSubjectId === null) return;
        // Reuse the blocker receipt and its owner inbox notice. Commit
        // them with the run, so a later fire or an older API reviewer
        // cannot supersede the failure before the owner is told.
        await reviewScheduledTaskBlockers(tx, run.workspaceId, run.taskId, ({ review }) =>
          review && review.state !== "clear"
            ? { kind: "none", reviewedRunId: review.state === "notified" ? run.id : null }
            : {
                kind: "block",
                state: "notified",
                reason: SCHEDULED_TASK_DISPATCH_EXHAUSTED,
                message: `Opengeni could not start this run after several attempts. Open the automation to see the failed run.${
                  input.triggerType === "event"
                    ? " The event that started it wasn't handled and isn't tried again."
                    : ""
                }`,
                blockedRunId: run.id,
                blockedSince: new Date(run.createdAt),
                reviewedRunId: run.id,
                notice: null,
                requireInboxNotice: true,
              },
        );
      },
    });
  } catch (error) {
    if (error instanceof ObsoleteScheduledTaskFire) return;
    // A workspace deleted while dispatch was retrying has no run history.
    if (!(error instanceof WorkspaceNotFoundError && error.workspaceId === input.workspaceId)) {
      throw error;
    }
  }
}
