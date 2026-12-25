import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { MCPServer } from "@openai/agents";
import { FIRST_PARTY_TOOL_ARGUMENT_REJECTED_META_KEY } from "@opengeni/contracts";
import { IntegrationInvocationError } from "@opengeni/capabilities";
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
  type McpToolFailureCause,
} from "../src/index";
import { mcpThrownFailureCause, mcpToolResultFailureCause } from "../src/mcp/tool-outcomes";

afterEach(() => configureRuntimeMetricsHooks(null));

const EXPECTED = { server: "external-00", chat: "03" };
const input = (over: Partial<Parameters<typeof mcpToolCallGroups>[0]> = {}) => ({
  sessionId: "11111111-1111-4111-8111-111111111111",
  firstParty: false,
  serverId: "crm",
  url: "https://mcp.example.com/v1",
  ...over,
});

/** A small MCP server; `failCalls` makes tools/call answer with that HTTP status. */
async function echoServer(failCalls?: () => number) {
  const transports: WebStandardStreamableHTTPServerTransport[] = [];
  const host = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (failCalls && (await request.clone().text()).includes('"tools/call"'))
        return new Response("no", { status: failCalls() });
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
  return {
    url,
    callEcho: async (sessionId?: string) => {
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
    },
    stop: async () => {
      for (const transport of transports) await transport.close();
      host.stop(true);
    },
  };
}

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

  test("a result says whether the server is at fault, and nothing when the request was", () => {
    const results = (cause?: McpToolFailureCause) =>
      Object.fromEntries(
        MCP_TOOL_CALL_OUTCOMES.map((outcome) => [outcome, mcpToolCallGroupResult(outcome, cause)]),
      );
    const always = { success: "ok", rejected: null, cancelled: null, auth_needed: "auth_needed" };
    const unanswered = {
      outcome_uncertain: "server_fault",
      timeout: "server_fault",
      thrown_transport_error: "server_fault",
      thrown_protocol_error: "tool_error",
    };
    expect(results()).toEqual({ ...always, ...unanswered, provider_declared_error: "tool_error" });
    const every = (result: string) =>
      Object.fromEntries(Object.keys(unanswered).map((outcome) => [outcome, result]));
    for (const status of [400, 404, 410, 422])
      expect(results({ status, code: "x" })).toEqual({
        ...always,
        ...every("tool_error"),
        provider_declared_error: null,
      });
    for (const [status, result] of [
      [401, "auth_needed"],
      [403, "tool_error"],
      [429, "tool_error"],
      [500, "server_fault"],
      [503, "server_fault"],
    ] as const)
      expect(results({ status })).toEqual({
        ...always,
        ...every(result),
        provider_declared_error: result,
      });
    for (const [code, result] of [
      ["invalid_input", null],
      ["not_found", null],
      ["authentication_required", "auth_needed"],
      ["provider_unavailable", "server_fault"],
      ["tool_failed", "tool_error"],
    ] as const)
      expect(results({ code })).toEqual({
        ...always,
        ...unanswered,
        provider_declared_error: result,
      });
  });

  test("the cause is read from a result's or an error's typed fields only", () => {
    const cause = (error: unknown) =>
      mcpToolResultFailureCause({
        isError: true,
        content: [{ type: "text", text: "request failed (404)" }],
        ...(error === undefined ? {} : { structuredContent: { error } }),
      } as Parameters<typeof mcpToolResultFailureCause>[0]);
    expect(cause(undefined)).toEqual({});
    for (const error of [null, "not_found", { status: null }, { status: "404" }, { code: -32603 }])
      expect(cause(error)).toEqual({});
    expect(cause({ status: 404, code: "not_found" })).toEqual({ status: 404, code: "not_found" });
    // Google's own error body has the status as its code.
    expect(cause({ code: 503, status: "UNAVAILABLE" })).toEqual({ status: 503 });

    expect(mcpThrownFailureCause(new Error("status 503"))).toEqual({});
    expect(
      mcpThrownFailureCause(
        Object.assign(new Error("uncertain"), { data: { providerFailure: { status: 401 } } }),
      ),
    ).toEqual({ status: 401 });
    expect(
      mcpThrownFailureCause(
        new IntegrationInvocationError("path_parameter_missing", "No id", "not_started", false),
      ),
    ).toEqual({ code: "path_parameter_missing" });
  });

  // The real connector: Google's answer decides, whatever the agent reads.
  for (const [status, result] of [
    [404, undefined],
    [400, undefined],
    [503, "server_fault"],
  ] as const)
    test(`a calendar answering ${status} counts as ${result ?? "nothing"}`, async () => {
      const seen: unknown[] = [];
      configureRuntimeMetricsHooks({
        onMcpToolCall: ({ outcome, group }) => void seen.push([outcome, group?.result]),
      });
      const prepared = await prepareAgentTools(
        testSettings({
          mcpServers: [
            {
              id: "calendar",
              name: "calendar",
              url: "https://calendarmcp.googleapis.com/mcp/v1",
              connectionRef: {
                providerDomain: "calendarmcp.googleapis.com",
                kind: "oauth2",
                subjectScope: "subject",
              },
              cacheToolsList: false,
            },
          ],
        }),
        [{ kind: "mcp", id: "calendar", optional: true }],
        {
          workspaceId: "22222222-2222-4222-8222-222222222222",
          sessionId: input().sessionId,
          credentialSubjectId: "subject-a",
          resolveCredential: async () => ({
            status: "ok",
            headers: { authorization: "Bearer x" },
            connectionId: "33333333-3333-4333-8333-333333333333",
          }),
          mcpFetchImpl: async (request: unknown) => {
            const url = String((request as { url?: string })?.url ?? request);
            return url.endsWith("/primary")
              ? Response.json({ timeZone: "UTC" })
              : Response.json({ error: { code: status, message: "No" } }, { status });
          },
        } as unknown as Parameters<typeof prepareAgentTools>[2],
      );
      try {
        await prepared.mcpServers[0]!.callTool("calendar__get_event", { eventId: "x" }).catch(
          () => undefined,
        );
        expect(seen).toEqual([["provider_declared_error", result]]);
      } finally {
        await prepared.close();
      }
    });

  for (const [status, result] of [
    [503, "server_fault"],
    [404, "tool_error"],
  ] as const)
    test(`a server that answers calls with HTTP ${status} counts as ${result}`, async () => {
      const seen: unknown[] = [];
      configureRuntimeMetricsHooks({
        onMcpToolCall: ({ group }) => void seen.push(group?.result),
      });
      const host = await echoServer(() => status);
      try {
        await host.callEcho(input().sessionId).catch(() => undefined);
        expect(seen).toEqual([result]);
      } finally {
        await host.stop();
      }
    });

  test("a tool call in a chat's turn is counted under the chat's and server's groups", async () => {
    const seen: unknown[] = [];
    configureRuntimeMetricsHooks({ onMcpToolCall: ({ group }) => void seen.push(group) });
    const { url, callEcho, stop } = await echoServer();
    try {
      const { sessionId } = input();
      await callEcho(sessionId);
      await callEcho();
      const groups = mcpToolCallGroups(input({ url }));
      expect(groups.chat).toBe(EXPECTED.chat);
      expect(seen).toEqual([{ ...groups, result: "ok" }, undefined]);
    } finally {
      await stop();
    }
  });

  test("each call carries its groups, and a failing server is named in one log line", async () => {
    const seen: unknown[] = [];
    configureRuntimeMetricsHooks({ onMcpToolCall: ({ group }) => void seen.push(group) });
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
      // The refused call isn't counted, the five failures are.
      const group = { ...groups, result: "tool_error" };
      expect(seen.slice(1)).toEqual([undefined, group, group, group, group, group]);
      expect(failures().map(([, details]) => details)).toEqual([
        {
          serverId: "opengeni",
          serverGroup: "opengeni",
          serverOrigin: "platform",
          outcome: "provider_declared_error",
          result: "tool_error",
        },
      ]);
    } finally {
      warn.mockRestore();
    }
  });
});
