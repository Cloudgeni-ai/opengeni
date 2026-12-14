import { continueAsNew, proxyActivities, sleep, workflowInfo } from "@temporalio/workflow";
import { WORKFLOW_ACTIVITY_OPTIONS } from "@opengeni/core/workflow-activity-options";
import type { AccountDeletionWorkHandle } from "../activities/account-deletion";
import type { advanceAccountDeletion } from "../activities";

const activities = proxyActivities<{ advanceAccountDeletion: typeof advanceAccountDeletion }>(
  WORKFLOW_ACTIVITY_OPTIONS.advanceAccountDeletion,
);

export async function accountDeletionWorkflow(input: AccountDeletionWorkHandle): Promise<void> {
  for (let step = 0; step < 100; step++) {
    const result = await activities.advanceAccountDeletion(input);
    if (result.done) return;
    if (result.waitMs > 0) await sleep(result.waitMs);
    if (workflowInfo().continueAsNewSuggested) break;
  }
  await continueAsNew<typeof accountDeletionWorkflow>(input);
}
