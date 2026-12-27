// The goal the server gives a chat that owns a task it can work on: when it is
// made, that the goal engine continues it with growing pauses, and when it ends.
import { beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import {
  clearSessionGoal,
  setSessionGoalStatusWithEvent,
  updateSessionGoalWithEvent,
  upsertSessionGoalWithEvent,
} from "../src";
import { dropAgentTask } from "../src/agent-tasks/write";
import { AGENT_TASK_CHAT_FACTS } from "../src/agent-tasks/chat-facts";
import {
  actorOf,
  begin,
  by,
  chat,
  childOf,
  claim,
  client,
  end,
  give,
  goOn,
  idle,
  interrupted,
  lead,
  messages,
  notices,
  run,
  search,
  settle,
  shared,
  states,
  stop,
  tasksOn,
  type Turn,
  useAgentTaskChats,
  waits,
  worker,
  world,
} from "./fixtures/agent-task-chats";

setDefaultTimeout(120_000);
useAgentTaskChats("agent-task-goal");
beforeEach(() => childOf(lead, worker));

/** The lead gives the worker a task, and the worker's turn has read it. */
async function works(
  how: { settledByAnswer?: boolean } = {},
): Promise<{ task: string; turn: Turn }> {
  const asking = await begin(lead);
  const [task] = await give(asking, [{ title: "Part 1", owner: worker, ...how }]);
  await end(asking);
  await idle(lead);
  await search();
  return { task: task!, turn: (await claim(worker))! };
}

const goal = async (sessionId = worker) => {
  const [row] = await shared!.admin<
    { status: string; text: string; metadata: object; continuations: number; root: string[] }[]
  >`select status, text, metadata, auto_continuations as continuations, root_constraints as root
    from session_goals where session_id = ${sessionId}`;
  return row ? { ...row, forTasks: "agentTasks" in row.metadata } : null;
};

const wakes = async () =>
  (
    await shared!.admin<{ waiting: boolean }[]>`select wake_revision > delivered_revision as waiting
      from session_workflow_wake_outbox where session_id = ${worker}`
  )[0]?.waiting;

const complete = (turn: Turn) =>
  setSessionGoalStatusWithEvent(client.db, world.scope.workspaceId, turn.sessionId, {
    status: "completed",
    evidence: "I'm done.",
    commandActor: actorOf(turn),
    event: { type: "goal.completed", evidence: "I'm done." },
  });
const pause = (turn: Turn) =>
  setSessionGoalStatusWithEvent(client.db, world.scope.workspaceId, turn.sessionId, {
    status: "paused",
    rationale: "No access.",
    pausedReason: "agent",
    commandActor: actorOf(turn),
    event: { type: "goal.paused", actor: "agent", reason: "agent", rationale: "No access." },
  });

test("a chat goes on until its task is settled, and its parent hears of it once", async () => {
  const { task, turn } = await works();
  await end(turn, "completed", "I have begun.");
  await idle(worker);
  expect(await goal()).toMatchObject({ status: "active", forTasks: true, continuations: 0 });
  expect(await wakes()).toBe(true);
  expect(await notices()).toEqual([]);

  const second = await goOn();
  await end(second.next!, "completed", "Half done.");
  await idle(worker);
  expect(await notices()).toEqual([]);
  expect((await goOn(60_000)).action).toBe("deferred");

  const third = await goOn();
  await settle(third.next!, task, "Fixed.");
  await end(third.next!, "completed", "All done.");
  expect(await goal()).toMatchObject({ status: "active", continuations: 2 });
  expect((await goOn()).action).toBe("paused");
  expect(await goal()).toMatchObject({ status: "completed" });
  await idle(worker);
  await idle(worker);
  expect(await notices()).toEqual(["pending"]);
  expect((await goOn()).action).toBe("none");
});

test("an idle chat gets no goal while it can't work on a task", async () => {
  const none = async (turn: Turn, how?: "failed") => {
    await end(turn, how);
    await idle(worker);
    expect(await goal()).toBeNull();
  };
  const { turn } = await works();
  // It waits, for a time or for a person.
  await waits(turn);
  await none(turn);
  await shared!.admin`update sessions set input_wait_until = null, input_wait_turn_id = null,
    input_wait_reason = null, input_wait_set_at = null where id = ${worker}`;
  const { cardId } = await world.post(worker, "Which colour?");
  await none(await begin(worker));
  await world.settle(cardId);
  // Its turn failed, and only a message starts it again.
  await none(await begin(worker), "failed");
  await tasksOn(false);
  await none(await begin(worker));
  await tasksOn(true);
  await end(await begin(worker));
  await idle(worker);
  expect(await goal()).toMatchObject({ status: "active" });
});

test("the goal ends when the chat asks a person, and when tasks are turned off", async () => {
  const { turn } = await works();
  await end(turn);
  await idle(worker);
  const second = (await goOn()).next!;
  const { cardId } = await world.post(worker, "Which colour?");
  await end(second, "completed", "Which colour?");
  expect((await goOn()).action).toBe("paused");
  await idle(worker);
  expect(await goal()).toMatchObject({ status: "completed" });
  expect(await notices()).toEqual(["pending"]);

  await world.settle(cardId);
  await end(await begin(worker));
  await idle(worker);
  expect(await goal()).toMatchObject({ status: "active", forTasks: true });
  await tasksOn(false);
  expect((await goOn()).action).toBe("paused");
  expect(await goal()).toMatchObject({ status: "completed" });
});

test("a goal that is made again for the same tasks keeps its growing pauses", async () => {
  const { turn } = await works();
  await end(turn);
  await idle(worker);
  await end((await goOn()).next!);
  await shared!.admin`update session_goals set status = 'completed' where session_id = ${worker}`;
  await idle(worker);
  expect(await goal()).toMatchObject({ status: "active", continuations: 1 });
  expect((await goOn(60_000)).action).toBe("deferred");
});

test("a chat that ends without an answer goes on, and its next one settles the task", async () => {
  const { turn } = await works({ settledByAnswer: true });
  await end(turn, "completed");
  await idle(worker);
  expect(await states()).toEqual(["open"]);
  expect(await notices()).toEqual(["pending"]);
  expect(await goal()).toMatchObject({ status: "active", forTasks: true });

  const again = (await goOn()).next!;
  await end(again, "completed", "Done.");
  // The answer is looked at before anything goes on.
  expect((await goOn()).action).toBe("paused");
  await idle(worker);
  expect(await states()).toEqual(["done"]);
  expect(await notices()).toEqual(["pending", "pending"]);
  expect(await goal()).toMatchObject({ status: "completed" });
});

test("a chat can't call the goal done while its tasks are open, and its pause is told", async () => {
  const { task, turn } = await works();
  await end(turn);
  await idle(worker);
  const second = (await goOn()).next!;
  await expect(complete(second)).rejects.toThrow("task_set");
  await pause(second);
  await end(second);
  await idle(worker);
  await search();
  expect(await messages(lead)).toEqual(["pending"]);
  expect(await goal()).toMatchObject({ status: "paused" });

  // The lead drops the task. At the worker's next stop its goal has nothing left to say.
  const told = (await claim(lead))!;
  expect(
    await run((tx) =>
      dropAgentTask(tx, world.scope, AGENT_TASK_CHAT_FACTS, by(told), {
        taskId: task,
        say: "No need.",
      }),
    ),
  ).toMatchObject({ ok: true });
  await end(await begin(worker));
  await idle(worker);
  expect(await goal()).toMatchObject({ status: "completed" });
});

test("a chat keeps its own goal, and the tasks take over when that is done", async () => {
  await upsertSessionGoalWithEvent(client.db, {
    ...world.scope,
    sessionId: worker,
    text: "Ship it",
    rootConstraints: ["Never on a Friday"],
    createdBy: "api",
    actor: "api",
  });
  const { turn } = await works();
  await end(turn);
  await idle(worker);
  expect(await goal()).toMatchObject({ status: "active", text: "Ship it", forTasks: false });
  const second = (await goOn()).next!;
  await complete(second);
  await end(second);
  await idle(worker);
  expect(await goal()).toMatchObject({
    status: "active",
    forTasks: true,
    root: ["Never on a Friday"],
  });

  // Whoever changes the goal makes it the chat's own.
  await updateSessionGoalWithEvent(client.db, world.scope.workspaceId, worker, {
    text: "Ship it, and the rest",
    actor: "api",
    changeKind: "refinement",
    rationale: "More to do",
  });
  expect(await goal()).toMatchObject({ status: "active", forTasks: false });
});

test("clearing the goal of an idle chat doesn't leave its task lying", async () => {
  const { turn } = await works();
  await end(turn);
  await idle(worker);
  const { events } = await clearSessionGoal(client.db, world.scope.workspaceId, worker);
  expect(events.map((event) => event.type)).toEqual(["goal.cleared", "goal.set"]);
  expect(await goal()).toMatchObject({ status: "active", forTasks: true });
  // A chat without tasks just loses its goal.
  const other = await chat();
  await upsertSessionGoalWithEvent(client.db, {
    ...world.scope,
    sessionId: other,
    text: "Ship it",
    createdBy: "api",
    actor: "api",
  });
  const cleared = await clearSessionGoal(client.db, world.scope.workspaceId, other);
  expect(cleared.events).toHaveLength(1);
  expect(await goal(other)).toBeNull();
});

const drops = async (turn: Turn, taskId: string) => {
  const word = { taskId, say: "No need." };
  await run((tx) => dropAgentTask(tx, world.scope, AGENT_TASK_CHAT_FACTS, by(turn), word));
};

test("a person's Stop holds a chat that has no goal, and whoever asked is told", async () => {
  const { turn } = await works();
  const { cardId } = await world.post(worker, "Which colour?");
  await end(turn, "completed", "Which colour?");
  await idle(worker);
  await world.settle(cardId);
  const second = await begin(worker);
  await stop(worker);
  await interrupted(second);
  await idle(worker);
  expect(await goal()).toBeNull();
  expect((await goOn()).action).toBe("none");
  await search();
  expect((await claim(lead))!.news.join("\n")).toContain("was stopped");

  // The next message starts it, and then it goes on.
  await end(await begin(worker));
  await idle(worker);
  expect(await goal()).toMatchObject({ status: "active", forTasks: true });
});

test("a Stop in the turn that first heard of a task is told too", async () => {
  const { turn } = await works();
  await stop(worker);
  await interrupted(turn);
  await idle(worker);
  expect(await goal()).toBeNull();
  await search();
  expect(await claim(worker)).toBeNull();
  expect((await claim(lead))!.news.join("\n")).toContain("was stopped");
});

test("clearing a paused goal starts nothing, and nobody is told again", async () => {
  const { turn } = await works();
  await end(turn);
  await idle(worker);
  const second = (await goOn()).next!;
  await pause(second);
  await end(second);
  await idle(worker);
  await search();
  await end((await claim(lead))!);
  await clearSessionGoal(client.db, world.scope.workspaceId, worker);
  expect(await goal()).toMatchObject({ status: "paused", forTasks: true });
  expect((await goOn()).action).not.toBe("continue");
  const before = await messages(lead);
  await search();
  expect(await messages(lead)).toEqual(before);

  // The same after a Stop has paused it.
  const third = await begin(worker);
  await stop(worker);
  await interrupted(third);
  await idle(worker);
  await search();
  await end((await claim(lead))!);
  const then = await messages(lead);
  await clearSessionGoal(client.db, world.scope.workspaceId, worker);
  expect((await goOn()).action).not.toBe("continue");
  await search();
  expect(await messages(lead)).toEqual(then);
});

test("an answer is reported once when the goal ends without a turn", async () => {
  const { task, turn } = await works();
  await end(turn);
  await idle(worker);
  const second = (await goOn()).next!;
  await pause(second);
  await end(second, "completed", "I can't go on.");
  await idle(worker);
  expect(await notices()).toEqual(["pending"]);
  await drops(await begin(lead), task);
  await idle(worker);
  await idle(worker);
  expect(await goal()).toMatchObject({ status: "completed" });
  expect(await notices()).toEqual(["pending"]);
});

test("a task the answer left open, and that is dropped then, brings no second notice", async () => {
  const { task, turn } = await works({ settledByAnswer: true });
  await end(turn, "completed");
  await idle(worker);
  expect(await notices()).toEqual(["pending"]);
  await drops(await begin(lead), task);
  expect((await goOn()).action).toBe("paused");
  await idle(worker);
  await idle(worker);
  expect(await notices()).toEqual(["pending"]);
});

test("a new task starts the goal again that the chat had paused, but not one a person paused", async () => {
  const { turn } = await works();
  await end(turn);
  await idle(worker);
  const second = (await goOn()).next!;
  await pause(second);
  await end(second);
  await idle(worker);
  await search();
  const asking = (await claim(lead))!;
  const [next] = await give(asking, [{ title: "Part 2", owner: worker }]);
  await end(asking);
  await idle(lead);
  await search();
  const third = (await claim(worker))!;
  expect(await goal()).toMatchObject({ status: "active", forTasks: true });
  await end(third, "completed", "Part 2 begun.");
  await idle(worker);
  await search();
  expect(await messages(lead)).toEqual(["delivered"]);
  const fourth = (await goOn()).next!;
  await settle(fourth, next!, "Fixed.");

  await stop(worker);
  await interrupted(fourth);
  await idle(worker);
  expect(await goal()).toMatchObject({ status: "paused" });
  await give(await begin(lead), [{ title: "Part 3", owner: worker }]);
  await search();
  expect(await claim(worker)).not.toBeNull();
  expect(await goal()).toMatchObject({ status: "paused" });
});
