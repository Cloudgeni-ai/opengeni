import { deprecatePatch, patched, proxyActivities } from "@temporalio/workflow";
import { WORKFLOW_ACTIVITY_OPTIONS } from "@opengeni/core/workflow-activity-options";
import type * as activities from "../activities";

const reaperActivity = proxyActivities<
  Pick<
    typeof activities,
    | "reapExpiredFileUploads"
    | "maintainRetainedScreenshots"
    | "maintainBrowserStateArtifacts"
    | "recoverVideoGenerationWorkflows"
    | "recoverSessionTitleWorkflows"
    | "recoverRecordingWorkflows"
    | "applyRecordingRetention"
    | "reconcileRecentModelCallFacts"
    | "recordRecentTurnTimingProfiles"
    | "sweepUnusedNangoConnections"
  >
>(WORKFLOW_ACTIVITY_OPTIONS.fileUploadSweep);

/** One bounded provider/DB sweep; the Temporal Schedule owns the cadence. */
export async function fileUploadReaperWorkflow(): Promise<void> {
  await reaperActivity.reapExpiredFileUploads();
  await reaperActivity.maintainRetainedScreenshots();
  await reaperActivity.maintainBrowserStateArtifacts();
  await reaperActivity.recoverVideoGenerationWorkflows();
  // These bounded sweeps have no surviving pre-patch histories. Keep deprecated
  // markers for rolling replay with the previous worker; remove them only after
  // all deployments run this release and non-deprecated histories have closed.
  deprecatePatch("independent-session-title-recovery-v1");
  await reaperActivity.recoverSessionTitleWorkflows();
  deprecatePatch("recording-workflow-recovery-v1");
  await reaperActivity.recoverRecordingWorkflows();
  deprecatePatch("recording-retention-v1");
  await reaperActivity.applyRecordingRetention();
  await reaperActivity.reconcileRecentModelCallFacts();
  if (patched("turn-timing-profiles-v1")) {
    await reaperActivity.recordRecentTurnTimingProfiles();
  }
  // Nothing stays billed in Nango that no Opengeni connection stands for.
  if (patched("nango-connection-sweep-v1")) {
    await reaperActivity.sweepUnusedNangoConnections();
  }
}
