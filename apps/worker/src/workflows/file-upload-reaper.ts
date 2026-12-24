import { deprecatePatch, patched, proxyActivities } from "@temporalio/workflow";
import { WORKFLOW_ACTIVITY_OPTIONS } from "@opengeni/core/workflow-activity-options";
import type * as activities from "../activities";
import { independentSteps } from "./independent-steps";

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
    | "settleEndedRigVerifications"
  >
>(WORKFLOW_ACTIVITY_OPTIONS.fileUploadSweep);

/**
 * One bounded provider/DB sweep; the Temporal Schedule owns the cadence. The
 * sweeps are independent: one that fails does not stop the ones after it.
 */
export async function fileUploadReaperWorkflow(): Promise<void> {
  const sweeps = independentSteps();
  await sweeps.run(() => reaperActivity.reapExpiredFileUploads());
  await sweeps.run(() => reaperActivity.maintainRetainedScreenshots());
  await sweeps.run(() => reaperActivity.maintainBrowserStateArtifacts());
  await sweeps.run(() => reaperActivity.recoverVideoGenerationWorkflows());
  // These bounded sweeps have no surviving pre-patch histories. Keep deprecated
  // markers for rolling replay with the previous worker; remove them only after
  // all deployments run this release and non-deprecated histories have closed.
  deprecatePatch("independent-session-title-recovery-v1");
  await sweeps.run(() => reaperActivity.recoverSessionTitleWorkflows());
  deprecatePatch("recording-workflow-recovery-v1");
  await sweeps.run(() => reaperActivity.recoverRecordingWorkflows());
  deprecatePatch("recording-retention-v1");
  await sweeps.run(() => reaperActivity.applyRecordingRetention());
  await sweeps.run(() => reaperActivity.reconcileRecentModelCallFacts());
  if (patched("turn-timing-profiles-v1")) {
    await sweeps.run(() => reaperActivity.recordRecentTurnTimingProfiles());
  }
  // Nothing stays billed in Nango that no Opengeni connection stands for.
  if (patched("nango-connection-sweep-v1")) {
    await sweeps.run(() => reaperActivity.sweepUnusedNangoConnections());
  }
  // A verification whose run was lost becomes `failed`, so it can run again.
  if (patched("rig-verification-settle-v1")) {
    await sweeps.run(() => reaperActivity.settleEndedRigVerifications());
  }
  sweeps.finish();
}
