import type { ScheduledTaskRun } from "@opengeni/contracts";
import {
  type Database,
  type ScheduledTaskBlockerReview,
  reviewScheduledTaskBlockers,
} from "@opengeni/db";

/**
 * Tells the owner, in the inbox, why this run could not start. Call it in the
 * transaction that records the run, so a later run or an older API reviewer
 * cannot supersede the failure before the owner is told. It never pauses the
 * automation. `alreadyTold` keeps one notice per episode.
 */
export async function notifyOwnerOfUnstartedRun(
  tx: Database,
  run: ScheduledTaskRun,
  input: {
    reason: string;
    message: string;
    alreadyTold: (review: ScheduledTaskBlockerReview) => boolean;
  },
): Promise<void> {
  await reviewScheduledTaskBlockers(tx, run.workspaceId, run.taskId, ({ review }) =>
    review && input.alreadyTold(review)
      ? { kind: "none", reviewedRunId: review.state === "notified" ? run.id : null }
      : {
          kind: "block",
          state: "notified",
          reason: input.reason,
          message: `${input.message}${
            run.triggerType === "event"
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
}
