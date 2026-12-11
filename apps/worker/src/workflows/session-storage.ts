import { proxyActivities } from "@temporalio/workflow";
import type * as activities from "../activities";

// Both activities heartbeat on a timer while they run
// (withActivityLivenessHeartbeat). The Schedule skips a run while a pass is
// open, so a pass whose worker is lost must end within the heartbeat timeout,
// not the start-to-close timeout, or archiving and storage maintenance stop
// until it does.
const storageActivity = proxyActivities<Pick<typeof activities, "maintainSessionStorage">>({
  startToCloseTimeout: "15 minutes",
  heartbeatTimeout: "1 minute",
  retry: { maximumAttempts: 1 },
});

const archiveActivity = proxyActivities<Pick<typeof activities, "archiveIdleSessions">>({
  // The activity keeps its own soft budget below this bound.
  startToCloseTimeout: "60 minutes",
  heartbeatTimeout: "1 minute",
  retry: { maximumAttempts: 1 },
});

/** One bounded session storage maintenance pass; the Temporal Schedule owns the cadence. */
export async function sessionStorageMaintenanceWorkflow(): Promise<void> {
  await storageActivity.maintainSessionStorage();
  await archiveActivity.archiveIdleSessions();
}
