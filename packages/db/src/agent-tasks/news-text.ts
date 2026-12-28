// What a chat reads of its tasks, from the news worked out in news.ts. Who the
// chat works for may not see everything: a task further down that they can't see
// is told as the nearest one above it that they can.
import { sql } from "drizzle-orm";
import { type Database, rawRows, setSubjectRlsContext } from "../database";
import { rlsSubjectIdOrEmpty } from "../workspace-authority";
import { type AgentTaskChatFacts, type AgentTaskScope, idList, toldCounts } from "./facts";
import { agentTaskNotes, type AgentTaskNotes } from "./notes";
import type { AgentTaskGroupNews, AgentTaskNews, AgentTaskNewsItem } from "./news";

/** For all that one turn reads: about 8,000 tokens. */
export const AGENT_TASK_NEWS_ROOM = 32_000;
/** Of one result among several. */
const RESULT_ROOM = 2_000;
/** For the notes of one task. */
const NOTES_ROOM = 8_000;

type Task = {
  id: string;
  number: number;
  title: string;
  /** Only of tasks the chat owns. */
  body: string | null;
  state: "open" | "done" | "dropped";
  group: string;
  owner: string | null;
  asker: string | null;
  above: number | null;
  /** The result, or for an open task what was said when it was last opened or handed on. */
  say: string | null;
  kind: "done" | "dropped" | "reopened" | "given" | null;
};

type Group = { id: string; above: number | null; open: number; done: number; dropped: number };

/** `full` tasks come with their text and all that was said. */
async function readTasks(
  tx: Database,
  scope: AgentTaskScope,
  ids: readonly string[],
  full: boolean,
): Promise<Map<string, Task>> {
  if (ids.length === 0) return new Map();
  const say = full ? sql`l.say` : sql`left(l.say, ${RESULT_ROOM + 1})`;
  const rows = await rawRows<Task>(
    tx,
    sql`select t.id, t.number, t.title, ${full ? sql`t.body` : sql`null`} as body, t.state,
        t.group_id as "group", t.owner_session_id as owner, g.asker_session_id as asker,
        above.number as above, said.say, said.kind
      from ${idList(ids)} asked (id)
      join agent_tasks t on t.workspace_id = ${scope.workspaceId} and t.id = asked.id
      join agent_task_groups g on g.workspace_id = t.workspace_id and g.id = t.group_id
      left join agent_tasks above
        on above.workspace_id = t.workspace_id and above.id = g.under_task_id
      left join lateral (
        select l.kind, ${say} as say from agent_task_log l
        where l.workspace_id = t.workspace_id and l.task_id = t.id and l.say is not null
          and case when t.state = 'open' then l.kind in ('reopened', 'given') else l.kind = t.state end
        order by l.id desc limit 1) said on true
      order by t.number`,
  );
  return new Map(rows.map((row) => [row.id, row]));
}

/**
 * For each of these tasks the nearest one, itself or above it, that `person` can
 * see. Row-level security answers it, as for a request of theirs. Those in
 * `groups` the reader asked for, so they are always seen.
 */
async function nearestSeen(
  tx: Database,
  scope: AgentTaskScope,
  person: string | null,
  groups: ReadonlySet<string>,
  ids: readonly string[],
): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const ways = await rawRows<{ root: string; id: string; group: string }>(
    tx,
    sql`with recursive up (root, id, steps) as (
        select asked.id, asked.id, 0 from ${idList(ids)} asked (id)
        union all
        select up.root, g.under_task_id, up.steps + 1 from up
        join agent_tasks t on t.workspace_id = ${scope.workspaceId} and t.id = up.id
        join agent_task_groups g on g.workspace_id = t.workspace_id and g.id = t.group_id
        where g.under_task_id is not null
      )
      select up.root, up.id, t.group_id as "group" from up
      join agent_tasks t on t.workspace_id = ${scope.workspaceId} and t.id = up.id
      order by up.root, up.steps`,
  );
  const seen = new Set(ways.filter((way) => groups.has(way.group)).map((way) => way.id));
  if (person !== null) {
    const before = await rlsSubjectIdOrEmpty(tx);
    await setSubjectRlsContext(tx, person);
    const rows = await rawRows<{ id: string }>(
      tx,
      sql`select t.id from agent_tasks t join ${idList([...new Set(ways.map((way) => way.id))])} asked (id)
        on asked.id = t.id where t.workspace_id = ${scope.workspaceId}`,
    );
    await tx.execute(sql`select set_config('opengeni.subject_id', ${before}, true)`);
    for (const { id } of rows) seen.add(id);
  }
  const nearest = new Map<string, string>();
  for (const { root, id } of ways) if (seen.has(id) && !nearest.has(root)) nearest.set(root, id);
  return nearest;
}

const chat = (id: string) => `chat ${id}`;
const count = (tasks: number) => tasks.toLocaleString("en-US");
const quoted = (say: string) => `"${say}"`;
export const cut = (say: string, number: number) =>
  say.length <= RESULT_ROOM
    ? quoted(say)
    : `${quoted(`${say.slice(0, RESULT_ROOM).trimEnd()}…`)} Read all of it with task_read {"task":"${number}"}.`;

const noteOf = (note: number | undefined) => (note === undefined ? {} : { note });

const moreNotes = (more: number, number: number) =>
  `${count(more)} more ${more === 1 ? "note" : "notes"}. Read ${more === 1 ? "it" : "them"} with task_read {"task":"${number}"}.`;

/** Their words, oldest first, and the last one if the chat has then read them all. */
function notesText(task: Task, notes: AgentTaskNotes | undefined) {
  const lines: string[] = [];
  let left = NOTES_ROOM;
  for (const note of notes?.newest ?? []) {
    const from = note.by === null ? "a person" : chat(note.by);
    const line = `Note from ${from}: ${cut(note.say, task.number)}`;
    if (!note.fits || (lines.length > 0 && line.length > left)) continue;
    lines.unshift(line);
    left -= line.length;
  }
  const more = (notes?.total ?? 0) - lines.length;
  if (more > 0) lines.push(moreNotes(more, task.number));
  const whole = more === 0 && !notes?.newest.some(({ say }) => say.length > RESULT_ROOM);
  return { lines, read: whole ? notes?.newest[0]?.id : undefined };
}

function assignmentText(task: Task, notes: readonly string[]): string {
  const asker =
    task.asker === null
      ? "a person"
      : task.above === null
        ? chat(task.asker)
        : `#${task.above} (${chat(task.asker)})`;
  const heading = `#${task.number} is yours. Asked for by ${asker}.`;
  const said =
    task.say === null
      ? []
      : [`${task.kind === "reopened" ? "Opened again" : "Handed on"}: ${quoted(task.say)}`];
  return [heading, task.title, ...(task.body ? [task.body] : []), ...said, ...notes].join("\n");
}

/** Why it stands still, from the name of the standstill (`standstill` in rules.ts). */
export function whyItStands(name: string, owner: string | null): string {
  const reason = name.slice(name.indexOf("/") + 1);
  if (reason === "nobody" || owner === null) return "Nobody owns it.";
  const event = reason.slice(reason.indexOf(":") + 1).split(":")[0]!;
  const did =
    (
      {
        cancelled: "was cancelled",
        archived: "is archived",
        paused: "is paused",
        blocked: "can't start",
        failed: "failed",
        limit: "reached a limit",
        capacity: "has no model capacity",
        stop: "was stopped",
      } as Record<string, string>
    )[event] ?? "stopped working on it";
  return `Its owner (${chat(owner)}) ${did}.`;
}

function groupText(
  group: Group,
  items: readonly AgentTaskNewsItem[],
  tasks: ReadonlyMap<string, Task>,
  nearest: ReadonlyMap<string, string>,
  notes: ReadonlyMap<string, AgentTaskNotes>,
  room: number,
): { text: string; read: Map<string, number> } {
  const total = group.open + group.done + group.dropped;
  const settled = group.done + group.dropped;
  const under = group.above === null ? "you asked for" : `under #${group.above}`;
  const problems = items.filter((item) => item.problem);
  const the = total === 1 ? "The task" : `The ${count(total)} tasks`;
  const lines = [
    group.open === 0
      ? `${the} ${under} ${total === 1 ? "is" : "are"} settled: ${count(group.done)} done, ${count(group.dropped)} dropped.`
      : problems.length > 0
        ? `${problems.length} of the tasks ${under} need${problems.length === 1 ? "s" : ""} you. Of ${count(total)}, ${count(settled)} are settled.`
        : `${count(settled)} of the ${count(total)} tasks ${under} are settled. The rest stand still.`,
  ];
  let left = room - lines[0]!.length;
  let cutOff = 0;
  const standing = new Set<number>();
  /** The last note of each task whose notes are all told here. */
  const read = new Map<string, number>();
  const said = new Set<string>();
  const say = (line: string) => {
    if (said.has(line)) return true;
    if (line.length > left) return false;
    said.add(line);
    lines.push(line);
    left -= line.length + 1;
    return true;
  };
  for (const item of [...problems, ...items.filter((other) => !other.problem)]) {
    const task = tasks.get(item.taskId);
    if (!task) continue;
    if (item.kind === "result") {
      const line = `#${task.number} ${task.state}: ${task.title}${task.say ? `. ${cut(task.say, task.number)}` : ""}`;
      if (!say(line)) cutOff += 1;
      continue;
    }
    const shown = task.group === group.id ? task : tasks.get(nearest.get(task.id) ?? "");
    if (!shown) continue;
    const last = notes.get(task.id)?.newest.find(({ fits }) => fits);
    // The chat can't hand the task on before it has read them all.
    const more = (notes.get(task.id)?.total ?? 0) - (last ? 1 : 0);
    const line =
      shown === task
        ? `#${task.number} stands still: ${task.title}. ${whyItStands(item.name, task.owner)}${last ? ` Latest note: ${cut(last.say, task.number)}` : ""}${more > 0 ? ` ${moreNotes(more, task.number)}` : ""}`
        : `#${shown.number} is held up by a task below it that you can't open: ${shown.title}.`;
    if (!say(line)) cutOff += 1;
    else {
      standing.add(shown.number);
      const its = notes.get(task.id);
      if (shown === task && last && its?.total === 1 && last.say.length <= RESULT_ROOM)
        read.set(task.id, last.id);
    }
  }
  if (cutOff > 0) {
    lines.push(
      `${count(cutOff)} more didn't fit. Read them with task_read ${JSON.stringify({ ...(group.above === null ? {} : { under: String(group.above) }), settled: true })}.`,
    );
  }
  if (standing.size > 0) {
    const which = standing.size === 1 ? `#${[...standing][0]}` : "each that stands still";
    const next = group.above === null ? "the person" : `whoever asked for #${group.above}`;
    lines.push(
      `Give ${which} to another chat, drop it, or call wait_for_input to let it wait. Otherwise it goes to ${next}.`,
    );
  }
  return { text: lines.join("\n"), read };
}

export type LostAgentTask = { taskId: string; name: string; line: string };

/**
 * What somebody else did with tasks this chat had heard were its own: gave them to
 * another chat or dropped them. It stays news until a turn that wasn't cut off is
 * told. Read only when a turn starts, so it wakes nobody. The lines hold nothing that
 * anybody wrote, not even the title, so that they can come in a turn for any person.
 */
export async function lostAgentTasks(
  tx: Database,
  scope: AgentTaskScope,
  facts: AgentTaskChatFacts,
  chatId: string,
): Promise<LostAgentTask[]> {
  const rows = await rawRows<{
    id: string;
    number: number;
    owner: string | null;
    dropped: boolean;
  }>(
    tx,
    // What it did itself is no news to it: the first line that took the task from
    // it after the last one that gave it.
    sql`with mine as (
        select told.task_id, max(told.id) as id from agent_task_told told
        where told.workspace_id = ${scope.workspaceId} and told.session_id = ${chatId}
          and told.kind = 'assignment'
        group by told.task_id)
      select t.id, t.number, t.owner_session_id as owner, t.state = 'dropped' as dropped
      from mine
      join agent_tasks t on t.workspace_id = ${scope.workspaceId} and t.id = mine.task_id
        and (t.owner_session_id is distinct from ${chatId} or t.state = 'dropped')
      where not exists (
          select 1 from agent_task_told told
          where told.workspace_id = t.workspace_id and told.task_id = t.id
            and told.session_id = ${chatId} and told.kind = 'lost' and told.id > mine.id
            and ${toldCounts(facts)})
        and ${chatId} is distinct from (
          select l.session_id from agent_task_log l
          where l.workspace_id = t.workspace_id and l.task_id = t.id
            and (l.kind = 'dropped' or l.from_session_id = ${chatId})
            and l.id > coalesce((
              select max(given.id) from agent_task_log given
              where given.workspace_id = t.workspace_id and given.task_id = t.id
                and (given.kind = 'reopened' or given.to_session_id = ${chatId})), 0)
          order by l.id limit 1)
      order by t.number limit 100`,
  );
  return rows.map(({ id, number, owner, dropped }) => ({
    taskId: id,
    name: dropped ? "dropped" : "given",
    line: dropped
      ? `Task #${number} was dropped, so stop working on it.`
      : `Task #${number} isn't yours any more, so stop working on it. ${owner ? `Chat ${owner} has it.` : "Nobody has it."}`,
  }));
}

/**
 * The words for this news, and the part of the news they hold: what has no room
 * stays news, and comes with a turn of its own.
 */
export async function agentTaskNewsText(
  tx: Database,
  scope: AgentTaskScope,
  /** The chat that reads it, and whom its turn runs for. */
  reader: { chat: string; person: string | null; facts: AgentTaskChatFacts },
  news: AgentTaskNews,
  /** What is left of `AGENT_TASK_NEWS_ROOM`. Only what comes first may be longer. */
  room: number,
  /** Lines that come first. */
  lost: readonly LostAgentTask[] = [],
): Promise<{ summary: string; text: string; news: AgentTaskNews } | null> {
  const parts: string[] = lost.length > 0 ? [lost.map(({ line }) => line).join("\n")] : [];
  let left = room - (parts[0]?.length ?? 0);
  const isFirst = () =>
    room === AGENT_TASK_NEWS_ROOM && told.assignments.length + told.groups.length === 0;
  const told: AgentTaskNews = {
    assignments: [],
    groups: [],
    ...(lost.length > 0 && { lost: lost.map(({ taskId, name }) => ({ taskId, name })) }),
  };

  const owned = await readTasks(
    tx,
    scope,
    news.assignments.map((item) => item.taskId),
    true,
  );
  const notes = await agentTaskNotes(tx, scope, reader.facts, reader.chat, [
    ...owned.keys(),
    ...news.groups.flatMap(({ items }) =>
      items.flatMap(({ kind, taskId }) => (kind === "standstill" ? [taskId] : [])),
    ),
  ]);
  for (const item of news.assignments) {
    const task = owned.get(item.taskId);
    if (!task) continue;
    const its = notes.get(task.id);
    const said = notesText(task, its);
    const part = assignmentText(task, said.lines);
    if (!isFirst() && part.length > left) break;
    parts.push(part);
    left -= part.length;
    told.assignments.push({ ...item, ...noteOf(said.read) });
  }

  if (news.groups.length > 0) {
    const items = news.groups.flatMap((group) => group.items);
    const tasks = await readTasks(
      tx,
      scope,
      items.map((item) => item.taskId),
      false,
    );
    const furtherDown = (group: AgentTaskGroupNews) =>
      group.items.filter((item) => tasks.get(item.taskId)?.group !== group.groupId);
    const nearest = await nearestSeen(
      tx,
      scope,
      reader.person,
      new Set(news.groups.map((group) => group.groupId)),
      news.groups.flatMap(furtherDown).map((item) => item.taskId),
    );
    const others = [...new Set(nearest.values())].filter((id) => !tasks.has(id));
    for (const [id, task] of await readTasks(tx, scope, others, false)) tasks.set(id, task);
    const groups = await rawRows<Group>(
      tx,
      sql`select g.id, above.number as above,
          count(*) filter (where t.state = 'open')::int as open,
          count(*) filter (where t.state = 'done')::int as done,
          count(*) filter (where t.state = 'dropped')::int as dropped
        from ${idList(news.groups.map((group) => group.groupId))} asked (id)
        join agent_task_groups g on g.workspace_id = ${scope.workspaceId} and g.id = asked.id
        join agent_tasks t on t.workspace_id = g.workspace_id and t.group_id = g.id
        left join agent_tasks above
          on above.workspace_id = g.workspace_id and above.id = g.under_task_id
        group by g.id, above.number`,
    );
    const byId = new Map(groups.map((group) => [group.id, group]));
    for (const item of news.groups) {
      const group = byId.get(item.groupId);
      if (!group) continue;
      if (!isFirst() && left < RESULT_ROOM) break;
      const { text, read } = groupText(group, item.items, tasks, nearest, notes, left);
      parts.push(text);
      left -= text.length;
      told.groups.push({
        ...item,
        items: item.items.map((one) =>
          one.kind === "standstill" ? { ...one, ...noteOf(read.get(one.taskId)) } : one,
        ),
      });
    }
  }
  if (parts.length === 0) return null;
  const summary = parts[0]!.split("\n").slice(0, 2).join(" ").slice(0, 300);
  return { summary, text: parts.join("\n\n"), news: told };
}
