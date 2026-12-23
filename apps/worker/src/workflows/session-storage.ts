import { proxyActivities } from "@temporalio/workflow";
import { WORKFLOW_ACTIVITY_OPTIONS } from "@opengeni/core/workflow-activity-options";
import type * as activities from "../activities";
import { independentSteps } from "./independent-steps";

// Both activities heartbeat on a timer while they run
// (withActivityLivenessHeartbeat). The Schedule skips a run while a pass is
// open, so a pass whose worker is lost must end within the heartbeat timeout,
// not the start-to-close timeout, or archiving and storage maintenance stop
// until it does.
const storageActivity = proxyActivities<Pick<typeof activities, "maintainSessionStorage">>(
  WORKFLOW_ACTIVITY_OPTIONS.maintainSessionStorage,
);

const archiveActivity = proxyActivities<Pick<typeof activities, "archiveIdleSessions">>(
  WORKFLOW_ACTIVITY_OPTIONS.archiveIdleSessions,
);

/**
 * One bounded session storage maintenance pass; the Temporal Schedule owns the
 * cadence. Idle chats are archived even when the storage pass fails.
 */
export async function sessionStorageMaintenanceWorkflow(): Promise<void> {
  const steps = independentSteps();
  await steps.run(() => storageActivity.maintainSessionStorage());
  await steps.run(() => archiveActivity.archiveIdleSessions());
  steps.finish();
}
