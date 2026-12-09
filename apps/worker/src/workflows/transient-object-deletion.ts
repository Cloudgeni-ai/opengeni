import { proxyActivities } from "@temporalio/workflow";
import { WORKFLOW_ACTIVITY_OPTIONS } from "@opengeni/core/workflow-activity-options";
import type * as activities from "../activities";

export type TransientObjectDeletionWorkflowInput = {
  workspaceId: string;
  objectKeys: string[];
};

const deletionActivity = proxyActivities<Pick<typeof activities, "deleteTransientObjects">>(
  WORKFLOW_ACTIVITY_OPTIONS.deleteTransientObjects,
);

/**
 * Deletes objects a request staged in storage but may not get to clean up
 * itself. The caller starts it with a start delay, so it runs once the
 * objects can no longer be in use; deleting an object that is already gone
 * succeeds.
 */
export async function transientObjectDeletionWorkflow(
  input: TransientObjectDeletionWorkflowInput,
): Promise<void> {
  await deletionActivity.deleteTransientObjects(input);
}
