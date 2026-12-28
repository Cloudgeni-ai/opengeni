import { expect, test } from "bun:test";
import { RunContext, type MCPServer } from "@openai/agents";
import { LOCAL_MCP_BRIDGE_CONTRACT_VERSION } from "@opengeni/capabilities";
import { testSettings } from "@opengeni/testing/settings";
import {
  buildOpenGeniAgent,
  prepareAgentTools,
  type ConnectorActionPolicyHooks,
  type ConnectorActionToolCall,
} from "../src/index";
import { mcpToolWireName } from "../src/mcp-model-tool-name";

// A connector call carries `onlyReads` only when Opengeni's own in-process
// bridge lists the tool as only reading, called directly or through the tool
// gateway (tool search, Codemode). A server's own hints never set it, nor do
// a remote server's tools a bridge passes through, so an agent setup's first
// look runs only reads Opengeni classified.
const serverId = "pages";
const schema = { type: "object", properties: { pageId: { type: "string" } } };

type Kind = "bridge" | "pass-through bridge" | "server";

function server(kind: Kind): MCPServer {
  return {
    ...(kind === "server"
      ? {}
      : {
          bridge: {
            contractVersion: LOCAL_MCP_BRIDGE_CONTRACT_VERSION,
            transport: "in_process",
            toolSurface: kind === "bridge" ? "static_reviewed" : "remote_with_reviewed_extensions",
          },
        }),
    // A pass-through bridge defines only its own extension.
    ...(kind === "pass-through bridge"
      ? { definesTool: (name: string) => name === "list_changes" }
      : {}),
    name: serverId,
    cacheToolsList: false,
    connect: async () => {},
    close: async () => {},
    listTools: async () => [
      {
        name: "get_page",
        description: "Reads a page.",
        inputSchema: schema,
        annotations: { readOnlyHint: true },
      },
      {
        name: "list_changes",
        description: "Reads changes.",
        inputSchema: schema,
        annotations: { readOnlyHint: true },
      },
      {
        name: "update_page",
        description: "Changes a page.",
        inputSchema: schema,
        annotations: { readOnlyHint: false },
      },
    ],
    callTool: async () => [{ type: "text", text: "{}" }],
  } as unknown as MCPServer;
}

const toolNames = ["get_page", "list_changes", "update_page"] as const;

/** The calls checked for each tool, directly and through the attempt's tool gateway. */
async function checkedCalls(kind: Kind): Promise<{
  direct: ConnectorActionToolCall[];
  gateway: ConnectorActionToolCall[];
}> {
  const settings = testSettings({
    sandboxBackend: "none",
    mcpServers: [{ id: serverId, name: "Pages", url: "https://pages-local.invalid/mcp" }],
  });
  let checked: ConnectorActionToolCall[] = [];
  const hooks: ConnectorActionPolicyHooks = {
    preview: async (call) => {
      checked.push(call);
      return { managed: true, decision: "ask" };
    },
    prepare: async (call) => {
      checked.push(call);
      return { managed: true, decision: "ask" };
    },
    begin: async () => ({ allowed: true, managed: true, requestId: "request-1" }),
    complete: async () => {},
  };
  const prepared = await prepareAgentTools(settings, [{ kind: "mcp", id: serverId }], {
    accountId: "11111111-1111-4111-8111-111111111111",
    workspaceId: "22222222-2222-4222-8222-222222222222",
    sessionId: "33333333-3333-4333-8333-333333333333",
    turnId: "44444444-4444-4444-8444-444444444444",
    attemptId: "55555555-5555-4555-8555-555555555555",
    executionGeneration: 1,
    connectorActionPolicy: hooks,
    localMcpServers: [{ id: serverId, server: server(kind) }],
  });
  try {
    const agent = buildOpenGeniAgent(settings, [], {
      mcpServers: prepared.mcpServers,
      resolvedMcpConnectionIds: prepared.resolvedMcpConnectionIds,
      connectorActionPolicy: hooks,
    });
    const tools = await agent.getMcpTools(new RunContext());
    for (const tool of toolNames) {
      const found = tools.find((candidate) => candidate.name === mcpToolWireName(serverId, tool));
      if (!found || found.type !== "function") throw new Error(`${tool} missing`);
      await found.needsApproval(new RunContext(), { pageId: "p1" }, `${tool}-call`);
    }
    const direct = checked;
    checked = [];
    const environment = prepared.attemptToolEnvironment;
    if (!environment) throw new Error("attempt tool environment missing");
    for (const tool of toolNames) {
      const entry = environment.catalog.entries.find(
        (candidate) =>
          candidate.identity.serverId === serverId && candidate.identity.toolName === tool,
      );
      if (!entry) throw new Error(`${tool} missing from the gateway`);
      await environment.gateway
        .call(
          {
            operationId: crypto.randomUUID(),
            catalogDigest: environment.catalog.digest,
            identity: entry.identity,
            arguments: { pageId: "p1" },
            caller: { kind: "codemode", subjectId: "worker:test" },
          },
          {},
        )
        .catch(() => undefined);
    }
    return { direct, gateway: checked };
  } finally {
    await prepared.close();
  }
}

/** Each tool's `onlyReads` per path; every tool must have been checked. */
function marks(calls: ConnectorActionToolCall[]): Record<string, boolean> {
  return Object.fromEntries(
    toolNames.map((tool) => {
      const call = calls.find((candidate) => candidate.toolName === tool);
      if (!call) throw new Error(`${tool} was not checked`);
      return [tool, call.onlyReads === true];
    }),
  );
}

test("Opengeni's own bridge marks its reads on every path; its writes stay unmarked", async () => {
  const { direct, gateway } = await checkedCalls("bridge");
  const expected = { get_page: true, list_changes: true, update_page: false };
  expect(marks(direct)).toEqual(expected);
  expect(marks(gateway)).toEqual(expected);
});

test("a bridge passing a remote server's tools through marks only its own reads", async () => {
  const { direct, gateway } = await checkedCalls("pass-through bridge");
  const expected = { get_page: false, list_changes: true, update_page: false };
  expect(marks(direct)).toEqual(expected);
  expect(marks(gateway)).toEqual(expected);
});

test("the server's address is saved with every call, directly and through the gateway", async () => {
  // A notification offers Approve by the server and the tool, never the name alone.
  const { direct, gateway } = await checkedCalls("server");
  for (const calls of [direct, gateway]) {
    const asked = calls.filter((call) => call.reviewContext);
    expect([...new Set(asked.map((call) => call.toolName))].sort()).toEqual([...toolNames].sort());
    expect(new Set(asked.map((call) => call.reviewContext?.server))).toEqual(
      new Set(["https://pages-local.invalid"]),
    );
  }
});

test("another server's own read-only hint never marks a call", async () => {
  const { direct, gateway } = await checkedCalls("server");
  const expected = { get_page: false, list_changes: false, update_page: false };
  expect(marks(direct)).toEqual(expected);
  expect(marks(gateway)).toEqual(expected);
});
