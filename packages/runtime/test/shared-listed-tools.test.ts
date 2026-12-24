import { expect, test } from "bun:test";
import type { MCPServer } from "@openai/agents";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { McpAccountRouteLabel } from "@opengeni/contracts";
import {
  type McpAccountParameter,
  withAccountParameterDefaults,
} from "../src/mcp-account-parameters";
import { SharedToolsMcpServer, mcpStreamableHttpClientOptions } from "../src/mcp-client";
import { withoutRedundantUuidPatterns } from "../src/mcp-listed-tools";
import { McpToolListCache } from "../src/mcp-tool-list-cache";
import { PrefixedMcpServer } from "../src/mcp/prefixed-mcp-server";
import { withAccountLine } from "../src/tool-discovery-ranking";

const uuid = {
  type: "string",
  format: "uuid",
  pattern: "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$",
};
const definition = (name: string) => ({
  name,
  description: `${name} tool`,
  inputSchema: {
    type: "object" as const,
    properties: { id: uuid, site: { type: "string", description: "The site." } },
    required: ["id", "site"],
    additionalProperties: false,
  },
  outputSchema: { type: "object" as const, properties: { ok: { type: "boolean" } } },
});

/** A server that answers every listing with objects of its own, as a parsed response does. */
function listing(tools: () => unknown[]): MCPServer {
  return {
    name: "listing",
    cacheToolsList: false,
    connect: async () => {},
    close: async () => {},
    listTools: async () => structuredClone(tools()) as never,
    callTool: async () => [],
    invalidateToolsCache: async () => {},
  } as unknown as MCPServer;
}

type Options = {
  firstParty?: boolean;
  account?: McpAccountRouteLabel;
  parameters?: readonly McpAccountParameter[];
};
const prefixed = (inner: MCPServer, id: string, options: Options = {}) =>
  new PrefixedMcpServer(
    inner,
    id,
    undefined,
    false,
    undefined,
    id,
    false,
    undefined,
    false,
    undefined,
    undefined,
    undefined,
    undefined,
    options.account,
    undefined,
    undefined,
    options.firstParty ?? false,
    undefined,
    options.parameters ?? [],
  );
const account = (name: string) =>
  ({ connector: "Docs", providerDomain: "docs.example", model: name, account: name }) as never;

async function expectOnePerProcess(
  options: Options,
  expected: (tool: ReturnType<typeof definition>) => object,
) {
  const inner = listing(() => [definition("find"), definition("save")]);
  const first = await prefixed(inner, "docs", options).listTools();
  const second = await prefixed(inner, "docs", options).listTools();
  expect(first).toHaveLength(2);
  for (const [index, tool] of first.entries()) {
    expect(second[index]).toBe(tool);
    expect(Object.isFrozen(tool.inputSchema.properties)).toBe(true);
    const source = definition(["find", "save"][index]!);
    // What the model sees is the same text, key for key.
    expect(JSON.stringify(tool)).toBe(JSON.stringify({ ...expected(source), name: tool.name }));
  }
  return first;
}

test("two turns that list the same tools hold the same definitions", async () => {
  await expectOnePerProcess({}, (tool) => tool);
});

test("so do Opengeni's own tools, without their redundant patterns", async () => {
  const [tool] = await expectOnePerProcess({ firstParty: true }, (source) => ({
    ...source,
    inputSchema: withoutRedundantUuidPatterns(source.inputSchema),
  }));
  expect(JSON.stringify(tool)).not.toContain("0-9a-fA-F");
});

test("so do tools whose account fills a parameter", async () => {
  const parameter: McpAccountParameter = {
    name: "site",
    resolver: { toolName: "find", arguments: {} },
    valueField: "id",
    labelFields: ["name"],
  };
  await expectOnePerProcess({ parameters: [parameter] }, (source) => ({
    ...source,
    inputSchema: withAccountParameterDefaults(source.inputSchema, [parameter])
      .inputSchema as object,
  }));
});

test("each account's tools name that account, and share their schemas with the others", async () => {
  const described = (label: ReturnType<typeof account>) => (source: { description: string }) => ({
    ...source,
    description: withAccountLine(
      { ...(label as object), only: false } as never,
      source.description,
    ),
  });
  const [ann] = await expectOnePerProcess({ account: account("ann") }, described(account("ann")));
  const [bob] = await expectOnePerProcess({ account: account("bob") }, described(account("bob")));
  expect(ann!.description).toContain("ann");
  expect(bob!.description).toContain("bob");
  expect(bob!.inputSchema).toBe(ann!.inputSchema);
});

test("the same tool on two servers keeps its own name", async () => {
  const inner = listing(() => [definition("find")]);
  const [docs] = await prefixed(inner, "docs").listTools();
  const [files] = await prefixed(inner, "files").listTools();
  expect(docs!.name).not.toBe(files!.name);
  expect(docs!.inputSchema).toBe(files!.inputSchema);
});

test("a refresh that finds the same tools leaves the cached list's tools in place", () => {
  const cache = new McpToolListCache();
  const list = (names: string[]) => names.map(definition);
  cache.set("key", list(["find", "save"]));
  const before = cache.get("key")!.tools;
  cache.set("key", list(["find", "added"]));
  const after = cache.get("key")!.tools;
  expect(after[0]).toBe(before[0]);
  expect(after).toEqual(list(["find", "added"]));
  expect(before).toEqual(list(["find", "save"]));
  expect(Object.isFrozen(after)).toBe(true);
});

test("a cached tool that isn't plain JSON is still a frozen copy of the caller's", () => {
  const cache = new McpToolListCache();
  const own = { name: "odd", annotations: { since: undefined } };
  cache.set("key", [own]);
  const [stored] = cache.get("key")!.tools;
  expect(stored).toEqual(own);
  expect(stored).not.toBe(own);
  expect(Object.isFrozen(stored)).toBe(true);
  expect(Object.isFrozen(own)).toBe(false);
});

test("the list the SDK keeps for its own checks holds the shared tools too", async () => {
  const provider = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const server = new Server({ name: "s", version: "1" }, { capabilities: { tools: {} } });
      server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [definition("find")] }));
      server.setRequestHandler(CallToolRequestSchema, (call) => ({
        content: [{ type: "text", text: "ran" }],
        structuredContent: { ok: call.params.arguments?.id === "good" ? true : "no" },
      }));
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      await server.connect(transport);
      return transport.handleRequest(request);
    },
  });
  const servers = [1, 2].map(
    () =>
      new SharedToolsMcpServer({
        url: `http://127.0.0.1:${provider.port}/mcp`,
        ...mcpStreamableHttpClientOptions({ firstParty: true }),
      }),
  );
  try {
    const lists: unknown[][] = [];
    for (const server of servers) {
      await server.connect();
      lists.push(await server.listTools());
      const { underlying } = server as unknown as { underlying: { _toolsList: unknown[] } };
      expect(underlying._toolsList).toBe(lists.at(-1)!);
    }
    expect(lists[0]).toEqual([definition("find")]);
    expect(lists[1]![0]).toBe(lists[0]![0]);
    // The frozen definition still checks what a call returns.
    expect(await servers[0]!.callTool("find", { id: "good", site: "a" })).toEqual([
      { type: "text", text: "ran" },
    ]);
    await expect(servers[0]!.callTool("find", { id: "bad", site: "a" })).rejects.toThrow();
  } finally {
    for (const server of servers) await server.close();
    provider.stop(true);
  }
});
