import type { ScheduledTaskRun } from "@opengeni/contracts";
import {
  type Database,
  type ScheduledTaskBlockerFacts,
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
    alreadyTold: (
      review: ScheduledTaskBlockerReview,
      task: ScheduledTaskBlockerFacts["task"],
    ) => boolean;
  },
): Promise<void> {
  await reviewScheduledTaskBlockers(tx, run.workspaceId, run.taskId, ({ task, review, runs }) => {
    // Runs started together are recorded in any order, so this one may not be
    // the newest. Reviewing the newest, refused for the same reason, keeps the
    // API from judging it again and pausing the automation.
    const newest = runs[0]?.admissionRefusal?.reason === input.reason ? runs[0].id : run.id;
    return review && input.alreadyTold(review, task)
      ? { kind: "none", reviewedRunId: review.state === "notified" ? newest : null }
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
          reviewedRunId: newest,
          notice: null,
          requireInboxNotice: true,
        };
  });
}
