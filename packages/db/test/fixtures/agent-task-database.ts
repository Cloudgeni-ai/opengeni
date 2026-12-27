// Takes recorded steps in PostgreSQL and compares after each with what the plain
// world says. Chats and their turns are made-up rows: what the real records say
// of a chat is tested where they are read.
import { sql } from "drizzle-orm";
import type { Sql } from "postgres";
import { type Database, rawRows, withWorkspaceRls } from "../../src/database";
import type { AgentTaskChatFacts, AgentTaskScope } from "../../src/agent-tasks/facts";
import {
  type AgentTaskNews,
  readAgentTaskNews,
  readAgentTaskResultsLeft,
  tellAgentTaskNews,
} from "../../src/agent-tasks/news";
import {
  noteAgentTasksRead,
  addAgentTaskNeed,
  type AgentTaskActor,
  type AgentTaskAnswer,
  changeAgentTaskText,
  createAgentTasks,
  dropAgentTask,
  dropTasksOfDeletedChats,
  giveAgentTask,
  reopenAgentTask,
  settleAgentTask,
} from "../../src/agent-tasks/write";
import { decisionCardFixture } from "./decision-cards";
import { newsLines, numbers, type Step, taskLine } from "./agent-task-record";

export const MADE_UP: AgentTaskChatFacts = {
  chats: sql`made_up_chats`,
  turns: sql`made_up_turns`,
};

/** Once per database. */
export async function makeUpChatFacts(admin: Sql): Promise<void> {
  await admin.unsafe(`
    create table made_up_chats (
      workspace_id uuid, id uuid primary key, stopped text, gave_up text, turn_id uuid,
      wait_turn_ids uuid[] not null default '{}');
    create table made_up_turns (id uuid primary key, ended text);
    grant select, insert, update, delete on made_up_chats, made_up_turns to opengeni_app;`);
}

/** A workspace with this many chats, copied from one real one. */
export async function agentTaskWorkspace(db: Database, admin: Sql, count: number) {
  const fixture = await decisionCardFixture(db, admin);
  const chats: string[] = [];
  for (let index = 0; index < count; index += 1) chats.push((await fixture.chat()).id);
  await admin`insert into made_up_chats (workspace_id, id)
    select ${fixture.scope.workspaceId}, unnest(${chats}::uuid[])`;
  return { ...fixture, chats };
}

const START = Date.UTC(2020, 0, 1);
const YEAR = 365 * 24 * 60 * 60_000;
const REFUSED = {
  not_yours: "not_yours",
  already_settled: "already_settled",
  changed: "changed",
  still_waits: "still_waits",
  unread_results: "unread_results",
} as const;

export async function takeSteps(
  db: Database,
  admin: Sql,
  scope: AgentTaskScope,
  chats: string[],
  steps: readonly Step[],
  facts: AgentTaskChatFacts = MADE_UP,
): Promise<string[]> {
  const problems: string[] = [];
  const turnIds = new Map<number, string>();
  const turnId = (turn: number) => {
    const id = turnIds.get(turn) ?? crypto.randomUUID();
    turnIds.set(turn, id);
    return id;
  };
  const tasks: string[] = [];
  const numberOf = new Map<string, number>();
  const chatNumber = new Map(chats.map((id, index) => [id, index]));

  const person: AgentTaskActor = {
    sessionId: null,
    turnId: null,
    subjectId: "user:somebody",
    authority: null,
  };
  const actor = (by: { chat: number; turn: number | null } | null) =>
    by === null
      ? person
      : {
          ...person,
          sessionId: chats[by.chat]!,
          turnId: by.turn === null ? null : turnId(by.turn),
        };
  const run = <T>(act: (tx: Database) => Promise<T>) =>
    withWorkspaceRls(db, scope.workspaceId, async (scoped) =>
      scoped.transaction((tx) => act(tx as unknown as Database)),
    );
  const lines = (chat: string, news: AgentTaskNews) =>
    newsLines(chatNumber.get(chat)!, {
      tasks: news.assignments.map(({ taskId, name }) => ({ id: numberOf.get(taskId)!, name })),
      groups: news.groups.map(({ items }) =>
        items.map((item) => ({
          id: numberOf.get(item.taskId)!,
          name: item.name,
          stands: item.kind === "standstill",
          problem: item.problem,
        })),
      ),
    });
  /** The chats that changed since the last check, and whether nothing else did. */
  let changed: string[] = [];
  let onlyChats = false;
  let before: { now: number; news: string[] } | null = null;

  for (const [index, step] of steps.entries()) {
    const now = "now" in step ? new Date(START + step.now) : new Date(START);
    const at = `step ${index} (${JSON.stringify(step).slice(0, 200)})`;
    const same = (what: string, got: unknown, wanted: unknown) => {
      if (JSON.stringify(got) === JSON.stringify(wanted)) return;
      problems.push(`${at}: ${what} is ${JSON.stringify(got)}, not ${JSON.stringify(wanted)}`);
    };
    const ok = (answer: AgentTaskAnswer, wanted: boolean) => same("the answer", answer.ok, wanted);
    if (step.do === "chat") changed.push(chats[step.chat]!);
    else if (step.do !== "turn ended" && step.do !== "check") onlyChats = false;
    switch (step.do) {
      case "chat": {
        const { row } = step;
        const chatRow = {
          stopped: row.stopped,
          gave_up: row.gaveUp,
          turn_id: row.turn === null ? null : turnId(row.turn),
          wait_turn_ids: row.waitTurns.map(turnId),
        };
        await admin`update made_up_chats set ${admin(chatRow)} where id = ${chats[step.chat]!}`;
        break;
      }
      case "turn ended":
        await admin`update made_up_turns set ended = ${step.how} where id = ${turnId(step.turn)}`;
        break;
      case "deleted": {
        const chat = chats[step.chat]!;
        await run(async (tx) => {
          await tx.execute(sql`select id from sessions where id = ${chat} for update nowait`);
          await dropTasksOfDeletedChats(tx, scope, facts, [chat]);
          await tx.execute(sql`delete from made_up_turns turn where id in (
            select turn_id from agent_task_told where session_id = ${chat})`);
          await tx.execute(sql`delete from made_up_chats where id = ${chat}`);
        });
        await admin`delete from sessions where id = ${chat}`;
        break;
      }
      case "begin": {
        const chat = chats[step.chat]!;
        await admin`insert into made_up_turns (id) values (${turnId(step.turn)})`;
        await run(async (tx) => {
          const read = await readAgentTaskNews(tx, scope, facts, now, { chat });
          const news = read.chats.get(chat) ?? { assignments: [], groups: [] };
          same("what the turn is told", lines(chat, news).sort(), step.told);
          await tellAgentTaskNews(
            tx,
            scope,
            { sessionId: chat, turnId: turnId(step.turn) },
            news,
            now,
          );
        });
        break;
      }
      case "read": {
        const { sessionId, turnId: turn } = actor(step.by);
        await run((tx) =>
          noteAgentTasksRead(tx, scope, { sessionId: sessionId!, turnId: turn! }, [
            tasks[step.task]!,
          ]),
        );
        break;
      }
      case "create": {
        const created = await run((tx) =>
          createAgentTasks(
            tx,
            scope,
            actor(step.by),
            step.above === null ? null : tasks[step.above]!,
            step.items.map((item, place) => ({
              title: `Task ${tasks.length + place}`,
              body: "What is wanted.",
              owner: chats[item.owner]!,
              needsPlaces: item.needs,
            })),
          ),
        );
        if (!created.ok) {
          problems.push(`${at}: refused, ${created.why}`);
          break;
        }
        for (const task of created.tasks) {
          numberOf.set(task.id, tasks.length);
          same("the number", task.number, tasks.length + 1);
          tasks.push(task.id);
        }
        break;
      }
      case "give":
        ok(
          await run((tx) =>
            giveAgentTask(tx, scope, facts, actor(step.by), {
              taskId: tasks[step.task]!,
              owner: step.owner === null ? null : chats[step.owner]!,
            }),
          ),
          step.ok,
        );
        break;
      case "text":
        ok(
          await run((tx) =>
            changeAgentTaskText(tx, scope, facts, actor(step.by), {
              taskId: tasks[step.task]!,
              body: "Something else.",
            }),
          ),
          step.ok,
        );
        break;
      case "need":
        ok(
          await run((tx) =>
            addAgentTaskNeed(tx, scope, person, {
              taskId: tasks[step.task]!,
              needsTaskId: tasks[step.needed]!,
            }),
          ),
          step.ok,
        );
        break;
      case "settle": {
        const by = actor(step.by);
        const answer = await run((tx) =>
          settleAgentTask(
            tx,
            scope,
            facts,
            { ...by, sessionId: chats[step.by.chat]! },
            { taskId: tasks[step.task]!, state: step.state, say: "So it ended.", known: step.known },
          ),
        );
        const got = answer.ok ? "settled" : (REFUSED[answer.why as keyof typeof REFUSED] ?? answer.why);
        same("the answer", got, step.answer);
        // What the answer told was told now, not at the time of the test.
        await admin`update agent_task_told set told_at = ${now}
          where workspace_id = ${scope.workspaceId} and told_at > ${new Date(START + YEAR)}`;
        break;
      }
      case "drop":
        ok(
          await run((tx) =>
            dropAgentTask(tx, scope, facts, actor(step.by), { taskId: tasks[step.task]!, say: "Not needed." }),
          ),
          step.ok,
        );
        break;
      case "reopen":
        ok(
          await run((tx) =>
            reopenAgentTask(tx, scope, facts, actor(step.by), {
              taskId: tasks[step.task]!,
              say: "Something is missing.",
            }),
          ),
          step.ok,
        );
        break;
      case "check": {
        const { rows, news, standstills, after, results } = await run(async (tx) => ({
          rows: await readRows(tx, scope),
          news: await readAgentTaskNews(tx, scope, facts, now, "everything"),
          standstills: await readAgentTaskNews(tx, scope, facts, now, { after: chats }),
          after: await readAgentTaskNews(tx, scope, facts, now, { after: changed }),
          results: await readAgentTaskResultsLeft(tx, scope, facts),
        }));
        for (const [task, row] of rows.entries()) {
          const { asker, owner, ...rest } = row;
          const line = taskLine({
            ...rest,
            owner: owner === null ? null : chatNumber.get(owner)!,
            asker: asker === null ? null : chatNumber.get(asker)!,
          });
          same("a task", line, step.tasks[task]);
        }
        same("how many tasks", rows.length, step.tasks.length);
        same("the news", [...news.chats].flatMap(([chat, own]) => lines(chat, own)).sort(), step.news);
        const stands = (lines_: string[]) => lines_.filter((line) => line.includes(" stands "));
        const heardAfter = [...after.chats].flatMap(([chat, own]) => lines(chat, own));
        // What is new because of these chats is found without reading everything. News that
        // only got shorter isn't new: another chat has come back and has the rest now.
        const hadAll = (line: string) =>
          before?.news.some((old) => {
            const parts = new Set(old.split("; "));
            return line.split("; ").every((part) => parts.has(part));
          });
        same(
          "news after a chat changed",
          stands(step.news).filter(
            (line) =>
              onlyChats &&
              before?.now === step.now &&
              !hadAll(line) &&
              !heardAfter.includes(line),
          ),
          [],
        );
        same(
          "more news after a chat changed than there is",
          heardAfter.filter((line) => !step.news.includes(line)),
          [],
        );
        changed = [];
        onlyChats = true;
        before = { now: step.now, news: step.news };
        // After all have changed the same chats hear of the same standing tasks.
        same(
          "news of what stands still",
          [...standstills.chats].flatMap(([chat, own]) => lines(chat, own)).sort(),
          stands(step.news),
        );
        same("what is left to a person", numbers(news.left.map((id) => numberOf.get(id)!)), step.left);
        same("results left", numbers(results.map((id) => numberOf.get(id)!)), step.results);
        break;
      }
    }
    if (problems.length > 0) return problems;
  }
  return problems;
}

export async function readRows(tx: Database, scope: AgentTaskScope) {
  return await rawRows<{
    id: number;
    state: string;
    owner: string | null;
    epoch: number;
    text: number;
    settled: number;
    ready: number;
    needsRevision: number;
    openNeeds: number;
    openUnder: number;
    above: number | null;
    asker: string | null;
    group: string;
  }>(
    tx,
    sql`select t.number - 1 as id, t.state, t.owner_session_id as owner, t.owner_epoch as epoch,
        t.text_revision as text, t.settled_revision as settled, t.ready_revision as ready,
        t.needs_revision as "needsRevision", t.open_needs as "openNeeds",
        t.open_under as "openUnder", above.number - 1 as above, g.asker_session_id as asker,
        (select string_agg((other.number - 1)::text, ',' order by other.number)
          from agent_tasks other where other.workspace_id = t.workspace_id
            and other.group_id = t.group_id) as "group"
      from agent_tasks t
      join agent_task_groups g on g.workspace_id = t.workspace_id and g.id = t.group_id
      left join agent_tasks above
        on above.workspace_id = t.workspace_id and above.id = g.under_task_id
      where t.workspace_id = ${scope.workspaceId} order by t.number`,
  );
}
