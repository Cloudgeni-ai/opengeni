import { sql, type SQL } from "drizzle-orm";
import { type Database, rawRows, withRlsContext } from "../database";

/**
 * Whether a chat belongs to somebody else's private Slack conversation.
 *
 * A private Slack conversation (a direct message with the bot, or a private
 * shortcut) is stored as a workspace-shared session. Its audience is recorded
 * only on `slack_interactions`, keyed by the root chat, so a read that shows
 * chats by `sessions.visibility` alone must also ask this.
 *
 * `slack_interactions` rows are readable only in their own workspace's RLS
 * scope: run this there, or it answers false for every chat.
 */
export function othersPrivateSlackChatSql(
  chat: { workspaceId: SQL; rootSessionId: SQL },
  viewer: "rls_actor" | { subjectId: string | null; rootSessionId?: string | null },
): SQL {
  // Without a viewer every private Slack conversation is somebody else's.
  const notTheViewers =
    viewer === "rls_actor"
      ? sql`private_slack.owning_subject_id is distinct from nullif(current_setting('opengeni.subject_id', true), '')
        and private_slack.owning_subject_id is distinct from nullif(current_setting('opengeni.initiating_human_subject_id', true), '')`
      : sql`private_slack.owning_subject_id is distinct from ${viewer.subjectId}::text
        and private_slack.session_reservation_id is distinct from ${viewer.rootSessionId ?? null}::uuid`;
  return sql`exists (
    select 1 from slack_interactions private_slack
    where private_slack.workspace_id = ${chat.workspaceId}
      and private_slack.session_reservation_id = ${chat.rootSessionId}
      and private_slack.visibility = 'private'
      and ${notTheViewers}
  )`;
}

/**
 * Which of these chats, in any of the organization's workspaces, belong to
 * somebody else's private Slack conversation, as the current RLS actor.
 */
export async function othersPrivateSlackChatIds(
  db: Database,
  accountId: string,
  chats: readonly { workspaceId: string; sessionId: string }[],
): Promise<Set<string>> {
  const byWorkspace = new Map<string, Set<string>>();
  for (const { workspaceId, sessionId } of chats) {
    const ids = byWorkspace.get(workspaceId) ?? new Set<string>();
    byWorkspace.set(workspaceId, ids.add(sessionId));
  }
  const hidden = new Set<string>();
  if (byWorkspace.size === 0) return hidden;
  await withRlsContext(db, { accountId, workspaceId: null }, async (scopedDb) => {
    for (const [workspaceId, ids] of byWorkspace) {
      await scopedDb.execute(sql`select set_config('opengeni.workspace_id', ${workspaceId}, true)`);
      const rows = await rawRows<{ id: string }>(
        scopedDb,
        sql`select s.id::text as id from sessions s
          where s.workspace_id = ${workspaceId}::uuid
            and s.id = any(array[${sql.join(
              [...ids].map((id) => sql`${id}::uuid`),
              sql`, `,
            )}])
            and ${othersPrivateSlackChatSql(
              { workspaceId: sql`s.workspace_id`, rootSessionId: sql`s.root_session_id` },
              "rls_actor",
            )}`,
      );
      for (const row of rows) hidden.add(row.id);
    }
  });
  return hidden;
}
