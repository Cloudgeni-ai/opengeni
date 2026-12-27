// Finds who must hear of a task, after the chats and tasks have changed. A chat
// that stops does nothing for this and waits for nothing: the search asks what
// was written since the last one. One search at a time covers a workspace, so a
// thousand chats that stop together cost about as much as one.
import { sql } from "drizzle-orm";
import { type Database, rawRows, withWorkspaceRls } from "../database";
import type { AgentTaskChatFacts, AgentTaskScope } from "./facts";
import { type AgentTaskNews, readAgentTaskNews } from "./news";

/** What is due only because time has passed, or was missed, is found this late at most. */
const SEARCHES_AT_LEAST_EVERY_MS = 60_000;
/** A search whose worker died is taken over after this. */
const GIVEN_UP_AFTER_MS = 30_000;
/** So that finding out takes at most a twentieth of one connection's time. */
const RESTS_TIMES_AS_LONG = 19;

const DUE = "opengeni_private.list_agent_task_searches_v1(integer)";

/** False until a release grants the list to the runtime. */
export async function agentTaskSearchesAvailable(db: Database): Promise<boolean> {
  const [routine] = await rawRows<{ granted: boolean | null }>(
    db,
    sql`select has_function_privilege(to_regprocedure(${DUE})::oid, 'EXECUTE') as granted`,
  );
  return routine?.granted === true;
}

/** Workspaces with tasks turned on where a search may start now. */
export async function listAgentTaskSearches(
  db: Database,
  limit: number,
): Promise<AgentTaskScope[]> {
  return await rawRows<AgentTaskScope>(
    db,
    sql`select account_id as "accountId", workspace_id as "workspaceId"
      from opengeni_private.list_agent_task_searches_v1(${limit}::integer)`,
  );
}

const inMs = (ms: number) => sql`clock_timestamp() + ${ms}::double precision * interval '1 ms'`;

/**
 * Something was written since `seen` that can change who hears of a task: a task,
 * or a chat that isn't running now and that owns one, asked for one, or has chats
 * under it that stop when it is paused.
 */
const changedSince = (scope: AgentTaskScope, seen: string) => sql`(
  exists (select 1 from agent_task_counters c
    where c.workspace_id = ${scope.workspaceId} and c.changed_xid >= ${seen}::text::xid8)
  or exists (
    select 1 from session_event_cursors activity
    join sessions s on s.workspace_id = activity.workspace_id and s.id = activity.session_id
    where activity.workspace_id = ${scope.workspaceId}
      and activity.activity_xid >= ${seen}::text::xid8 and s.status <> 'running'
      and (exists (select 1 from agent_tasks t
          where t.workspace_id = s.workspace_id and t.owner_session_id = s.id)
        or exists (select 1 from agent_task_groups g
          where g.workspace_id = s.workspace_id and g.asker_session_id = s.id)
        or exists (select 1 from sessions child
          where child.workspace_id = s.workspace_id and child.parent_session_id = s.id))))`;

/**
 * Searches the workspace if anything has changed and nobody else is searching.
 * `tell` must be safe to repeat: what was seen is written down only after it, so
 * if it fails or the worker dies, the next search finds the same news.
 */
export async function searchAgentTaskNews(
  db: Database,
  scope: AgentTaskScope,
  facts: AgentTaskChatFacts,
  tell: (news: Map<string, AgentTaskNews>) => Promise<void>,
): Promise<"not now" | "nothing new" | "searched"> {
  const run = <T>(act: (tx: Database) => Promise<T>) =>
    withWorkspaceRls(db, scope.workspaceId, async (scoped) =>
      scoped.transaction((tx) => act(tx as unknown as Database)),
    );
  const claim = await run(async (tx) => {
    await tx.execute(sql`insert into agent_task_searches (account_id, workspace_id)
      values (${scope.accountId}, ${scope.workspaceId}) on conflict do nothing`);
    const [row] = await rawRows<{ seen: string; now: string; late: boolean }>(
      tx,
      sql`select seen_xid::text as seen, pg_snapshot_xmin(pg_current_snapshot())::text as now,
          searched_at is null or searched_at
            <= clock_timestamp() - ${SEARCHES_AT_LEAST_EVERY_MS} * interval '1 ms' as late
        from agent_task_searches
        where workspace_id = ${scope.workspaceId} and rest_until <= clock_timestamp()
        for update skip locked`,
    );
    if (!row) return "not now" as const;
    const [changed] = row.late
      ? [{ since: true }]
      : await rawRows<{ since: boolean }>(
          tx,
          sql`select ${changedSince(scope, row.seen)} as since`,
        );
    if (!changed!.since) {
      // The list takes the longest rested first, so this one goes to the back.
      await tx.execute(sql`update agent_task_searches
        set seen_xid = ${row.now}::text::xid8, rest_until = clock_timestamp()
        where workspace_id = ${scope.workspaceId}`);
      return "nothing new" as const;
    }
    const [held] = await rawRows<{ until: string }>(
      tx,
      sql`update agent_task_searches set rest_until = ${inMs(GIVEN_UP_AFTER_MS)}
        where workspace_id = ${scope.workspaceId} returning rest_until::text as until`,
    );
    return { now: row.now, until: held!.until };
  });
  if (typeof claim === "string") return claim;

  const started = performance.now();
  const { chats } = await run((tx) =>
    readAgentTaskNews(tx, scope, facts, new Date(), "everything"),
  );
  const took = performance.now() - started;
  if (chats.size > 0) await tell(chats);
  // News is told once, however often it searches, and a long rest would keep others
  // waiting for theirs. So for telling it rests only as long as that took.
  const rest = inMs(took * RESTS_TIMES_AS_LONG + (performance.now() - started - took));
  await run((tx) =>
    // Also when it took so long that another search has begun: what it saw is told.
    // That may take `seen_xid` back, and then the next one looks once more.
    tx.execute(sql`update agent_task_searches
      set seen_xid = ${claim.now}::text::xid8, searched_at = clock_timestamp(),
        rest_until = case when rest_until = ${claim.until}::text::timestamptz then ${rest}
          else greatest(rest_until, ${rest}) end
      where workspace_id = ${scope.workspaceId}`),
  );
  return "searched";
}
