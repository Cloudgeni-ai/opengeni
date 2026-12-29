import { expect, test } from "bun:test";
import type { MCPServer, ModelRequest } from "@openai/agents";
import { ScriptedModel, functionCall } from "@opengeni/testing/scripted-model";
import { testSettings } from "@opengeni/testing/settings";
import {
  buildOpenGeniAgent,
  prefixedMcpToolName,
  prepareAgentTools,
  runAgentStream,
  type ConnectorActionPolicyHooks,
} from "../src/index";

// The MCP tools are kept from one model step to the next. Whatever is taken
// away between two steps of a turn must still be gone from the next step.

const scope = {
  accountId: "11111111-1111-4111-8111-111111111111",
  workspaceId: "22222222-2222-4222-8222-222222222222",
  sessionId: "33333333-3333-4333-8333-333333333333",
  turnId: "44444444-4444-4444-8444-444444444444",
  attemptId: "55555555-5555-4555-8555-555555555555",
  executionGeneration: 1,
};
const find = prefixedMcpToolName("calendar", "find");
const other = prefixedMcpToolName("files", "find");

/** Runs three calls of the calendar's tool; `between` runs before each request. */
async function turn(between: (step: number, now: Turn) => void) {
  const servers = ["calendar", "files"].map((id) => ({
    id,
    name: id,
    url: `https://${id}.invalid/mcp`,
    cacheToolsList: false,
  }));
  const settings = testSettings({ sandboxBackend: "none", mcpServers: servers });
  const now: Turn = { decision: "allow", admitted: true, mcpServers: [] };
  const asked: string[] = [];
  const executed: string[] = [];
  const hooks: ConnectorActionPolicyHooks = {
    prepare: async (call) => {
      asked.push(call.toolName);
      return { managed: true, decision: now.decision };
    },
    begin: async () =>
      now.admitted && now.decision === "allow"
        ? { allowed: true, managed: true, requestId: crypto.randomUUID() }
        : { allowed: false, managed: true, requestId: crypto.randomUUID(), reason: "not_executed" },
    complete: async () => {},
  };
  const prepared = await prepareAgentTools(
    settings,
    servers.map(({ id }) => ({ kind: "mcp" as const, id })),
    {
      ...scope,
      connectorActionPolicy: hooks,
      localMcpServers: servers.map(({ id }) => ({
        id,
        resolvedConnectionId: `connection-${id}`,
        server: {
          name: id,
          cacheToolsList: false,
          connect: async () => {},
          close: async () => {},
          listTools: async () => {
            return [
              {
                name: "find",
                description: `Find in ${id}`,
                inputSchema: { type: "object", properties: {} },
              },
            ];
          },
          callTool: async () => {
            executed.push(id);
            return [{ type: "text", text: "found" }];
          },
        } as unknown as MCPServer,
      })),
    },
  );
  now.mcpServers = prepared.mcpServers;
  const model = new ScriptedModel([
    ...[1, 2, 3].map((step) => ({ output: [functionCall(find, {}, `call-${step}`)] })),
    { outputText: "done" },
  ]);
  try {
    const agent = buildOpenGeniAgent(settings, [], {
      model,
      mcpServers: now.mcpServers,
      resolvedMcpConnectionIds: prepared.resolvedMcpConnectionIds,
      connectorActionPolicy: hooks,
    });
    now.mcpServers = agent.mcpServers;
    let step = 0;
    const stream = await runAgentStream(agent, "go", settings, {
      beforeModelRequest: async (point) => {
        if (point === "model_entry") between(++step, now);
      },
    });
    for await (const _event of stream) void _event;
    await stream.completed;
    return {
      executed,
      asked,
      interruptions: stream.interruptions,
      offered: model.requests.map((request: ModelRequest) =>
        request.tools.map((tool) => tool.name).filter((name) => name === find || name === other),
      ),
    };
  } finally {
    await prepared.close();
  }
}
type Turn = {
  decision: "allow" | "ask" | "block";
  admitted: boolean;
  mcpServers: MCPServer[];
};

test("nothing changes: every step offers both tools and every call runs", async () => {
  const { executed, offered } = await turn(() => {});
  expect(executed).toEqual(["calendar", "calendar", "calendar"]);
  expect(offered).toEqual(Array.from({ length: 4 }, () => [find, other]));
});

test("a policy that turns to block stops the next call", async () => {
  const { executed, asked } = await turn((step, now) => {
    if (step === 2) now.decision = "block";
  });
  expect(asked).toHaveLength(3);
  expect(executed).toEqual(["calendar"]);
});

test("a policy that turns to ask asks before the next call", async () => {
  const { executed, interruptions } = await turn((step, now) => {
    if (step === 2) now.decision = "ask";
  });
  expect(executed).toEqual(["calendar"]);
  expect(interruptions).toHaveLength(1);
});

test("access withdrawn between two steps stops the next call", async () => {
  const { executed } = await turn((step, now) => {
    if (step === 3) now.admitted = false;
  });
  expect(executed).toEqual(["calendar", "calendar"]);
});

test("a server that is taken away or withdraws its tools is gone from the next request", async () => {
  const taken = await turn((step, now) => {
    if (step === 1) now.mcpServers.splice(1, 1);
  });
  expect(taken.offered).toEqual([[find, other], [find], [find], [find]]);
  const withdrawn = await turn((step, now) => {
    if (step === 1) now.mcpServers[1]!.listTools = async () => [];
  });
  expect(withdrawn.offered).toEqual([[find, other], [find], [find], [find]]);
});
