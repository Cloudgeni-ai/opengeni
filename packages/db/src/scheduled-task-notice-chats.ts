import { sql } from "drizzle-orm";
import { rawRows, type Database } from "./database";

/** What decides who may see an automation: its own audience and its chat's. */
export type NoticeAutomation = {
  visibility: string;
  ownerSubjectId: string | null;
  /** The chat it runs in, when it keeps one. */
  chatId: string | null;
};

/**
 * Which of `chatIds` can't carry a notice that names this automation, because
 * people who can read them may not see it. An automation is Only me when it
 * says so or when the chat it runs in is Only me; then only an Only me chat of
 * the one person who sees it will do. A chat that can't be read counts as one.
 */
export async function chatsBarredFromNotices(
  exec: Database,
  workspaceId: string,
  automation: NoticeAutomation,
  chatIds: readonly string[],
): Promise<string[]> {
  const read = [...new Set([automation.chatId, ...chatIds].filter((id) => id !== null))];
  if (read.length === 0) return [];
  const rows = await rawRows<{ id: string; visibility: string; owner_subject_id: string | null }>(
    exec,
    sql`select id, visibility, owner_subject_id from sessions
      where workspace_id = ${workspaceId} and id in (${sql.join(
        read.map((id) => sql`${id}::uuid`),
        sql`, `,
      )})`,
  );
  const chats = new Map(rows.map((row) => [row.id, row]));
  const own = automation.chatId === null ? null : chats.get(automation.chatId);
  const shared = automation.visibility === "workspace_shared";
  if (shared && (own === null || own?.visibility === "workspace_shared")) return [];
  const reader = shared ? (own?.owner_subject_id ?? null) : automation.ownerSubjectId;
  return chatIds.filter((id) => {
    const chat = chats.get(id);
    return chat?.visibility !== "user_private" || chat.owner_subject_id !== reader;
  });
}

/**
 * Withdraw an automation's notice, posted or about to be, from a chat that may
 * no longer name it. The owner is then told alone, in the inbox: withdrawing
 * leaves the review without a chat, which opens that notice (migration 1562).
 */
export async function withdrawBarredScheduledTaskNotice(
  exec: Database,
  workspaceId: string,
  taskId: string,
): Promise<void> {
  const [row] = await rawRows<{
    visibility: string;
    owner_subject_id: string | null;
    reusable_session_id: string | null;
    notice_session_id: string;
  }>(
    exec,
    sql`select task.visibility, task.owner_subject_id, task.reusable_session_id,
          review.notice_session_id
        from scheduled_task_blocker_reviews review
        join scheduled_tasks task
          on task.workspace_id = review.workspace_id and task.id = review.task_id
        where review.workspace_id = ${workspaceId} and review.task_id = ${taskId}
          and review.notice_session_id is not null
          and review.notice_pending is distinct from 'withdraw'`,
  );
  if (!row) return;
  const barred = await chatsBarredFromNotices(
    exec,
    workspaceId,
    {
      visibility: row.visibility,
      ownerSubjectId: row.owner_subject_id,
      chatId: row.reusable_session_id,
    },
    [row.notice_session_id],
  );
  if (barred.length === 0) return;
  await exec.execute(sql`
    update scheduled_task_blocker_reviews
    set notice_pending = 'withdraw', notice_payload = null, updated_at = now()
    where workspace_id = ${workspaceId} and task_id = ${taskId}
      and notice_session_id = ${row.notice_session_id}::uuid`);
}
