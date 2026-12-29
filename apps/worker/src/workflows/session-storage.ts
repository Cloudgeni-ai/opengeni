import { proxyActivities } from "@temporalio/workflow";
import { WORKFLOW_ACTIVITY_OPTIONS } from "@opengeni/core/workflow-activity-options";
import type * as activities from "../activities";
import { independentSteps } from "./independent-steps";

// The activities heartbeat on a timer while they run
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

const answersActivity = proxyActivities<Pick<typeof activities, "storeCodeCallAnswers">>(
  WORKFLOW_ACTIVITY_OPTIONS.storeCodeCallAnswers,
);

const eventsActivity = proxyActivities<Pick<typeof activities, "storeTechnicalEvents">>(
  WORKFLOW_ACTIVITY_OPTIONS.storeTechnicalEvents,
);

const historyActivity = proxyActivities<Pick<typeof activities, "storeOldModelHistory">>(
  WORKFLOW_ACTIVITY_OPTIONS.storeOldModelHistory,
);

const toolCallsActivity = proxyActivities<Pick<typeof activities, "storeOldToolCalls">>(
  WORKFLOW_ACTIVITY_OPTIONS.storeOldToolCalls,
);

const commandOutputActivity = proxyActivities<Pick<typeof activities, "storeOldCommandOutput">>(
  WORKFLOW_ACTIVITY_OPTIONS.storeOldCommandOutput,
);

/**
 * One bounded session storage maintenance pass; the Temporal Schedule owns the
 * cadence. A step that fails does not keep the later ones from running.
 */
export async function sessionStorageMaintenanceWorkflow(): Promise<void> {
  const steps = independentSteps();
  await steps.run(() => storageActivity.maintainSessionStorage());
  await steps.run(() => archiveActivity.archiveIdleSessions());
  await steps.run(() => answersActivity.storeCodeCallAnswers());
  await steps.run(() => eventsActivity.storeTechnicalEvents());
  await steps.run(() => historyActivity.storeOldModelHistory());
  await steps.run(() => toolCallsActivity.storeOldToolCalls());
  await steps.run(() => commandOutputActivity.storeOldCommandOutput());
  steps.finish();
}
