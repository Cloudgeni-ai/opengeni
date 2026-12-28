// Which chat hears what about agent tasks, worked out from the tables each time.
// The rules are in rules.ts; this reads the facts they need, and writes down
// what a turn was told. Reading takes no lock: everything told has a name that
// holds only for the state it was read in, so a change in between is new news.
import { type SQL, sql } from "drizzle-orm";
import { rawRows } from "../database";
import { agentTaskTold } from "../schema";
import { anyOf } from "../sql-arrays";
import {
  type AgentTaskChatFacts,
  type AgentTaskScope,
  type AgentTaskTx,
  assignmentNameSql,
  type AgentTaskChat,
  idList,
  ownerHeard,
  readChats,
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
  /** With this told, the chat has read every note that goes with the task, up to this one. */
  note?: number;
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
  assignments: { taskId: string; name: string; note?: number }[];
  groups: AgentTaskGroupNews[];
  /** Tasks it had heard were its own, and that somebody else gave on or dropped. */
  lost?: { taskId: string; name: string }[];
};

type GroupRow = {
  id: string;
  above: string | null;
  above_epoch: number | null;
  above_group: string | null;
  asker: string | null;
};

/** The chats looked up so far, so that none is looked up twice for one answer. */
class Chats {
  private readonly known = new Map<string, AgentTaskChat>();

  constructor(
    private readonly tx: AgentTaskTx,
    private readonly scope: AgentTaskScope,
    private readonly facts: AgentTaskChatFacts,
  ) {}

  async read(ids: Iterable<string | null>): Promise<void> {
    const missing = [...new Set(ids)].filter(
      (id): id is string => id !== null && !this.known.has(id),
    );
    if (missing.length === 0) return;
    for (const chat of await readChats(this.tx, this.scope, this.facts, missing)) {
      this.known.set(chat.id, chat);
    }
  }

  /** One that was read. A chat that isn't there any more can't go on. */
  get(id: string): Pick<AgentTaskChat, "stopped" | "gave_up" | "turn_id" | "wait_turn_ids"> {
    return (
      this.known.get(id) ?? { stopped: "deleted", gave_up: null, turn_id: null, wait_turn_ids: [] }
    );
  }
}

type StandingTask = { id: string; group: string; owner: string | null; name: string };

/** These groups and every group under an open task in them. */
async function readGroupsUnder(
  tx: AgentTaskTx,
  scope: AgentTaskScope,
  groups: SQL,
): Promise<string[]> {
  const rows = await rawRows<{ id: string }>(
    tx,
    sql`with recursive inside (id) as (
        select top.id from (${groups}) top (id)
        union
        select below.id from inside cross join lateral (
          select g.id from agent_tasks t
          join agent_task_groups g on g.workspace_id = t.workspace_id and g.under_task_id = t.id
          where t.workspace_id = ${scope.workspaceId} and t.group_id = inside.id
            and t.state = 'open' and t.open_under > 0 offset 0) below
      )
      select id from inside`,
  );
  return rows.map((row) => row.id);
}

/** A task that can be worked on, unless it stands still. */
type ReadyTask = {
  id: string;
  group_id: string;
  owner: string | null;
  owner_epoch: number;
  settled_revision: number;
  ready_revision: number;
};
const readyColumns = sql`t.id, t.number, t.group_id, t.owner_session_id as owner, t.owner_epoch,
  t.settled_revision, t.ready_revision`;

/** Every task that stands still, in these groups or in the whole workspace. */
async function readStanding(
  tx: AgentTaskTx,
  scope: AgentTaskScope,
  facts: AgentTaskChatFacts,
  chats: Chats,
  groups: readonly string[] | null,
): Promise<StandingTask[]> {
  const ready = await rawRows<ReadyTask>(
    tx,
    groups === null
      ? sql`select ${readyColumns} from agent_tasks t
          where t.workspace_id = ${scope.workspaceId} and ${readySql} order by t.number`
      : sql`select t.* from ${idList(groups)} inside (id) cross join lateral (
            select ${readyColumns} from agent_tasks t
            where t.workspace_id = ${scope.workspaceId} and t.group_id = inside.id and ${readySql}
            offset 0) t
          order by t.number`,
  );
  return await whichStand(tx, scope, facts, chats, ready);
}

/** Those of these tasks that stand still, by id, with the name of the standstill. */
export async function standingAgentTasks(
  tx: AgentTaskTx,
  scope: AgentTaskScope,
  facts: AgentTaskChatFacts,
  ids: readonly string[],
): Promise<Map<string, string>> {
  const ready = await rawRows<ReadyTask>(
    tx,
    sql`select ${readyColumns} from ${idList(ids)} asked (id)
      join agent_tasks t on t.workspace_id = ${scope.workspaceId} and t.id = asked.id
      where ${readySql}`,
  );
  const standing = await whichStand(tx, scope, facts, new Chats(tx, scope, facts), ready);
  return new Map(standing.map((task) => [task.id, task.name]));
}

async function whichStand(
  tx: AgentTaskTx,
  scope: AgentTaskScope,
  facts: AgentTaskChatFacts,
  chats: Chats,
  ready: readonly ReadyTask[],
): Promise<StandingTask[]> {
  await chats.read(ready.map((task) => task.owner));
  const ownerOf = (task: { owner: string | null }) =>
    task.owner === null ? null : chats.get(task.owner);
  // What a chat hasn't heard of yet starts it, so it can't have given that up. What a
  // turn heard that a person stopped doesn't.
  const givenUp = ready.filter((task) => {
    const owner = ownerOf(task);
    return owner !== null && owner.stopped === null && owner.gave_up !== null;
  });
  const stoppedTurns = [...new Set(givenUp.map((task) => ownerOf(task)!.gave_up!))].flatMap(
    (name) => (name.startsWith("stop:") ? [name.slice("stop:".length)] : []),
  );
  const heard = new Set(
    givenUp.length === 0
      ? []
      : (
          await rawRows<{ id: string }>(
            tx,
            sql`select t.id from ${idList(givenUp.map((task) => task.id))} asked (id)
              join agent_tasks t on t.workspace_id = ${scope.workspaceId} and t.id = asked.id
              where ${ownerHeard(facts)} or exists (
                select 1 from agent_task_told told
                join ${idList(stoppedTurns)} stopped (turn_id) on stopped.turn_id = told.turn_id
                where told.workspace_id = t.workspace_id and told.task_id = t.id
                  and told.session_id = t.owner_session_id and told.kind = 'assignment'
                  and told.name = ${assignmentNameSql})`,
          )
        ).map((row) => row.id),
  );
  return ready.flatMap((task) => {
    const owner = ownerOf(task);
    const name = standstill({
      state: "open",
      waits: false,
      owner:
        owner === null
          ? { kind: "nobody" }
          : owner.stopped !== null
            ? { kind: "stopped", event: owner.stopped }
            : owner.gave_up !== null && heard.has(task.id)
              ? { kind: "gave_up", event: owner.gave_up }
              : { kind: "goes" },
      ownerEpoch: task.owner_epoch,
      settledRevision: task.settled_revision,
      readyRevision: task.ready_revision,
    });
    return name ? [{ id: task.id, group: task.group_id, owner: task.owner, name }] : [];
  });
}

/** These groups and every group above them. */
async function readWaysUp(
  tx: AgentTaskTx,
  scope: AgentTaskScope,
  groups: string[],
): Promise<Map<string, GroupRow>> {
  if (groups.length === 0) return new Map();
  const rows = await rawRows<GroupRow>(
    tx,
    sql`with recursive up (id, above, above_epoch, above_group, asker) as (
        select g.id, g.under_task_id, above.owner_epoch, above.group_id, g.asker_session_id
        from ${idList(groups)} asked (id)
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
      select * from up`,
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

/**
 * The rule: the group through which each standing task's responsible chat is
 * told, for the tasks in these groups or in the whole workspace.
 */
async function route(
  tx: AgentTaskTx,
  scope: AgentTaskScope,
  facts: AgentTaskChatFacts,
  chats: Chats,
  groups: readonly string[] | null,
) {
  const standing = await readStanding(tx, scope, facts, chats, groups);
  const toTell = new Map<string, StandingTask[]>();
  const left: string[] = [];
  if (standing.length === 0) return { toTell, left };
  const up = await readWaysUp(tx, scope, [...new Set(standing.map((task) => task.group))]);
  await chats.read([...up.values()].map((group) => group.asker));
  const told = new Map<string, ToldRow[]>();
  const rows = await rawRows<ToldRow>(
    tx,
    sql`with told as materialized (select told.task_id, told.session_id, told.name,
        told.place_task_id, told.place_epoch, told.turn_id
      from agent_task_told told
      where told.workspace_id = ${scope.workspaceId} and told.kind = 'standstill'
        and ${anyOf(
          sql`told.task_id`,
          standing.map((task) => task.id),
          "uuid",
        )}), heard_in as materialized (
        select one.id, one.ended from (select distinct turn_id as id from told) turn
        cross join lateral (select * from ${facts.turns} one where one.id = turn.id offset 0) one)
      select told.*, heard_in.ended from told left join heard_in on heard_in.id = told.turn_id
      where heard_in.ended is distinct from 'cut_off'`,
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
      const asker = chats.get(group.asker);
      const heard = rowsOfTask.filter((row) => row.session_id === group.asker && holds(row));
      const answer = responsibleAsker([
        {
          canGoOn: asker.stopped === null,
          gaveUpOnIt: group.asker === task.owner,
          heard: howHeard(asker, heard),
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
  return { toTell, left };
}

function howHeard(
  chat: Pick<AgentTaskChat, "turn_id" | "wait_turn_ids">,
  rows: ToldRow[],
): Asker["heard"] {
  let heard: Asker["heard"] = "untold";
  for (const row of rows) {
    if (row.turn_id === chat.turn_id || chat.wait_turn_ids.includes(row.turn_id)) return "acting";
    // It let it wait or asked a person, and that is over: it is told again.
    if (row.ended !== "waited") heard = "passed";
  }
  return heard;
}

/**
 * Task `t` of group `g` under `above` is settled, and the group's present asker
 * doesn't know. `is not distinct from` keeps PostgreSQL to the task's index: by
 * the chat's, it would read all that chat was ever told, again for every group.
 */
const isUntoldResult = (facts: AgentTaskChatFacts, by = sql``) => sql`(
  t.workspace_id = g.workspace_id and t.group_id = g.id and t.state <> 'open' and not exists (
    select 1 from agent_task_told told
    where told.workspace_id = g.workspace_id and told.task_id = t.id
      and told.session_id is not distinct from g.asker_session_id and told.kind = 'result'
      and told.name = ${resultNameSql}
      and told.place_task_id is not distinct from g.under_task_id
      and told.place_epoch is not distinct from above.owner_epoch
      and ${toldCounts(facts)} ${by}))`;

/**
 * The group's asker hears of task `t` from the answer of the chat that has it
 * (`settleAgentTasksWithAnswer`), which that chat's turn wrote down as told. But no
 * turn of the asker's own has read the answer yet.
 */
const isUnreadAnswer = (facts: AgentTaskChatFacts) => sql`(${isUntoldResult(
  facts,
  sql`and exists (select 1 from session_turns own where own.workspace_id = told.workspace_id
    and own.id = told.turn_id and own.session_id = told.session_id)`,
)} and (exists (
    select 1 from session_system_update_outbox sent
    where sent.workspace_id = g.workspace_id and sent.source_session_id = t.owner_session_id
      and sent.target_session_id = g.asker_session_id and sent.status = 'pending'
      and sent.kind = 'child_terminal_result')
  or exists (
    select 1 from session_system_updates came
    where came.workspace_id = g.workspace_id and came.session_id = g.asker_session_id
      and came.state = 'pending' and came.kind = 'child_terminal_result'
      and came.source_id = t.owner_session_id::text)))`;

/** The results under a task that its owner hasn't been told, or hasn't read yet. */
export async function untoldResultsUnder(
  tx: AgentTaskTx,
  scope: AgentTaskScope,
  facts: AgentTaskChatFacts,
  taskId: string,
): Promise<{ id: string; group: string; name: string; state: "done" | "dropped" }[]> {
  return await rawRows(
    tx,
    sql`select t.id, t.group_id as "group", ${resultNameSql} as name, t.state
      from agent_task_groups g
      join agent_tasks above
        on above.workspace_id = g.workspace_id and above.id = g.under_task_id
      join agent_tasks t on t.workspace_id = g.workspace_id and t.group_id = g.id
        and (${isUntoldResult(facts)} or ${isUnreadAnswer(facts)})
      where g.workspace_id = ${scope.workspaceId} and g.under_task_id = ${taskId}
      order by t.number`,
  );
}

/**
 * Task `t` of group `g` was dropped by the chat that was started for it, and the
 * answer that ends that turn tells it (`settleAgentTasksWithAnswer`). The answer is
 * sent a moment after the turn's end. If none has come in a minute, it is news like
 * any other. In a group with others an answer isn't sent, so nothing waits for it.
 */
const itsAnswerMayTell = (facts: AgentTaskChatFacts) => sql`(t.state = 'dropped'
  and t.settled_by_answer and exists (
    select 1 from agent_task_log l join ${facts.turns} dropped_in on dropped_in.id = l.turn_id
    where l.workspace_id = t.workspace_id and l.task_id = t.id and l.kind = 'dropped'
      and l.session_id = t.owner_session_id
      and (dropped_in.ended is null or dropped_in.ended = 'done' and exists (
        select 1 from session_turns ended
        join sessions its on its.workspace_id = ended.workspace_id and its.id = ended.session_id
        where ended.workspace_id = l.workspace_id and ended.id = l.turn_id
          and ended.finished_at > now() - interval '1 minute'
          and its.parent_session_id = g.asker_session_id
          and not exists (select 1 from agent_tasks other
            where other.workspace_id = t.workspace_id and other.group_id = t.group_id
              and other.id <> t.id)
          and not exists (select 1 from session_system_update_outbox sent
            where sent.workspace_id = its.workspace_id and sent.source_session_id = its.id
              and sent.kind = 'child_terminal_result' and sent.created_at >= ended.finished_at)))))`;

/**
 * Those of these groups for which nothing moves: of all that their open tasks
 * wait for, near or far, none can be worked on. It looks one step further each
 * time and leaves a group at the first task that can, which is usually near.
 */
async function groupsAtRest(
  tx: AgentTaskTx,
  scope: AgentTaskScope,
  facts: AgentTaskChatFacts,
  chats: Chats,
  groups: readonly string[],
): Promise<Set<string>> {
  const resting = new Set(groups);
  const seen = new Set<string>();
  type Found = ReadyTask & { root: string; ready: boolean };
  const columns = sql`${readyColumns}, ${readySql} as ready`;
  let found = await rawRows<Found>(
    tx,
    sql`select root.id as root, t.* from ${idList(groups)} root (id) cross join lateral (
        select ${columns} from agent_tasks t
        where t.workspace_id = ${scope.workspaceId} and t.group_id = root.id and t.state = 'open'
        offset 0) t`,
  );
  for (;;) {
    const ready = found.filter((task) => task.ready);
    const standing = new Set(
      (await whichStand(tx, scope, facts, chats, ready)).map((task) => task.id),
    );
    for (const task of ready) if (!standing.has(task.id)) resting.delete(task.root);
    const next = found.filter((task) => {
      const key = `${task.root} ${task.id}`;
      if (task.ready || !resting.has(task.root) || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    if (next.length === 0) return resting;
    found = await rawRows<Found>(
      tx,
      sql`select distinct on (step.root, t.id) step.root, t.*
        from unnest(${`{${next.map((task) => task.root).join(",")}}`}::uuid[],
          ${`{${next.map((task) => task.id).join(",")}}`}::uuid[]) step (root, id)
        cross join lateral (
          (select ${columns} from agent_task_needs n
            join agent_tasks t on t.workspace_id = n.workspace_id and t.id = n.needs_task_id
            where n.workspace_id = ${scope.workspaceId} and n.task_id = step.id and t.state = 'open')
          union all
          (select ${columns} from agent_task_groups g
            join agent_tasks t on t.workspace_id = g.workspace_id and t.group_id = g.id
            where g.workspace_id = ${scope.workspaceId} and g.under_task_id = step.id
              and t.state = 'open')) t`,
    );
  }
}

/** Whose news to read: one chat's, when its turn starts, or everybody's, in a search. */
export type AgentTaskNewsScope = { chat: string } | "everything";

/** The standing tasks that chats hear of, with all that is under the groups they are told of. */
async function routeFor(
  tx: AgentTaskTx,
  scope: AgentTaskScope,
  facts: AgentTaskChatFacts,
  chats: Chats,
  of: AgentTaskNewsScope,
): Promise<Awaited<ReturnType<typeof route>>> {
  if (of === "everything") return await route(tx, scope, facts, chats, null);
  const askedFor = sql`select g.id from agent_task_groups g
    where g.workspace_id = ${scope.workspaceId} and g.asker_session_id = ${of.chat}`;
  return await route(tx, scope, facts, chats, await readGroupsUnder(tx, scope, askedFor));
}

/**
 * What chats would be told of their tasks if their turns started now. Read it
 * when the chat's wait is over and before its new turn is written down: the turn
 * that ends a wait brings again what the chat waited with. `left` are
 * the tasks that stand still with no chat left to act, as far as they were read:
 * only `everything` gives all of them.
 */
export async function readAgentTaskNews(
  tx: AgentTaskTx,
  scope: AgentTaskScope,
  facts: AgentTaskChatFacts,
  now: Date,
  of: AgentTaskNewsScope,
): Promise<{ chats: Map<string, AgentTaskNews>; left: string[] }> {
  const only = of === "everything" ? null : of.chat;
  const known = new Chats(tx, scope, facts);
  const chats = new Map<string, AgentTaskNews>();
  const newsOf = (chat: string) => {
    const news = chats.get(chat) ?? { assignments: [], groups: [] };
    chats.set(chat, news);
    return news;
  };

  const assignments = await rawRows<{ id: string; owner: string; name: string }>(
    tx,
    sql`select t.id, t.owner_session_id as owner, ${assignmentNameSql} as name
            from agent_tasks t
            where t.workspace_id = ${scope.workspaceId} and ${readySql}
              and ${only ? sql`t.owner_session_id = ${only}` : sql`t.owner_session_id is not null`}
              and not ${ownerHeard(facts)}
            order by t.number`,
  );
  await known.read(assignments.map((row) => row.owner));
  for (const row of assignments) {
    if (known.get(row.owner).stopped !== null) continue;
    newsOf(row.owner).assignments.push({ taskId: row.id, name: row.name });
  }

  const { toTell, left } = await routeFor(tx, scope, facts, known, of);

  // What is untold and what is open come from one statement: a task settled in
  // between would make its group look finished without its result.
  const groups = await rawRows<{
    id: string;
    asker: string;
    above: string | null;
    above_epoch: number | null;
    open: number;
    results: { id: string; name: string; dropped: boolean }[] | null;
    problems: number | null;
    last_told: Date | string | null;
  }>(
    tx,
    sql`select g.id, g.asker_session_id as asker, g.under_task_id as above,
        above.owner_epoch as above_epoch, untold.results, tasks.open, heard.problems,
        heard.last_told
      from agent_task_groups g
      left join agent_tasks above
        on above.workspace_id = g.workspace_id and above.id = g.under_task_id
      cross join lateral (
        select json_agg(json_build_object(
            'id', t.id, 'name', ${resultNameSql}, 'dropped', t.state = 'dropped')
          order by t.number) as results
        from agent_tasks t where ${isUntoldResult(facts)} and not ${itsAnswerMayTell(facts)}) untold
      cross join lateral (
        select count(*)::int as open from agent_tasks t
        where t.workspace_id = g.workspace_id and t.group_id = g.id and t.state = 'open') tasks
      cross join lateral (
        select sum(told.problems)::int as problems, max(told.last_told) as last_told
        from (select told.turn_id, count(*) filter (where told.problem) as problems,
            max(told.told_at) as last_told
          from agent_task_told told
          where told.workspace_id = g.workspace_id and told.session_id = g.asker_session_id
            and told.group_id = g.id
            and told.place_task_id is not distinct from g.under_task_id
            and told.place_epoch is not distinct from above.owner_epoch
          group by told.turn_id) told
        where ${toldCounts(facts)}) heard
      where g.workspace_id = ${scope.workspaceId}
        and ${only ? sql`g.asker_session_id = ${only}` : sql`g.asker_session_id is not null`}
        and (g.under_task_id is null or above.state = 'open')
        and (untold.results is not null or ${anyOf(sql`g.id`, [...toTell.keys()], "uuid")})`,
  );
  await known.read(groups.map((group) => group.asker));
  const due: { group: (typeof groups)[number]; items: AgentTaskNewsItem[] }[] = [];
  const dueAtRest: typeof due = [];
  for (const group of groups) {
    if (known.get(group.asker).stopped !== null) continue;
    const items: AgentTaskNewsItem[] = [
      ...(toTell.get(group.id) ?? []).map(({ id, name }) => ({
        taskId: id,
        kind: "standstill" as const,
        name,
        problem: true,
      })),
      ...(group.results ?? []).map(({ id, name, dropped }) => ({
        taskId: id,
        kind: "result" as const,
        name,
        problem: dropped,
      })),
    ];
    const untoldProblems = items.filter((item) => item.problem).length;
    const isDue = (atRest: boolean) =>
      groupIsDue({
        untoldProblems,
        untoldResults: items.length - untoldProblems,
        problemsTold: group.problems ?? 0,
        msSinceTold:
          group.last_told === null ? null : now.getTime() - new Date(group.last_told).getTime(),
        allSettled: group.open === 0,
        atRest,
      });
    if (isDue(false)) due.push({ group, items });
    else if (isDue(true)) dueAtRest.push({ group, items });
  }
  if (dueAtRest.length > 0) {
    const ids = dueAtRest.map(({ group }) => group.id);
    const resting = await groupsAtRest(tx, scope, facts, known, ids);
    due.push(...dueAtRest.filter(({ group }) => resting.has(group.id)));
  }
  for (const { group, items } of due) {
    newsOf(group.asker).groups.push({
      groupId: group.id,
      placeTaskId: group.above,
      placeEpoch: group.above_epoch,
      items,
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
  const notes = [...news.assignments, ...news.groups.flatMap(({ items }) => items)];
  const rows: (typeof agentTaskTold.$inferInsert)[] = [
    ...notes.flatMap(({ taskId, note }) =>
      note === undefined ? [] : [{ ...line, taskId, kind: "note" as const, name: String(note) }],
    ),
    ...(news.lost ?? []).map((item) => ({ ...line, ...item, kind: "lost" as const })),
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
 * Results of top tasks that the chat that asked hasn't been told and can't be,
 * or that a person asked for without a chat. A person sees them where they see
 * tasks that no chat is left for.
 */
export async function readAgentTaskResultsLeft(
  tx: AgentTaskTx,
  scope: AgentTaskScope,
  facts: AgentTaskChatFacts,
): Promise<string[]> {
  const rows = await rawRows<{ id: string; asker: string | null }>(
    tx,
    sql`select t.id, g.asker_session_id as asker from agent_task_groups g
      join agent_tasks t on t.workspace_id = g.workspace_id and t.group_id = g.id
      where g.workspace_id = ${scope.workspaceId} and g.under_task_id is null
        and t.state <> 'open'
        and not exists (
          select 1 from agent_task_told told
          where told.workspace_id = g.workspace_id and told.task_id = t.id
            and (g.asker_session_id is null or told.session_id = g.asker_session_id)
            and told.kind = 'result' and told.place_task_id is null
            and told.name = ${resultNameSql} and ${toldCounts(facts)})
      order by t.number`,
  );
  const known = new Chats(tx, scope, facts);
  await known.read(rows.map((row) => row.asker));
  return rows.flatMap((row) =>
    row.asker === null || known.get(row.asker).stopped !== null ? [row.id] : [],
  );
}
