// News of tasks from the search to the turn that reads it, with real chats and
// turns: who hears what, for whom that turn runs, and what counts as told.
import { afterAll, beforeAll, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { sql } from "drizzle-orm";
import {
  applySessionTurnSettlement,
  claimSessionWorkForAttempt,
  createDb,
  type Database,
  type DbClient,
  listSessionSystemUpdatesForTurn,
  markSessionAttemptQuiesced,
  searchAndSendAgentTaskNews,
  settleSessionAttemptInterruptions,
  settleSessionInputWait,
  stopSessionWorkstreamInTransaction,
  submitHumanPromptInTransaction,
  waitForSessionInputWithEvent,
  withWorkspaceRls,
  withWorkspaceSubjectSessionActivityRls,
} from "../src";
import { rawRows } from "../src/database";
import { AGENT_TASK_CHAT_FACTS } from "../src/agent-tasks/chat-facts";
import { sendAgentTaskNews } from "../src/agent-tasks/deliver";
import { assignmentNameSql } from "../src/agent-tasks/facts";
import type { AgentTaskNews } from "../src/agent-tasks/news";
import { searchAgentTaskNews } from "../src/agent-tasks/search";
import {
  changeAgentTaskText,
  createAgentTasks,
  dropAgentTask,
  giveAgentTask,
  noteAgentTasksRead,
  reopenAgentTask,
  settleAgentTask,
} from "../src/agent-tasks/write";
import { decisionCardFixture } from "./fixtures/decision-cards";

setDefaultTimeout(120_000);

let shared: SharedTestDatabase | null = null;
let client: DbClient;
let world: Awaited<ReturnType<typeof decisionCardFixture>>;
let lead: string;
let worker: string;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("agent-task-news");
  if (!shared) throw new Error("Real PostgreSQL is required");
  client = createDb(shared.appUrl, { max: 6 });
}, 600_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 180_000);

beforeEach(async () => {
  world = await decisionCardFixture(client.db, shared!.admin);
  await tasksOn(true);
  lead = await chat();
  worker = await chat();
});

const tasksOn = async (on: boolean) => {
  await shared!.admin`update workspaces
    set settings = settings || ${shared!.admin.json({ agentTasksEnabled: on })}
    where id = ${world.scope.workspaceId}`;
};
const chat = async (visibility?: "user_private") => {
  const { id } = await world.chat(visibility);
  await shared!.admin`update sessions set temporal_workflow_id = ${`session-${id}`}
    where id = ${id}`;
  return id;
};

type Turn = NonNullable<Awaited<ReturnType<typeof claim>>>;

/** The turn the chat's worker would start now, with the messages it reads. */
async function claim(sessionId: string) {
  const { workspaceId } = world.scope;
  const input = {
    sessionId,
    workflowId: `session-${sessionId}`,
    workflowRunId: crypto.randomUUID(),
    attemptId: crypto.randomUUID(),
    dispatchId: crypto.randomUUID(),
    trigger: { kind: "next" as const },
  };
  const claimed = await claimSessionWorkForAttempt(client.db, workspaceId, input);
  if (claimed.action !== "claimed") return null;
  const updates = await listSessionSystemUpdatesForTurn(
    client.db,
    workspaceId,
    sessionId,
    claimed.turn.id,
  );
  const news = updates.flatMap(({ payload }) =>
    payload.type === "agent_message" && "taskNews" in payload ? [payload.text] : [],
  );
  const [row] = await shared!.admin<{ person: string | null }[]>`
    select initiating_human_subject_id as person from session_turns where id = ${claimed.turn.id}`;
  return { ...claimed.turn, input, sessionId, news, person: row!.person };
}

async function write(sessionId: string, person: string, text = "Go on"): Promise<void> {
  const { workspaceId } = world.scope;
  await withWorkspaceSubjectSessionActivityRls(client.db, workspaceId, person, (tx) =>
    submitHumanPromptInTransaction(tx, {
      ...world.scope,
      sessionId,
      subjectId: person,
      actor: { type: "human", subjectId: person },
      operationKey: crypto.randomUUID(),
      delivery: "send",
      text,
      resources: [],
      reasoningEffortFallback: "low",
      source: "user",
    }),
  );
}

/** A person writes, and the turn starts. */
async function begin(sessionId: string, person = world.ada): Promise<Turn> {
  await write(sessionId, person);
  return (await claim(sessionId))!;
}

async function end(turn: Turn, how: "completed" | "failed" = "completed"): Promise<void> {
  const settled = await applySessionTurnSettlement(client.db, world.scope.workspaceId, {
    sessionId: turn.sessionId,
    turnId: turn.id,
    triggerEventId: turn.triggerEventId,
    attemptId: turn.activeAttemptId!,
    turnStatus: how,
    sessionStatus: "idle",
    activeTurnId: null,
    events: [
      how === "completed"
        ? { type: "turn.completed", payload: {} }
        : { type: "turn.failed", payload: { code: "model_error", error: "It broke" } },
    ],
  });
  expect(settled.action).toBe("settled");
}

const actorOf = (turn: Turn) =>
  ({
    type: "agent_attempt",
    sessionId: turn.sessionId,
    turnId: turn.id,
    attemptId: turn.activeAttemptId!,
    executionGeneration: turn.executionGeneration,
  }) as const;

const waits = (turn: Turn) =>
  waitForSessionInputWithEvent(client.db, world.scope.workspaceId, turn.sessionId, {
    reason: "The build",
    timeoutSeconds: 3600,
    command: { ...world.scope, actor: actorOf(turn), operationKey: crypto.randomUUID() },
  });

/** The time comes that the chat chose to wait until, in this turn. */
async function waitEnds(turn: Turn): Promise<void> {
  await shared!.admin`update sessions
    set input_wait_until = now() - interval '1 second', input_wait_set_at = now() - interval '1 hour',
      updated_at = clock_timestamp()
    where id = ${turn.sessionId}`;
  const ended = await settleSessionInputWait(client.db, {
    ...world.scope,
    sessionId: turn.sessionId,
    waitTurnId: turn.id,
    disposition: "timeout",
  });
  expect(ended.action).toBe("timeout");
}

const run = <T>(act: (tx: Database) => Promise<T>) =>
  withWorkspaceRls(client.db, world.scope.workspaceId, async (scoped) =>
    scoped.transaction((tx) => act(tx as unknown as Database)),
  );
const by = (turn: Turn) => ({
  sessionId: turn.sessionId,
  turnId: turn.id,
  subjectId: turn.person,
  authority: null,
});

type Task = { title: string; body?: string; owner: string | null };
async function give(turn: Turn, tasks: Task[], under: string | null = null): Promise<string[]> {
  const created = await run((tx) =>
    createAgentTasks(
      tx,
      world.scope,
      by(turn),
      under,
      tasks.map((task) => ({ body: "", ...task })),
    ),
  );
  if (!created.ok) throw new Error(created.why);
  return created.tasks.map((task) => task.id);
}

const nameOf = async (tx: Database, taskId: string) =>
  (
    await rawRows<{ known: string }>(
      tx,
      sql`select ${assignmentNameSql} as known from agent_tasks t where t.id = ${taskId}`,
    )
  )[0]!.known;

const settle = (turn: Turn, taskId: string, say: string) =>
  run(async (tx) => {
    const word = { taskId, state: "done" as const, say, known: await nameOf(tx, taskId) };
    const settled = await settleAgentTask(tx, world.scope, AGENT_TASK_CHAT_FACTS, by(turn), word);
    expect(settled).toMatchObject({ ok: true });
  });

/** One search that has rested, until nothing is new. */
async function search(): Promise<void> {
  const deadline = Date.now() + 60_000;
  for (;;) {
    await shared!.admin`update agent_task_searches set rest_until = '-infinity'
      where workspace_id = ${world.scope.workspaceId}`;
    const came = await searchAndSendAgentTaskNews(client.db, world.scope, (chatId, error) => {
      throw new Error(`News for ${chatId} failed`, { cause: error });
    });
    if (came === "nothing new") return;
    if (Date.now() > deadline) throw new Error("Something is always new");
    await Bun.sleep(20);
  }
}

/** The states of the chat's messages of news, oldest first. */
const messages = async (sessionId: string) =>
  (
    await shared!.admin<{ state: string }[]>`select state from session_system_updates
      where session_id = ${sessionId} and payload ? 'taskNews' order by created_at, id`
  ).map((row) => row.state);

const cancel = (sessionId: string) => shared!.admin`update sessions
  set status = 'cancelled', updated_at = clock_timestamp() where id = ${sessionId}`;

test("a new task starts its owner once, for the person of the turn that gave it", async () => {
  const turn = await begin(lead, world.bea);
  await give(turn, [{ title: "Fix the login", body: "It fails on Safari.", owner: worker }]);
  await search();
  await search();
  expect(await messages(worker)).toEqual(["pending"]);

  const its = (await claim(worker))!;
  expect(its.person).toBe(world.bea);
  expect(its.news).toEqual([
    `#1 is yours. Asked for by chat ${lead}.\nFix the login\nIt fails on Safari.`,
  ]);
  await end(its);
  await search();
  expect(await messages(worker)).toEqual(["delivered"]);
  expect(await claim(worker)).toBeNull();
});

test("what a cut-off turn was told comes again", async () => {
  await give(await begin(lead), [{ title: "Fix it", owner: worker }]);
  await search();
  const first = (await claim(worker))!;
  await end(first, "failed");
  // Another message starts it: a chat whose turn failed isn't started by news.
  const second = await begin(worker);
  expect(second.news).toEqual(first.news);
  expect(first.news).toHaveLength(1);
  await end(second);
  expect((await begin(worker)).news).toEqual([]);
});

test("the result reaches the chat that asked, in its own person's turn", async () => {
  const asking = await begin(lead, world.bea);
  const [task] = await give(asking, [{ title: "Fix it", owner: worker }]);
  await end(asking);
  await search();
  const its = (await claim(worker))!;
  await settle(its, task!, "Fixed in #12.");
  await end(its);
  await search();
  const told = (await claim(lead))!;
  expect(told.person).toBe(world.bea);
  expect(told.news).toEqual([
    'The task you asked for is settled: 1 done, 0 dropped.\n#1 done: Fix it. "Fixed in #12."',
  ]);
});

test("a wait keeps the news of a standstill away, and the turn that ends it brings it again", async () => {
  const asking = await begin(lead);
  await give(asking, [{ title: "Fix it", owner: worker }]);
  await end(asking);
  await cancel(worker);
  await search();
  const told = (await claim(lead))!;
  expect(told.news).toEqual([
    `1 of the tasks you asked for needs you. Of 1, 0 are settled.\n#1 stands still: Fix it. Its owner (chat ${worker}) was cancelled.\nGive #1 to another chat, drop it, or call wait_for_input to let it wait. Otherwise it goes to the person.`,
  ]);
  await waits(told);
  await end(told);
  await search();
  expect(await messages(lead)).toEqual(["delivered"]);
  // A person's message doesn't end the wait.
  const asked = await begin(lead);
  expect(asked.news).toEqual([]);
  await end(asked);
  await waitEnds(told);
  const over = (await claim(lead))!;
  expect(over.news).toEqual(told.news);
  // It does nothing about it now, so it isn't told a third time.
  await end(over);
  await search();
  expect(await claim(lead)).toBeNull();
});

test("news that is no longer true starts no turn, and what has changed is told as it is now", async () => {
  const asking = await begin(lead);
  const [task] = await give(asking, [{ title: "Fix it", owner: worker }]);
  await search();
  await run(async (tx) => {
    const changed = await changeAgentTaskText(tx, world.scope, AGENT_TASK_CHAT_FACTS, by(asking), {
      taskId: task!,
      title: "Fix it well",
    });
    expect(changed).toMatchObject({ ok: true });
  });
  const its = (await claim(worker))!;
  expect(its.news).toEqual([`#1 is yours. Asked for by chat ${lead}.\nFix it well`]);
  expect(await messages(worker)).toEqual(["superseded", "delivered"]);
  await end(its);

  const other = await chat();
  const [second] = await give(asking, [{ title: "Not needed", owner: other }]);
  await search();
  await run(async (tx) => {
    const dropped = await dropAgentTask(tx, world.scope, AGENT_TASK_CHAT_FACTS, by(asking), {
      taskId: second!,
      say: "Not needed after all.",
    });
    expect(dropped).toMatchObject({ ok: true });
  });
  expect(await claim(other)).toBeNull();
  expect(await messages(other)).toEqual(["superseded"]);
  const [row] = await shared!.admin`select status from sessions where id = ${other}`;
  expect(row!.status).toBe("idle");
});

test("two people's tasks come in a turn for each", async () => {
  const others = await chat();
  await give(await begin(lead, world.ada), [{ title: "Ada's", owner: worker }]);
  await give(await begin(others, world.bea), [{ title: "Bea's", owner: worker }]);
  await search();
  const turns: [string | null, string][] = [];
  for (let turn = await claim(worker); turn; turn = await claim(worker)) {
    expect(turn.news).toHaveLength(1);
    turns.push([turn.person, turn.news[0]!.split("\n")[1]!]);
    await end(turn);
  }
  expect(turns.sort()).toEqual([
    [world.ada, "Ada's"],
    [world.bea, "Bea's"],
  ]);
});

/** The person stops the chat. */
const stop = (sessionId: string, person = world.ada) =>
  withWorkspaceSubjectSessionActivityRls(client.db, world.scope.workspaceId, person, (tx) =>
    stopSessionWorkstreamInTransaction(tx, {
      ...world.scope,
      sessionId,
      actor: { type: "human", subjectId: person },
      operationKey: crypto.randomUUID(),
    }),
  );
/** The worker sees that its turn was stopped, and ends it. */
async function interrupted({ sessionId, input }: Turn): Promise<void> {
  const { attemptId, workflowId, workflowRunId, dispatchId } = input;
  const { workspaceId } = world.scope;
  await settleSessionAttemptInterruptions(client.db, workspaceId, sessionId, attemptId);
  await markSessionAttemptQuiesced(client.db, {
    ...world.scope,
    sessionId,
    attemptId,
    temporalWorkflowId: workflowId,
    temporalWorkflowRunId: workflowRunId,
    temporalActivityId: dispatchId,
  });
}
const ownerOf = async (task: string) =>
  (await shared!.admin`select owner_session_id as owner from agent_tasks where id = ${task}`)[0]!
    .owner;

test("a task in the words of a person who has left goes back to the chat that asked", async () => {
  const asking = await begin(lead, world.bea);
  const [task] = await give(asking, [{ title: "Fix it", owner: worker }]);
  await end(asking);
  await search();
  await shared!.admin`delete from workspace_memberships
    where workspace_id = ${world.scope.workspaceId} and subject_id = ${world.bea}`;
  await shared!.admin`update organization_memberships set status = 'removed'
    where account_id = ${world.scope.accountId} and subject_id = ${world.bea}`.catch(() => {});
  expect(await claim(worker)).toBeNull();
  await give(await begin(lead), [{ title: "Something else", owner: lead }]);
  await search();
  expect(await ownerOf(task!)).toBeNull();
  expect(await claim(worker)).toBeNull();
});

test("a chat private to one person gets no task in another's words", async () => {
  const hers = await chat("user_private");
  const asking = await begin(lead, world.ada);
  const [task] = await give(asking, [{ title: "Fix it", owner: hers }]);
  await end(asking);
  const other = await begin(lead, world.bea);
  const [free] = await give(other, [{ title: "More", owner: null }]);
  const tasks = [{ title: "Look", body: "", owner: hers }];
  const refused = await run(async (tx) => {
    const args = [tx, world.scope, AGENT_TASK_CHAT_FACTS, by(other)] as const;
    await noteAgentTasksRead(tx, world.scope, { sessionId: lead, turnId: other.id }, [task!]);
    return [
      await createAgentTasks(tx, world.scope, by(other), null, tasks),
      await giveAgentTask(...args, { taskId: free!, owner: hers }),
      await changeAgentTaskText(...args, { taskId: task!, title: "Fix it all" }),
    ];
  });
  expect(refused).toEqual([1, 2, 3].map(() => ({ ok: false, why: "private" })));
  await end(other);
  await search();
  const its = (await claim(hers))!;
  expect(its.news).toEqual([expect.stringContaining("Fix it")]);
  await settle(its, task!, "Done.");
  await end(its);
  const again = await begin(lead, world.bea);
  const reopened = await run(async (tx) => {
    await noteAgentTasksRead(tx, world.scope, { sessionId: lead, turnId: again.id }, [task!]);
    const word = { taskId: task!, say: "Tests are missing." };
    return await reopenAgentTask(tx, world.scope, AGENT_TASK_CHAT_FACTS, by(again), word);
  });
  expect(reopened).toEqual({ ok: false, why: "private" });
});

const privateToAda = (sessionId: string) =>
  shared!.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`update sessions set visibility = 'user_private', owner_subject_id = ${world.ada},
      owner_organization_membership_id = (select id from organization_memberships
        where account_id = ${world.scope.accountId} and subject_id = ${world.ada})
      where id = ${sessionId}`;
  });

test("work a chat can't take in once it is private goes back, and isn't sent again", async () => {
  const asking = await begin(lead, world.bea);
  const [task] = await give(asking, [{ title: "Fix it", owner: worker }]);
  await end(asking);
  await privateToAda(worker);
  await search();
  expect(await messages(worker)).toEqual([]);
  expect(await ownerOf(task!)).toBeNull();
  expect((await begin(worker)).news).toEqual([]);
  expect((await claim(lead))!.news).toEqual([
    expect.stringContaining("#1 stands still: Fix it. Nobody owns it."),
  ]);
  await search();
  expect(await messages(worker)).toEqual([]);
});

test("results reach a chat that was made private after somebody else's turn asked", async () => {
  const asking = await begin(lead, world.bea);
  const [task] = await give(asking, [{ title: "Fix it", owner: worker }]);
  await end(asking);
  await search();
  await privateToAda(lead);
  await settle((await claim(worker))!, task!, "Fixed.");
  await search();
  const told = (await claim(lead))!;
  expect(told.person).toBe(world.ada);
  expect(told.news.join("\n")).toContain("#1 done: Fix it.");
});

test("two searches that send at the same time send each message once", async () => {
  const other = await chat();
  await give(await begin(lead), [
    { title: "One", owner: worker },
    { title: "Two", owner: other },
  ]);
  const news = new Map<string, AgentTaskNews>();
  await searchAgentTaskNews(client.db, world.scope, AGENT_TASK_CHAT_FACTS, async (found) => {
    for (const [id, its] of found) news.set(id, its);
  });
  expect([...news.keys()].sort()).toEqual([worker, other].sort());
  await Promise.all(
    [1, 2, 3, 4].map(() =>
      sendAgentTaskNews(client.db, world.scope, news, (id, error) => {
        throw new Error(`News for ${id} failed`, { cause: error });
      }),
    ),
  );
  expect(await messages(worker)).toEqual(["pending"]);
  expect(await messages(other)).toEqual(["pending"]);
});

test("new work starts a chat whose unread news a Stop holds", async () => {
  const its = await begin(worker);
  const asking = await begin(lead);
  await give(asking, [{ title: "The first", owner: worker }]);
  await search();
  await stop(worker);
  await interrupted(its);
  await search();
  expect(await messages(worker)).toEqual(["pending"]);
  await give(asking, [{ title: "The second", owner: worker }]);
  await search();
  await search();
  expect(await messages(worker)).toEqual(["pending", "pending"]);
  const next = (await claim(worker))!;
  expect(next.news.join("\n")).toContain("The first");
  expect(next.news.join("\n")).toContain("The second");
  expect(await messages(worker)).toEqual(["superseded", "delivered"]);
});

test("what a chat had heard of before a Stop doesn't start it again", async () => {
  const asking = await begin(lead);
  const drops = async (taskId: string) => {
    const word = { taskId, say: "Not needed." };
    await run((tx) => dropAgentTask(tx, world.scope, AGENT_TASK_CHAT_FACTS, by(asking), word));
  };
  const its = await begin(worker);
  const [first] = await give(asking, [
    { title: "One", owner: worker },
    { title: "Two", owner: worker },
  ]);
  await search();
  await stop(worker);
  await interrupted(its);
  // Of what lay unread, a part is gone.
  await drops(first!);
  await search();
  expect(await messages(worker)).toEqual(["pending"]);
  expect(await claim(worker)).toBeNull();
  // New work came and is gone.
  const [added] = await give(asking, [{ title: "Three", owner: worker }]);
  await search();
  expect(await messages(worker)).toEqual(["pending", "pending"]);
  await drops(added!);
  expect(await claim(worker)).toBeNull();
  await search();
  expect(await claim(worker)).toBeNull();
  expect(await messages(worker)).toEqual(["pending", "superseded"]);

  // The turn that heard it is stopped.
  const next = await begin(worker);
  expect(next.news.join("\n")).toContain("Two");
  await stop(worker);
  await interrupted(next);
  await search();
  expect(await claim(worker)).toBeNull();
  expect((await begin(worker)).news.join("\n")).toContain("Two");
});

test("results alone start no turn after a Stop, also when new work was dropped again", async () => {
  const asking = await begin(lead);
  const [task] = await give(asking, [{ title: "Fix it", owner: worker }]);
  await end(asking);
  await stop(lead);
  await search();
  const its = (await claim(worker))!;
  await settle(its, task!, "Fixed.");
  const [work] = await give(its, [{ title: "New work", owner: lead }]);
  await search();
  expect(await messages(lead)).toEqual(["pending"]);
  const word = { taskId: work!, say: "Not needed." };
  await run((tx) => dropAgentTask(tx, world.scope, AGENT_TASK_CHAT_FACTS, by(its), word));
  expect(await claim(lead)).toBeNull();
  expect(await messages(lead)).toEqual(["superseded"]);
  // The same when whoever wrote the new work has left.
  await end(its);
  await give(await begin(worker, world.bea), [{ title: "Her work", owner: lead }]);
  await search();
  await shared!.admin`delete from workspace_memberships
    where workspace_id = ${world.scope.workspaceId} and subject_id = ${world.bea}`;
  await shared!.admin`update organization_memberships set status = 'removed'
    where account_id = ${world.scope.accountId} and subject_id = ${world.bea}`.catch(() => {});
  expect(await claim(lead)).toBeNull();
  expect(await messages(lead)).toEqual(["superseded", "superseded"]);
  expect((await begin(lead)).news.join("\n")).toContain("#1 done: Fix it.");
});

test("after a person's Stop results come along with the next turn, and start none", async () => {
  const asking = await begin(lead);
  const [task] = await give(asking, [{ title: "Fix it", owner: worker }]);
  await end(asking);
  const running = await begin(lead);
  await end(running);
  await stop(lead);
  await search();
  const its = (await claim(worker))!;
  await settle(its, task!, "Fixed.");
  await end(its);
  await search();
  expect(await messages(lead)).toEqual([]);
  await give(await begin(worker), [{ title: "New work", owner: lead }]);
  await search();
  const next = (await claim(lead))!;
  expect(next.news.join("\n")).toContain("New work");
  expect(next.news.join("\n")).toContain("#1 done: Fix it.");
});

test("a task the person can't see is told as the nearest above it that they can", async () => {
  const middle = await chat();
  const hidden = await chat("user_private");
  const deepest = await chat("user_private");
  const asking = await begin(lead, world.bea);
  const [first] = await give(asking, [{ title: "The whole", owner: middle }]);
  await end(asking);
  const [second] = await give(await begin(middle), [{ title: "A part", owner: hidden }], first!);
  await give(await begin(hidden), [{ title: "A secret", owner: deepest }], second!);
  for (const id of [middle, hidden, deepest]) await cancel(id);
  await search();
  const [text] = (await claim(lead))!.news;
  expect(text).toContain("#2 is held up by a task below it that you can't open: A part.");
  expect(text).not.toContain("secret");
});

test.each([1, 2])(
  "work that has no room comes in the next turn, given in %i turns",
  async (turns) => {
    const body = "x".repeat(16_000);
    const tasks = ["One", "Two"].map((title) => ({ title, body, owner: worker }));
    for (let turn = 0; turn < turns; turn++) {
      const asking = await begin(lead);
      await give(asking, turns === 1 ? tasks : [tasks[turn]!]);
      await end(asking);
    }
    await search();
    for (const title of ["One", "Two"]) {
      const turn = (await claim(worker))!;
      expect(turn.news.map((text) => text.split("\n")[1])).toEqual([title]);
      await end(turn);
      await search();
    }
    expect(await claim(worker)).toBeNull();
  },
);

test("a chat that runs reads it in its next turn", async () => {
  const its = await begin(worker);
  await give(await begin(lead), [{ title: "Fix it", owner: worker }]);
  await search();
  // After an answered approval a turn takes in the messages that came meanwhile.
  await shared!.admin`update session_turns t set metadata = jsonb_set(metadata,
      '{dispatchAttempt,pendingUpdateBoundarySequence}',
      (select to_jsonb(max(e.sequence)) from session_events e where e.session_id = t.session_id))
    where id = ${its.id}`;
  const joined = await claimSessionWorkForAttempt(client.db, world.scope.workspaceId, {
    ...its.input,
    attachPendingUpdatesToRunningAttempt: true,
  });
  expect(joined).toMatchObject({ action: "claimed", turn: { id: its.id } });
  expect(await messages(worker)).toEqual(["pending"]);
  await end(its);
  expect((await claim(worker))!.news).toHaveLength(1);
});

test("one chat that can't be told holds back no other, and is told later", async () => {
  const other = await chat();
  await give(await begin(lead), [
    { title: "One", owner: worker },
    { title: "Two", owner: other },
  ]);
  await shared!.admin.unsafe(`
    create or replace function refuse_news() returns trigger language plpgsql as $$
    begin raise exception 'refused'; end $$;
    create trigger refuse_news before insert on session_system_updates for each row
      when (new.session_id = '${worker}') execute function refuse_news()`);
  const troubled: string[] = [];
  await expect(
    searchAndSendAgentTaskNews(client.db, world.scope, (id) => troubled.push(id)),
  ).rejects.toThrow();
  await shared!.admin.unsafe("drop trigger refuse_news on session_system_updates");
  expect(troubled).toEqual([worker]);
  expect(await messages(other)).toEqual(["pending"]);
  await search();
  expect(await messages(worker)).toEqual(["pending"]);
  expect(await messages(other)).toEqual(["pending"]);
});

test("with tasks turned off, unread news is taken away and nothing is told", async () => {
  await give(await begin(lead), [{ title: "Fix it", owner: worker }]);
  await search();
  await tasksOn(false);
  const turn = await begin(worker);
  expect(turn.news).toEqual([]);
  expect(await messages(worker)).toEqual(["superseded"]);
  const told = await shared!.admin`select 1 from agent_task_told where session_id = ${worker}`;
  expect(told).toHaveLength(0);
});
