import { expect, spyOn, test } from "bun:test";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { McpServer as ModernMcpServer, createMcpHandler } from "@modelcontextprotocol/server";
import { testSettings } from "@opengeni/testing/settings";
import { prepareAgentTools } from "../src/index";
import { McpToolListCache } from "../src/mcp-tool-list-cache";

function listed(name: string) {
  return {
    name,
    description: `${name} tool`,
    inputSchema: { type: "object" as const, properties: {} },
  };
}

/** A real streamable-HTTP MCP server whose tools can change, counting each request. */
function serveMcp(initial: string[], options: { removedAs?: "throw" | "error-result" } = {}) {
  const state = { tools: initial, initialize: 0, toolsList: 0, authorizations: [] as string[] };
  const transports: WebStandardStreamableHTTPServerTransport[] = [];
  const provider = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const body = (await request
        .clone()
        .json()
        .catch(() => null)) as { method?: string } | null;
      if (body?.method === "initialize") state.initialize += 1;
      if (body?.method === "tools/list") {
        state.toolsList += 1;
        state.authorizations.push(request.headers.get("authorization") ?? "");
      }
      const server = new Server(
        { name: "cached", version: "1.0.0" },
        { capabilities: { tools: {} } },
      );
      server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: state.tools.map(listed) }));
      server.setRequestHandler(CallToolRequestSchema, (call) => {
        if (!state.tools.includes(call.params.name)) {
          if (options.removedAs === "error-result") {
            // How the SDK's McpServer answers a tool it no longer has.
            return {
              isError: true,
              content: [{ type: "text", text: `Tool ${call.params.name} not found` }],
            };
          }
          throw new Error(`Unknown tool: ${call.params.name}`);
        }
        return { content: [{ type: "text", text: `ran ${call.params.name}` }] };
      });
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      transports.push(transport);
      await server.connect(transport);
      return transport.handleRequest(request);
    },
  });
  return {
    state,
    url: `http://127.0.0.1:${provider.port}/mcp`,
    async stop() {
      for (const transport of transports) await transport.close();
      provider.stop(true);
    },
  };
}

/** A server on protocol 2026-07-28, whose client adds per-request Mcp-Method/Mcp-Name headers. */
function serveModernMcp(tools: string[]) {
  const state = { toolsList: 0 };
  const handler = createMcpHandler(() => {
    const mcp = new ModernMcpServer({ name: "modern-cached", version: "1.0.0" });
    for (const name of tools) {
      mcp.registerTool(name, { description: `${name} tool` }, async () => ({
        content: [{ type: "text", text: `ran ${name}` }],
      }));
    }
    return mcp;
  });
  const provider = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (request.method === "POST") {
        const body = (await request
          .clone()
          .json()
          .catch(() => null)) as { method?: string } | null;
        if (body?.method === "tools/list") state.toolsList += 1;
      }
      return await handler.fetch(request);
    },
  });
  return {
    state,
    url: `http://127.0.0.1:${provider.port}/mcp`,
    async stop() {
      provider.stop(true);
    },
  };
}

async function until(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("condition not met");
    await Bun.sleep(10);
  }
}

type Scope = { accountId: string; workspaceId: string; credentialSubjectId?: string };

function scope(overrides: Partial<Scope> = {}): Scope {
  return {
    accountId: "11111111-1111-4111-8111-111111111111",
    workspaceId: "22222222-2222-4222-8222-222222222222",
    credentialSubjectId: "user:a",
    ...overrides,
  };
}

async function turn(
  mcp: { url: string },
  cache: McpToolListCache | null,
  options: {
    scope?: Scope;
    headers?: Record<string, string>;
    enabled?: boolean;
    call?: string;
  } = {},
) {
  const remote = {
    id: "remote",
    url: mcp.url,
    ...(options.headers ? { headers: options.headers } : {}),
  };
  const lookups: string[] = [];
  const prepared = await prepareAgentTools(
    testSettings({
      sandboxBackend: "none",
      mcpServers: [remote],
      ...(options.enabled === false ? { mcpToolListCacheEnabled: false } : {}),
    }),
    [{ kind: "mcp", id: remote.id }],
    {
      ...(options.scope ?? scope()),
      sessionId: crypto.randomUUID(),
      turnId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      executionGeneration: 1,
      ...(cache ? { mcpToolListCache: cache } : {}),
      onMcpToolListCacheLookup: (outcome) => lookups.push(outcome),
    },
  );
  const entries = prepared.attemptToolCatalog?.entries ?? [];
  const names = entries.map((entry) => entry.identity.toolName);
  let called: { ok: true; text: unknown } | { ok: false; error: string } | null = null;
  if (options.call) {
    const entry = entries.find((candidate) => candidate.identity.toolName === options.call)!;
    try {
      const result = await prepared.attemptToolEnvironment!.callModel({
        modelName: entry.modelName,
        arguments: {},
        subjectId: "agent:test",
      });
      called = result.isError
        ? { ok: false, error: JSON.stringify(result.content) }
        : { ok: true, text: result.content };
    } catch (error) {
      called = { ok: false, error: String(error) };
    }
  }
  return { prepared, names, lookups, called };
}

test("a second turn reuses the tool list without listing again, and still connects live", async () => {
  const mcp = serveMcp(["a", "b"]);
  const cache = new McpToolListCache();
  try {
    const first = await turn(mcp, cache);
    await first.prepared.close();
    expect(first.names).toEqual(["a", "b"]);
    expect(first.lookups).toEqual(["miss"]);
    expect(mcp.state.toolsList).toBe(1);

    const second = await turn(mcp, cache, { call: "b" });
    try {
      expect(second.names).toEqual(["a", "b"]);
      expect(second.lookups).toEqual(["hit"]);
      expect(second.called).toEqual({ ok: true, text: [{ type: "text", text: "ran b" }] });
      // No tools/list on the network; the setup handshake still ran this turn.
      expect(mcp.state.toolsList).toBe(1);
      expect(mcp.state.initialize).toBe(2);
    } finally {
      await second.prepared.close();
    }
  } finally {
    await mcp.stop();
  }
});

test("a list is never served to another workspace, person or credential", async () => {
  const mcp = serveMcp(["a"]);
  const cache = new McpToolListCache();
  try {
    await (await turn(mcp, cache, { headers: { authorization: "Bearer one" } })).prepared.close();
    expect(mcp.state.toolsList).toBe(1);
    const others = [
      {
        scope: scope({ workspaceId: "33333333-3333-4333-8333-333333333333" }),
        headers: { authorization: "Bearer one" },
      },
      { scope: scope({ credentialSubjectId: "user:b" }), headers: { authorization: "Bearer one" } },
      { headers: { authorization: "Bearer two" } },
    ];
    for (const [index, other] of others.entries()) {
      const result = await turn(mcp, cache, other);
      await result.prepared.close();
      expect(result.lookups).toEqual(["miss"]);
      expect(mcp.state.toolsList).toBe(index + 2);
    }
    expect(mcp.state.authorizations).toEqual([
      "Bearer one",
      "Bearer one",
      "Bearer one",
      "Bearer two",
    ]);
    // The original key still hits.
    const again = await turn(mcp, cache, { headers: { authorization: "Bearer one" } });
    await again.prepared.close();
    expect(again.lookups).toEqual(["hit"]);
    expect(mcp.state.toolsList).toBe(4);
  } finally {
    await mcp.stop();
  }
});

test("with the flag off every turn lists live and nothing is cached", async () => {
  const mcp = serveMcp(["a"]);
  const cache = new McpToolListCache();
  try {
    for (let index = 0; index < 2; index += 1) {
      const result = await turn(mcp, cache, { enabled: false });
      await result.prepared.close();
      expect(result.lookups).toEqual([]);
    }
    expect(mcp.state.toolsList).toBe(2);
    expect(cache.size).toBe(0);
  } finally {
    await mcp.stop();
  }
});

test("a preparation given no cache (the API's tool gateway) lists live every time", async () => {
  const mcp = serveMcp(["a"]);
  try {
    for (let index = 0; index < 2; index += 1) {
      const result = await turn(mcp, null);
      await result.prepared.close();
      expect(result.lookups).toEqual([]);
    }
    expect(mcp.state.toolsList).toBe(2);
  } finally {
    await mcp.stop();
  }
});

test("a call to a tool the server removed fails clearly, and the next turn lists live", async () => {
  const mcp = serveMcp(["a", "b"]);
  const cache = new McpToolListCache();
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    await (await turn(mcp, cache)).prepared.close();
    mcp.state.tools = ["a"];
    const stale = await turn(mcp, cache, { call: "b" });
    await stale.prepared.close();
    expect(stale.lookups).toEqual(["hit"]);
    expect(stale.called?.ok).toBe(false);
    expect(JSON.stringify(stale.called)).toContain("Unknown tool: b");
    expect(cache.size).toBe(0);
    const next = await turn(mcp, cache);
    await next.prepared.close();
    expect(next.lookups).toEqual(["miss"]);
    expect(next.names).toEqual(["a"]);
  } finally {
    warn.mockRestore();
    await mcp.stop();
  }
});

test("a removed tool answered with an error result (standard SDK servers) also clears the list", async () => {
  const mcp = serveMcp(["a", "b"], { removedAs: "error-result" });
  const cache = new McpToolListCache();
  try {
    await (await turn(mcp, cache)).prepared.close();
    mcp.state.tools = ["a"];
    const stale = await turn(mcp, cache, { call: "b" });
    await stale.prepared.close();
    expect(stale.lookups).toEqual(["hit"]);
    expect(stale.called?.ok).toBe(false);
    expect(JSON.stringify(stale.called)).toContain("Tool b not found");
    expect(cache.size).toBe(0);
    const next = await turn(mcp, cache);
    await next.prepared.close();
    expect(next.lookups).toEqual(["miss"]);
    expect(next.names).toEqual(["a"]);
  } finally {
    await mcp.stop();
  }
});

test("servers on protocol 2026-07-28 are served from the cache too", async () => {
  const mcp = serveModernMcp(["a", "b"]);
  const cache = new McpToolListCache();
  try {
    const first = await turn(mcp, cache);
    await first.prepared.close();
    expect(first.lookups).toEqual(["miss"]);
    expect(first.names).toEqual(["a", "b"]);
    for (let index = 0; index < 2; index += 1) {
      const again = await turn(mcp, cache, { call: "b" });
      await again.prepared.close();
      expect(again.lookups).toEqual(["hit"]);
      expect(again.names).toEqual(["a", "b"]);
      expect(again.called?.ok).toBe(true);
    }
    expect(mcp.state.toolsList).toBe(1);
  } finally {
    await mcp.stop();
  }
});

test("a due list is refreshed in the background, and a new tool appears on the next turn", async () => {
  const mcp = serveMcp(["a"]);
  const cache = new McpToolListCache({ refreshAfterMs: 0 });
  const stored = spyOn(cache, "set");
  try {
    await (await turn(mcp, cache)).prepared.close();
    expect(stored).toHaveBeenCalledTimes(1);
    mcp.state.tools = ["a", "c"];
    const served = await turn(mcp, cache);
    // This turn keeps the list it was served; the refresh runs over its connection.
    expect(served.lookups).toEqual(["hit"]);
    expect(served.names).toEqual(["a"]);
    await until(() => stored.mock.calls.length === 2);
    expect(mcp.state.toolsList).toBe(2);
    // Stored under the same key the first turn used.
    expect(stored.mock.calls[1]![0]).toBe(stored.mock.calls[0]![0]);
    await served.prepared.close();
    const next = await turn(mcp, cache);
    await next.prepared.close();
    expect(next.lookups).toEqual(["hit"]);
    expect(next.names).toEqual(["a", "c"]);
  } finally {
    stored.mockRestore();
    await mcp.stop();
  }
});
