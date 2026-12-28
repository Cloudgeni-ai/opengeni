import { ActivityCancellationType, proxyActivities } from "@temporalio/workflow";
import { WORKFLOW_ACTIVITY_OPTIONS } from "@opengeni/core/workflow-activity-options";
import type * as activities from "../activities";
import type { RigVerificationWorkflowInput } from "../activities/rig-verification/activities";

const rigVerificationActivities = proxyActivities<
  Pick<typeof activities, "verifyRigChange" | "verifyRigVersion">
>({
  ...WORKFLOW_ACTIVITY_OPTIONS.verifyRig,
  cancellationType: ActivityCancellationType.WAIT_CANCELLATION_COMPLETED,
});

export type { RigVerificationWorkflowInput };

export async function rigVerificationWorkflow(input: RigVerificationWorkflowInput): Promise<void> {
  if (input.changeId) {
    await rigVerificationActivities.verifyRigChange({
      workspaceId: input.workspaceId,
      changeId: input.changeId,
    });
    return;
  }
  if (input.versionId) {
    await rigVerificationActivities.verifyRigVersion({
      workspaceId: input.workspaceId,
      versionId: input.versionId,
    });
  }
}
