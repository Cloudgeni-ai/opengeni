// What a chat gets of its open tasks when its history is compacted, so that no
// summary has to carry them.
import { formatModelContextTimestamp, openAgentTasksContextItem } from "@opengeni/contracts";
import { sql } from "drizzle-orm";
import { type Database, rawRows, withWorkspaceRls } from "../database";
import { AGENT_TASK_CHAT_FACTS as facts } from "./chat-facts";
import { type AgentTaskScope, toldCounts } from "./facts";
import { standingAgentTasks } from "./news";
import { cut } from "./news-text";
import { knowsOf } from "./rules";

/** About 4,000 tokens. */
const ROOM = 16_000;
/** Of that, what is kept for the line saying how many more there are. */
const LAST_LINE = 200;

type Owned = {
  number: number;
  title: string;
  body: string;
  textRevision: number;
  settledRevision: number;
  needsRevision: number;
  ready: boolean;
  asker: string | null;
  /** The text it was last told, as `knowsOf` reads it. */
  known: string;
  said: string | null;
  saidKind: "reopened" | "given" | null;
  note: string | null;
  needs: number[] | null;
};

type Asked = {
  first: number;
  /** Null when somebody else wrote it last: the chat may not have heard of that. */
  title: string | null;
  owner: string | null;
  above: number | null;
  total: number;
  done: number;
  dropped: number;
  open: string[];
};

const count = (tasks: number) => tasks.toLocaleString("en-US");

/** The item, or null for a chat that has none, or where tasks are off. */
export async function openAgentTasksItem(
  db: Database,
  { accountId, workspaceId, sessionId }: AgentTaskScope & { sessionId: string },
): Promise<Record<string, unknown> | null> {
  return await withWorkspaceRls(db, workspaceId, async (scoped) => {
    const tx = scoped as Database;
    const [has] = await rawRows<{ now: string }>(
      tx,
      sql`select now() as now from workspaces w
        where w.id = ${workspaceId} and w.settings -> 'agentTasksEnabled' = 'true'::jsonb
          and (exists (select 1 from agent_tasks t
              where t.workspace_id = w.id and t.owner_session_id = ${sessionId} and t.state = 'open')
            or exists (select 1 from agent_task_groups g
              where g.workspace_id = w.id and g.asker_session_id = ${sessionId}))`,
    );
    if (!has) return null;
    const scope = { accountId, workspaceId };
    const text = openTasksText(
      await ownedTasks(tx, scope, sessionId),
      await askedGroups(tx, scope, sessionId),
      sessionId,
    );
    return text === null
      ? null
      : openAgentTasksContextItem(formatModelContextTimestamp(has.now), text);
  });
}

/** Its open tasks that it has heard are its own. The others are still to come as news. */
const ownedTasks = (tx: Database, { workspaceId }: AgentTaskScope, chat: string) =>
  rawRows<Owned>(
    tx,
    sql`select t.number, t.title, t.body, t.text_revision as "textRevision",
        t.settled_revision as "settledRevision", t.needs_revision as "needsRevision",
        t.open_needs + t.open_under = 0 as ready, g.asker_session_id as asker,
        heard.known, said.say as said, said.kind as "saidKind", mine.say as note, needs.needs
      from agent_tasks t
      join agent_task_groups g on g.workspace_id = t.workspace_id and g.id = t.group_id
      cross join lateral (
        select case told.kind when 'read' then told.name
            else substr(told.name, strpos(told.name, '.') + 1) end as known
        from agent_task_told told
        where told.workspace_id = t.workspace_id and told.task_id = t.id
          and told.session_id = ${chat} and told.kind in ('assignment', 'read')
          and ${toldCounts(facts)}
        order by told.id desc limit 1) heard
      left join lateral (
        select l.kind, l.say from agent_task_log l
        where l.workspace_id = t.workspace_id and l.task_id = t.id and l.say is not null
          and l.kind in ('reopened', 'given')
        order by l.id desc limit 1) said on true
      left join lateral (
        select l.say from agent_task_log l
        where l.workspace_id = t.workspace_id and l.task_id = t.id and l.kind = 'note'
          and l.session_id = ${chat}
        order by l.id desc limit 1) mine on true
      cross join lateral (
        select json_agg(other.number order by other.number) as needs
        from agent_task_needs need
        join agent_tasks other
          on other.workspace_id = need.workspace_id and other.id = need.needs_task_id
        where need.workspace_id = t.workspace_id and need.task_id = t.id
          and other.state = 'open') needs
      where t.workspace_id = ${workspaceId} and t.owner_session_id = ${chat} and t.state = 'open'
        and exists (select 1 from agent_task_told told
          where told.workspace_id = t.workspace_id and told.task_id = t.id
            and told.session_id = ${chat} and told.kind = 'assignment'
            and split_part(told.name, '.', 1) = t.owner_epoch::text and ${toldCounts(facts)})
      order by ready desc, t.number`,
  );

/** What it asked other chats for that isn't settled: together what is under one task, or came in one call. */
async function askedGroups(tx: Database, scope: AgentTaskScope, chat: string) {
  const groups = await rawRows<Asked>(
    tx,
    sql`select min(t.number) as first, min(above.number) as above,
        (select case when writer.session_id = ${chat} then its.title end
          from agent_tasks its
          cross join lateral (select l.session_id from agent_task_log l
            where l.workspace_id = its.workspace_id and l.task_id = its.id
              and l.kind in ('created', 'changed')
            order by l.id desc limit 1) writer
          where its.workspace_id = ${scope.workspaceId}
            and its.id = (array_agg(t.id order by t.number))[1]) as title,
        (array_agg(t.owner_session_id order by t.number))[1] as owner,
        count(*)::int as total, count(*) filter (where t.state = 'done')::int as done,
        count(*) filter (where t.state = 'dropped')::int as dropped,
        json_agg(t.id) filter (where t.state = 'open') as open
      from agent_task_groups g
      join agent_tasks t on t.workspace_id = g.workspace_id and t.group_id = g.id
      left join agent_tasks above
        on above.workspace_id = g.workspace_id and above.id = g.under_task_id
      where g.workspace_id = ${scope.workspaceId} and g.asker_session_id = ${chat}
      group by coalesce(g.under_task_id, g.id)
      having bool_or(t.state = 'open' and t.owner_session_id is distinct from ${chat})
      order by min(t.number)`,
  );
  const standing = await standingAgentTasks(
    tx,
    scope,
    facts,
    groups.flatMap((group) => group.open),
  );
  return groups.map((group) => ({
    ...group,
    open: group.open.length,
    standing: group.open.filter((id) => standing.has(id)).length,
  }));
}

function ownedText(task: Owned, chat: string): { heading: string; rest: string[] } {
  if (knowsOf(task.known, task) === null) {
    // The words may be from somebody this turn doesn't run for, so they come with a turn that does.
    const when = task.ready ? "" : " when you can work on it";
    return {
      heading: `#${task.number} was changed. What it says now comes in a message${when}.`,
      rest: [],
    };
  }
  const asker =
    task.asker === null ? "the person" : task.asker === chat ? "you" : `chat ${task.asker}`;
  const needs = task.needs ?? [];
  const waits =
    needs.length === 0
      ? ""
      : ` Waits for ${needs
          .slice(0, 10)
          .map((number) => `#${number}`)
          .join(", ")}${needs.length > 10 ? ` and ${needs.length - 10} more` : ""}.`;
  return {
    heading: `#${task.number} ${task.title}. Asked for by ${asker}.${waits}`,
    rest: [
      ...(task.body ? [task.body] : []),
      ...(task.said === null
        ? []
        : [`${task.saidKind === "reopened" ? "Opened again" : "Handed on"}: "${task.said}"`]),
      ...(task.note === null ? [] : [`Your latest note: ${cut(task.note, task.number)}`]),
    ],
  };
}

function askedText(group: Awaited<ReturnType<typeof askedGroups>>[number]): string {
  const { first, owner, above, total, done, dropped, open, standing } = group;
  const { title } = group;
  if (total === 1) {
    const state = standing > 0 ? "Stands still" : "Open";
    const who = owner === null ? "nobody owns it" : `owner chat ${owner}`;
    return `#${first}${title === null ? "" : ` ${title}`}. ${state}, ${who}.${above === null ? "" : ` Part of #${above}.`}`;
  }
  const which =
    above === null
      ? `tasks given together, the first #${first}${title === null ? "" : ` (${title})`}`
      : `tasks under #${above}`;
  const states = [
    ...(done > 0 ? [`${count(done)} done`] : []),
    ...(dropped > 0 ? [`${count(dropped)} dropped`] : []),
    ...(standing > 0 ? [`${count(standing)} ${standing === 1 ? "stands" : "stand"} still`] : []),
    ...(open > standing ? [`${count(open - standing)} open`] : []),
  ];
  return `${count(total)} ${which}: ${states.join(", ")}.`;
}

/**
 * First a line for each task and group, as far as there is room, then the texts
 * of the tasks in order. The ones that can be worked on now come first in both.
 */
export function openTasksText(
  owned: readonly Owned[],
  asked: Awaited<ReturnType<typeof askedGroups>>,
  chat: string,
): string | null {
  if (owned.length + asked.length === 0) return null;
  let left = ROOM - LAST_LINE;
  const fits = (text: string) => {
    if (text.length + 1 > left) return false;
    left -= text.length + 1;
    return true;
  };
  const tasks = owned.map((task) => ({ task, ...ownedText(task, chat) }));
  // Half is for what it asked for, when both can't have all they need.
  const groups: string[] = [];
  let groupRoom = Math.max(
    left / 2,
    left - tasks.reduce((sum, { heading }) => sum + heading.length + 1, 0),
  );
  for (const line of asked.map(askedText)) {
    groupRoom -= line.length + 1;
    if (groupRoom < 0 || !fits(line)) break;
    groups.push(line);
  }
  const shown: typeof tasks = [];
  for (const task of tasks) {
    if (!fits(task.heading)) break;
    shown.push(task);
  }
  const lines = shown.flatMap(({ task, heading, rest }) => {
    if (rest.length === 0) return [heading];
    if (fits(rest.join("\n"))) return [heading, ...rest];
    const pointer = `Read its text with task_read {"task":"${task.number}"}.`;
    return fits(pointer) ? [heading, pointer] : [heading];
  });
  const more = tasks.length - shown.length + asked.length - groups.length;
  return [
    ...(lines.length > 0 ? ["You own:", ...lines] : []),
    ...(groups.length > 0 ? ["You asked for:", ...groups] : []),
    ...(more > 0 ? [`${count(more)} more didn't fit. task_read lists them.`] : []),
  ].join("\n");
}
