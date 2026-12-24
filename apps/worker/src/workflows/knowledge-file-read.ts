import { proxyActivities } from "@temporalio/workflow";
import { WORKFLOW_ACTIVITY_OPTIONS } from "@opengeni/core/workflow-activity-options";
import type * as activities from "../activities";

export type KnowledgeFileReadWorkflowInput = {
  workspaceId: string;
  fileId: string;
  readId: string;
  parserVersion: string;
};

const readActivity = proxyActivities<Pick<typeof activities, "readKnowledgeFile">>(
  WORKFLOW_ACTIVITY_OPTIONS.readKnowledgeFile,
);

/** Reads the text of one file for a request that waits for it in object storage. */
export async function knowledgeFileReadWorkflow(
  input: KnowledgeFileReadWorkflowInput,
): Promise<void> {
  await readActivity.readKnowledgeFile(input);
}
