// What `task_read` answers: one task in full, or a list with one line for each.
import { and, eq, type SQL, sql } from "drizzle-orm";
import { type Database, rawRows, withWorkspaceRls } from "../database";
import { turnHuman } from "../inbox-execution-context";
import * as schema from "../schema";
import { AGENT_TASK_CHAT_FACTS } from "./chat-facts";
import { type AgentTaskScope, idList } from "./facts";
import { standingAgentTasks } from "./news";
import { whyItStands } from "./news-text";
import {
  type AgentTaskReach,
  agentTaskNumber,
  askingWhoMayRead,
  given,
  type MayRead,
  seenAgentTasks,
} from "./reach";
import { noteAgentTasksRead } from "./write";

/** `task_read`, as the agent gives it. */
export type AgentTaskQuery = {
  task?: string | undefined;
  under?: string | undefined;
  find?: string | undefined;
  settled?: boolean | undefined;
  cursor?: string | undefined;
};

/** Of one answer: about 8,000 tokens. */
const ROOM = 32_000;
/** Of one list. */
const LINES = 100;
/** How many tasks a search looks through at a time for some that the reader sees. */
const LOOK = 500;

type Reader = { sessionId: string; turnId: string; subjectId: string | null };

type Line = {
  id: string;
  number: number;
  title: string;
  state: "open" | "done" | "dropped";
  owner: string | null;
  asker: string | null;
  askedBy: string | null;
  waits: number;
};

const lineColumns = sql`t.id, t.number, t.title, t.state, t.owner_session_id as owner,
  g.asker_session_id as asker, g.asked_by_subject_id as "askedBy",
  t.open_needs + t.open_under as waits`;

export async function readAgentTasks(
  db: Database,
  input: AgentTaskScope & {
    chat: { sessionId: string; turnId: string };
    query: AgentTaskQuery;
    reach: Pick<AgentTaskReach, "read">;
  },
): Promise<{ ok: boolean; text: string }> {
  const { accountId, workspaceId, chat } = input;
  const scope = { accountId, workspaceId };
  const query: AgentTaskQuery = {
    task: given(input.query.task),
    under: given(input.query.under),
    find: given(input.query.find),
    settled: input.query.settled,
    cursor: given(input.query.cursor),
  };
  return await askingWhoMayRead(input.reach, (mayRead) =>
    // Without a person, as every other read of tasks. What the reader may see is worked out here.
    withWorkspaceRls(db, workspaceId, (scoped) =>
      scoped.transaction(async (inner) => {
        const tx = inner as unknown as Database;
        const { sessionTurns: turn } = schema;
        const [runsFor] = await tx
          .select({
            initiatingHumanSubjectId: turn.initiatingHumanSubjectId,
            initiatorKind: turn.initiatorKind,
            initiatorSubjectId: turn.initiatorSubjectId,
          })
          .from(turn)
          .where(and(eq(turn.workspaceId, workspaceId), eq(turn.id, chat.turnId)));
        const reader = { ...chat, subjectId: runsFor ? turnHuman(runsFor) : null };
        const read = new Read(tx, scope, reader, mayRead);
        return query.task === undefined
          ? await read.list(query)
          : await read.one(query.task, query.cursor);
      }),
    ),
  );
}

const refuse = (text: string) => ({ ok: false, text });
const at = (time: Date | string) =>
  `${new Date(time).toISOString().slice(0, 16).replace("T", " ")} UTC`;

class Read {
  constructor(
    private readonly tx: Database,
    private readonly scope: AgentTaskScope,
    private readonly reader: Reader,
    private readonly mayRead: MayRead,
  ) {}

  async one(ref: string, cursor: string | undefined) {
    const { tx, scope, reader } = this;
    const task = await this.find(ref);
    if (!task) return refuse(notFound(ref));
    // Written down before it is read, so that a change meanwhile isn't taken for read.
    // With a cursor the answer leaves the text out.
    if (cursor === undefined) await noteAgentTasksRead(tx, scope, reader, [task.id]);
    const [rest] = await rawRows<{ body: string; key: string | null; above: string | null }>(
      tx,
      sql`select t.body, case when t.key_session_id = ${reader.sessionId} then t.key end as key,
          g.under_task_id as above
        from agent_tasks t join agent_task_groups g on g.workspace_id = t.workspace_id and g.id = t.group_id
        where t.workspace_id = ${scope.workspaceId} and t.id = ${task.id}`,
    );
    const { body, key, above } = rest!;
    const needs = await rawRows<{ id: string }>(
      tx,
      sql`select needs_task_id as id from agent_task_needs
        where workspace_id = ${scope.workspaceId} and task_id = ${task.id}`,
    );
    const near = await this.lines([...(above ? [above] : []), ...needs.map((row) => row.id)]);
    const seen = new Set(this.sees([...near.values()]).map((line) => line.id));
    const nameOf = (id: string) => {
      const line = near.get(id)!;
      return seen.has(id)
        ? `#${line.number} (${line.state})`
        : `a task you can't open (${line.state})`;
    };
    const [under] = await rawRows<{ open: number; done: number; dropped: number }>(
      tx,
      sql`select count(*) filter (where t.state = 'open')::int as open,
          count(*) filter (where t.state = 'done')::int as done,
          count(*) filter (where t.state = 'dropped')::int as dropped
        from agent_task_groups g
        join agent_tasks t on t.workspace_id = g.workspace_id and t.group_id = g.id
        where g.workspace_id = ${scope.workspaceId} and g.under_task_id = ${task.id}`,
    );
    const { open, done, dropped } = under!;
    const parts = [
      (await this.text([task]))[0]!,
      `Asked for by ${task.asker === null ? "a person" : this.chat(task.asker)}.`,
      ...(key === null ? [] : [`Your key: ${key}`]),
      ...(above ? [`Part of ${nameOf(above)}.`] : []),
      ...(needs.length > 0 ? [`Needs ${needs.map(({ id }) => nameOf(id)).join(", ")}.`] : []),
      ...(open + done + dropped > 0
        ? [`Under it: ${open} open, ${done} done, ${dropped} dropped.`]
        : []),
      ...(body && cursor === undefined ? ["", body] : []),
    ];
    const head = parts.join("\n");
    const before = cursor === undefined ? null : agentTaskNumber(cursor);
    if (cursor !== undefined && before === null) return refuse(NO_CURSOR);
    return {
      ok: true,
      text: `${head}\n\n${await this.history(task.id, before, ROOM - head.length)}`,
    };
  }

  /** The newest that fit, oldest first. */
  private async history(taskId: string, before: number | null, room: number): Promise<string> {
    const { workspaceId } = this.scope;
    const rows = await rawRows<{
      id: number;
      kind: string;
      by: string | null;
      to: string | null;
      say: string | null;
      at: string;
    }>(
      this.tx,
      sql`select id::int, kind, session_id as by, to_session_id as "to", say, created_at as at
        from agent_task_log where workspace_id = ${workspaceId} and task_id = ${taskId}
          ${before === null ? sql`` : sql`and id < ${before}`}
        order by id desc limit ${LINES + 1}`,
    );
    const lines: string[] = [];
    let left = room;
    let next: number | null = null;
    for (const row of rows) {
      const who = row.by === null ? "a person or Opengeni" : this.chat(row.by);
      const did =
        { given: "handed on", returned: "handed back", note: "note", reopened: "opened again" }[
          row.kind
        ] ?? row.kind;
      const to = row.kind === "given" && row.to !== null ? ` to ${this.chat(row.to)}` : "";
      const line = `${at(row.at)}, ${did}${to} by ${who}${row.say === null ? "" : `: "${row.say}"`}`;
      if (lines.length > 0 && (lines.length === LINES || line.length > left)) {
        next = rows[lines.length - 1]!.id;
        break;
      }
      lines.unshift(line);
      left -= line.length;
    }
    const older = next === null ? [] : [`Earlier entries: call again with cursor "${next}".`];
    return ["History:", ...older, ...lines].join("\n");
  }

  async list({ under, find, settled, cursor }: AgentTaskQuery) {
    const { workspaceId } = this.scope;
    const { sessionId } = this.reader;
    let after = 0;
    if (cursor !== undefined) {
      const number = agentTaskNumber(cursor);
      if (number === null) return refuse(NO_CURSOR);
      after = number;
    }
    const where: SQL[] = [];
    if (under !== undefined) {
      const above = await this.find(under);
      if (!above) return refuse(notFound(under));
      where.push(sql`t.id in (with recursive below (id) as (
          select one.id from agent_task_groups g
            join agent_tasks one on one.workspace_id = g.workspace_id and one.group_id = g.id
            where g.workspace_id = ${workspaceId} and g.under_task_id = ${above.id}
          union
          select one.id from below
            join agent_task_groups g on g.workspace_id = ${workspaceId} and g.under_task_id = below.id
            join agent_tasks one on one.workspace_id = g.workspace_id and one.group_id = g.id)
        select id from below)`);
    }
    if (find !== undefined) {
      const words = find.split(/\s+/).filter(Boolean);
      for (const word of words) {
        const like = `%${word.replaceAll(/[\\%_]/g, "\\$&")}%`;
        where.push(sql`(t.title ilike ${like} or t.body ilike ${like})`);
      }
    }
    if (under === undefined && find === undefined) {
      where.push(sql`(t.owner_session_id = ${sessionId} or g.asker_session_id = ${sessionId})`);
    }
    if (!settled) where.push(sql`t.state = 'open'`);

    const lines: string[] = [];
    let room = ROOM;
    for (;;) {
      const rows = await rawRows<Line>(
        this.tx,
        sql`select ${lineColumns} from agent_tasks t
          join agent_task_groups g on g.workspace_id = t.workspace_id and g.id = t.group_id
          where t.workspace_id = ${workspaceId} and t.number > ${after}
            and ${sql.join(where, sql` and `)}
          order by t.number limit ${LOOK}`,
      );
      const seen = this.sees(rows).slice(0, LINES + 1 - lines.length);
      const texts = await this.text(seen);
      for (const [index, line] of texts.entries()) {
        if (lines.length === LINES || line.length > room) {
          return {
            ok: true,
            text: [...lines, `More: call again with cursor "${after}".`].join("\n"),
          };
        }
        lines.push(line);
        room -= line.length + 1;
        after = seen[index]!.number;
      }
      if (rows.length < LOOK) break;
      after = Math.max(after, rows.at(-1)!.number);
    }
    if (lines.length > 0) return { ok: true, text: lines.join("\n") };
    const none = settled ? "No tasks" : "No open tasks";
    const which =
      find !== undefined
        ? " that you can see hold those words"
        : under !== undefined
          ? ` under ${named(under)}`
          : " that you own or asked for";
    const hint = settled ? "" : " Set settled to include those that are done or dropped.";
    return { ok: true, text: `${none}${cursor === undefined ? "" : " more"}${which}.${hint}` };
  }

  private chat(id: string): string {
    return id === this.reader.sessionId ? "you" : `chat ${id}`;
  }

  private sees(lines: readonly Line[]): Line[] {
    return seenAgentTasks(this.reader, this.mayRead, lines);
  }

  private async lines(ids: readonly string[]): Promise<Map<string, Line>> {
    const rows = await rawRows<Line>(
      this.tx,
      sql`select ${lineColumns} from ${idList(ids)} asked (id)
        join agent_tasks t on t.workspace_id = ${this.scope.workspaceId} and t.id = asked.id
        join agent_task_groups g on g.workspace_id = t.workspace_id and g.id = t.group_id`,
    );
    return new Map(rows.map((row) => [row.id, row]));
  }

  private async find(ref: string): Promise<Line | null> {
    const number = agentTaskNumber(ref);
    const [row] = await rawRows<{ id: string }>(
      this.tx,
      sql`select id from agent_tasks where workspace_id = ${this.scope.workspaceId} and ${
        number === null
          ? sql`key_session_id = ${this.reader.sessionId} and key = ${ref}`
          : sql`number = ${number}`
      }`,
    );
    if (!row) return null;
    return this.sees([...(await this.lines([row.id])).values()])[0] ?? null;
  }

  /** One line for each: number, title, state, owner and what holds it up. */
  private async text(lines: readonly Line[]): Promise<string[]> {
    const { tx, scope } = this;
    const open = lines.filter((line) => line.state === "open");
    const standing = await standingAgentTasks(
      tx,
      scope,
      AGENT_TASK_CHAT_FACTS,
      open.filter((line) => line.waits === 0).map((line) => line.id),
    );
    return lines.map((line) => {
      const stands = standing.get(line.id);
      const owner =
        line.owner === null
          ? "nobody owns it"
          : line.owner === this.reader.sessionId
            ? "yours"
            : `owner ${this.chat(line.owner)}`;
      const how =
        line.waits > 0
          ? ` Waits for ${line.waits} ${line.waits === 1 ? "task" : "tasks"}.`
          : stands === undefined
            ? ""
            : ` Stands still: ${whyItStands(stands, line.owner)}`;
      return `#${line.number} ${line.title}. ${line.state[0]!.toUpperCase()}${line.state.slice(1)}, ${owner}.${how}`;
    });
  }
}

const NO_CURSOR =
  "That cursor isn't from an earlier answer. Leave out cursor to start from the first.";
const named = (ref: string) => {
  const number = agentTaskNumber(ref);
  return number === null ? `the task with the key "${ref}"` : `#${number}`;
};
const notFound = (ref: string) => {
  const number = agentTaskNumber(ref);
  return number === null
    ? `There is no task with the key "${ref}" from this chat. Look for it with find.`
    : `There is no task #${number} that you can see. Leave out task to list yours, or look for it with find.`;
};
