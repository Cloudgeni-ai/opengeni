// Which chat hears what about agent tasks, worked out from the tables each time.
// The rules are in rules.ts; this reads the facts they need, and writes down
// what a turn was told. Reading takes no lock: everything told has a name that
// holds only for the state it was read in, so a change in between is new news.
import { and, type SQL, sql } from "drizzle-orm";
import { rawRows } from "../database";
import { agentTaskTold } from "../schema";
import { anyOf } from "../sql-arrays";
import {
  type AgentTaskChatFacts,
  type AgentTaskScope,
  type AgentTaskTx,
  assignmentNameSql,
  readySql,
  resultNameSql,
  toldCounts,
} from "./facts";
import { type Asker, groupIsDue, responsibleAsker, standstill } from "./rules";

export type AgentTaskNewsItem = {
  taskId: string;
  kind: "result" | "standstill";
  name: string;
  /** Dropped, or standing still. */
  problem: boolean;
};

/** What one chat is told of one group, and where it stands above that group. */
export type AgentTaskGroupNews = {
  groupId: string;
  placeTaskId: string | null;
  placeEpoch: number | null;
  items: AgentTaskNewsItem[];
};

export type AgentTaskNews = {
  /** Tasks the chat can work on and hasn't been told of as they are now. */
  assignments: { taskId: string; name: string }[];
  groups: AgentTaskGroupNews[];
};

type GroupRow = {
  id: string;
  above: string | null;
  above_epoch: number | null;
  above_group: string | null;
  asker: string | null;
  stopped: string | null;
  turn_id: string | null;
  wait_turn_id: string | null;
};

type StandingTask = { id: string; group: string; owner: string | null; name: string };

/** Every task of the workspace that stands still. */
async function readStanding(
  tx: AgentTaskTx,
  scope: AgentTaskScope,
  facts: AgentTaskChatFacts,
): Promise<StandingTask[]> {
  const rows = await rawRows<{
    id: string;
    group_id: string;
    owner: string | null;
    owner_epoch: number;
    settled_revision: number;
    ready_revision: number;
    stopped: string | null;
    gave_up: string | null;
  }>(
    tx,
    // Two reads, so that the second can start from the chats that stopped.
    sql`select t.id, t.number, t.group_id, t.owner_session_id as owner, t.owner_epoch,
        t.settled_revision, t.ready_revision, null as stopped, null as gave_up
      from agent_tasks t
      where t.workspace_id = ${scope.workspaceId} and ${readySql} and t.owner_session_id is null
      union all
      select t.id, t.number, t.group_id, t.owner_session_id, t.owner_epoch,
        t.settled_revision, t.ready_revision, chat.stopped, chat.gave_up
      from ${facts.chats} chat
      join agent_tasks t on t.workspace_id = chat.workspace_id and t.owner_session_id = chat.id
      where chat.workspace_id = ${scope.workspaceId}
        and (chat.stopped is not null or chat.gave_up is not null)
        and t.workspace_id = ${scope.workspaceId} and ${readySql}
      order by number`,
  );
  return rows.flatMap((row) => {
    const name = standstill({
      state: "open",
      waits: false,
      owner:
        row.owner === null
          ? { kind: "nobody" }
          : row.stopped !== null
            ? { kind: "stopped", event: row.stopped }
            : row.gave_up !== null
              ? { kind: "gave_up", event: row.gave_up }
              : { kind: "goes" },
      ownerEpoch: row.owner_epoch,
      settledRevision: row.settled_revision,
      readyRevision: row.ready_revision,
    });
    return name ? [{ id: row.id, group: row.group_id, owner: row.owner, name }] : [];
  });
}

/** These groups and every group above them, with who hears of each now. */
async function readWaysUp(
  tx: AgentTaskTx,
  scope: AgentTaskScope,
  facts: AgentTaskChatFacts,
  groups: string[],
): Promise<Map<string, GroupRow>> {
  if (groups.length === 0) return new Map();
  const rows = await rawRows<GroupRow>(
    tx,
    sql`with recursive up (id, above, above_epoch, above_group, asker) as (
        select g.id, g.under_task_id, above.owner_epoch, above.group_id, g.asker_session_id
        from unnest(${`{${groups.join(",")}}`}::uuid[]) asked (id)
        join agent_task_groups g on g.workspace_id = ${scope.workspaceId} and g.id = asked.id
        left join agent_tasks above
          on above.workspace_id = g.workspace_id and above.id = g.under_task_id
        union
        select g.id, g.under_task_id, above.owner_epoch, above.group_id, g.asker_session_id
        from up
        join agent_task_groups g on g.workspace_id = ${scope.workspaceId} and g.id = up.above_group
        left join agent_tasks above
          on above.workspace_id = g.workspace_id and above.id = g.under_task_id
      )
      select up.*, chat.stopped, chat.turn_id, chat.wait_turn_id
      from up left join ${facts.chats} chat
        on chat.workspace_id = ${scope.workspaceId} and chat.id = up.asker`,
  );
  return new Map(rows.map((row) => [row.id, row]));
}

type ToldRow = {
  task_id: string;
  session_id: string;
  name: string;
  place_task_id: string | null;
  place_epoch: number | null;
  turn_id: string;
  ended: string | null;
};

/** The rule: the group through which each standing task's responsible chat is told. */
async function route(tx: AgentTaskTx, scope: AgentTaskScope, facts: AgentTaskChatFacts) {
  const standing = await readStanding(tx, scope, facts);
  const toTell = new Map<string, StandingTask[]>();
  const left: string[] = [];
  const inGroup = new Map<string, number>();
  if (standing.length === 0) return { toTell, left, inGroup };
  for (const task of standing) inGroup.set(task.group, (inGroup.get(task.group) ?? 0) + 1);
  const up = await readWaysUp(tx, scope, facts, [...inGroup.keys()]);
  const told = new Map<string, ToldRow[]>();
  const rows = await rawRows<ToldRow>(
    tx,
    sql`select told.task_id, told.session_id, told.name, told.place_task_id, told.place_epoch,
        told.turn_id, heard_in.ended
      from agent_task_told told
      left join ${facts.turns} heard_in on heard_in.id = told.turn_id
      where told.workspace_id = ${scope.workspaceId} and told.kind = 'standstill'
        and ${anyOf(
          sql`told.task_id`,
          standing.map((task) => task.id),
          "uuid",
        )}
        and heard_in.ended is distinct from 'cut_off'`,
  );
  for (const row of rows) told.set(row.task_id, [...(told.get(row.task_id) ?? []), row]);

  for (const task of standing) {
    const rowsOfTask = (told.get(task.id) ?? []).filter((row) => row.name === task.name);
    const way = (function* () {
      for (let id: string | null = task.group; id !== null;) {
        const group: GroupRow | undefined = up.get(id);
        if (!group) return;
        yield group;
        id = group.above_group;
      }
    })();
    /** Whether the chat still has, on this way up, the place in which it was told. */
    const holds = (row: ToldRow) => {
      for (let id: string | null = task.group; id !== null;) {
        const group: GroupRow | undefined = up.get(id);
        if (!group) return false;
        if (
          group.above === row.place_task_id &&
          group.above_epoch === row.place_epoch &&
          group.asker === row.session_id
        ) {
          return true;
        }
        id = group.above_group;
      }
      return false;
    };
    let found: { group: GroupRow; tell: boolean } | null = null;
    for (const group of way) {
      if (group.asker === null) continue;
      const heard = rowsOfTask.filter((row) => row.session_id === group.asker && holds(row));
      const answer = responsibleAsker([
        {
          canGoOn: group.stopped === null,
          gaveUpOnIt: group.asker === task.owner,
          heard: howHeard(group, heard),
        },
      ]);
      if (!answer) continue;
      found = { group, tell: answer.tell };
      break;
    }
    if (!found) left.push(task.id);
    else if (found.tell) {
      const tasks = toTell.get(found.group.id);
      if (tasks) tasks.push(task);
      else toTell.set(found.group.id, [task]);
    }
  }
  return { toTell, left, inGroup };
}

function howHeard(chat: GroupRow, rows: ToldRow[]): Asker["heard"] {
  let heard: Asker["heard"] = "untold";
  for (const row of rows) {
    if (row.turn_id === chat.turn_id || row.turn_id === chat.wait_turn_id) return "acting";
    // It chose to let it wait, and that wait is over: it is told again.
    if (row.ended !== "waited") heard = "passed";
  }
  return heard;
}

/** Settled tasks whose group's present asker hasn't been told the result, for groups `g`. */
export async function untoldResults(
  tx: AgentTaskTx,
  scope: AgentTaskScope,
  facts: AgentTaskChatFacts,
  groups: SQL,
): Promise<
  { id: string; group: string; name: string; state: "done" | "dropped"; above: string | null }[]
> {
  return await rawRows(
    tx,
    sql`select t.id, t.group_id as "group", ${resultNameSql} as name, t.state,
        g.under_task_id as above
      from agent_task_groups g
      left join agent_tasks above
        on above.workspace_id = g.workspace_id and above.id = g.under_task_id
      join agent_tasks t on t.workspace_id = g.workspace_id and t.group_id = g.id
      where g.workspace_id = ${scope.workspaceId} and g.asker_session_id is not null
        and (g.under_task_id is null or above.state = 'open')
        and t.state <> 'open' and ${groups}
        and not exists (
          select 1 from agent_task_told told
          where told.workspace_id = g.workspace_id and told.task_id = t.id
            and told.session_id = g.asker_session_id and told.kind = 'result'
            and told.name = ${resultNameSql}
            and told.place_task_id is not distinct from g.under_task_id
            and told.place_epoch is not distinct from above.owner_epoch
            and ${toldCounts(facts)})
      order by t.number`,
  );
}

/**
 * Whose news to read:
 * - one chat's, when its turn starts
 * - `standstills`: whoever hears of a task that stands still, after a chat has
 *   stopped, given up or ended a turn. It skips what such an event can't change.
 * - `everything`: the regular check
 */
export type AgentTaskNewsScope = { chat: string } | "standstills" | "everything";

/**
 * What chats would be told of their tasks if their turns started now. `left` are
 * the tasks that stand still with no chat left to act; one chat's news doesn't
 * give all of them.
 */
export async function readAgentTaskNews(
  tx: AgentTaskTx,
  scope: AgentTaskScope,
  facts: AgentTaskChatFacts,
  now: Date,
  of: AgentTaskNewsScope,
): Promise<{ chats: Map<string, AgentTaskNews>; left: string[] }> {
  const only = typeof of === "string" ? null : of.chat;
  const chats = new Map<string, AgentTaskNews>();
  const newsOf = (chat: string) => {
    const news = chats.get(chat) ?? { assignments: [], groups: [] };
    chats.set(chat, news);
    return news;
  };

  const assignments =
    of === "standstills"
      ? []
      : await rawRows<{ id: string; owner: string; name: string }>(
          tx,
          sql`select t.id, t.owner_session_id as owner, ${assignmentNameSql} as name
      from agent_tasks t
      join ${facts.chats} chat
        on chat.workspace_id = t.workspace_id and chat.id = t.owner_session_id
      where t.workspace_id = ${scope.workspaceId} and ${readySql} and chat.stopped is null
        and ${only ? sql`t.owner_session_id = ${only}` : sql`t.owner_session_id is not null`}
        and not exists (
          select 1 from agent_task_told told
          where told.workspace_id = t.workspace_id and told.task_id = t.id
            and told.session_id = t.owner_session_id and told.kind = 'assignment'
            and told.name = ${assignmentNameSql} and ${toldCounts(facts)})
      order by t.number`,
        );
  for (const row of assignments) {
    newsOf(row.owner).assignments.push({ taskId: row.id, name: row.name });
  }

  // A chat that asked for nothing that is still open needn't look for standing tasks.
  const [asks] = only
    ? await rawRows<{ open: boolean }>(
        tx,
        sql`select exists (
            select 1 from agent_task_groups g
            join agent_tasks t on t.workspace_id = g.workspace_id and t.group_id = g.id
            where g.workspace_id = ${scope.workspaceId} and g.asker_session_id = ${only}
              and t.state = 'open') as open`,
      )
    : [{ open: true }];
  const { toTell, left, inGroup } = asks!.open
    ? await route(tx, scope, facts)
    : { toTell: new Map<string, StandingTask[]>(), left: [], inGroup: new Map<string, number>() };

  const items = new Map<string, AgentTaskNewsItem[]>();
  for (const [group, tasks] of toTell) {
    items.set(
      group,
      tasks.map(({ id, name }) => ({ taskId: id, kind: "standstill", name, problem: true })),
    );
  }
  if (of === "standstills" && toTell.size === 0) return { chats, left };
  const results = await untoldResults(
    tx,
    scope,
    facts,
    only
      ? sql`g.asker_session_id = ${only}`
      : of === "standstills"
        ? anyOf(sql`g.id`, [...toTell.keys()], "uuid")
        : sql`true`,
  );
  for (const { id, group, name, state } of results) {
    const item = { taskId: id, kind: "result" as const, name, problem: state === "dropped" };
    const list = items.get(group);
    if (list) list.push(item);
    else items.set(group, [item]);
  }
  if (items.size === 0) return { chats, left };

  const groups = await rawRows<{
    id: string;
    asker: string;
    above: string | null;
    above_epoch: number | null;
    open: number;
    ready: number;
    problems: number;
    last_told: Date | string | null;
  }>(
    tx,
    sql`select g.id, g.asker_session_id as asker, g.under_task_id as above,
        above.owner_epoch as above_epoch, tasks.open, tasks.ready, heard.problems, heard.last_told
      from agent_task_groups g
      left join agent_tasks above
        on above.workspace_id = g.workspace_id and above.id = g.under_task_id
      join ${facts.chats} chat
        on chat.workspace_id = g.workspace_id and chat.id = g.asker_session_id
      cross join lateral (
        select count(*)::int as open, count(*) filter (where ${readySql})::int as ready
        from agent_tasks t
        where t.workspace_id = g.workspace_id and t.group_id = g.id and t.state = 'open') tasks
      cross join lateral (
        select count(*) filter (where told.problem)::int as problems, max(told.told_at) as last_told
        from agent_task_told told
        where told.workspace_id = g.workspace_id and told.session_id = g.asker_session_id
          and told.group_id = g.id
          and told.place_task_id is not distinct from g.under_task_id
          and told.place_epoch is not distinct from above.owner_epoch
          and ${toldCounts(facts)}) heard
      where ${and(
        sql`g.workspace_id = ${scope.workspaceId}`,
        anyOf(sql`g.id`, [...items.keys()], "uuid"),
        sql`chat.stopped is null`,
        only ? sql`g.asker_session_id = ${only}` : undefined,
      )}`,
  );
  for (const group of groups) {
    const news = items.get(group.id)!;
    const untoldProblems = news.filter((item) => item.problem).length;
    const due = groupIsDue({
      untoldProblems,
      untoldResults: news.length - untoldProblems,
      problemsTold: group.problems,
      msSinceTold:
        group.last_told === null ? null : now.getTime() - new Date(group.last_told).getTime(),
      allSettled: group.open === 0,
      atRest: group.ready > 0 && inGroup.get(group.id) === group.ready,
    });
    if (!due) continue;
    newsOf(group.asker).groups.push({
      groupId: group.id,
      placeTaskId: group.above,
      placeEpoch: group.above_epoch,
      items: news,
    });
  }
  return { chats, left };
}

/** Writes down that a turn of this chat was told this, in the transaction that starts it. */
export async function tellAgentTaskNews(
  tx: AgentTaskTx,
  scope: AgentTaskScope,
  turn: { sessionId: string; turnId: string },
  news: AgentTaskNews,
  now: Date,
): Promise<void> {
  const line = { ...scope, ...turn, toldAt: now };
  const rows: (typeof agentTaskTold.$inferInsert)[] = [
    ...news.assignments.map((item) => ({ ...line, ...item, kind: "assignment" as const })),
    ...news.groups.flatMap(({ items, ...place }) =>
      items.map((item) => ({ ...line, ...place, ...item })),
    ),
  ];
  for (let at = 0; at < rows.length; at += 1_000) {
    await tx.insert(agentTaskTold).values(rows.slice(at, at + 1_000));
  }
}

/**
 * Results of top tasks whose asker is gone or can't be told. A person sees them
 * where they see tasks that no chat is left for.
 */
export async function readAgentTaskResultsLeft(
  tx: AgentTaskTx,
  scope: AgentTaskScope,
  facts: AgentTaskChatFacts,
): Promise<string[]> {
  const rows = await rawRows<{ id: string }>(
    tx,
    sql`select t.id from agent_task_groups g
      join agent_tasks t on t.workspace_id = g.workspace_id and t.group_id = g.id
      left join ${facts.chats} chat
        on chat.workspace_id = g.workspace_id and chat.id = g.asker_session_id
      where g.workspace_id = ${scope.workspaceId} and g.under_task_id is null
        and t.state <> 'open'
        and (g.asker_session_id is null or (chat.stopped is not null and not exists (
          select 1 from agent_task_told told
          where told.workspace_id = g.workspace_id and told.task_id = t.id
            and told.session_id = g.asker_session_id and told.kind = 'result'
            and told.name = ${resultNameSql} and ${toldCounts(facts)})))
      order by t.number`,
  );
  return rows.map((row) => row.id);
}
