import { proxyActivities } from "@temporalio/workflow";
import { WORKFLOW_ACTIVITY_OPTIONS } from "@opengeni/core/workflow-activity-options";
import type * as activities from "../activities";
import type {
  ArchivedSessionRequest,
  SessionArchiveRestoreRequest,
} from "../activities/session-archive";

const stopActivity = proxyActivities<Pick<typeof activities, "stopArchivedSessionWork">>(
  WORKFLOW_ACTIVITY_OPTIONS.stopArchivedSessionWork,
);

const storeActivity = proxyActivities<Pick<typeof activities, "storeArchivedSession">>(
  WORKFLOW_ACTIVITY_OPTIONS.storeArchivedSession,
);

/**
 * Started with a delay when a person archives a chat, so it runs when the
 * undo window ends: stops what still runs in the chat and stores it. An
 * undone Archive makes both steps do nothing.
 */
export async function sessionArchiveRequestWorkflow(input: ArchivedSessionRequest): Promise<void> {
  const { pending } = await stopActivity.stopArchivedSessionWork(input);
  if (!pending) return;
  try {
    await storeActivity.storeArchivedSession(input);
  } catch {
    // The maintenance pass is the backstop for a chat that is slow to settle.
  }
}

const restoreActivity = proxyActivities<Pick<typeof activities, "restoreArchivedSessions">>(
  WORKFLOW_ACTIVITY_OPTIONS.restoreArchivedSessions,
);

/**
 * Started when someone restores an archived chat whose content is in
 * long-term storage: puts that content back, chat by chat, and makes them
 * live again. Restoring one that is live already does nothing.
 */
export async function sessionArchiveRestoreWorkflow(
  input: SessionArchiveRestoreRequest,
): Promise<void> {
  await restoreActivity.restoreArchivedSessions(input);
}
