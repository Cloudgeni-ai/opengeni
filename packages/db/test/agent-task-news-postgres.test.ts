// News of tasks from the search to the turn that reads it, with real chats and
// turns: who hears what, for whom that turn runs, and what counts as told.
import { expect, setDefaultTimeout, test } from "bun:test";
import { claimSessionWorkForAttempt, searchAndSendAgentTaskNews } from "../src";
import { AGENT_TASK_CHAT_FACTS } from "../src/agent-tasks/chat-facts";
import { sendAgentTaskNews } from "../src/agent-tasks/deliver";
import type { AgentTaskNews } from "../src/agent-tasks/news";
import { searchAgentTaskNews } from "../src/agent-tasks/search";
import {
  changeAgentTaskText,
  createAgentTasks,
  dropAgentTask,
  giveAgentTask,
  noteAgentTasksRead,
  reopenAgentTask,
} from "../src/agent-tasks/write";
import {
  shared,
  client,
  world,
  lead,
  worker,
  tasksOn,
  chat,
  claim,
  begin,
  end,
  goOn,
  waits,
  waitEnds,
  run,
  by,
  give,
  settle,
  search,
  messages,
  cancel,
  interrupted,
  stop,
  childOf,
  deliverNotices,
  idle,
  type Turn,
  useAgentTaskChats,
} from "./fixtures/agent-task-chats";
import { admitOccurrence, deliverOccurrence } from "./fixtures/scheduled-occurrence";

setDefaultTimeout(120_000);
useAgentTaskChats("agent-task-news");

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

const ownerOf = async (task: string) =>
  (await shared!.admin`select owner_session_id as owner from agent_tasks where id = ${task}`)[0]!
    .owner;

const leaves = async (person: string) => {
  const { accountId, workspaceId } = world.scope;
  await shared!.admin`delete from workspace_memberships
    where workspace_id = ${workspaceId} and subject_id = ${person}`;
  await shared!.admin`update organization_memberships set status = 'removed'
    where account_id = ${accountId} and subject_id = ${person}`.catch(() => {});
};

test("a task in the words of a person who has left goes back to the chat that asked", async () => {
  const asking = await begin(lead, world.bea);
  const [task] = await give(asking, [{ title: "Fix it", body: "Quickly.", owner: worker }]);
  await end(asking);
  await search();
  await leaves(world.bea);
  // It lay unread. No turn starts in her words, and the next search takes the task back.
  expect(await claim(worker)).toBeNull();
  await search();
  expect(await ownerOf(task!)).toBeNull();
  expect(await claim(worker)).toBeNull();
  const told = (await claim(lead))!;
  expect(told.person).toBeNull();
  expect(told.news[0]).toContain("#1 stands still: Fix it. Nobody owns it.");

  // Whoever has read it stands behind it from then on.
  const known = await run((tx) =>
    noteAgentTasksRead(tx, world.scope, { sessionId: lead, turnId: told.id }, [task!]),
  );
  expect(known).toBeUndefined();
  expect(
    await run((tx) =>
      giveAgentTask(tx, world.scope, AGENT_TASK_CHAT_FACTS, by(told), {
        taskId: task!,
        owner: worker,
      }),
    ),
  ).toMatchObject({ ok: true });
  await end(told);
  await search();
  expect((await claim(worker))!.news[0]).toContain("Quickly.");
});

test("results reach a chat whose person has left, like other results", async () => {
  const asking = await begin(lead, world.bea);
  const [task] = await give(asking, [{ title: "Fix it", owner: worker }]);
  await end(asking);
  await search();
  const its = (await claim(worker))!;
  await leaves(world.bea);
  await settle(its, task!, "Fixed.");
  await end(its);
  await search();
  const told = (await claim(lead))!;
  expect(told.person).toBeNull();
  expect(told.news[0]).toContain('#1 done: Fix it. "Fixed."');
});

test("today's notice to a parent and the task's news come in one turn", async () => {
  const stops = async () => {
    const asking = await begin(lead);
    await childOf(lead, worker, asking.id);
    // The API gives a person's turn this, and the notice gets it from there.
    await shared!.admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`update session_turns set subscription_authority = ${tx.json({ version: 2, personal: [] })}
        where id = ${asking.id}`;
    });
    await give(asking, [{ title: "Fix it", owner: worker }]);
    await end(asking);
    await idle(lead);
    await search();
    await end((await claim(worker))!, "failed");
    await idle(worker);
  };
  for (const before of [true, false]) {
    await stops();
    // The search may come before the parent's turn or after it.
    if (before) await search();
    await deliverNotices();
    const told = (await claim(lead))!;
    expect(new Set(told.kinds)).toEqual(new Set(["agent_message", "child_terminal_result"]));
    expect(told.news[0]).toContain("stands still: Fix it.");
    await end(told);
    await search();
    expect(await claim(lead)).toBeNull();
    await end(await begin(worker));
  }
});

test("a chat hears in its next turn that it lost a task, and no turn starts for that", async () => {
  const other = await chat();
  const asking = await begin(lead);
  const [first, second] = await give(asking, [
    { title: "One", owner: worker },
    { title: "Two", owner: worker },
  ]);
  await search();
  await end((await claim(worker))!);
  await run(async (tx) => {
    const by_ = by(asking);
    await giveAgentTask(tx, world.scope, AGENT_TASK_CHAT_FACTS, by_, {
      taskId: first!,
      owner: other,
    });
    await dropAgentTask(tx, world.scope, AGENT_TASK_CHAT_FACTS, by_, {
      taskId: second!,
      say: "No.",
    });
  });
  await search();
  expect(await claim(worker)).toBeNull();
  const next = await begin(worker);
  expect(next.news).toEqual([
    `Task #1 isn't yours any more, so stop working on it. Chat ${other} has it.\nTask #2 was dropped, so stop working on it.`,
  ]);
  await end(next);
  expect((await begin(worker)).news).toEqual([]);
  // What it gives away itself is no news to it.
  const its = (await claim(other))!;
  await run((tx) =>
    giveAgentTask(tx, world.scope, AGENT_TASK_CHAT_FACTS, by(its), { taskId: first!, owner: null }),
  );
  await end(its);
  // Nor what becomes of it afterwards.
  await dropIt(asking, first!);
  expect((await begin(other)).news).toEqual([]);
});

const dropIt = (turn: Turn, taskId: string) =>
  run((tx) =>
    dropAgentTask(tx, world.scope, AGENT_TASK_CHAT_FACTS, by(turn), { taskId, say: "No." }),
  );
const LOST = "Task #1 was dropped, so stop working on it.";

test("a chat whose turns were all cut off hears that it lost a task, until a turn has read it", async () => {
  for (const [number, how] of [
    [1, "stopped"],
    [2, "failed"],
  ] as const) {
    const [boss, owner] = [await chat(), await chat()];
    const asking = await begin(boss);
    const [task] = await give(asking, [{ title: how, owner }]);
    const line = `Task #${number} was dropped, so stop working on it.`;
    const cutOff = async (turn: Turn) => {
      if (how === "failed") return await end(turn, "failed");
      await stop(turn.sessionId);
      await interrupted(turn);
    };
    await search();
    await cutOff((await claim(owner))!);
    await dropIt(asking, task!);
    const next = await begin(owner);
    expect(next.news).toEqual([line]);
    await cutOff(next);
    const again = await begin(owner);
    expect(again.news).toEqual([line]);
    await end(again);
    expect((await begin(owner)).news).toEqual([]);
  }
});

test("whoever writes next, the chat hears that it lost a task", async () => {
  const asking = await begin(lead, world.bea);
  const [task] = await give(asking, [{ title: "One", owner: worker }]);
  await search();
  await end((await claim(worker))!);
  // More work in Bea's words waits when Ada writes, and doesn't come first.
  await give(asking, [{ title: "Two", owner: worker }]);
  await search();
  await dropIt(asking, task!);
  const next = await begin(worker, world.ada);
  expect(next.news).toEqual([LOST]);
  await end(next);
  const then = (await claim(worker))!;
  expect(then.person).toBe(world.bea);
  expect(then.news).toHaveLength(1);
  expect(then.news[0]).not.toContain("#1");
});

test("a goal's continuation brings the tasks the chat lost", async () => {
  const asking = await begin(lead);
  const [task] = await give(asking, [
    { title: "One", owner: worker },
    { title: "Two", owner: worker },
  ]);
  await search();
  await end((await claim(worker))!);
  await idle(worker);
  await dropIt(asking, task!);
  const { next } = await goOn();
  expect(next?.news).toEqual([LOST]);
});

/** A run of an automation that continues the chat, queued for its next turn. */
async function queueRun(sessionId: string) {
  const grant = { ...world.scope, subjectId: world.bea };
  const occurrence = await admitOccurrence(client.db, grant, sessionId);
  await deliverOccurrence(client.db, grant, sessionId, occurrence);
  return occurrence.task;
}

test("runs of an automation follow each other, and the next other turn hears what the chat lost", async () => {
  const asking = await begin(lead, world.bea);
  const [task] = await give(asking, [{ title: "One", owner: worker }]);
  await search();
  await end((await claim(worker))!);
  await dropIt(asking, task!);
  await queueRun(worker);
  for (const last of [false, true]) {
    const its = (await claim(worker))!;
    expect(its.kinds).toEqual(["scheduled_occurrence"]);
    // It takes in no other message, so none is written with its accounts.
    expect(await messages(worker)).toEqual(["delivered"]);
    if (!last) await queueRun(worker);
    await end(its);
  }
  expect(await claim(worker)).toBeNull();
  expect((await begin(worker)).news).toEqual([LOST]);
});

test("a run refused at its start leaves no turn for the tasks the chat lost", async () => {
  const asking = await begin(lead);
  const [task] = await give(asking, [{ title: "One", owner: worker }]);
  await search();
  await end((await claim(worker))!);
  await dropIt(asking, task!);
  const automation = await queueRun(worker);
  await shared!.admin`update scheduled_tasks set status = 'paused' where id = ${automation.id}`;
  expect(await claim(worker)).toBeNull();
  expect((await begin(worker)).news).toEqual([LOST]);
});

test("a goal's continuation that is out of date starts no turn for the tasks the chat lost", async () => {
  const asking = await begin(lead);
  const [task] = await give(asking, [
    { title: "One", owner: worker },
    { title: "Two", owner: worker },
  ]);
  await search();
  await end((await claim(worker))!);
  await idle(worker);
  const { action, next } = await goOn(0, worker, async () => {
    await dropIt(asking, task!);
    await shared!
      .admin`update session_goals set version = version + 1 where session_id = ${worker}`;
  });
  expect(action).toBe("continue");
  expect(next).toBeNull();
  expect(await claim(worker)).toBeNull();
  expect((await begin(worker)).news).toEqual([LOST]);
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

test("new work starts a stopped chat also when the old work would fill the turn", async () => {
  const its = await begin(worker);
  const asking = await begin(lead);
  const body = "x".repeat(16_000);
  await give(asking, [
    { title: "The first", body, owner: worker },
    { title: "The second", body, owner: worker },
  ]);
  await search();
  await stop(worker);
  await interrupted(its);
  await give(asking, [{ title: "The new one", owner: worker }]);
  await search();
  expect(await messages(worker)).toEqual(["pending", "pending"]);
  const next = (await claim(worker))!;
  expect(next.news.join("\n")).toContain("The new one");
  expect(next.news.join("\n")).toMatch(/The (first|second)/);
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

test("news is delivered when the chat that wrote it is deleted at that moment", async () => {
  const asking = await begin(lead);
  await give(asking, [{ title: "Fix it", owner: worker }]);
  await end(asking);
  await idle(lead);
  const { admin } = shared!;
  // Whether the writer has left is looked up after its turn was found, so this stops it in between.
  const held = await admin.reserve();
  await held`begin`;
  await held`lock table workspace_memberships in access exclusive mode`;
  const searching = search();
  for (;;) {
    const [row] = await held<{ waits: boolean }[]>`select exists (select 1 from pg_locks
      where relation = 'workspace_memberships'::regclass and not granted
        and database = (select oid from pg_database where datname = current_database())) as waits`;
    if (row!.waits) break;
    await Bun.sleep(20);
  }
  // Only its turns, without what hangs on them: the search needs no more of it to be gone.
  await held`set local session_replication_role = replica`;
  await held`delete from session_turns where session_id = ${lead}`;
  await held`commit`;
  held.release();
  await searching;
  expect((await claim(worker))!.news[0]).toContain("#1 is yours.");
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
