import { sql } from "drizzle-orm";
import { type Database, rawRows, withWorkspaceRls } from "../database";
import { chatsBarredFromNotices } from "../scheduled-task-notice-chats";

const SYNC = "opengeni_private.sync_automation_event_inbox_notice_v1(uuid, text, text, text)";

/** What a notice about an automation's event triggers says; a repeat replaces the last of its kind. */
export type AutomationEventNoticeKind = "trigger" | "throttle" | "chain-limit" | "owner-only";

/** Until migration 2222 grants the routine, notices go to the chat, as before. */
async function inboxNoticesAllowed(scoped: Database): Promise<boolean> {
  const [row] = await rawRows<{ allowed: boolean }>(
    scoped,
    sql`select pg_catalog.has_function_privilege(${SYNC}, 'EXECUTE') as allowed`,
  );
  return row?.allowed === true;
}

/**
 * Tell an automation's owner alone, in the inbox, when `sessionId` may not
 * name it (`chatsBarredFromNotices`). True when that is where the notice
 * belongs; false when the chat carries it, which settles an earlier one in the
 * inbox. Without a notice, that one is settled only, also for an automation
 * that has no chat any more.
 */
export async function syncAutomationEventInboxNotice(
  db: Database,
  workspaceId: string,
  target: { taskId: string; kind: AutomationEventNoticeKind } & (
    | { sessionId: string; notice: { title: string; body: string } }
    | { sessionId: string | null; notice: null }
  ),
): Promise<boolean> {
  const { notice, sessionId } = target;
  return await withWorkspaceRls(db, workspaceId, async (scoped) => {
    if (!(await inboxNoticesAllowed(scoped))) return false;
    const [task] = await rawRows<{
      visibility: string;
      owner_subject_id: string | null;
      reusable_session_id: string | null;
    }>(
      scoped,
      sql`select visibility, owner_subject_id, reusable_session_id from scheduled_tasks
        where workspace_id = ${workspaceId} and id = ${target.taskId}`,
    );
    if (!task) return false;
    const barred =
      notice !== null &&
      sessionId !== null &&
      (
        await chatsBarredFromNotices(
          scoped,
          workspaceId,
          {
            visibility: task.visibility,
            ownerSubjectId: task.owner_subject_id,
            chatId: task.reusable_session_id,
          },
          [sessionId],
        )
      ).length > 0;
    const told = barred ? notice : null;
    await scoped.execute(sql`select opengeni_private.sync_automation_event_inbox_notice_v1(
      ${target.taskId}::uuid, ${target.kind}, ${told?.title ?? null}, ${told?.body ?? null})`);
    return barred;
  });
}

/** Settle every such notice of an automation being deleted, in the transaction that deletes it. */
export async function settleAutomationEventInboxNotices(
  scoped: Database,
  taskId: string,
): Promise<void> {
  if (!(await inboxNoticesAllowed(scoped))) return;
  await scoped.execute(sql`select opengeni_private.sync_automation_event_inbox_notice_v1(
    ${taskId}::uuid, null, null, null)`);
}
