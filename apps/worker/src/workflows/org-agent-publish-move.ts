import { isCancellation, proxyActivities, sleep } from "@temporalio/workflow";
import { WORKFLOW_ACTIVITY_OPTIONS } from "@opengeni/core/workflow-activity-options";
import type * as activities from "../activities";
import type {
  OrgAgentPublishMoveCursor,
  OrgAgentPublishMoveInput,
} from "../activities/org-agent-publish-move";
import {
  DEFERRED_RETRY_INITIAL_MS,
  DEFERRED_RETRY_LIMIT_MS,
  DEFERRED_RETRY_MAX_MS,
} from "./org-agent-publish-move-contract";

const moveActivity = proxyActivities<
  Pick<typeof activities, "beginOrgAgentPublishMove" | "moveOrgAgentChatsBatch">
>(WORKFLOW_ACTIVITY_OPTIONS.orgAgentPublishMove);
const finishActivity = proxyActivities<Pick<typeof activities, "finishOrgAgentPublishMove">>(
  WORKFLOW_ACTIVITY_OPTIONS.finishOrgAgentPublishMove,
);

/**
 * A publish that moves running chats (started by the API with the publish
 * operation's id): moves every chat of the agent to the published version in
 * batches. Chats busy with a turn or waiting on a person, and chats whose move
 * failed, are moved on later scans; the operation records the moved and failed
 * counts. A move that fails for good ends its operation as failed: nothing
 * starts it again, so it would otherwise read as running for ever.
 */
export async function orgAgentPublishMoveWorkflow(input: OrgAgentPublishMoveInput): Promise<void> {
  try {
    await moveChats(input);
  } catch (error) {
    if (isCancellation(error)) throw error;
    await finishActivity.finishOrgAgentPublishMove({
      ...input,
      status: "failed",
      remainingDeferred: 0,
    });
    throw error;
  }
}

async function moveChats(input: OrgAgentPublishMoveInput): Promise<void> {
  const start = await moveActivity.beginOrgAgentPublishMove(input);
  if (!start.proceed) return;
  if (!start.moveRunningChats) {
    await finishActivity.finishOrgAgentPublishMove({
      ...input,
      status: "succeeded",
      remainingDeferred: 0,
    });
    return;
  }
  const startedAt = Date.now();
  let delayMs = DEFERRED_RETRY_INITIAL_MS;
  let deferred = 0;
  for (;;) {
    // One full scan over the agent's workspaces.
    deferred = 0;
    let cursor: OrgAgentPublishMoveCursor = { workspaceIndex: 0, afterSessionId: null };
    let superseded = false;
    for (;;) {
      const batch = await moveActivity.moveOrgAgentChatsBatch({
        ...input,
        toVersion: start.toVersion,
        cursor,
      });
      deferred += batch.deferred;
      cursor = batch.cursor;
      if (batch.superseded) superseded = true;
      if (batch.done) break;
    }
    if (superseded) {
      // A newer publish moves the chats; this one ends with what it moved and
      // records why it stopped early.
      await finishActivity.finishOrgAgentPublishMove({
        ...input,
        status: "succeeded",
        remainingDeferred: 0,
        failureReason: "superseded",
      });
      return;
    }
    if (deferred === 0) break;
    if (Date.now() - startedAt + delayMs > DEFERRED_RETRY_LIMIT_MS) break;
    await sleep(delayMs);
    delayMs = Math.min(delayMs * 2, DEFERRED_RETRY_MAX_MS);
  }
  await finishActivity.finishOrgAgentPublishMove({
    ...input,
    status: deferred === 0 ? "succeeded" : "failed",
    remainingDeferred: deferred,
  });
}
