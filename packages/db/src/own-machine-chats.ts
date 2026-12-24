import { sql } from "drizzle-orm";
import { rawRows, withWorkspaceSubjectRls, type Database } from "./database";

/** The chats one person's own machine works for in one workspace. */
export type OwnMachineChats = {
  count: number;
  /** Of those, the chats with a turn under way on the machine now. */
  working: number;
};

/**
 * The chats in this workspace that stop using the person's own machine when
 * they turn it off there: chats it was allowed for one by one, and chats that
 * run on it and are theirs or have a turn under way. Read under the person's
 * own row security, so it counts only chats they can see. Archived chats are
 * left out.
 */
export async function countOwnMachineChats(
  db: Database,
  input: {
    workspaceId: string;
    subjectId: string;
    sandboxId: string;
    /** Chats with a live permission of their own for the machine. */
    allowedSessionIds: readonly string[];
  },
): Promise<OwnMachineChats> {
  const allowed = `{${input.allowedSessionIds.join(",")}}`;
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const [row] = await rawRows<OwnMachineChats>(
      tx,
      sql`
        select count(*)::int as count,
          count(*) filter (where chat.working)::int as working
        from (
          select s.id,
            s.active_sandbox_id is not distinct from ${input.sandboxId}::uuid as on_machine,
            s.active_sandbox_id is not distinct from ${input.sandboxId}::uuid and exists (
              select 1 from session_turns t
              where t.workspace_id = s.workspace_id and t.session_id = s.id
                and t.id = s.active_turn_id
                and t.status in ('running', 'recovering', 'requires_action')
            ) as working,
            s.owner_subject_id = ${input.subjectId}
              or (s.created_by_kind = 'subject' and s.created_by_subject_id = ${input.subjectId})
              as theirs
          from sessions s
          where s.workspace_id = ${input.workspaceId}::uuid
            and (s.active_sandbox_id = ${input.sandboxId}::uuid or s.id = any(${allowed}::uuid[]))
            and s.archived_at is null and s.content_archive_state is null
        ) chat
        where chat.id = any(${allowed}::uuid[]) or (chat.on_machine and (chat.theirs or chat.working))
      `,
    );
    return { count: row?.count ?? 0, working: row?.working ?? 0 };
  });
}
