import { proxyActivities } from "@temporalio/workflow";
import { WORKFLOW_ACTIVITY_OPTIONS } from "@opengeni/core/workflow-activity-options";
import type * as activities from "../activities";

const indexing = proxyActivities<Pick<typeof activities, "indexKnowledge">>(
  WORKFLOW_ACTIVITY_OPTIONS.indexKnowledge,
);

/** Rebuild derived search projections; this is not a source-ingestion task. */
export async function knowledgeIndexingWorkflow(): Promise<void> {
  await indexing.indexKnowledge();
}
