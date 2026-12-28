// Which notes go with a task: those its owners and askers wrote, which its next
// owner needs. Others are read with `task_read`.
import { type SQL, sql } from "drizzle-orm";
import { type Database, rawRows } from "../database";
import { type AgentTaskChatFacts, type AgentTaskScope, idList, toldCounts } from "./facts";

/** Row `l` of the log is a note that goes with this task, and this chat neither wrote nor read it. */
export const unreadNoteSql = (facts: AgentTaskChatFacts, task: SQL, chat: string): SQL => sql`(
  l.task_id = ${task} and l.kind = 'note' and l.session_id is distinct from ${chat}::uuid
  and l.id > coalesce((
    select max(told.name::bigint) from agent_task_told told
    where told.workspace_id = l.workspace_id and told.task_id = l.task_id
      and told.session_id = ${chat} and told.kind = 'note' and ${toldCounts(facts)}), 0)
  and (exists (
      select 1 from agent_task_log had
      where had.workspace_id = l.workspace_id and had.task_id = l.task_id
        and had.kind in ('created', 'given')
        and (had.to_session_id = l.session_id
          or had.kind = 'created' and had.session_id = l.session_id))
    or exists (
      select 1 from agent_tasks t
      join agent_task_groups g on g.workspace_id = t.workspace_id and g.id = t.group_id
      where t.workspace_id = l.workspace_id and t.id = l.task_id
        and (g.asker_session_id = l.session_id
          or l.session_id is null and g.asked_by_subject_id = l.subject_id))))`;

/** Of one task: how many are unread, and the newest of them first. */
export type AgentTaskNotes = {
  total: number;
  newest: {
    id: number;
    by: string | null;
    /** The first part of a long one. */
    say: string;
    /**
     * It may be told in a turn for the person the task's newest words are from:
     * it is theirs too, or was there when those words were written.
     */
    fits: boolean;
  }[];
};

/** The notes that go with these tasks and that this chat hasn't read. */
export async function agentTaskNotes(
  tx: Database,
  scope: AgentTaskScope,
  facts: AgentTaskChatFacts,
  chat: string,
  taskIds: readonly string[],
): Promise<Map<string, AgentTaskNotes>> {
  const notes = new Map<string, AgentTaskNotes>();
  if (taskIds.length === 0) return notes;
  const rows = await rawRows<AgentTaskNotes["newest"][number] & { task: string; total: number }>(
    tx,
    sql`select asked.id as task, note.*
      from ${idList(taskIds)} asked (id)
      cross join lateral (
        select l.id, l.subject_id from agent_task_log l
        where l.workspace_id = ${scope.workspaceId} and l.task_id = asked.id
          and l.kind in ('created', 'changed', 'given', 'reopened')
        order by l.id desc limit 1) words
      cross join lateral (
        select l.id::int, l.session_id as by, left(l.say, 2001) as say,
          (l.id < words.id or l.subject_id is not distinct from words.subject_id) as fits,
          count(*) over ()::int as total
        from agent_task_log l
        where l.workspace_id = ${scope.workspaceId} and ${unreadNoteSql(facts, sql`asked.id`, chat)}
        order by l.id desc limit 20) note
      order by note.id desc`,
  );
  for (const { task, total, ...note } of rows) {
    const its = notes.get(task) ?? { total, newest: [] };
    its.newest.push(note);
    notes.set(task, its);
  }
  return notes;
}
