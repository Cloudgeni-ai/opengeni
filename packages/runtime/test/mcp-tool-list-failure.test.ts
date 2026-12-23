import { afterEach, expect, spyOn, test } from "bun:test";
import { testSettings } from "@opengeni/testing/settings";
import { type McpToolListFailure, prepareAgentTools } from "../src/index";
import { MCP_TOOL_LIST_FAILURE_REASONS } from "../src/mcp/tool-list-failure";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Connects normally; `list` decides what `tools/list` answers. */
function startServer(list: (id: unknown) => Response | Promise<Response>): string {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (request.method !== "POST") return new Response(null, { status: 405 });
      const body = (await request.json()) as { id?: unknown; method: string };
      if (body.id === undefined) return new Response(null, { status: 202 });
      if (body.method === "tools/list") return await list(body.id);
      if (body.method === "initialize")
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            protocolVersion: "2025-06-18",
            capabilities: { tools: {} },
            serverInfo: { name: "fixture", version: "1" },
          },
        });
      return Response.json({ jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "no" } });
    },
  });
  cleanups.push(() => server.stop(true));
  return `http://127.0.0.1:${server.port}/mcp`;
}

const failsWith: Record<string, (id: unknown) => Response | Promise<Response>> = {
  auth_needed: () => new Response("private text", { status: 401 }),
  server_error: () => new Response("private text", { status: 500 }),
  invalid_result: (id) => Response.json({ jsonrpc: "2.0", id, result: { tools: "private text" } }),
  timeout: (id) =>
    Response.json({ jsonrpc: "2.0", id, error: { code: -32001, message: "Request timed out" } }),
};

async function prepare(url: string, optional: boolean, failures: McpToolListFailure[]) {
  return await prepareAgentTools(
    testSettings({
      sandboxBackend: "none",
      mcpServers: [{ id: "docs", url, cacheToolsList: false }],
    }),
    [{ kind: "mcp", id: "docs", ...(optional ? { optional: true } : { eager: true }) }],
    { onMcpToolListFailure: (failure) => failures.push(failure) },
  );
}

test("each lost list is told once, with a fixed reason and nothing from the server", async () => {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  cleanups.push(() => warn.mockRestore());
  const reasons: Record<string, string[]> = {};
  for (const [label, list] of Object.entries(failsWith)) {
    const failures: McpToolListFailure[] = [];
    const prepared = await prepare(startServer(list), true, failures);
    cleanups.push(() => prepared.close());
    for (const server of prepared.mcpServers) {
      await server.listTools();
      await server.listTools();
    }
    reasons[label] = failures.map((failure) => failure.reason);
    for (const failure of failures) {
      expect(Object.keys(failure).sort()).toEqual(["origin", "reason", "serverId"]);
      expect(failure.serverId).toBe("docs");
      expect(MCP_TOOL_LIST_FAILURE_REASONS).toContain(failure.reason);
      expect(["platform", "customer"]).toContain(failure.origin);
    }
  }
  expect(reasons).toEqual({
    auth_needed: ["auth_needed"],
    server_error: ["server_error"],
    invalid_result: ["invalid_result"],
    timeout: ["timeout"],
  });
});

test("a required server's lost list is counted too, and still fails the turn", async () => {
  const failures: McpToolListFailure[] = [];
  const run = async () => {
    const prepared = await prepare(startServer(failsWith.server_error!), false, failures);
    cleanups.push(() => prepared.close());
    for (const server of prepared.mcpServers) await server.listTools();
  };
  await expect(run()).rejects.toThrow();
  expect(failures.map((failure) => failure.reason)).toEqual(["server_error"]);
});

test("a paged list with no valid tool is a lost list, not an empty server", async () => {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  cleanups.push(() => warn.mockRestore());
  const startPaged = () => {
    let page = 0;
    return startServer((id) => {
      page += 1;
      const more = page % 2 === 1 ? { nextCursor: `page-${page}` } : {};
      return Response.json({ jsonrpc: "2.0", id, result: { tools: [{ name: 7 }], ...more } });
    });
  };

  const failures: McpToolListFailure[] = [];
  const optional = await prepare(startPaged(), true, failures);
  cleanups.push(() => optional.close());
  for (const server of optional.mcpServers) expect(await server.listTools()).toEqual([]);
  expect(failures.map((failure) => failure.serverId)).toEqual(["docs"]);

  const required = async () => {
    const prepared = await prepare(startPaged(), false, failures);
    cleanups.push(() => prepared.close());
    for (const server of prepared.mcpServers) await server.listTools();
  };
  await expect(required()).rejects.toThrow();
  expect(failures).toHaveLength(2);
});

test("a list that loads reports nothing", async () => {
  const failures: McpToolListFailure[] = [];
  const tools = [{ name: "search", inputSchema: { type: "object" } }];
  const url = startServer((id) => Response.json({ jsonrpc: "2.0", id, result: { tools } }));
  const prepared = await prepare(url, true, failures);
  cleanups.push(() => prepared.close());
  expect(await prepared.mcpServers[0]!.listTools()).toHaveLength(1);
  expect(failures).toEqual([]);
});
