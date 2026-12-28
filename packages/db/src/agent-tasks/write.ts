// Every write of agent tasks, on the caller's transaction.
//
// Lock order: chats by id, then the workspace's row in agent_task_counters. So
// writes in one workspace happen one after the other, and a check for circles
// can't be overtaken. A caller may hold chats as an ordinary update of them does
// (FOR NO KEY UPDATE), but none FOR UPDATE: a write may also point to chats it
// didn't name, and would wait for that lock. Only a deletion holds chats that
// way, so it waits only shortly for the counter row (`dropTasksOfDeletedChats`).
//
// Rights are checked here, from the asking chat. Row-level security must not
// hide anything meanwhile, so the transaction runs without a person: a count on
// a hidden task would silently stay as it was.
import { type SQL, sql } from "drizzle-orm";
import { rawRows } from "../database";
import {
  agentTaskCounters,
  agentTaskGroups,
  agentTaskLog,
  type AgentTaskLogKind,
  agentTaskNeeds,
  agentTasks,
  agentTaskTold,
} from "../schema";
import { nestedPostgresSqlState } from "../persistence-errors";
import { WorkspaceControlBusyError } from "../session-control/workspace-lock";
import { anyOf } from "../sql-arrays";
import { storedText } from "../stored-text";
import {
  type AgentTaskChatFacts,
  type AgentTaskScope,
  type AgentTaskTx,
  readNameSql,
  toldCounts,
} from "./facts";
import { unreadNoteSql } from "./notes";
import { type AgentTaskGroupNews, tellAgentTaskNews, untoldResultsUnder } from "./news";
import { assignmentName, knowsOf, readName, resultName } from "./rules";

/** Who makes the change: a chat in its turn, or a person when there is no chat. */
export type AgentTaskActor = {
  sessionId: string | null;
  turnId: string | null;
  /** The person, or the one its turn runs for. */
  subjectId: string | null;
  /** What a queued message would freeze, kept with a text, an opening and a handover. */
  authority: Record<string, unknown> | null;
};

export type AgentTaskRefusal =
  /** There is none with this id here. */
  | "no_task"
  /** This chat may not do this to the task. */
  | "not_allowed"
  /** Another chat owns it, or this one got it anew. */
  | "not_yours"
  | "already_settled"
  | "still_open"
  /** Its text, what was said when it was opened again, or what it builds on is newer than what the caller knows. */
  | "changed"
  | "still_waits"
  | "unread_results"
  /** The owner's chat is private to somebody else, who may not get this person's words. */
  | "private"
  /** Its final answer is what settles this one. */
  | "answer_settles"
  /** The task it is part of is settled. */
  | "settled_above"
  | "circle";

export type AgentTaskAnswer =
  | { ok: true }
  | { ok: false; why: Exclude<AgentTaskRefusal, "unread_results"> }
  /** The results it hadn't read. They count as told by this answer. */
  | { ok: false; why: "unread_results"; unread: AgentTaskGroupNews[] };

const no = (why: Exclude<AgentTaskRefusal, "unread_results">) => ({ ok: false as const, why });
const yes = { ok: true as const };

export type AgentTaskRow = {
  id: string;
  number: number;
  group: string;
  above: string | null;
  aboveState: "open" | "done" | "dropped" | null;
  aboveEpoch: number | null;
  asker: string | null;
  /** The person whose turn asked. */
  askedBy: string | null;
  state: "open" | "done" | "dropped";
  owner: string | null;
  ownerEpoch: number;
  textRevision: number;
  settledRevision: number;
  needsRevision: number;
  openNeeds: number;
  openUnder: number;
  settledByAnswer: boolean;
};

/** PostgreSQL can't store a NUL character. Lengths are the caller's to refuse. */
const clean = (text: string) => storedText(text, text.length);

const uuids = (ids: readonly string[]) => sql`${`{${ids.join(",")}}`}::uuid[]`;

/** Takes the locks of a write and gives the workspace's last task number. */
export async function lock(
  tx: AgentTaskTx,
  scope: AgentTaskScope,
  chats: (string | null)[],
): Promise<number> {
  const named = [...new Set(chats.filter((id) => id !== null))].sort();
  if (named.length > 0) {
    await tx.execute(sql`select id from sessions
      where workspace_id = ${scope.workspaceId} and ${anyOf(sql`id`, named, "uuid")}
      order by id for key share`);
  }
  // Every write takes this lock, so the search for news sees that there was one.
  const take = () =>
    rawRows<{ last_number: number }>(
      tx,
      sql`update agent_task_counters set changed_xid = pg_current_xact_id()
        where workspace_id = ${scope.workspaceId} returning last_number`,
    );
  const [counter] = await take();
  if (counter) return counter.last_number;
  await tx.insert(agentTaskCounters).values(scope).onConflictDoNothing();
  return (await take())[0]!.last_number;
}

/** Shorter than PostgreSQL waits before it breaks a circle, so it never has to. */
const DELETION_WAITS_AT_MOST_MS = 500;

/** The same for a caller that holds chats for update. It gives up instead of waiting in a circle. */
async function lockShortly(tx: AgentTaskTx, scope: AgentTaskScope): Promise<void> {
  const [before] = await rawRows<{ timeout: string }>(
    tx,
    sql`select current_setting('lock_timeout') as timeout,
      set_config('lock_timeout', ${`${DELETION_WAITS_AT_MOST_MS}ms`}, true)`,
  );
  try {
    await lock(tx, scope, []);
  } catch (error) {
    if (nestedPostgresSqlState(error) !== "55P03") throw error;
    throw new WorkspaceControlBusyError(scope.workspaceId, DELETION_WAITS_AT_MOST_MS);
  }
  await tx.execute(sql`select set_config('lock_timeout', ${before!.timeout}, true)`);
}

export async function read(
  tx: AgentTaskTx,
  scope: AgentTaskScope,
  id: string,
): Promise<AgentTaskRow | null> {
  const [row] = await rawRows<AgentTaskRow>(
    tx,
    sql`select t.id, t.number, t.group_id as "group", g.under_task_id as above,
        above.state as "aboveState", above.owner_epoch as "aboveEpoch",
        g.asker_session_id as asker, g.asked_by_subject_id as "askedBy", t.state, t.owner_session_id as owner,
        t.owner_epoch as "ownerEpoch", t.text_revision as "textRevision",
        t.settled_revision as "settledRevision", t.needs_revision as "needsRevision",
        t.open_needs as "openNeeds", t.open_under as "openUnder",
        t.settled_by_answer as "settledByAnswer"
      from agent_tasks t
      join agent_task_groups g on g.workspace_id = t.workspace_id and g.id = t.group_id
      left join agent_tasks above
        on above.workspace_id = t.workspace_id and above.id = g.under_task_id
      where t.workspace_id = ${scope.workspaceId} and t.id = ${id}`,
  );
  return row ?? null;
}

/**
 * One of these chats is private to somebody else than the person whose words the
 * caller writes. It would refuse them as a message, so they may not own a task.
 */
export async function privateToOthers(
  tx: AgentTaskTx,
  scope: AgentTaskScope,
  by: AgentTaskActor,
  owners: (string | null)[],
): Promise<boolean> {
  const chats = [...new Set(owners)].filter(
    (id): id is string => id !== null && id !== by.sessionId,
  );
  if (by.subjectId === null || chats.length === 0) return false;
  const [row] = await rawRows<{ found: boolean }>(
    tx,
    sql`select exists (select 1 from sessions
      where workspace_id = ${scope.workspaceId} and ${anyOf(sql`id`, chats, "uuid")}
        and visibility = 'user_private'
        and owner_subject_id is distinct from ${by.subjectId}) as found`,
  );
  return row!.found;
}

/** Whether a chat asked for this task, or for any task it is part of. */
export async function asksFor(
  tx: AgentTaskTx,
  scope: AgentTaskScope,
  task: AgentTaskRow,
  chat: string,
) {
  if (task.asker === chat) return true;
  if (task.above === null) return false;
  const [row] = await rawRows<{ asks: boolean }>(
    tx,
    sql`with recursive up (id) as (
        select ${task.above}::uuid
        union
        select g.under_task_id from up
          join agent_tasks t on t.workspace_id = ${scope.workspaceId} and t.id = up.id
          join agent_task_groups g on g.workspace_id = t.workspace_id and g.id = t.group_id
          where g.under_task_id is not null
      )
      select exists (
        select 1 from up
        join agent_tasks t on t.workspace_id = ${scope.workspaceId} and t.id = up.id
        join agent_task_groups g on g.workspace_id = t.workspace_id and g.id = t.group_id
        where g.asker_session_id = ${chat}) as asks`,
  );
  return row!.asks;
}

async function log(
  tx: AgentTaskTx,
  scope: AgentTaskScope,
  by: AgentTaskActor,
  lines: {
    taskId: string;
    kind: AgentTaskLogKind;
    say?: string | null;
    from?: string | null;
    to?: string | null;
  }[],
): Promise<void> {
  const rows = lines.map(({ from, to, ...line }) => ({
    ...scope,
    ...line,
    sessionId: by.sessionId,
    turnId: by.turnId,
    subjectId: by.subjectId,
    say: line.say == null ? null : clean(line.say),
    authority: ["created", "changed", "given", "reopened"].includes(line.kind)
      ? by.authority
      : null,
    fromSessionId: from ?? null,
    toSessionId: to ?? null,
  }));
  for (let at = 0; at < rows.length; at += 1_000) {
    await tx.insert(agentTaskLog).values(rows.slice(at, at + 1_000));
  }
}

/**
 * What a chat did itself in its running turn, it needn't be told. `known` is what
 * it knew of the task before (`knowsOf`): what others did meanwhile stays news.
 */
async function knows(
  tx: AgentTaskTx,
  scope: AgentTaskScope,
  by: AgentTaskActor,
  task: AgentTaskRow,
  known: number | null,
): Promise<void> {
  if (by.sessionId === null || by.turnId === null) return;
  const line = { ...scope, sessionId: by.sessionId, turnId: by.turnId, taskId: task.id };
  const rows: (typeof agentTaskTold.$inferInsert)[] = [];
  // An owner's assignment also says what it has read.
  if (known === task.needsRevision && task.owner === by.sessionId) {
    rows.push({ ...line, kind: "assignment", name: assignmentName(task) });
  } else if (known !== null) {
    rows.push({ ...line, kind: "read", name: readName({ ...task, needsRevision: known }) });
  }
  if (task.state !== "open" && task.asker === by.sessionId) {
    rows.push({
      ...line,
      kind: "result",
      name: resultName(task),
      placeTaskId: task.above,
      placeEpoch: task.aboveEpoch,
    });
  }
  if (rows.length > 0) await tx.insert(agentTaskTold).values(rows);
}

/**
 * Notes that this chat reads these tasks as they are now, with their texts and
 * what was said when they were opened again, so that it may hand them on. Call it
 * in the transaction that reads them, before the read.
 */
export async function noteAgentTasksRead(
  tx: AgentTaskTx,
  scope: AgentTaskScope,
  chat: { sessionId: string; turnId: string },
  taskIds: string[],
): Promise<void> {
  if (taskIds.length === 0) return;
  await tx.execute(sql`insert into agent_task_told
      (account_id, workspace_id, task_id, session_id, turn_id, kind, name)
    select t.account_id, t.workspace_id, t.id, ${chat.sessionId}::uuid, ${chat.turnId}::uuid,
      'read', ${readNameSql}
    from agent_tasks t
    where t.workspace_id = ${scope.workspaceId} and t.id = any(${uuids(taskIds)})
    union all
    select t.account_id, t.workspace_id, t.id, ${chat.sessionId}::uuid, ${chat.turnId}::uuid,
      'note', max(l.id)::text
    from agent_tasks t
    join agent_task_log l
      on l.workspace_id = t.workspace_id and l.task_id = t.id and l.kind = 'note'
    where t.workspace_id = ${scope.workspaceId} and t.id = any(${uuids(taskIds)})
    group by t.account_id, t.workspace_id, t.id`);
}

/**
 * What this chat knows of a task it is about to change, or null if it hasn't read
 * it as it is, or a note that goes with it to `owner`. Nobody is sent their own
 * notes. A person sees it.
 */
async function had(
  tx: AgentTaskTx,
  scope: AgentTaskScope,
  facts: AgentTaskChatFacts,
  by: AgentTaskActor,
  task: AgentTaskRow,
  owner: string | null = task.owner,
): Promise<number | null> {
  if (by.sessionId === null) return task.needsRevision;
  const isSent = owner === null ? sql`true` : sql`l.session_id is distinct from ${owner}::uuid`;
  const unread = unreadNoteSql(facts, sql`${task.id}::uuid`, by.sessionId);
  const [row] = await rawRows<{ name: string; missed: boolean }>(
    tx,
    sql`select case told.kind when 'read' then told.name
          else substr(told.name, strpos(told.name, '.') + 1) end as name,
        exists (select 1 from agent_task_log l
          where l.workspace_id = ${scope.workspaceId} and ${unread} and ${isSent}) as missed
      from agent_task_told told
      where told.workspace_id = ${scope.workspaceId} and told.task_id = ${task.id}
        and told.session_id = ${by.sessionId} and told.kind in ('read', 'assignment')
        and ${toldCounts(facts)}
      order by told.id desc limit 1`,
  );
  return row && !row.missed ? knowsOf(row.name, task) : null;
}

/** What this chat was last told as the owner of a task, by name, or null. */
export async function agentTaskAssignmentKnownTo(
  tx: AgentTaskTx,
  scope: AgentTaskScope,
  facts: AgentTaskChatFacts,
  taskId: string,
  sessionId: string,
): Promise<string | null> {
  const [row] = await rawRows<{ name: string }>(
    tx,
    sql`select told.name from agent_task_told told
      where told.workspace_id = ${scope.workspaceId} and told.task_id = ${taskId}
        and told.session_id = ${sessionId} and told.kind = 'assignment' and ${toldCounts(facts)}
      order by told.id desc limit 1`,
  );
  return row?.name ?? null;
}

/** How many more or fewer open tasks each task has under it, and needs. */
class Shift {
  private readonly by = new Map<string, { under: number; needs: number }>();

  add(task: string, change: { under?: number; needs?: number }): void {
    const sum = this.by.get(task) ?? { under: 0, needs: 0 };
    this.by.set(task, {
      under: sum.under + (change.under ?? 0),
      needs: sum.needs + (change.needs ?? 0),
    });
  }

  /** An open task whose last one is gone gets a new revision: it can go on. */
  async write(tx: AgentTaskTx, scope: AgentTaskScope): Promise<void> {
    const rows = [...this.by].filter(([, sum]) => sum.under !== 0 || sum.needs !== 0);
    if (rows.length === 0) return;
    const under = sql`${`{${rows.map(([, sum]) => sum.under).join(",")}}`}::int[]`;
    const needs = sql`${`{${rows.map(([, sum]) => sum.needs).join(",")}}`}::int[]`;
    const changed = await rawRows(
      tx,
      sql`update agent_tasks t set
        open_under = t.open_under + d.under,
        open_needs = t.open_needs + d.needs,
        ready_revision = t.ready_revision + (t.state = 'open'
          and t.open_under + t.open_needs > 0
          and t.open_under + d.under + t.open_needs + d.needs = 0)::int,
        needs_revision = t.needs_revision + (t.state = 'open'
          and t.open_needs > 0 and t.open_needs + d.needs = 0)::int,
        updated_at = now()
      from unnest(${uuids(rows.map(([id]) => id))}, ${under}, ${needs}) d (id, under, needs)
      where t.workspace_id = ${scope.workspaceId} and t.id = d.id
      returning t.id`,
    );
    if (changed.length !== rows.length) throw new Error("An agent task to count on is missing");
  }
}

/** Counts tasks that were settled (-1) or opened again (+1) with those that wait for them. */
async function count(
  tx: AgentTaskTx,
  scope: AgentTaskScope,
  shift: Shift,
  tasks: string[],
  change: 1 | -1,
): Promise<void> {
  const waiting = await rawRows<{ id: string; under: number; needs: number }>(
    tx,
    sql`select g.under_task_id as id, count(*)::int as under, 0 as needs
      from agent_tasks t
      join agent_task_groups g on g.workspace_id = t.workspace_id and g.id = t.group_id
      where t.workspace_id = ${scope.workspaceId} and t.id = any(${uuids(tasks)})
        and g.under_task_id is not null
      group by g.under_task_id
      union all
      select task_id, 0, count(*)::int from agent_task_needs
      where workspace_id = ${scope.workspaceId} and needs_task_id = any(${uuids(tasks)})
      group by task_id`,
  );
  for (const { id, under, needs } of waiting) {
    shift.add(id, { under: under * change, needs: needs * change });
  }
}

const settledNow = (state: "done" | "dropped"): SQL =>
  sql`state = ${state}, settled_revision = settled_revision + 1, settled_at = now(), updated_at = now()`;

/** Settles one task. Dropping it drops what is under it, too. `known` as in `knows`. */
export async function close(
  tx: AgentTaskTx,
  scope: AgentTaskScope,
  by: AgentTaskActor,
  task: AgentTaskRow,
  state: "done" | "dropped",
  say: string,
  known: number | null,
): Promise<void> {
  await tx.execute(sql`update agent_tasks set ${settledNow(state)}
    where workspace_id = ${scope.workspaceId} and id = ${task.id}`);
  const shift = new Shift();
  await count(tx, scope, shift, [task.id], -1);
  if (state === "dropped" && task.openUnder > 0) {
    const under = await rawRows<{ id: string }>(
      tx,
      sql`select t.id from agent_task_groups g
        join agent_tasks t on t.workspace_id = g.workspace_id and t.group_id = g.id
        where g.workspace_id = ${scope.workspaceId} and g.under_task_id = ${task.id}
          and t.state = 'open'`,
    );
    const why = `Dropped with #${task.number}, which it was part of.`;
    await dropUnneeded(
      tx,
      scope,
      by,
      shift,
      under.map((row) => row.id),
      why,
    );
  }
  await shift.write(tx, scope);
  await log(tx, scope, by, [{ taskId: task.id, kind: state, say }]);
  await knows(tx, scope, by, { ...task, state, settledRevision: task.settledRevision + 1 }, known);
}

/**
 * Drops open tasks and what is under them, except what an open task outside
 * still needs, and what that needs in turn. What is kept moves up past
 * everything that was dropped, as a group of its own.
 */
async function dropUnneeded(
  tx: AgentTaskTx,
  scope: AgentTaskScope,
  by: AgentTaskActor,
  shift: Shift,
  roots: string[],
  say: string,
): Promise<void> {
  if (roots.length === 0) return;
  const rows = await rawRows<{ id: string; group: string; above: string | null }>(
    tx,
    sql`with recursive inside (id) as (
        select unnest(${uuids(roots)})
        union
        select t.id from inside
          join agent_task_groups g
            on g.workspace_id = ${scope.workspaceId} and g.under_task_id = inside.id
          join agent_tasks t
            on t.workspace_id = g.workspace_id and t.group_id = g.id and t.state = 'open'
      )
      select t.id, t.group_id as "group", g.under_task_id as above from inside
      join agent_tasks t on t.workspace_id = ${scope.workspaceId} and t.id = inside.id
      join agent_task_groups g on g.workspace_id = t.workspace_id and g.id = t.group_id
      order by t.number`,
  );
  const inside = new Map(rows.map((row) => [row.id, row]));
  const links = await rawRows<{ task: string; needs: string }>(
    tx,
    sql`select n.task_id as task, n.needs_task_id as needs from agent_task_needs n
      join agent_tasks t on t.workspace_id = n.workspace_id and t.id = n.task_id
      where n.workspace_id = ${scope.workspaceId} and t.state = 'open'
        and n.needs_task_id = any(${uuids([...inside.keys()])})`,
  );
  const kept = new Set<string>();
  const next = links.filter((link) => !inside.has(link.task)).map((link) => link.needs);
  if (next.length > 0) {
    /** What must stay when this one does: what is under it, and what it needs. */
    const together = new Map<string, string[]>();
    const along = (id: string, other: string) =>
      together.set(id, [...(together.get(id) ?? []), other]);
    for (const { id, above } of rows) if (above !== null) along(above, id);
    for (const { task, needs } of links) along(task, needs);
    while (next.length > 0) {
      const id = next.pop()!;
      if (!inside.has(id) || kept.has(id)) continue;
      kept.add(id);
      next.push(...(together.get(id) ?? []));
    }
  }

  const dropped = rows.filter((row) => !kept.has(row.id)).map((row) => row.id);
  if (dropped.length > 0) {
    await tx.execute(sql`update agent_tasks set ${settledNow("dropped")}
      where workspace_id = ${scope.workspaceId} and id = any(${uuids(dropped)})`);
    // Counted where they stand, before anything moves.
    await count(tx, scope, shift, dropped, -1);
    await log(
      tx,
      scope,
      by,
      dropped.map((taskId) => ({ taskId, kind: "dropped", say })),
    );
  }
  for (const id of kept) await moveUp(tx, scope, by, shift, inside.get(id)!);
}

/** Moves a task whose task above was dropped to the nearest place that is open. */
async function moveUp(
  tx: AgentTaskTx,
  scope: AgentTaskScope,
  by: AgentTaskActor,
  shift: Shift,
  task: { id: string; group: string; above: string | null },
): Promise<void> {
  const [place] = await rawRows<{
    group: string;
    above: string | null;
    asked_by: string | null;
    subject: string | null;
    by_chat: boolean;
    asker: string | null;
  }>(
    tx,
    sql`with recursive up (id, steps) as (
        select ${task.group}::uuid, 0
        union all
        select above.group_id, up.steps + 1 from up
          join agent_task_groups g on g.workspace_id = ${scope.workspaceId} and g.id = up.id
          join agent_tasks above
            on above.workspace_id = g.workspace_id and above.id = g.under_task_id
          where above.state <> 'open'
      )
      select g.id as "group", g.under_task_id as above, g.asked_by_session_id as asked_by,
        g.asked_by_subject_id as subject, g.asked_by_chat as by_chat, g.asker_session_id as asker
      from up join agent_task_groups g on g.workspace_id = ${scope.workspaceId} and g.id = up.id
      order by up.steps desc limit 1`,
  );
  if (!place || place.group === task.group) return;
  const [group] = await tx
    .insert(agentTaskGroups)
    .values({
      ...scope,
      underTaskId: place.above,
      askedBySessionId: place.asked_by,
      askedBySubjectId: place.subject,
      askedByChat: place.by_chat,
      askerSessionId: place.asker,
    })
    .returning({ id: agentTaskGroups.id });
  await tx.execute(sql`update agent_tasks set group_id = ${group!.id}, updated_at = now()
    where workspace_id = ${scope.workspaceId} and id = ${task.id}`);
  if (task.above !== null) shift.add(task.above, { under: -1 });
  if (place.above !== null) shift.add(place.above, { under: 1 });
  await log(tx, scope, by, [{ taskId: task.id, kind: "moved" }]);
}

export type NewAgentTask = {
  title: string;
  body: string;
  owner: string | null;
  key?: string | null;
  /** Places of earlier tasks of the same call. */
  needsPlaces?: number[];
  settledByAnswer?: boolean;
};

/** Creates the tasks of one call under one task: one group, with one asker. */
export async function createAgentTasks(
  tx: AgentTaskTx,
  scope: AgentTaskScope,
  by: AgentTaskActor,
  above: string | null,
  items: NewAgentTask[],
): Promise<
  | { ok: true; groupId: string; tasks: { id: string; number: number }[] }
  | { ok: false; why: "no_task" | "not_allowed" | "settled_above" | "private" }
> {
  const last = await lock(tx, scope, [by.sessionId, ...items.map((item) => item.owner)]);
  const parent = above === null ? null : await read(tx, scope, above);
  if (above !== null) {
    if (!parent) return { ok: false, why: "no_task" };
    if (by.sessionId !== null && ![parent.owner, parent.asker].includes(by.sessionId)) {
      return { ok: false, why: "not_allowed" };
    }
    if (parent.state !== "open") return { ok: false, why: "settled_above" };
  }
  const owners = items.map((item) => item.owner);
  if (await privateToOthers(tx, scope, by, owners)) return { ok: false, why: "private" };
  const asker = parent ? parent.owner : by.sessionId;
  const [group] = await tx
    .insert(agentTaskGroups)
    .values({
      ...scope,
      underTaskId: above,
      askedBySessionId: by.sessionId,
      askedBySubjectId: by.subjectId,
      askedByChat: by.sessionId !== null,
      askerSessionId: asker,
    })
    .returning({ id: agentTaskGroups.id });
  const groupId = group!.id;
  const tasks = items.map((item, index) => ({
    id: crypto.randomUUID(),
    number: last + 1 + index,
    needs: [...new Set(item.needsPlaces ?? [])],
    item,
  }));
  for (let at = 0; at < tasks.length; at += 1_000) {
    await tx.insert(agentTasks).values(
      tasks.slice(at, at + 1_000).map(({ id, number, needs, item }) => ({
        ...scope,
        id,
        number,
        groupId,
        title: clean(item.title),
        body: clean(item.body),
        ownerSessionId: item.owner,
        openNeeds: needs.length,
        settledByAnswer: item.settledByAnswer ?? false,
        ...(item.key ? { key: item.key, keySessionId: by.sessionId } : {}),
      })),
    );
  }
  const links = tasks.flatMap(({ id, needs }) =>
    needs.map((place) => ({ ...scope, taskId: id, needsTaskId: tasks[place]!.id })),
  );
  for (let at = 0; at < links.length; at += 1_000) {
    await tx.insert(agentTaskNeeds).values(links.slice(at, at + 1_000));
  }
  await tx.execute(sql`update agent_task_counters set last_number = ${last + tasks.length}
    where workspace_id = ${scope.workspaceId}`);
  if (above !== null) {
    const shift = new Shift();
    shift.add(above, { under: tasks.length });
    await shift.write(tx, scope);
  }
  await log(
    tx,
    scope,
    by,
    tasks.map(({ id, item }) => ({ taskId: id, kind: "created", to: item.owner })),
  );
  if (by.sessionId !== null && by.turnId !== null) {
    const chat = { sessionId: by.sessionId, turnId: by.turnId };
    const mine = tasks.filter(({ item }) => item.owner === chat.sessionId);
    const others = tasks.filter(({ item }) => item.owner !== chat.sessionId);
    const line = { ...scope, ...chat };
    const told: (typeof agentTaskTold.$inferInsert)[] = [
      ...mine.map(({ id }) => ({
        ...line,
        taskId: id,
        kind: "assignment" as const,
        name: assignmentName({
          ownerEpoch: 1,
          textRevision: 1,
          settledRevision: 0,
          needsRevision: 0,
        }),
      })),
      // It wrote the text, so it may hand the task on.
      ...others.map(({ id }) => ({
        ...line,
        taskId: id,
        kind: "read" as const,
        name: readName({ textRevision: 1, settledRevision: 0, needsRevision: 0 }),
      })),
    ];
    for (let at = 0; at < told.length; at += 1_000) {
      await tx.insert(agentTaskTold).values(told.slice(at, at + 1_000));
    }
  }
  return { ok: true, groupId, tasks: tasks.map(({ id, number }) => ({ id, number })) };
}

/**
 * Gives a task to another chat, or to nobody. The caller must have read it as it
 * is: whoever hands a task on stands behind its words.
 */
export async function giveAgentTask(
  tx: AgentTaskTx,
  scope: AgentTaskScope,
  facts: AgentTaskChatFacts,
  by: AgentTaskActor,
  input: { taskId: string; owner: string | null; say?: string },
): Promise<AgentTaskAnswer> {
  await lock(tx, scope, [by.sessionId, input.owner]);
  const task = await read(tx, scope, input.taskId);
  if (!task) return no("no_task");
  if (by.sessionId !== null && task.owner !== by.sessionId) {
    if (!(await asksFor(tx, scope, task, by.sessionId))) return no("not_allowed");
  }
  if (task.state !== "open") return no("already_settled");
  const known = await had(tx, scope, facts, by, task, input.owner);
  if (known === null) return no("changed");
  if (await privateToOthers(tx, scope, by, [input.owner])) return no("private");
  await tx.execute(sql`update agent_tasks set owner_session_id = ${input.owner},
      owner_epoch = owner_epoch + 1, settled_by_answer = false, updated_at = now()
    where workspace_id = ${scope.workspaceId} and id = ${task.id}`);
  // Whoever owns a task is the asker of everything under it.
  await tx.execute(sql`update agent_task_groups set asker_session_id = ${input.owner}
    where workspace_id = ${scope.workspaceId} and under_task_id = ${task.id}`);
  await log(tx, scope, by, [
    {
      taskId: task.id,
      kind: input.owner === null ? "returned" : "given",
      from: task.owner,
      to: input.owner,
      say: input.say ?? null,
    },
  ]);
  await knows(
    tx,
    scope,
    by,
    { ...task, owner: input.owner, ownerEpoch: task.ownerEpoch + 1 },
    known,
  );
  return yes;
}

/**
 * Changes what is wanted. The owner hears of it, and can't settle the old text.
 * What isn't given stays, and counts as the caller's words from now on, so it
 * must have read that.
 */
export async function changeAgentTaskText(
  tx: AgentTaskTx,
  scope: AgentTaskScope,
  facts: AgentTaskChatFacts,
  by: AgentTaskActor,
  input: { taskId: string; title?: string | undefined; body?: string | undefined },
): Promise<AgentTaskAnswer> {
  await lock(tx, scope, [by.sessionId]);
  const task = await read(tx, scope, input.taskId);
  if (!task) return no("no_task");
  if (by.sessionId !== null && !(await asksFor(tx, scope, task, by.sessionId))) {
    return no("not_allowed");
  }
  if (task.state !== "open") return no("already_settled");
  const known = await had(tx, scope, facts, by, task);
  if (known === null) return no("changed");
  if (await privateToOthers(tx, scope, by, [task.owner])) return no("private");
  await tx.execute(sql`update agent_tasks set
      title = ${input.title === undefined ? sql`title` : clean(input.title)},
      body = ${input.body === undefined ? sql`body` : clean(input.body)},
      text_revision = text_revision + 1, updated_at = now()
    where workspace_id = ${scope.workspaceId} and id = ${task.id}`);
  await log(tx, scope, by, [{ taskId: task.id, kind: "changed" }]);
  await knows(tx, scope, by, { ...task, textRevision: task.textRevision + 1 }, known);
  return yes;
}

/** Lets a task wait for another, unless that one can only end after it. */
export async function addAgentTaskNeed(
  tx: AgentTaskTx,
  scope: AgentTaskScope,
  by: AgentTaskActor,
  input: { taskId: string; needsTaskId: string },
): Promise<AgentTaskAnswer> {
  await lock(tx, scope, [by.sessionId]);
  const task = await read(tx, scope, input.taskId);
  const needed = await read(tx, scope, input.needsTaskId);
  if (!task || !needed) return no("no_task");
  if (by.sessionId !== null && !(await asksFor(tx, scope, task, by.sessionId))) {
    return no("not_allowed");
  }
  if (task.state !== "open") return no("already_settled");
  if (await endsAfter(tx, scope, needed.id, task.id)) return no("circle");
  const [added] = await tx
    .insert(agentTaskNeeds)
    .values({ ...scope, taskId: task.id, needsTaskId: needed.id })
    .onConflictDoNothing()
    .returning({ taskId: agentTaskNeeds.taskId });
  if (added && needed.state === "open") {
    const shift = new Shift();
    shift.add(task.id, { needs: 1 });
    await shift.write(tx, scope);
  }
  return yes;
}

/** Makes these the tasks that a task needs. A circle is the caller's to find (`agentTaskCircle`). */
export async function setAgentTaskNeeds(
  tx: AgentTaskTx,
  scope: AgentTaskScope,
  by: AgentTaskActor,
  input: { taskId: string; needs: string[] },
): Promise<AgentTaskAnswer> {
  await lock(tx, scope, [by.sessionId]);
  const task = await read(tx, scope, input.taskId);
  if (!task) return no("no_task");
  if (by.sessionId !== null && !(await asksFor(tx, scope, task, by.sessionId))) {
    return no("not_allowed");
  }
  if (task.state !== "open") return no("already_settled");
  if (input.needs.includes(task.id)) return no("circle");
  const [removed] = await rawRows<{ open: number }>(
    tx,
    sql`with gone as (delete from agent_task_needs
        where workspace_id = ${scope.workspaceId} and task_id = ${task.id}
          and needs_task_id <> all(${uuids(input.needs)})
        returning needs_task_id as id)
      select count(*)::int as open from gone join agent_tasks t
        on t.workspace_id = ${scope.workspaceId} and t.id = gone.id and t.state = 'open'`,
  );
  const links = input.needs.map((needs) => ({ task: task.id, needs }));
  await linkAgentTasks(tx, scope, links, new Map([[task.id, -removed!.open]]));
  return yes;
}

/**
 * Lets tasks wait for others. `change` is how many open ones each of them needs
 * more or fewer already. Rights and circles are the caller's to check.
 */
export async function linkAgentTasks(
  tx: AgentTaskTx,
  scope: AgentTaskScope,
  links: { task: string; needs: string }[],
  change: ReadonlyMap<string, number> = new Map(),
): Promise<void> {
  const added =
    links.length === 0
      ? []
      : await rawRows<{ id: string; open: number }>(
          tx,
          sql`with added as (insert into agent_task_needs
                (account_id, workspace_id, task_id, needs_task_id)
              select ${scope.accountId}::uuid, ${scope.workspaceId}::uuid, link.task, link.needs
              from unnest(${uuids(links.map((link) => link.task))},
                ${uuids(links.map((link) => link.needs))}) link (task, needs)
              on conflict do nothing returning task_id, needs_task_id)
            select added.task_id as id, count(*)::int as open from added join agent_tasks t
              on t.workspace_id = ${scope.workspaceId} and t.id = added.needs_task_id
                and t.state = 'open'
            group by added.task_id`,
        );
  const shift = new Shift();
  for (const [id, needs] of change) shift.add(id, { needs });
  for (const { id, open } of added) shift.add(id, { needs: open });
  await shift.write(tx, scope);
}

/** The tasks that wait for each other in a circle through one of `ids`, or null. */
export async function agentTaskCircle(
  tx: AgentTaskTx,
  scope: AgentTaskScope,
  ids: readonly string[],
): Promise<string[] | null> {
  if (ids.length === 0) return null;
  // All that can only end after these, and what waits for what among it.
  const rows = await rawRows<{ id: string; later: string[] }>(
    tx,
    sql`with recursive waits (id) as (
        select unnest(${uuids(ids)})
        union
        select later.id from waits cross join lateral ${laterSql(scope, sql`waits.id`)} later
      )
      select waits.id, to_json(array(
          select later.id from ${laterSql(scope, sql`waits.id`)} later)) as later
      from waits`,
  );
  const left = new Map(rows.map((row) => [row.id, row]));
  const before = new Map<string, number>();
  for (const { later } of rows) for (const id of later) before.set(id, (before.get(id) ?? 0) + 1);
  const free = rows.filter((row) => !before.has(row.id));
  for (let row = free.pop(); row; row = free.pop()) {
    left.delete(row.id);
    for (const id of row.later) {
      before.set(id, before.get(id)! - 1);
      if (before.get(id) === 0) free.push(left.get(id)!);
    }
  }
  if (left.size === 0) return null;
  // Each task that is left waits for one that is left, so going back ends in the circle.
  const waitsFor = new Map<string, string>();
  for (const row of left.values()) for (const id of row.later) waitsFor.set(id, row.id);
  const way: string[] = [];
  let at = left.keys().next().value!;
  while (!way.includes(at)) {
    way.push(at);
    at = waitsFor.get(at)!;
  }
  return way.slice(way.indexOf(at));
}

/** These tasks and all that can only end after one of them. */
export async function agentTasksAfter(
  tx: AgentTaskTx,
  scope: AgentTaskScope,
  ids: readonly string[],
): Promise<string[]> {
  const rows = await rawRows<{ id: string }>(
    tx,
    sql`with recursive waits (id) as (
        select unnest(${uuids(ids)})
        union
        select later.id from waits cross join lateral ${laterSql(scope, sql`waits.id`)} later
      )
      select id from waits`,
  );
  return rows.map((row) => row.id);
}

/** The tasks that can only end after task `id`: the one it is part of, and those that need it. */
const laterSql = (scope: AgentTaskScope, id: SQL) => sql`(
  select g.under_task_id as id from agent_tasks one
  join agent_task_groups g on g.workspace_id = one.workspace_id and g.id = one.group_id
  where one.workspace_id = ${scope.workspaceId} and one.id = ${id} and g.under_task_id is not null
  union all
  select n.task_id from agent_task_needs n
  where n.workspace_id = ${scope.workspaceId} and n.needs_task_id = ${id})`;

/** Makes a task part of another, as a group of its own. Whoever owns that one is its asker now. */
export async function moveAgentTask(
  tx: AgentTaskTx,
  scope: AgentTaskScope,
  by: AgentTaskActor,
  input: { taskId: string; under: string },
): Promise<AgentTaskAnswer> {
  await lock(tx, scope, [by.sessionId]);
  const task = await read(tx, scope, input.taskId);
  const above = await read(tx, scope, input.under);
  if (!task || !above) return no("no_task");
  if (by.sessionId !== null) {
    if (!(await asksFor(tx, scope, task, by.sessionId))) return no("not_allowed");
    if (![above.owner, above.asker].includes(by.sessionId)) return no("not_allowed");
  }
  if (task.state !== "open") return no("already_settled");
  if (above.state !== "open") return no("settled_above");
  if (task.above === above.id) return yes;
  if (await endsAfter(tx, scope, task.id, above.id)) return no("circle");
  const [group] = await tx
    .insert(agentTaskGroups)
    .values({
      ...scope,
      underTaskId: above.id,
      askedBySessionId: by.sessionId,
      askedBySubjectId: by.subjectId,
      askedByChat: by.sessionId !== null,
      askerSessionId: above.owner,
    })
    .returning({ id: agentTaskGroups.id });
  await tx.execute(sql`update agent_tasks set group_id = ${group!.id}, updated_at = now()
    where workspace_id = ${scope.workspaceId} and id = ${task.id}`);
  const shift = new Shift();
  if (task.above !== null) shift.add(task.above, { under: -1 });
  shift.add(above.id, { under: 1 });
  await shift.write(tx, scope);
  await log(tx, scope, by, [{ taskId: task.id, kind: "moved" }]);
  return yes;
}

/** Writes a note on a task. It wakes nobody. Whether the caller sees the task is theirs to check. */
export async function noteOnAgentTask(
  tx: AgentTaskTx,
  scope: AgentTaskScope,
  by: AgentTaskActor,
  input: { taskId: string; say: string },
): Promise<AgentTaskAnswer> {
  await lock(tx, scope, [by.sessionId]);
  const task = await read(tx, scope, input.taskId);
  if (!task) return no("no_task");
  await log(tx, scope, by, [{ taskId: task.id, kind: "note", say: input.say }]);
  if (by.sessionId !== null && task.owner === by.sessionId) {
    await tx.execute(sql`update agent_tasks set owner_wrote_at = now()
      where workspace_id = ${scope.workspaceId} and id = ${task.id}`);
  }
  return yes;
}

/** Whether `from` can only end after `to`, following "part of" and "needs". */
async function endsAfter(tx: AgentTaskTx, scope: AgentTaskScope, from: string, to: string) {
  // Upwards from `to`: a task has one above it, but may have thousands under it.
  const [row] = await rawRows<{ found: boolean }>(
    tx,
    sql`with recursive waits (id) as (
        select ${to}::uuid
        union
        select later.id from waits
        cross join lateral (
          select g.under_task_id as id from agent_tasks t
          join agent_task_groups g on g.workspace_id = t.workspace_id and g.id = t.group_id
          where t.workspace_id = ${scope.workspaceId} and t.id = waits.id
            and g.under_task_id is not null
          union all
          select n.task_id from agent_task_needs n
          where n.workspace_id = ${scope.workspaceId} and n.needs_task_id = waits.id
        ) later
      )
      select exists (select 1 from waits where id = ${from}::uuid) as found`,
  );
  return row!.found;
}

/**
 * The owner's word: done, or dropped. `known` names what it knows of the task
 * (`agentTaskAssignmentKnownTo`).
 */
export async function settleAgentTask(
  tx: AgentTaskTx,
  scope: AgentTaskScope,
  facts: AgentTaskChatFacts,
  by: AgentTaskActor & { sessionId: string },
  input: { taskId: string; state: "done" | "dropped"; say: string; known: string | null },
): Promise<AgentTaskAnswer> {
  await lock(tx, scope, [by.sessionId]);
  const task = await read(tx, scope, input.taskId);
  if (!task) return no("no_task");
  if (task.owner !== by.sessionId) return no("not_yours");
  if (task.state !== "open") return no("already_settled");
  if (input.known?.split(".")[0] !== String(task.ownerEpoch)) return no("not_yours");
  if (input.known !== assignmentName(task)) return no("changed");
  if (input.state === "done") {
    if (task.settledByAnswer) return no("answer_settles");
    if (task.openNeeds > 0 || task.openUnder > 0) return no("still_waits");
    const unread = await untoldResultsUnder(tx, scope, facts, task.id);
    if (unread.length > 0) {
      const place = { placeTaskId: task.id, placeEpoch: task.ownerEpoch };
      const groups = new Map<string, AgentTaskGroupNews>();
      for (const { id, group, name, state } of unread) {
        const its = groups.get(group) ?? { groupId: group, ...place, items: [] };
        groups.set(group, its);
        its.items.push({ taskId: id, kind: "result", name, problem: state === "dropped" });
      }
      const news = { assignments: [], groups: [...groups.values()] };
      // The answer holds them, so the owner has them now.
      if (by.turnId !== null) {
        const turn = { sessionId: by.sessionId, turnId: by.turnId };
        await tellAgentTaskNews(tx, scope, turn, news, new Date());
      }
      return { ok: false, why: "unread_results", unread: news.groups };
    }
  }
  await close(tx, scope, by, task, input.state, input.say, task.needsRevision);
  return yes;
}

/** An asker takes back what it asked for, whoever owns it. */
export async function dropAgentTask(
  tx: AgentTaskTx,
  scope: AgentTaskScope,
  facts: AgentTaskChatFacts,
  by: AgentTaskActor,
  input: { taskId: string; say: string },
): Promise<AgentTaskAnswer> {
  await lock(tx, scope, [by.sessionId]);
  const task = await read(tx, scope, input.taskId);
  if (!task) return no("no_task");
  if (by.sessionId !== null && !(await asksFor(tx, scope, task, by.sessionId))) {
    return no("not_allowed");
  }
  if (task.state !== "open") return no("already_settled");
  const known = await had(tx, scope, facts, by, task);
  await close(tx, scope, by, task, "dropped", input.say, known);
  return yes;
}

/** Opens a settled task again, with what was missing. Its owner hears of it. */
export async function reopenAgentTask(
  tx: AgentTaskTx,
  scope: AgentTaskScope,
  facts: AgentTaskChatFacts,
  by: AgentTaskActor,
  input: { taskId: string; say: string },
): Promise<AgentTaskAnswer> {
  await lock(tx, scope, [by.sessionId]);
  const task = await read(tx, scope, input.taskId);
  if (!task) return no("no_task");
  if (by.sessionId !== null && !(await asksFor(tx, scope, task, by.sessionId))) {
    return no("not_allowed");
  }
  if (task.state === "open") return no("still_open");
  if (task.aboveState !== null && task.aboveState !== "open") return no("settled_above");
  const known = await had(tx, scope, facts, by, task);
  if (known === null) return no("changed");
  if (await privateToOthers(tx, scope, by, [task.owner])) return no("private");
  await tx.execute(sql`update agent_tasks set state = 'open', settled_at = null,
      settled_revision = settled_revision + 1, updated_at = now()
    where workspace_id = ${scope.workspaceId} and id = ${task.id}`);
  const shift = new Shift();
  await count(tx, scope, shift, [task.id], 1);
  await shift.write(tx, scope);
  await log(tx, scope, by, [{ taskId: task.id, kind: "reopened", say: input.say }]);
  const settledRevision = task.settledRevision + 1;
  await knows(tx, scope, by, { ...task, state: "open", settledRevision }, known);
  return yes;
}

/**
 * Takes deleted chats out of their tasks, in the transaction that deletes them
 * and before it does. What one of them asked for, or owned when the chat that
 * asked was gone already, is dropped unless a living chat owns it. A person's own
 * tasks stay, and so do those that waited for a person before. Settled tasks that
 * no chat is left for are deleted with their log.
 * Chats that no task names need no lock: the caller holds them for update, so
 * no task can come to name them meanwhile. Otherwise it waits only shortly for
 * other writes, and throws `WorkspaceControlBusyError` before it changes anything.
 */
export async function dropTasksOfDeletedChats(
  tx: AgentTaskTx,
  scope: AgentTaskScope,
  facts: AgentTaskChatFacts,
  chats: string[],
): Promise<void> {
  if (chats.length === 0) return;
  const gone = uuids(chats);
  const names = (table: SQL, column: SQL) => sql`exists (select 1 from ${table}
    where workspace_id = ${scope.workspaceId} and ${column} = any(${gone}))`;
  const [any] = await rawRows<{ found: boolean }>(
    tx,
    sql`select ${names(sql`agent_tasks`, sql`owner_session_id`)}
      or ${names(sql`agent_task_groups`, sql`asker_session_id`)}
      or ${names(sql`agent_task_groups`, sql`asked_by_session_id`)}
      or ${names(sql`agent_task_told`, sql`session_id`)} as found`,
  );
  if (!any!.found) return;
  await lockShortly(tx, scope);
  // What they were told in a turn that was cut off doesn't count, and nothing
  // will say so once their turns are gone.
  await tx.execute(sql`delete from agent_task_told told using ${facts.turns} heard_in
    where told.workspace_id = ${scope.workspaceId} and told.session_id = any(${gone})
      and heard_in.id = told.turn_id and heard_in.ended = 'cut_off'`);
  const its = await rawRows<{ id: string }>(
    tx,
    sql`select t.id from agent_tasks t
      join agent_task_groups g on g.workspace_id = t.workspace_id and g.id = t.group_id
      where t.workspace_id = ${scope.workspaceId} and t.state = 'open' and g.under_task_id is null
        and (t.owner_session_id = any(${gone}) or g.asker_session_id = any(${gone}))`,
  );
  await tx.execute(sql`update agent_tasks set owner_session_id = null, updated_at = now()
    where workspace_id = ${scope.workspaceId} and owner_session_id = any(${gone})`);
  await tx.execute(sql`update agent_task_groups set
      asker_session_id = case when asker_session_id = any(${gone}) then null else asker_session_id end,
      asked_by_session_id = case when asked_by_session_id = any(${gone}) then null else asked_by_session_id end
    where workspace_id = ${scope.workspaceId}
      and (asker_session_id = any(${gone}) or asked_by_session_id = any(${gone}))`);
  const roots = await rawRows<{ id: string }>(
    tx,
    sql`select t.id from agent_tasks t
      join agent_task_groups g on g.workspace_id = t.workspace_id and g.id = t.group_id
      where t.workspace_id = ${scope.workspaceId} and t.id = any(${uuids(its.map((row) => row.id))})
        and t.owner_session_id is null and g.asker_session_id is null and g.asked_by_chat`,
  );
  const shift = new Shift();
  const nobody = { sessionId: null, turnId: null, subjectId: null, authority: null };
  const why = "Dropped when the chat that asked for it was deleted.";
  await dropUnneeded(
    tx,
    scope,
    nobody,
    shift,
    roots.map((row) => row.id),
    why,
  );
  await shift.write(tx, scope);
  await deleteTasksWithoutChats(tx, scope);
}

/**
 * A top task goes with everything under it, once all of it is settled, no chat
 * is left on any of it, and no open task needs a part. Until then somebody may
 * still ask for its results.
 */
async function deleteTasksWithoutChats(tx: AgentTaskTx, scope: AgentTaskScope): Promise<void> {
  const gone = await rawRows<{ group_id: string }>(
    tx,
    sql`with recursive inside (top, id, over) as (
        select t.id, t.id, true from agent_task_groups g
        join agent_tasks t on t.workspace_id = g.workspace_id and t.group_id = g.id
        where g.workspace_id = ${scope.workspaceId} and g.under_task_id is null
          and g.asker_session_id is null and g.asked_by_session_id is null
          and t.state <> 'open' and t.owner_session_id is null
          -- A person who asked without a chat is still there.
          and g.asked_by_chat
        union
        select inside.top, t.id, t.state <> 'open' and t.owner_session_id is null
        from inside
        join agent_task_groups g on g.workspace_id = ${scope.workspaceId}
          and g.under_task_id = inside.id
        join agent_tasks t on t.workspace_id = g.workspace_id and t.group_id = g.id
      )
      delete from agent_tasks t
      where t.workspace_id = ${scope.workspaceId} and t.id in (
        select inside.top from inside group by inside.top having bool_and(inside.over
          and not exists (select 1 from agent_task_needs n
            join agent_tasks later on later.workspace_id = n.workspace_id and later.id = n.task_id
            where n.workspace_id = ${scope.workspaceId} and n.needs_task_id = inside.id
              and later.state = 'open')))
      returning t.group_id`,
  );
  if (gone.length === 0) return;
  await tx.execute(sql`delete from agent_task_groups g
    where g.workspace_id = ${scope.workspaceId}
      and g.id = any(${uuids([...new Set(gone.map((row) => row.group_id))])})
      and not exists (select 1 from agent_tasks t
        where t.workspace_id = g.workspace_id and t.group_id = g.id)`);
}
