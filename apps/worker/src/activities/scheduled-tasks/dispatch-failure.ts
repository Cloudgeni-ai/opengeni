import {
  type Database,
  ObsoleteScheduledTaskFire,
  SCHEDULED_TASK_DISPATCH_EXHAUSTED,
  WorkspaceNotFoundError,
  recordScheduledTaskAdmissionRefusal,
} from "@opengeni/db";
import type { DispatchScheduledTaskRunInput } from "../types";
import { scheduledTaskRunProducerKey } from "./occurrence";
import { notifyOwnerOfUnstartedRun } from "./owner-notice";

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
        await notifyOwnerOfUnstartedRun(tx, run, {
          reason: SCHEDULED_TASK_DISPATCH_EXHAUSTED,
          message:
            "Opengeni could not start this run after several attempts. Open the automation to see the failed run.",
          alreadyTold: (review) => review.state !== "clear",
        });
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
