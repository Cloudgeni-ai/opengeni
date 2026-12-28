import { sql } from "drizzle-orm";
import { type Database, rawRows, withSessionActivityRlsContext } from "../database";
import { cardsTurnedOn } from "../decision-cards/read";

/** The preview stops counting here and says there are more. */
export const SESSION_ARCHIVE_PREVIEW_LIMIT = 1_000;

/**
 * How many of a workspace's live chats have already been idle for
 * `idleSeconds`, so an idle archive with that time would take them soon. For
 * the settings page before a shorter time is saved: top-level chats only (the
 * ones people see listed), without the archiver's rarer exceptions, counted up
 * to {@link SESSION_ARCHIVE_PREVIEW_LIMIT}. It counts private chats too, as
 * the setting covers them, and returns only the number. It walks one
 * workspace's old, still live chats by index, and each one's turns only until
 * the first recent one.
 */
export async function countSessionsIdleFor(
  db: Database,
  scope: { accountId: string; workspaceId: string },
  idleSeconds: number,
): Promise<{ chats: number; more: boolean }> {
  return await withSessionActivityRlsContext(db, scope, async (scoped) => {
    const [row] = await rawRows<{ chats: number }>(
      scoped,
      sql`with cutoff as (
          select clock_timestamp() - make_interval(secs => ${Math.floor(idleSeconds)}) as at
        )
        select count(*)::int as chats from (
          select 1 from sessions s, cutoff
          where s.workspace_id = ${scope.workspaceId}::uuid
            and s.created_at < cutoff.at
            and s.parent_session_id is null
            and s.content_archive_state is null and s.archived_at is null
            and s.imported_archive_import_id is null
            and not s.keep_live
            and s.status in ('idle', 'failed', 'cancelled')
            and s.input_wait_until is null
            and (s.content_restore_requested_at is null
              or s.content_restore_requested_at < cutoff.at)
            and not exists (
              select 1 from session_turns t
              where t.workspace_id = s.workspace_id and t.session_id = s.id
                and greatest(t.created_at, t.updated_at) >= cutoff.at)
            and not exists (
              select 1 from session_goals g
              where g.workspace_id = s.workspace_id and g.session_id = s.id
                and g.status = 'active' and s.status <> 'failed')
            and not exists (
              select 1 from decision_cards d join workspaces on workspaces.id = d.workspace_id
              where d.workspace_id = s.workspace_id and d.session_id = s.id
                and d.kind = 'decision' and d.state = 'waiting' and ${cardsTurnedOn})
            and not exists (
              select 1 from scheduled_tasks k
              where k.workspace_id = s.workspace_id and k.reusable_session_id = s.id
                and k.deleted_at is null)
          limit ${SESSION_ARCHIVE_PREVIEW_LIMIT + 1}
        ) idle`,
    );
    const chats = row?.chats ?? 0;
    return {
      chats: Math.min(chats, SESSION_ARCHIVE_PREVIEW_LIMIT),
      more: chats > SESSION_ARCHIVE_PREVIEW_LIMIT,
    };
  });
}
