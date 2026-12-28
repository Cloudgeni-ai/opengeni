// `task_set` and `task_read` as an agent calls them, between real chats on
// PostgreSQL (docs/design/agent-tasks.md).
import { expect, setDefaultTimeout, test } from "bun:test";
import type { RegisteredTool } from "@modelcontextprotocol/sdk/server/mcp.js";
import { type AccessGrant, Permission, type SessionAuthorizationPort } from "@opengeni/contracts";
import { type ApiRouteDeps, SessionAuthorizationUnavailableError } from "@opengeni/core";
import { testSettings } from "@opengeni/testing/settings";
import {
  actorOf,
  begin,
  chat,
  claim,
  client,
  end,
  lead,
  search,
  shared,
  type Turn,
  useAgentTaskChats,
  worker,
  world,
} from "../../../packages/db/test/fixtures/agent-task-chats";
import { buildOpenGeniMcpServer } from "../src/mcp/server";
import { ToolRefusal } from "../src/mcp/tool-refusal";

setDefaultTimeout(120_000);
useAgentTaskChats("api-agent-task-tools");

/** The two tools as the turn's agent has them; `host` is an embedding product that decides. */
function toolsOf(turn: Turn, host: SessionAuthorizationPort | null = null, messages = true) {
  const actor = actorOf(turn);
  const server = buildOpenGeniMcpServer(
    {
      settings: testSettings(),
      db: client.db,
      sessionAuthorization: host,
    } as never as ApiRouteDeps,
    {
      ...world.scope,
      subjectId: "worker:first-party-mcp",
      permissions: [...Permission.options],
      principalKind: "agent_attempt",
      metadata: {
        ...actor,
        firstPartyMcpTools: [
          "goal_set",
          "task_set",
          "task_read",
          ...(messages ? ["session_queue_message"] : []),
        ],
      },
    } as unknown as AccessGrant,
    { agentTasks: true },
  );
  const { _registeredTools: tools } = server as unknown as {
    _registeredTools: Record<string, RegisteredTool>;
  };
  const use = (name: string) => async (args: Record<string, unknown>, operationId?: string) => {
    const run = tools[name]!.handler as unknown as (
      args: Record<string, unknown>,
      extra: object,
    ) => Promise<{ content: { text: string }[] }>;
    const extra = operationId ? { _meta: { opengeniOperationId: operationId } } : {};
    return (await run(args, extra)).content[0]!.text;
  };
  return { set: use("task_set"), read: use("task_read") };
}

const refusal = async (call: Promise<string>) => {
  const error = await call.then(
    (text) => text,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(ToolRefusal);
  return (error as ToolRefusal).message;
};

test("a chat gives a task, its owner finishes it, and the chat that asked hears", async () => {
  const asking = await begin(lead);
  await toolsOf(asking).set({
    tasks: [{ title: "Look it up", text: "Name the port.", to: worker }],
  });
  await end(asking);
  await search();
  const working = (await claim(worker))!;
  expect(working.news.join("\n")).toContain("#1");
  const its = toolsOf(working);
  // The news writes #1; both ways of writing it work.
  for (const task of ["1", "#1"]) expect(await its.read({ task })).toContain("Name the port.");
  await its.set({ tasks: [{ task: "#1", state: "done", say: "It is 443." }] });
  await end(working);
  await search();
  expect((await claim(lead))!.news.join("\n")).toContain("It is 443.");
});

test("a refusal and a turn that has ended change nothing", async () => {
  const turn = await begin(lead);
  const { set, read } = toolsOf(turn);
  expect(
    await refusal(set({ tasks: [{ title: "Fine" }, { task: "#7", say: "Which?" }] })),
  ).toStartWith("Nothing was changed.");
  expect(await read({})).not.toContain("Fine");
  await refusal(read({ task: "7" }));
  await end(turn);
  // A turn that has ended is refused before the tool, like in every other tool.
  await expect(set({ tasks: [{ title: "Too late" }] })).rejects.toThrow("access denied");
  expect(await toolsOf(await begin(lead)).read({})).not.toContain("Too late");
});

test("an embedding product decides which chats a task may reach and be read from", async () => {
  const other = await chat();
  await toolsOf(await begin(other, world.bea)).set({ tasks: [{ title: "Theirs" }] });
  const asked: string[] = [];
  const host: SessionAuthorizationPort = {
    authorizeSession: async ({ operation, target }) => {
      asked.push(operation);
      return target.sessionId === lead
        ? { allowed: true }
        : { allowed: false, reason: "forbidden" };
    },
    resolveListScope: async () => ({ kind: "all" }),
  };
  const turn = await begin(lead);
  const its = toolsOf(turn, host);
  await refusal(its.set({ tasks: [{ title: "For them", to: worker }] }));
  await refusal(its.read({ task: "1" }));
  expect(asked).toEqual(expect.arrayContaining(["session.append", "session.read"]));
  expect(await toolsOf(turn).read({ task: "1" })).toContain("Theirs");
});

test("an embedding product that can't answer now is no refusal, and the call can be sent again", async () => {
  let down = true;
  const host: SessionAuthorizationPort = {
    authorizeSession: async ({ target }) => {
      if (down && target.sessionId !== lead) throw new Error("The host is down");
      return { allowed: true };
    },
    resolveListScope: async () => ({ kind: "all" }),
  };
  await toolsOf(await begin(await chat(), world.bea)).set({ tasks: [{ title: "Theirs" }] });
  const { set, read } = toolsOf(await begin(lead), host);
  const give = () => set({ tasks: [{ title: "For them", to: worker }] }, "the-same-call");
  await expect(give()).rejects.toBeInstanceOf(SessionAuthorizationUnavailableError);
  await expect(read({ task: "1" })).rejects.toBeInstanceOf(SessionAuthorizationUnavailableError);
  down = false;
  expect(await give()).toBe("Created #2.");
  expect(await read({ task: "1" })).toContain("Theirs");
});

test("a chat without goals can't take a task", async () => {
  await shared!.admin`update sessions set first_party_mcp_tools = '["session_get"]',
    tool_policy = '{"mode": "explicit", "inheritedFromSessionId": null}' where id = ${worker}`;
  const { set } = toolsOf(await begin(lead));
  expect(await refusal(set({ tasks: [{ title: "Look it up", to: worker }] }))).toContain(
    "can't take tasks",
  );
});

test("a chat that may not message others keeps its tasks, or gives them back", async () => {
  await toolsOf(await begin(lead)).set({ tasks: [{ title: "Look it up", to: worker }] });
  await search();
  const its = toolsOf((await claim(worker))!, null, false);
  const other = await chat();
  expect(await refusal(its.set({ tasks: [{ title: "More", to: other }] }))).toBe(
    "Nothing was changed. This chat can't give work to other chats. Leave out to, and it is your own.",
  );
  expect(await refusal(its.set({ tasks: [{ task: "1", to: other }] }))).toBe(
    'Nothing was changed. This chat can\'t give work to other chats. Keep #1, or give it "back" to whoever asked.',
  );
  await its.set({ tasks: [{ title: "My own" }] });
  await its.set({ tasks: [{ task: "1", to: "back" }] });
  expect(await its.read({ task: "1" })).toContain(lead);
});
