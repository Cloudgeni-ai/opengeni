// A chat that an agent starts, in a workspace with tasks on: it gets a task, new or
// one that exists, in the transaction that queues its first turn.
import { expect, setDefaultTimeout, test } from "bun:test";
import { type AccessGrant, Permission } from "@opengeni/contracts";
import type { ApiRouteDeps } from "@opengeni/core";
import { agentTaskRoots, handBackAgentTasks } from "@opengeni/db";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import {
  actorOf,
  begin,
  claim,
  client,
  end,
  goOn,
  idle,
  lead,
  search,
  shared,
  type Turn,
  useAgentTaskChats,
  worker,
  world,
} from "../../../packages/db/test/fixtures/agent-task-chats";
import { chatsThatTakeTasks } from "../src/mcp/agent-task-tools";
import { buildOpenGeniMcpServer } from "../src/mcp/server";

setDefaultTimeout(120_000);
useAgentTaskChats("api-agent-task-start");

type Result = { isError?: boolean; content: { text: string }[] };
type Handler = (args: Record<string, unknown>, extra: object) => Promise<Result>;

function toolsOf(turn: Turn, agentTasks = true) {
  const noop = async () => undefined;
  const server = buildOpenGeniMcpServer(
    {
      settings: testSettings({ sandboxBackend: "none" }),
      db: client.db,
      bus: new MemoryEventBus(),
      workflowClient: { wakeSessionWorkflow: noop, requestSessionWorkflowWakeDispatch: noop },
      objectStorage: null,
      githubStateSecret: "test",
      documentIndexer: { indexDocument: noop },
      getDocumentServices: () => ({}),
    } as never as ApiRouteDeps,
    {
      ...world.scope,
      subjectId: "worker:first-party-mcp",
      permissions: [...Permission.options],
      principalKind: "agent_attempt",
      metadata: {
        ...actorOf(turn),
        firstPartyMcpTools: [
          "goal_set",
          "session_create",
          "session_queue_message",
          "task_set",
          "task_read",
        ],
      },
    } as unknown as AccessGrant,
    { agentTasks },
  );
  const { _registeredTools: tools } = server as unknown as {
    _registeredTools: Record<string, { handler: Handler }>;
  };
  const use = (name: string) => async (args: Record<string, unknown>) => {
    const result = await tools[name]!.handler(args, {});
    if (result.isError) throw new Error(result.content[0]!.text);
    return result.content[0]!.text;
  };
  const started = async (args: Record<string, unknown>) =>
    JSON.parse(await use("session_create")(args)) as { id: string; facts: { task?: string } };
  return { set: use("task_set"), read: use("task_read"), start: started };
}

/** The turn ends with this final answer, and the chat rests. */
async function answers(turn: Turn, output: string): Promise<void> {
  await end(turn, "completed", output);
  await goOn(0, turn.sessionId);
  await idle(turn.sessionId);
}

const tasks = () => shared!.admin`select number, title, body, state, owner_session_id as owner,
    settled_by_answer as answers from agent_tasks
  where workspace_id = ${world.scope.workspaceId} order by number`;
const children = () => shared!.admin`select id from sessions
  where workspace_id = ${world.scope.workspaceId} and parent_session_id = ${lead}`;

test("a started chat has a task with its first message, and its answer settles it", async () => {
  const turn = await begin(lead);
  const initialMessage = "Look up the port.\n\nName it in one line.";
  const { id, facts } = await toolsOf(turn).start({ initialMessage, idempotencyKey: "port" });
  expect(facts.task).toBe("#1");
  const its = { number: 1, title: "Look up the port.", body: initialMessage, owner: id };
  expect(await tasks()).toMatchObject([{ ...its, state: "open", answers: true }]);
  // A repeated call makes neither a second chat nor a second task.
  const again = await toolsOf(turn).start({ initialMessage, idempotencyKey: "port" });
  expect([again.id, again.facts.task]).toEqual([id, "#1"]);
  expect(await tasks()).toHaveLength(1);

  // It has heard of the task by its first message, so the task doesn't come as news too.
  await search();
  const working = (await claim(id))!;
  expect(working.news).toEqual([]);
  await expect(
    toolsOf(working).set({ tasks: [{ task: "1", state: "done", say: "443" }] }),
  ).rejects.toThrow("final answer");
  await answers(working, "It is 443.");
  expect(await tasks()).toMatchObject([{ state: "done" }]);
});

test("a chat started on a task that exists gets its text, and hands the result to the group", async () => {
  const turn = await begin(lead);
  const its = toolsOf(turn);
  await its.set({
    tasks: [
      { title: "Look it up", text: "Name the port.", key: "port" },
      { title: "Write it down", to: worker },
    ],
  });
  const { id, facts } = await its.start({ task: "port" });
  expect(facts.task).toBe("#1");
  expect(await tasks()).toMatchObject([{ owner: id, answers: true }, { owner: worker }]);
  await search();
  const working = (await claim(id))!;
  expect(working.news.join("\n")).toContain("Look it up\nName the port.");
  await answers(working, "It is 443.");
  expect(await tasks()).toMatchObject([{ state: "done" }, { state: "open" }]);
  expect(await children()).toHaveLength(1);
});

test("a chat that can't have the task isn't started", async () => {
  const turn = await begin(lead);
  const its = toolsOf(turn);
  await its.set({ tasks: [{ title: "Look it up", to: worker }] });
  await search();
  const other = (await claim(worker))!;
  await toolsOf(other).set({ tasks: [{ task: "1", state: "done", say: "443" }] });
  for (const [args, why] of [
    [{ task: "#7" }, "#7"],
    [{ task: "1" }, "#1"],
    [{ task: "1", initialMessage: "Look it up" }, "not both"],
    [{}, "not both"],
  ] as const) {
    await expect(its.start(args)).rejects.toThrow(why);
  }
  expect(await children()).toHaveLength(0);
});

test("a chat isn't started on a task of somebody else, and is told who to ask", async () => {
  const other = toolsOf(await begin(worker));
  await other.set({ tasks: [{ title: "Theirs" }] });
  // The same person asked for it, so the lead sees it, but it can't give it on.
  await expect(toolsOf(await begin(lead)).start({ task: "1" })).rejects.toThrow(
    `Only the owner of #1 or a chat that asked for it may give it on. If another chat should have it, tell chat ${worker} with session_queue_message.`,
  );
  expect(await children()).toHaveLength(0);
  expect(await tasks()).toMatchObject([{ number: 1, owner: worker }]);
});

test("the tasks of started chats are part of the one the lead owns", async () => {
  const turn = await begin(lead);
  const its = toolsOf(turn);
  await its.set({ tasks: [{ title: "All of it" }] });
  expect((await its.start({ initialMessage: "A part" })).facts.task).toBe("#2");
  expect(await its.read({ under: "1" })).toContain("A part");
});

test("without tasks a chat is started as before", async () => {
  const { facts } = await toolsOf(await begin(lead), false).start({ initialMessage: "Look" });
  expect(facts).not.toHaveProperty("task");
  expect(await tasks()).toHaveLength(0);
});

test("a chat without goals keeps the task it was started for, and its answer settles it", async () => {
  const agent = { capabilities: { from: "all", goals: false } };
  const { id, facts } = await toolsOf(await begin(lead)).start({ initialMessage: "Look", agent });
  expect(facts.task).toBe("#1");
  const takers = await chatsThatTakeTasks(client.db, testSettings(), world.scope.workspaceId, [id]);
  expect(takers.size).toBe(0);
  await handBackAgentTasks(client.db, world.scope, id);
  await answers((await claim(id))!, "It is 443.");
  expect(await tasks()).toMatchObject([{ number: 1, owner: id, state: "done" }]);
});

test("with a list of top-level chats, only they and the chats under them take tasks", async () => {
  const { workspaceId } = world.scope;
  const only = (agentTasksChats: string[] | null) => shared!.admin`update workspaces
    set settings = settings || ${shared!.admin.json({ agentTasksChats })} where id = ${workspaceId}`;
  const its = toolsOf(await begin(lead));
  await only([lead]);
  const { id, facts } = await its.start({ initialMessage: "Look it up" });
  expect(facts.task).toBe("#1");
  const give = (to: string) => its.set({ tasks: [{ title: "More", to }] });
  await give(id);
  await expect(give(worker)).rejects.toThrow(
    `Nothing was changed. Chat ${worker} can't take tasks. Send it a message with session_queue_message instead.`,
  );
  // A turn and the list of a chat's tools ask for its top-level chat, but only with a list.
  const chats = [
    { id, parentSessionId: lead },
    { id: worker, parentSessionId: null },
  ];
  const roots = async (agentTasksChats: string[] | null) => {
    const settings = { agentTasksEnabled: true, agentTasksChats };
    return [...(await agentTaskRoots(client.db, workspaceId, settings, chats)).values()];
  };
  expect(await roots([lead])).toEqual([lead, worker]);
  expect(await roots(null)).toEqual([id, worker]);
  await only(null);
  await give(worker);
});
