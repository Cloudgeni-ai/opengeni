import { describe, expect, test } from "bun:test";
import { RunContext } from "@openai/agents";
import { testSettings } from "@opengeni/testing/settings";
import {
  type ConnectorActionPolicyHooks,
  buildOpenGeniAgent,
  prepareAgentTools,
} from "../src/index";

// A connector action that failed after it was sent may still have happened. The
// agent then reads that the outcome is uncertain, over the real MCP transport;
// only a call that is known not to have run asks it to try again.
type Call = { id: number; params: { name: string } };
type Server = { call: (call: Call, stop: () => void) => Response | Promise<Response> };

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
const result = (id: number, value: unknown) => json({ jsonrpc: "2.0", id, result: value });
const error = (id: number, code: number, data?: unknown) =>
  json({ jsonrpc: "2.0", id, error: { code, message: "refused by the test", data } });

function startServer(server: Server) {
  let calls = 0;
  const http = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (request.method !== "POST") return new Response(null, { status: 405 });
      const body = (await request.json()) as Call & { method: string };
      if (body.method === "initialize") {
        return result(body.id, {
          protocolVersion: "2025-11-25",
          capabilities: { tools: {} },
          serverInfo: { name: "mail", version: "1.0.0" },
        });
      }
      if (body.method === "tools/list") {
        const tool = {
          inputSchema: { type: "object", properties: {} },
          outputSchema: { type: "object", properties: { id: { type: "number" } } },
        };
        return result(body.id, {
          tools: [
            { ...tool, name: "send", description: "Sends a mail." },
            {
              ...tool,
              name: "find",
              description: "Finds a mail.",
              annotations: { readOnlyHint: true },
            },
          ],
        });
      }
      if (body.id === undefined) return new Response(null, { status: 202 });
      if (body.method !== "tools/call") return error(body.id, -32_601);
      calls++;
      return await server.call(body, () => void http.stop(true));
    },
  });
  return { url: `http://127.0.0.1:${http.port}/mcp`, calls: () => calls, http };
}

async function read(
  server: Server,
  options: { tool?: "send" | "find"; managed?: boolean; stopFirst?: boolean } = {},
) {
  const provider = startServer(server);
  const settled: string[] = [];
  const hooks: ConnectorActionPolicyHooks = {
    prepare: async () => ({ managed: true, decision: "allow" }),
    begin: async () =>
      options.managed === false
        ? { allowed: true, managed: false }
        : { allowed: true, managed: true, requestId: "request" },
    complete: async ({ outcome }) => void settled.push(outcome),
  };
  const settings = testSettings({
    integrationsAllowPrivateNetworkTargets: true,
    mcpServers: [{ id: "mail", name: "Mail", url: provider.url, timeoutMs: 1_000 }],
  });
  const prepared = await prepareAgentTools(settings, [{ kind: "mcp", id: "mail" }], {
    accountId: "11111111-1111-4111-8111-111111111111",
    workspaceId: "22222222-2222-4222-8222-222222222222",
    sessionId: "33333333-3333-4333-8333-333333333333",
    turnId: "44444444-4444-4444-8444-444444444444",
    attemptId: "55555555-5555-4555-8555-555555555555",
    executionGeneration: 1,
    connectorActionPolicy: hooks,
  });
  try {
    const agent = buildOpenGeniAgent(settings, [], {
      mcpServers: prepared.mcpServers,
      resolvedMcpConnectionIds: prepared.resolvedMcpConnectionIds,
      connectorActionPolicy: hooks,
    });
    const tool = (await agent.getMcpTools(new RunContext())).find(({ name }) =>
      name.endsWith(options.tool ?? "send"),
    );
    if (tool?.type !== "function") throw new Error("the tool is missing");
    if (options.stopFirst) await provider.http.stop(true);
    const call = { toolCall: { callId: "call" } } as never;
    await tool.needsApproval(new RunContext(), {}, "call");
    const text = JSON.stringify(await tool.invoke(new RunContext(), "{}", call));
    return { text, calls: provider.calls(), settled };
  } finally {
    await prepared.close();
    await provider.http.stop(true);
  }
}

const UNCERTAIN =
  "The tool outcome is uncertain. Do not retry automatically; check the provider before a new attempt.";
const TRY_AGAIN = "Please try again.";
const never = () => new Promise<Response>(() => {});

const mayHaveRun: Record<string, Server> = {
  "no answer in time": { call: never },
  "a lost connection": {
    call: (_call, stop) => {
      stop();
      return never();
    },
  },
  "a server error": { call: () => new Response("upstream failure", { status: 502 }) },
  "a request that took too long": { call: () => new Response("too long", { status: 408 }) },
  "an internal error, whatever its details say": {
    call: ({ id }) => error(id, -32_603, { status: 404, code: -32_602 }),
  },
  "an answer its schema refuses": {
    call: ({ id }) => result(id, { content: [], structuredContent: { id: "17" } }),
  },
};

const didNotRun: Record<string, Server> = {
  "arguments the server refuses": { call: ({ id }) => error(id, -32_602) },
  "a tool the server does not have": { call: ({ id }) => error(id, -32_601) },
  "a request the server refuses": { call: () => new Response("bad request", { status: 400 }) },
  "too many requests": { call: () => new Response("slow down", { status: 429 }) },
};

describe("a connector action that failed", () => {
  for (const [name, server] of Object.entries(mayHaveRun)) {
    for (const managed of [true, false]) {
      test(`${name} reads as uncertain, ${managed ? "with" : "without"} a record`, async () => {
        const { text, calls, settled } = await read(server, { managed });
        expect(text).toContain(UNCERTAIN);
        expect(text).not.toContain(TRY_AGAIN);
        expect(calls).toBe(1);
        expect(settled).toEqual(managed ? ["uncertain"] : []);
      });
    }
  }

  for (const [name, server] of Object.entries(didNotRun)) {
    test(`${name} may be corrected and sent again`, async () => {
      const { text, calls } = await read(server);
      expect(text).toContain(TRY_AGAIN);
      expect(text).not.toContain(UNCERTAIN);
      expect(calls).toBe(1);
    });
  }

  test("a server that could not be reached may be called again", async () => {
    const { text, calls } = await read({ call: never }, { stopFirst: true });
    expect(text).toContain(TRY_AGAIN);
    expect(text).not.toContain(UNCERTAIN);
    expect(calls).toBe(0);
  });

  test("a tool that only reads may be called again", async () => {
    const { text } = await read({ call: never }, { tool: "find" });
    expect(text).toContain(TRY_AGAIN);
    expect(text).not.toContain(UNCERTAIN);
  });
});
