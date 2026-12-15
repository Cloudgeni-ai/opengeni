import {
  ParentClosePolicy,
  WorkflowIdReusePolicy,
  log,
  proxyActivities,
  startChild,
  workflowInfo,
} from "@temporalio/workflow";
import { WORKFLOW_ACTIVITY_OPTIONS } from "@opengeni/core/workflow-activity-options";
import type { BrowserDeadlineCheckpointTarget } from "@opengeni/db";
import type * as activities from "../activities";

const inventory = proxyActivities<Pick<typeof activities, "listDueBrowserCheckpoints">>(
  WORKFLOW_ACTIVITY_OPTIONS.listDueBrowserCheckpoints,
);
const checkpoint = proxyActivities<Pick<typeof activities, "checkpointBrowserBeforeDeadline">>(
  WORKFLOW_ACTIVITY_OPTIONS.checkpointBrowserBeforeDeadline,
);

export async function browserDeadlineCheckpointWorkflow(target: BrowserDeadlineCheckpointTarget) {
  return await checkpoint.checkpointBrowserBeforeDeadline(target);
}

/** Runs from the existing lease-sweep dispatch. Inventory never performs provider
 * I/O; each exact browser has an independent durable capture/cleanup child.
 * Provider-deadline saves and idle saves (prepared by the lease reaper) share it. */
export async function browserDeadlineCheckpointSweepWorkflow(): Promise<void> {
  const targets = await inventory.listDueBrowserCheckpoints();
  await Promise.all(
    targets.map(async (target) => {
      try {
        await startChild(browserDeadlineCheckpointWorkflow, {
          // One id shape for both reasons: the id never depends on fields an
          // older worker strips, so replay is deterministic across a rolling
          // deploy. An idle and a deadline save of one controller generation
          // are mutually exclusive in the database anyway.
          workflowId: `browser-deadline:${target.browserSessionId}:${target.leaseEpoch}:${target.controllerGeneration}`,
          taskQueue: workflowInfo().taskQueue,
          workflowIdReusePolicy: WorkflowIdReusePolicy.ALLOW_DUPLICATE,
          parentClosePolicy: ParentClosePolicy.ABANDON,
          args: [target],
        });
      } catch (error) {
        if (error instanceof Error && error.name === "WorkflowExecutionAlreadyStartedError") return;
        // Another sweep retries start; it cannot retire the browser's authority.
        log.warn("browser deadline checkpoint child start deferred", {
          browserSessionId: target.browserSessionId,
          error: error instanceof Error ? error.name : "unknown",
        });
      }
    }),
  );
}
