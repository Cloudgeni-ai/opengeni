import type postgres from "postgres";

/**
 * Make a chat somebody's private Slack conversation, as a direct message with
 * the bot starts one: the session stays workspace-shared and only the
 * `slack_interactions` row records whose it is.
 */
export async function makePrivateSlackChat(
  admin: postgres.Sql,
  chat: { accountId: string; workspaceId: string; sessionId: string; ownerSubjectId: string },
): Promise<void> {
  const thread = crypto.randomUUID();
  await admin.begin(async (tx) => {
    // The Slack connection itself is not part of what this stands for.
    await tx`set local session_replication_role = replica`;
    await tx`insert into slack_interactions (
        account_id, workspace_id, connection_id, slack_team_id, slack_channel_id,
        slack_thread_ts, route_key, triggering_provider_event_id, owning_subject_id,
        visibility, session_reservation_id, session_id
      ) values (
        ${chat.accountId}, ${chat.workspaceId}, ${crypto.randomUUID()}, 'T1', 'D1',
        ${thread}, ${thread}, ${thread}, ${chat.ownerSubjectId},
        'private', ${chat.sessionId}, ${chat.sessionId}
      )`;
  });
}
