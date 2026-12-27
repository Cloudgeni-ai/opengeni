// The final answer of a chat that was started for a task: when it settles the
// task, when the task stays open, and that the parent hears of it once.
import { beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import {
  addSessionSystemUpdateWithSourceMutation,
  claimPendingSessionSystemUpdateOutbox,
  markSessionSystemUpdateOutboxDeliveredInTransaction,
  sessionSystemUpdateOutboxKindPayload,
  settleSessionIdleWithParentOutbox,
} from "../src";
import { AGENT_TASK_CHAT_FACTS } from "../src/agent-tasks/chat-facts";
import { addAgentTaskNeed, changeAgentTaskText, settleAgentTask } from "../src/agent-tasks/write";
import {
  begin,
  by,
  chat,
  claim,
  client,
  end,
  give,
  lead,
  messages,
  run,
  search,
  shared,
  tasksOn,
  type Turn,
  useAgentTaskChats,
  waits,
  worker,
  world,
} from "./fixtures/agent-task-chats";

setDefaultTimeout(120_000);
useAgentTaskChats("agent-task-answer");

const childOf = (parent: string, child: string) =>
  shared!.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`update sessions set parent_session_id = ${parent} where id = ${child}`;
  });

beforeEach(() => childOf(lead, worker));

let asking: Turn;
/** The lead gives these tasks in one call, each settled by its owner's answer, and ends its turn. */
async function start(owners: string[], how = {}): Promise<string[]> {
  asking = await begin(lead);
  const ids = await give(
    asking,
    owners.map((owner, index) => ({
      title: `Part ${index + 1}`,
      owner,
      settledByAnswer: true,
      ...how,
    })),
  );
  await end(asking);
  await search();
  return ids;
}

/** The chat's worker finds nothing more to do. */
async function idle(sessionId: string) {
  const settled = await settleSessionIdleWithParentOutbox(
    client.db,
    world.scope.workspaceId,
    sessionId,
  );
  expect(settled.action).toBe("settled");
}

async function answers(sessionId: string, output = "All done."): Promise<Turn> {
  const turn = (await claim(sessionId))!;
  await end(turn, "completed", output);
  await idle(sessionId);
  return turn;
}

const states = async () =>
  (
    await shared!.admin<{ state: string }[]>`select state from agent_tasks
      where workspace_id = ${world.scope.workspaceId} order by number`
  ).map((row) => row.state);

/** What is sent to the parent about its children's answers. */
const notices = async () =>
  (
    await shared!.admin<{ status: string }[]>`select status from session_system_update_outbox
      where workspace_id = ${world.scope.workspaceId} and kind = 'child_terminal_result'
      order by created_at, id`
  ).map((row) => row.status);

/** The answers that wait to be sent reach the chats they are for. */
async function deliver(): Promise<void> {
  for (const row of await claimPendingSessionSystemUpdateOutbox(client.db, 1_000)) {
    if (row.workspaceId !== world.scope.workspaceId) continue;
    const { classification, sourceId, dedupeKey, summary, lineage } = row;
    await addSessionSystemUpdateWithSourceMutation(
      client.db,
      {
        ...world.scope,
        sessionId: row.targetSessionId,
        ...sessionSystemUpdateOutboxKindPayload(row),
        ...{ classification, sourceId, dedupeKey, summary, lineage },
      },
      async (tx) => {
        await markSessionSystemUpdateOutboxDeliveredInTransaction(tx, row);
      },
    );
  }
}

const says = async (taskId: string) =>
  (
    await shared!.admin<{ say: string }[]>`select say from agent_task_log
      where task_id = ${taskId} and kind = 'done' order by id desc limit 1`
  )[0]!.say;

const say = (turn: Turn, taskId: string, state: "done" | "dropped") =>
  run(async (tx) => {
    const [{ name }] = (await shared!.admin<{ name: string }[]>`select name from agent_task_told
      where task_id = ${taskId} and session_id = ${turn.sessionId} and kind = 'assignment'
      order by id desc limit 1`) as unknown as [{ name: string }];
    return await settleAgentTask(tx, world.scope, AGENT_TASK_CHAT_FACTS, by(turn), {
      taskId,
      state,
      say: "The file is gone.",
      known: name,
    });
  });
const drop = (turn: Turn, taskId: string) => say(turn, taskId, "dropped");

test("the answer settles the task, and the parent hears it from the answer alone", async () => {
  const [task] = await start([worker]);
  await answers(worker, "Fixed in #12.");
  expect(await states()).toEqual(["done"]);
  const [said] = await shared!.admin`select kind, say, session_id from agent_task_log
    where task_id = ${task!} order by id desc limit 1`;
  expect({ ...said }).toEqual({ kind: "done", say: "Fixed in #12.", session_id: worker });
  expect(await notices()).toEqual(["pending"]);
  await search();
  expect(await messages(lead)).toEqual([]);
  // The same end seen again changes nothing.
  await idle(worker);
  expect(await notices()).toEqual(["pending"]);
});

test("a task stays open while a decision card of its chat is open", async () => {
  await start([worker]);
  const { cardId } = await world.post(worker, "Ship it?");
  await answers(worker, "I asked you whether to ship it.");
  expect(await states()).toEqual(["open"]);
  // The parent still gets the answer, as without tasks.
  expect(await notices()).toEqual(["pending"]);
  await world.settle(cardId);
  const next = await begin(worker);
  await end(next, "completed", "Shipped.");
  await idle(worker);
  expect(await states()).toEqual(["done"]);
  expect(await notices()).toEqual(["pending", "pending"]);
});

test("a task stays open without a whole answer to it as it is now", async () => {
  const [task] = await start([worker]);
  // No answer.
  await answers(worker, "");
  expect(await states()).toEqual(["open"]);

  // None that can be stored.
  const empty = await begin(worker);
  await end(empty, "completed", " \u0000\u0000");
  await idle(worker);
  expect(await states()).toEqual(["open"]);
  expect(await notices()).toEqual(["pending", "pending"]);

  // It waits.
  const waiting = await begin(worker);
  await waits(waiting);
  await end(waiting, "completed", "I wait for the build.");
  await idle(worker);
  expect(await states()).toEqual(["open"]);
  await shared!.admin`update sessions set input_wait_until = null, input_wait_turn_id = null,
    input_wait_reason = null, input_wait_set_at = null where id = ${worker}`;

  // Its text changed while the chat worked.
  const old = await begin(worker);
  await run((tx) =>
    changeAgentTaskText(tx, world.scope, AGENT_TASK_CHAT_FACTS, by(asking), {
      taskId: task!,
      title: "Part 1, and the tests",
    }),
  );
  await end(old, "completed", "Done without the tests.");
  await idle(worker);
  expect(await states()).toEqual(["open"]);
  await search();
  await answers(worker, "Now with the tests.");
  expect(await states()).toEqual(["done"]);
});

test("a long answer settles the task, which says where all of it is when it is cut", async () => {
  const other = await chat();
  await childOf(lead, other);
  const [first, second] = await start([worker, other]);
  const long = "é".repeat(9_000);
  await answers(worker, long);
  await answers(other, "x".repeat(20_000));
  expect(await states()).toEqual(["done", "done"]);
  expect(await says(first!)).toBe(long);
  const cut = await says(second!);
  expect(cut).toHaveLength(16_000);
  const [event] = await shared!.admin`select sequence from session_events
    where session_id = ${other} and type = 'turn.completed'`;
  const args = { sessionId: other, view: "results", after: Number(event!.sequence) - 1 };
  expect(cut).toEndWith(
    `x\n\n[Cut here. The whole answer: session_events ${JSON.stringify(args)}]`,
  );
});

test("a task isn't done while its owner hasn't read a child's answer", async () => {
  const [whole] = await give(await begin(await chat()), [{ title: "The whole", owner: lead }]);
  await search();
  const its = (await claim(lead))!;
  const part = { title: "A part", owner: worker, settledByAnswer: true };
  const [below] = await give(its, [part], whole!);
  await search();
  await answers(worker, "It can't be done: the file is gone.");
  expect(await states()).toEqual(["open", "done"]);
  // On its way, and then unread in the chat.
  await deliver();
  expect(await say(its, whole!, "done")).toMatchObject({
    ok: false,
    why: "unread_results",
    unread: [{ taskId: below }],
  });
  expect(await say(its, whole!, "done")).toMatchObject({ ok: true });
});

test("a final answer settles nothing while a child's answer is unread", async () => {
  const boss = await chat();
  await childOf(boss, lead);
  const [whole] = await give(await begin(boss), [
    { title: "The whole", owner: lead, settledByAnswer: true },
  ]);
  await search();
  const its = (await claim(lead))!;
  await give(its, [{ title: "A part", owner: worker, settledByAnswer: true }], whole!);
  await search();
  await answers(worker, "It can't be done: the file is gone.");
  await end(its, "completed", "All done.");
  await idle(lead);
  expect(await states()).toEqual(["open", "done"]);
  await deliver();
  await answers(lead, "The file is gone.");
  expect(await states()).toEqual(["done", "done"]);
});

test("a task that waits for another stays open", async () => {
  const other = await chat();
  const [task, needed] = await start([worker, other]);
  const its = (await claim(worker))!;
  await run((tx) =>
    addAgentTaskNeed(tx, world.scope, by(asking), { taskId: task!, needsTaskId: needed! }),
  );
  await end(its, "completed", "Done.");
  await idle(worker);
  expect(await states()).toEqual(["open", "open"]);
});

test("answers of a group are told together, and one that leaves its task open on its own", async () => {
  const other = await chat();
  await childOf(lead, other);
  await start([worker, other]);
  await answers(worker, "First half.");
  expect(await states()).toEqual(["done", "open"]);
  expect(await notices()).toEqual(["delivered"]);
  await search();
  expect(await claim(lead)).toBeNull();

  const { cardId } = await world.post(other, "Which colour?");
  await answers(other, "Which colour?");
  expect(await notices()).toEqual(["delivered", "pending"]);
  await world.settle(cardId);
  const next = await begin(other);
  await end(next, "completed", "Second half.");
  await idle(other);
  expect(await notices()).toEqual(["delivered", "pending", "delivered"]);
  await search();
  const told = (await claim(lead))!;
  expect(told.news).toEqual([
    'The 2 tasks you asked for are settled: 2 done, 0 dropped.\n#1 done: Part 1. "First half."\n#2 done: Part 2. "Second half."',
  ]);
});

test("a chat somebody else asked hears of the task, and the parent gets the answer too", async () => {
  const boss = await chat();
  await childOf(boss, worker);
  await start([worker]);
  await answers(worker, "Fixed.");
  expect(await states()).toEqual(["done"]);
  expect(await notices()).toEqual(["pending"]);
  await search();
  expect((await claim(lead))!.news).toEqual([
    'The task you asked for is settled: 1 done, 0 dropped.\n#1 done: Part 1. "Fixed."',
  ]);
});

test("a dropped task is told by the answer that ends its turn", async () => {
  const [task] = await start([worker]);
  const its = (await claim(worker))!;
  expect(await drop(its, task!)).toMatchObject({ ok: true });
  await search();
  expect(await messages(lead)).toEqual([]);
  await end(its, "completed", "I dropped it: the file is gone.");
  // The answer hasn't been sent yet.
  await search();
  expect(await messages(lead)).toEqual([]);
  await idle(worker);
  expect(await notices()).toEqual(["pending"]);
  await search();
  expect(await messages(lead)).toEqual([]);
});

test("a dropped task is told as news when its turn ends without an answer", async () => {
  const [task] = await start([worker]);
  const its = (await claim(worker))!;
  expect(await drop(its, task!)).toMatchObject({ ok: true });
  await waits(its);
  await end(its);
  await idle(worker);
  await search();
  expect((await claim(lead))!.news).toEqual([
    'The task you asked for is settled: 0 done, 1 dropped.\n#1 dropped: Part 1. "The file is gone."',
  ]);
});

test("a dropped task is told as news when no answer has come in a minute", async () => {
  const [task] = await start([worker]);
  const its = (await claim(worker))!;
  await drop(its, task!);
  await end(its, "completed", "I dropped it.");
  await search();
  expect(await messages(lead)).toEqual([]);
  await shared!.admin`update session_turns set finished_at = now() - interval '61 seconds'
    where id = ${its.id}`;
  await shared!.admin`update agent_task_searches set searched_at = '-infinity'
    where workspace_id = ${world.scope.workspaceId}`;
  await search();
  expect(await messages(lead)).toEqual(["pending"]);
});

test("only the answer says that such a task is done, and only while tasks are on", async () => {
  const [task] = await start([worker]);
  const its = (await claim(worker))!;
  const refused = await run((tx) =>
    settleAgentTask(tx, world.scope, AGENT_TASK_CHAT_FACTS, by(its), {
      taskId: task!,
      state: "done",
      say: "Done.",
      known: "1.1.0.0",
    }),
  );
  expect(refused).toEqual({ ok: false, why: "answer_settles" });
  await tasksOn(false);
  await end(its, "completed", "Done.");
  await idle(worker);
  expect(await states()).toEqual(["open"]);
  expect(await notices()).toEqual(["pending"]);
});

test("a chat without a parent settles its task too", async () => {
  const alone = await chat();
  await start([alone]);
  await answers(alone, "Fixed.");
  expect(await states()).toEqual(["done"]);
  expect(await notices()).toEqual([]);
  await search();
  expect((await claim(lead))!.news).toHaveLength(1);
});
