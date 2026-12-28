import { describe, expect, spyOn, test } from "bun:test";
import { McpServer, type RegisteredTool } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ListToolsRequestSchema, type ListToolsResult } from "@modelcontextprotocol/sdk/types.js";
import { type AccessGrant, FIRST_PARTY_MCP_TOOL_NAMES, Permission } from "@opengeni/contracts";
import { reachesOtherWorkspaces } from "@opengeni/contracts/app-action-workspace-access";
import { testSettings } from "@opengeni/testing/settings";
import * as z4 from "zod/v4";
import type { ApiRouteDeps } from "@opengeni/core";
import { FirstPartyMcpServer } from "../src/mcp/database-tool-failure";
import { PolicyMcpServer } from "../src/mcp/policy-server";
import type { SessionAdminAccessDispatch } from "../src/mcp/session-admin-access-tools";
import { buildOpenGeniMcpServer } from "../src/mcp/server";

type Tools = Record<string, RegisteredTool>;
type ListHandler = (request: unknown, extra: unknown) => Promise<ListToolsResult>;
type SdkInternals = {
  _registeredTools: Tools;
  setToolRequestHandlers(): void;
  server: { _requestHandlers: Map<string, ListHandler> };
};

// The tools of optional parts of a deployment are there too.
const settings = testSettings({
  sandboxSelfhostedEnabled: true,
  sitesGatewayInternalOrigin: "http://sites-gateway.internal",
  sitesGatewaySecret: "0123456789abcdef0123456789abcdef",
});
const internals = (server: McpServer) => server as unknown as SdkInternals;
const list = async (server: McpServer) =>
  await internals(server).server._requestHandlers.get("tools/list")!(
    ListToolsRequestSchema.parse({ method: "tools/list" }),
    {},
  );

/** What the SDK's own handler lists for the same registered tools. */
async function listedBySdk(tools: Tools): Promise<ListToolsResult> {
  const sdk = new McpServer({ name: "sdk", version: "1.0.0" });
  internals(sdk)._registeredTools = tools;
  internals(sdk).setToolRequestHandlers();
  return await list(sdk);
}

/** A server as one request builds it: its own grant and, unless told otherwise, its own chat. */
function serverForRequest(session: boolean) {
  const grant = {
    accountId: crypto.randomUUID(),
    workspaceId: crypto.randomUUID(),
    subjectId: `user:${crypto.randomUUID()}`,
    principalKind: session ? "agent_attempt" : "user",
    permissions: Permission.options,
    metadata: session
      ? {
          sessionId: crypto.randomUUID(),
          turnId: crypto.randomUUID(),
          attemptId: crypto.randomUUID(),
          executionGeneration: 1,
          firstPartyMcpTools: [...FIRST_PARTY_MCP_TOOL_NAMES],
        }
      : {},
  } as unknown as AccessGrant;
  return buildOpenGeniMcpServer({ settings, db: {} } as unknown as ApiRouteDeps, grant, {
    requestOrigin: "https://api.example.com",
    slackBotAvailable: true,
    decisionCards: true,
    agentTasks: true,
    appActions: session
      ? { access: {} as SessionAdminAccessDispatch, startedByPerson: true, fullAccess: true }
      : null,
  });
}

describe("first-party tool schemas", () => {
  for (const session of [true, false]) {
    test(`tools are listed exactly as the SDK lists them (${session ? "from a chat" : "without a chat"})`, async () => {
      const server = serverForRequest(session);
      const listed = await list(server);
      expect(listed.tools.length).toBeGreaterThan(50);
      // As text, so that the order of the fields counts too.
      const expected = await listedBySdk(internals(server)._registeredTools);
      expect(listed.tools.map((tool) => JSON.stringify(tool))).toEqual(
        expected.tools.map((tool) => JSON.stringify(tool)),
      );
    });
  }

  // With full access in its own workspace a chat asks before such a call. A tool
  // that takes a workspace and isn't known to reach one would be refused unasked.
  test("every tool that takes another workspace is one that asks first", async () => {
    const { tools } = await list(serverForRequest(true));
    const takesWorkspace = tools.filter((tool) => tool.inputSchema.properties?.workspaceId);
    expect(takesWorkspace.map((tool) => tool.name).sort()).toEqual([
      "decision_card",
      "session_events",
      "session_get",
      "session_pause",
      "session_queue_message",
      "session_resume",
      "session_steer",
      "session_wait",
      "sessions_list",
    ]);
    expect(takesWorkspace.filter((tool) => !reachesOtherWorkspaces(tool.name))).toEqual([]);
  });

  // Building the schemas of every tool and converting them took about nine
  // tenths of the CPU of a request. A schema written inside registerTool() is
  // built and converted again on every request: make it a module constant.
  test("no request builds a schema of its own", async () => {
    // Every tool this process can register, also those this grant can't use.
    const requests: Map<string, unknown>[] = [];
    const registerTool = PolicyMcpServer.prototype.registerTool;
    const spy = spyOn(PolicyMcpServer.prototype, "registerTool").mockImplementation(function (
      this: PolicyMcpServer,
      ...args: Parameters<typeof registerTool>
    ) {
      const [name, { inputSchema, outputSchema }] = args;
      // The SDK's shorthand for a tool without fields; there is nothing to convert.
      const input = inputSchema && Object.keys(inputSchema).length > 0 ? inputSchema : undefined;
      requests.at(-1)!.set(`${name} input`, input).set(`${name} output`, outputSchema);
      return registerTool.apply(this, args);
    } as typeof registerTool);
    try {
      for (const session of [true, true, false, false]) {
        requests.push(new Map());
        serverForRequest(session);
      }
    } finally {
      spy.mockRestore();
    }
    expect(requests[0]!.size).toBeGreaterThan(400);
    for (const [first, second] of [requests.slice(0, 2), requests.slice(2)] as [
      Map<string, unknown>,
      Map<string, unknown>,
    ][]) {
      expect([...second.keys()]).toEqual([...first.keys()]);
      const builtPerRequest = [...first].filter(([key, schema]) => second.get(key) !== schema);
      expect(builtPerRequest.map(([key]) => key)).toEqual([]);
    }
  });

  test("two requests list the same converted schema", async () => {
    const [first, second] = [
      await list(serverForRequest(true)),
      await list(serverForRequest(true)),
    ];
    expect(second.tools.length).toBe(first.tools.length);
    for (const [index, tool] of first.tools.entries())
      expect(second.tools[index]!.inputSchema).toBe(tool.inputSchema);
  });

  test("a listed schema can't be changed for the next caller", async () => {
    const { tools } = await list(serverForRequest(true));
    const schema = tools.find((tool) => tool.name === "command_wait")!.inputSchema;
    expect(() => delete (schema.properties as Record<string, unknown>).commandId).toThrow();
    expect(() => Object.assign(schema, { type: "array" })).toThrow();
  });

  test("tools without fields, with output and switched off are listed as the SDK lists them", async () => {
    const server = new FirstPartyMcpServer({ name: "test", version: "1.0.0" }, undefined);
    const done = async () => ({ content: [], structuredContent: { done: true } });
    server.registerTool("no_input", { description: "No input" }, done);
    server.registerTool("no_fields", { inputSchema: {} }, done);
    server.registerTool(
      "with_output",
      {
        title: "With output",
        inputSchema: z4.object({ id: z4.string().default("x") }),
        outputSchema: { done: z4.boolean(), at: z4.string().default("now") },
        annotations: { readOnlyHint: true },
        _meta: { mark: 1 },
      },
      done,
    );
    server.registerTool("switched_off", { inputSchema: {} }, done).disable();
    const listed = await list(server);
    expect(listed.tools.map((tool) => tool.name)).toEqual(["no_input", "no_fields", "with_output"]);
    expect(JSON.stringify(listed)).toBe(
      JSON.stringify(await listedBySdk(internals(server)._registeredTools)),
    );
  });
});
