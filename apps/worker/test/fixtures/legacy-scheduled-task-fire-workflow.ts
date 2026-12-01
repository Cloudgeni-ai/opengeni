import {
  ActivityFailure,
  deprecatePatch,
  patched,
  proxyActivities,
  workflowInfo,
} from "@temporalio/workflow";

// Exact scheduled fire workflow before start pacing (scheduled-task-start-
// pacing-v1). Keep this fixture frozen: it records the history an in-flight
// fire from the previous release replays on the current one.
type Dispatch = { workspaceId: string; taskId: string; producerKey: string; triggerType: string };

const scheduledTaskActivity = proxyActivities<{
  dispatchScheduledTaskRun(input: Dispatch): Promise<unknown>;
}>({
  startToCloseTimeout: "2 minutes",
  retry: {
    initialInterval: "1 second",
    backoffCoefficient: 2,
    maximumInterval: "30 seconds",
    maximumAttempts: 5,
  },
});

const scheduledTaskFailureActivity = proxyActivities<{
  recordScheduledTaskDispatchFailure(input: Dispatch): Promise<void>;
}>({ startToCloseTimeout: "2 minutes" });

export async function scheduledTaskFireWorkflow(input: {
  accountId: string;
  workspaceId: string;
  taskId: string;
  triggerType: "scheduled" | "event";
}): Promise<void> {
  deprecatePatch("scheduled-task-manual-initiator-v1");
  const dispatch = {
    workspaceId: input.workspaceId,
    taskId: input.taskId,
    producerKey: workflowInfo().workflowId,
    triggerType: input.triggerType,
  };
  try {
    await scheduledTaskActivity.dispatchScheduledTaskRun(dispatch);
  } catch (error) {
    if (
      error instanceof ActivityFailure &&
      error.retryState === "MAXIMUM_ATTEMPTS_REACHED" &&
      patched("scheduled-task-dispatch-exhaustion-receipt-v1")
    ) {
      await scheduledTaskFailureActivity.recordScheduledTaskDispatchFailure(dispatch);
    }
    throw error;
  }
}
