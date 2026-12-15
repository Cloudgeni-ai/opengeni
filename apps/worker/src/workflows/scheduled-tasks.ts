import {
  ActivityFailure,
  deprecatePatch,
  patched,
  sleep,
  workflowInfo,
} from "@temporalio/workflow";
import { SCHEDULED_TASK_START_MAX_DELAY_LIMIT_MS } from "@opengeni/contracts/values";
import {
  scheduledTaskDispatchInput,
  type ScheduledTaskFireWorkflowInput,
} from "./scheduled-task-input";
import {
  scheduledTaskActivity,
  scheduledTaskFailureActivity,
  scheduledTaskPacingActivity,
} from "./activities";

export {
  scheduledTaskDispatchInput,
  type ScheduledTaskFireWorkflowInput,
} from "./scheduled-task-input";

export async function scheduledTaskFireWorkflow(
  input: ScheduledTaskFireWorkflowInput,
): Promise<void> {
  // Every producer provides the charging identity; the guard for malformed
  // manual histories is retired. Remove this call once no open run carries
  // the non-deprecated marker.
  deprecatePatch("scheduled-task-manual-initiator-v1");
  const dispatch = scheduledTaskDispatchInput(input, workflowInfo().workflowId);
  // Clock schedules due at the same instant start a couple of seconds apart
  // per organization, never more than a minute late (docs/scheduled-task-
  // access.md, "Start pacing"). Event and manual starts are not paced.
  // Rolling back to a release without this patch is not replay-safe for a
  // fire still waiting here (at most the configured cap, 60 s by default).
  if (input.triggerType === "scheduled" && patched("scheduled-task-start-pacing-v1")) {
    let delayMs = 0;
    try {
      ({ delayMs } = await scheduledTaskPacingActivity.reserveScheduledTaskStartSlot({
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        taskId: input.taskId,
      }));
    } catch (error) {
      if (!(error instanceof ActivityFailure)) throw error;
    }
    if (delayMs > 0) await sleep(Math.min(delayMs, SCHEDULED_TASK_START_MAX_DELAY_LIMIT_MS));
  }
  try {
    await scheduledTaskActivity.dispatchScheduledTaskRun(dispatch);
  } catch (error) {
    if (
      (dispatch.triggerType === "scheduled" || dispatch.triggerType === "event") &&
      error instanceof ActivityFailure &&
      error.retryState === "MAXIMUM_ATTEMPTS_REACHED" &&
      patched("scheduled-task-dispatch-exhaustion-receipt-v1")
    ) {
      await scheduledTaskFailureActivity.recordScheduledTaskDispatchFailure(dispatch);
    }
    throw error;
  }
}
