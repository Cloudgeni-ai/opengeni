import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { MCPServer } from "@openai/agents";
import { FIRST_PARTY_TOOL_ARGUMENT_REJECTED_META_KEY } from "@opengeni/contracts";
import { testSettings } from "@opengeni/testing/settings";
import {
  MCP_TOOL_CALL_OUTCOMES,
  MCP_TOOL_CHAT_GROUPS,
  MCP_TOOL_SERVER_GROUPS,
  PrefixedMcpServer,
  configureRuntimeMetricsHooks,
  mcpToolCallGroupResult,
  mcpToolCallGroups,
  prepareAgentTools,
  type McpToolCallGroups,
} from "../src/index";

afterEach(() => configureRuntimeMetricsHooks(null));

const EXPECTED = { server: "external-00", chat: "03" };
const input = (over: Partial<Parameters<typeof mcpToolCallGroups>[0]> = {}) => ({
  sessionId: "11111111-1111-4111-8111-111111111111",
  firstParty: false,
  serverId: "crm",
  url: "https://mcp.example.com/v1",
  ...over,
});

describe("MCP tool-call groups", () => {
  test("a chat and a server always have the same group", () => {
    // Fixed values: a worker of another release must agree during a rollout.
    expect(mcpToolCallGroups(input())).toEqual(EXPECTED);
    // The server is its host, whatever the connection, path or query.
    expect(
      mcpToolCallGroups(input({ serverId: "crm-2", url: "https://mcp.example.com/v2?a=1" })),
    ).toEqual(EXPECTED);
    // Without a URL it is its registry id.
    for (const url of [undefined, "", "not a url"])
      expect(mcpToolCallGroups(input({ url }))).toEqual(mcpToolCallGroups(input({ url: "x" })));
    expect(mcpToolCallGroups(input({ firstParty: true })).server).toBe("opengeni");
  });

  test("groups are a small closed set that chats and servers spread over", () => {
    expect(MCP_TOOL_CHAT_GROUPS).toHaveLength(16);
    expect(MCP_TOOL_SERVER_GROUPS).toHaveLength(17);
    const chats = new Map<string, number>();
    const servers = new Map<string, number>();
    for (let index = 0; index < 1_600; index += 1) {
      const groups = mcpToolCallGroups(
        input({ sessionId: crypto.randomUUID(), url: `https://tools-${index}.example.com/mcp` }),
      );
      chats.set(groups.chat, (chats.get(groups.chat) ?? 0) + 1);
      servers.set(groups.server, (servers.get(groups.server) ?? 0) + 1);
    }
    expect([...chats.keys()].toSorted()).toEqual([...MCP_TOOL_CHAT_GROUPS]);
    expect(["opengeni", ...servers.keys()].toSorted()).toEqual(
      [...MCP_TOOL_SERVER_GROUPS].toSorted(),
    );
    // 100 each on average; no group takes a large part.
    expect(Math.max(...chats.values(), ...servers.values())).toBeLessThan(200);
  });

  test("a refusal and a cancellation say nothing about the server", () => {
    expect(
      Object.fromEntries(
        MCP_TOOL_CALL_OUTCOMES.map((outcome) => [outcome, mcpToolCallGroupResult(outcome)]),
      ),
    ).toEqual({
      success: "ok",
      rejected: null,
      cancelled: null,
      provider_declared_error: "failed",
      auth_needed: "failed",
      outcome_uncertain: "failed",
      timeout: "failed",
      thrown_transport_error: "failed",
      thrown_protocol_error: "failed",
    });
  });

  test("a tool call in a chat's turn is counted under the chat's and server's groups", async () => {
    const seen: (McpToolCallGroups | undefined)[] = [];
    configureRuntimeMetricsHooks({ onMcpToolCall: ({ groups }) => void seen.push(groups) });
    const transports: WebStandardStreamableHTTPServerTransport[] = [];
    const host = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const server = new McpServer({ name: "crm", version: "1.0.0" });
        server.registerTool("echo", { inputSchema: {} }, async () => ({
          content: [{ type: "text" as const, text: "ok" }],
        }));
        const transport = new WebStandardStreamableHTTPServerTransport({
          enableJsonResponse: true,
        });
        transports.push(transport);
        await server.connect(transport);
        return transport.handleRequest(request);
      },
    });
    const url = `http://127.0.0.1:${host.port}/mcp`;
    const callEcho = async (sessionId?: string) => {
      const prepared = await prepareAgentTools(
        testSettings({ mcpServers: [{ id: "crm", url, cacheToolsList: false }] }),
        [{ kind: "mcp", id: "crm" }],
        {
          workspaceId: "22222222-2222-4222-8222-222222222222",
          ...(sessionId ? { sessionId } : {}),
        },
      );
      try {
        await prepared.mcpServers[0]!.callTool("crm__echo", {});
      } finally {
        await prepared.close();
      }
    };
    try {
      const { sessionId } = input();
      await callEcho(sessionId);
      await callEcho();
      expect(seen).toEqual([mcpToolCallGroups(input({ url })), undefined]);
      expect(seen[0]!.chat).toBe(EXPECTED.chat);
    } finally {
      for (const transport of transports) await transport.close();
      host.stop(true);
    }
  });

  test("each call carries its groups, and a failing server is named in one log line", async () => {
    const seen: (McpToolCallGroups | undefined)[] = [];
    configureRuntimeMetricsHooks({ onMcpToolCall: ({ groups }) => void seen.push(groups) });
    const error = { content: [{ type: "text" as const, text: "no" }], isError: true };
    let result: Record<string, unknown> = {
      ...error,
      _meta: { [FIRST_PARTY_TOOL_ARGUMENT_REJECTED_META_KEY]: true },
    };
    const inner = {
      name: "opengeni",
      cacheToolsList: false,
      async connect() {},
      async close() {},
      async listTools() {
        return [];
      },
      async callTool() {
        return result["content"];
      },
      async callToolResult() {
        return result;
      },
      async invalidateToolsCache() {},
    } as unknown as MCPServer;
    const server = new PrefixedMcpServer(
      inner,
      "opengeni",
      undefined,
      false,
      undefined,
      "opengeni",
      false,
      undefined,
      false,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      true,
    );
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const failures = () =>
        warn.mock.calls.filter(([message]) => String(message).includes("first failed tool call"));
      const call = () => server.executeCatalogTool("session_get", {}).catch(() => undefined);
      const groups = mcpToolCallGroups(input({ firstParty: true }));
      result = { ...error };
      await call();
      // Outside a chat's turn there is no group, and nothing to look up.
      expect(seen).toEqual([undefined]);
      expect(failures()).toEqual([]);

      server.toolCallGroups = groups;
      result = { ...error, _meta: { [FIRST_PARTY_TOOL_ARGUMENT_REJECTED_META_KEY]: true } };
      await call();
      expect(failures()).toEqual([]);
      result = { ...error };
      for (let index = 0; index < 5; index += 1) await call();
      expect(seen.slice(1)).toEqual(Array.from({ length: 6 }, () => groups));
      expect(failures().map(([, details]) => details)).toEqual([
        {
          serverId: "opengeni",
          serverGroup: "opengeni",
          serverOrigin: "platform",
          outcome: "provider_declared_error",
        },
      ]);
    } finally {
      warn.mockRestore();
    }
  });
});
