// With tasks off everything goes as if they didn't exist: the same steps leave the
// same events, messages, notices, goals and turns, also when tasks were left behind.
import { beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { setSessionGoalStatusWithEvent, upsertSessionGoalWithEvent } from "../src";
import {
  actorOf,
  begin,
  childOf,
  claim,
  client,
  deliverNotices,
  end,
  give,
  goOn,
  idle,
  lead,
  shared,
  tasksOn,
  useAgentTaskChats,
  waitEnds,
  waits,
  worker,
  world,
} from "./fixtures/agent-task-chats";

setDefaultTimeout(180_000);
useAgentTaskChats("agent-tasks-off");
beforeEach(() => childOf(lead, worker));

/** A worker answers, fails, waits and has a goal, and its parent hears of it. */
async function script(tasksBefore: boolean) {
  const seen: unknown[] = [];
  const heard = async () => {
    await idle(worker);
    await deliverNotices();
    const turn = await claim(lead);
    seen.push(turn && [turn.kinds, turn.person === world.ada]);
    if (turn) await end(turn);
    await idle(lead);
  };
  const asking = await begin(lead);
  if (tasksBefore) {
    await give(asking, [
      { title: "One", owner: worker },
      { title: "Two", owner: worker, settledByAnswer: true },
      { title: "Three", owner: lead },
    ]);
    await tasksOn(false);
  } else {
    await shared!.admin`update workspaces set settings = settings - 'agentTasksEnabled'
      where id = ${world.scope.workspaceId}`;
  }
  await end(asking);
  await idle(lead);

  await end(await begin(worker), "completed", "The answer.");
  await heard();
  await end(await begin(worker), "failed");
  await heard();
  const waiting = await begin(worker);
  await waits(waiting);
  await end(waiting);
  await heard();
  await waitEnds(waiting);
  const over = (await claim(worker))!;
  seen.push(over.kinds);
  await end(over);
  await heard();

  await upsertSessionGoalWithEvent(client.db, {
    ...world.scope,
    sessionId: worker,
    text: "Ship it",
    createdBy: "api",
    actor: "api",
  });
  await end(await begin(worker));
  await heard();
  const { action, next: last } = await goOn();
  seen.push(action);
  await setSessionGoalStatusWithEvent(client.db, world.scope.workspaceId, worker, {
    status: "completed",
    evidence: "Shipped.",
    commandActor: actorOf(last!),
    event: { type: "goal.completed", evidence: "Shipped." },
  });
  await end(last!, "completed", "Shipped.");
  await heard();
  seen.push((await goOn()).action);
  // No search is started here.
  const due = await shared!.admin<{ workspace: string }[]>`select workspace_id as workspace
    from opengeni_private.list_agent_task_searches_v1(1000)`;
  expect(due.map((row) => row.workspace)).not.toContain(world.scope.workspaceId);

  const { admin } = shared!;
  const { workspaceId } = world.scope;
  const all = async (rows: Promise<Record<string, unknown>[]>) => [...(await rows)];
  const left = {
    seen,
    events: await all(admin`select session_id as chat, type from session_events
      where workspace_id = ${workspaceId} order by session_id = ${lead}, sequence`),
    messages: await all(admin`select session_id as chat, kind, state, summary
      from session_system_updates where workspace_id = ${workspaceId}
      order by session_id = ${lead}, created_at, id`),
    notices: await all(admin`select target_session_id as chat, kind, status, summary
      from session_system_update_outbox where workspace_id = ${workspaceId} order by created_at, id`),
    goals: await all(admin`select session_id as chat, status, text, metadata, auto_continuations
      from session_goals where workspace_id = ${workspaceId}`),
    turns: await all(admin`select session_id as chat, status, source from session_turns
      where workspace_id = ${workspaceId} order by session_id = ${lead}, created_at, id`),
    chats: await all(admin`select id as chat, status from sessions
      where id in (${lead}, ${worker}) order by id = ${lead}`),
  };
  // The two runs have other chats and turns, so their IDs are left out.
  return JSON.parse(
    JSON.stringify(left)
      .replaceAll(lead, "lead")
      .replaceAll(worker, "worker")
      .replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, "an ID"),
  ) as typeof left;
}

const tasks = () =>
  shared!
    .admin`select number, state, owner_session_id is not null as owned from agent_tasks where workspace_id = ${world.scope.workspaceId} order by number`;
const told = async () =>
  (
    await shared!.admin<{ told: number }[]>`select count(*)::int as told from agent_task_told
      where workspace_id = ${world.scope.workspaceId}`
  )[0]!.told;

let never: Awaited<ReturnType<typeof script>>;

test("a workspace that never had tasks writes nothing about them", async () => {
  never = await script(false);
  const child = [["child_terminal_result"], false];
  expect(never.seen).toEqual([
    child, // an answer
    child, // a failure
    child, // a wait
    ["session_wait_timeout"],
    child,
    null, // a goal goes on
    "continue",
    child,
    "none",
  ]);
  expect(await tasks()).toHaveLength(0);
  expect(await told()).toBe(0);
  expect(JSON.stringify(never)).not.toContain("agentTasks");
  expect(JSON.stringify(never)).not.toContain("taskNews");
});

test("a workspace that turned tasks off goes as one that never had them", async () => {
  expect(await script(true)).toEqual(never);
  expect(await tasks()).toMatchObject([{ state: "open" }, { state: "open" }, { state: "open" }]);
});
