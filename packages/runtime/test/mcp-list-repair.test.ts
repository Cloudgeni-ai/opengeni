import { afterAll, beforeEach, expect, spyOn, test } from "bun:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { MCPServerStreamableHttp } from "@openai/agents";
import { mcpStreamableHttpClientOptions } from "../src/mcp-client";

const FIRST = {
  name: "first",
  description: "First.",
  inputSchema: { type: "object", properties: { b: { type: "string" }, a: { type: "number" } } },
  annotations: { readOnlyHint: true },
};
const LAST = { name: "last", inputSchema: { type: "object" }, _meta: { "example.com/a": 1 } };
const object = { type: "object" };

/** Tool shapes on both sides of what the SDK accepts, in either protocol era. */
const ENTRIES: Record<string, unknown> = {
  plain: { name: "t", inputSchema: object },
  "unknown field": { name: "t", inputSchema: object, vendorField: { deep: [1] } },
  "extra schema keywords": {
    name: "t",
    inputSchema: { type: "object", $defs: { x: true }, oneOf: [{}], "x-vendor": 1 },
  },
  "output schema": { name: "t", inputSchema: object, outputSchema: { type: "object" } },
  "output schema of another type": {
    name: "t",
    inputSchema: object,
    outputSchema: { type: "array" },
  },
  "output schema without a type": { name: "t", inputSchema: object, outputSchema: {} },
  "output schema that is text": { name: "t", inputSchema: object, outputSchema: "object" },
  "null output schema": { name: "t", inputSchema: object, outputSchema: null },
  "output schema with a boolean property": {
    name: "t",
    inputSchema: object,
    outputSchema: { type: "object", properties: { a: true } },
  },
  "output schema with a numeric dialect": {
    name: "t",
    inputSchema: object,
    outputSchema: { type: "object", $schema: 7 },
  },
  "no input schema": { name: "t" },
  "input schema without a type": { name: "t", inputSchema: {} },
  "input schema of another type": { name: "t", inputSchema: { type: "string" } },
  "input schema with text properties": {
    name: "t",
    inputSchema: { type: "object", properties: "x" },
  },
  "input schema with a boolean property": {
    name: "t",
    inputSchema: { type: "object", properties: { a: true } },
  },
  "input schema with text required": { name: "t", inputSchema: { type: "object", required: "a" } },
  "input schema with a numeric dialect": { name: "t", inputSchema: { type: "object", $schema: 7 } },
  "no name": { inputSchema: object },
  "numeric name": { name: 7, inputSchema: object },
  "numeric description": { name: "t", description: 7, inputSchema: object },
  "null title": { name: "t", title: null, inputSchema: object },
  "text read-only hint": { name: "t", inputSchema: object, annotations: { readOnlyHint: "yes" } },
  "null annotations": { name: "t", inputSchema: object, annotations: null },
  "text metadata": { name: "t", inputSchema: object, _meta: "x" },
  "icons without a source": { name: "t", inputSchema: object, icons: [{}] },
  execution: { name: "t", inputSchema: object, execution: { taskSupport: "optional" } },
  "unknown execution": { name: "t", inputSchema: object, execution: { taskSupport: "never" } },
  "null entry": null,
  "text entry": "t",
  "array entry": [],
};

function startServer(modern: boolean) {
  const state = { pages: [[]] as unknown[][], handshakes: 0, eventStream: false };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (request.method !== "POST") return new Response(null, { status: 405 });
      const body = (await request.json()) as {
        id?: unknown;
        method: string;
        params?: { cursor?: string };
      };
      if (body.id === undefined) return new Response(null, { status: 202 });
      const reply = (result: Record<string, unknown>) =>
        Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: modern ? { resultType: "complete", ...result } : result,
        });
      if (body.method === "server/discover" && modern)
        return reply({
          supportedVersions: ["2026-07-28"],
          capabilities: { tools: {} },
          ttlMs: 0,
          cacheScope: "private",
          _meta: { "io.modelcontextprotocol/serverInfo": { name: "fixture", version: "1" } },
        });
      if (body.method === "initialize") {
        state.handshakes += 1;
        return reply({
          protocolVersion: "2025-11-25",
          capabilities: { tools: {} },
          serverInfo: { name: "fixture", version: "1" },
        });
      }
      if (body.method === "tools/list") {
        const page = Number(body.params?.cursor ?? 0);
        const answer = reply({
          tools: state.pages[page],
          ...(modern ? { ttlMs: 0, cacheScope: "private" } : {}),
          ...(page + 1 < state.pages.length ? { nextCursor: String(page + 1) } : {}),
        });
        if (!state.eventStream) return answer;
        return new Response(`event: message\ndata: ${await answer.text()}\n\n`, {
          headers: { "content-type": "text/event-stream" },
        });
      }
      return Response.json({
        jsonrpc: "2.0",
        id: body.id,
        error: { code: -32601, message: "Method not found" },
      });
    },
  });
  return { state, url: `http://127.0.0.1:${server.port}/mcp`, stop: () => server.stop(true) };
}

const warn = spyOn(console, "warn").mockImplementation(() => {});
beforeEach(() => warn.mockClear());
const repairWarnings = () =>
  warn.mock.calls
    .map(([, fields]) => fields as Record<string, unknown> | undefined)
    .filter((fields) => fields?.event === "mcp_tools_list_malformed_tools");

const servers = { "2025": startServer(false), "2026": startServer(true) };
afterAll(() => {
  warn.mockRestore();
  for (const server of Object.values(servers)) server.stop();
});

/** What the SDK alone answers, without Opengeni's transport. */
async function sdkAlone(url: string, modern: boolean): Promise<string | null> {
  const client = new Client(
    { name: "fixture", version: "1" },
    { versionNegotiation: { mode: modern ? "auto" : "legacy" } },
  );
  await client.connect(new StreamableHTTPClientTransport(new URL(url)));
  try {
    return JSON.stringify((await client.listTools()).tools);
  } catch {
    return null;
  } finally {
    await client.close();
  }
}

async function throughOpengeni(url: string): Promise<unknown[]> {
  const server = new MCPServerStreamableHttp({
    url,
    name: "fixture",
    ...mcpStreamableHttpClientOptions({ firstParty: false }),
  });
  await server.connect();
  try {
    return await server.listTools();
  } finally {
    await server.close();
  }
}

for (const [era, server] of Object.entries(servers)) {
  test(`${era} era: every list the SDK accepts is unchanged, and one it refuses loses only the bad entry`, async () => {
    let accepted = 0;
    let refused = 0;
    for (const [label, entry] of Object.entries(ENTRIES)) {
      server.state.pages = [[FIRST, entry, LAST]];
      warn.mockClear();
      const alone = await sdkAlone(server.url, era === "2026");
      const listed = await throughOpengeni(server.url);
      if (alone !== null) {
        accepted += 1;
        expect([label, JSON.stringify(listed)]).toEqual([label, alone]);
        expect([label, repairWarnings()]).toEqual([label, []]);
        continue;
      }
      refused += 1;
      const { outputSchema: malformed, ...rest } = (entry ?? {}) as Record<string, unknown>;
      server.state.pages = [[FIRST, rest, LAST]];
      const withoutHint =
        malformed === undefined ? null : await sdkAlone(server.url, era === "2026");
      expect([label, JSON.stringify(listed)]).toEqual([
        label,
        withoutHint ?? JSON.stringify([FIRST, LAST]),
      ]);
      expect([label, repairWarnings()]).toEqual([
        label,
        [
          {
            event: "mcp_tools_list_malformed_tools",
            dropped: withoutHint === null ? 1 : 0,
            withoutOutputSchema: withoutHint === null ? 0 : 1,
          },
        ],
      ]);
    }
    expect(accepted).toBeGreaterThan(5);
    expect(refused).toBeGreaterThan(10);
    // Only a 2025-era connection makes the old handshake.
    expect(server.state.handshakes > 0).toBe(era === "2025");
  });

  test(`${era} era: a list with no valid tool still fails, and a bad page keeps the others`, async () => {
    server.state.pages = [[{ name: 7 }, null]];
    await expect(throughOpengeni(server.url)).rejects.toThrow();
    server.state.pages = [[]];
    expect(await throughOpengeni(server.url)).toEqual([]);
    server.state.pages = [[FIRST], [{ name: 7 }], [LAST]];
    expect(JSON.stringify(await throughOpengeni(server.url))).toBe(JSON.stringify([FIRST, LAST]));
    for (const pages of [
      [[], [FIRST, LAST]],
      [[null], [FIRST, LAST]],
      [[FIRST, LAST], [null]],
      [[FIRST, LAST], [null], []],
    ]) {
      server.state.pages = pages;
      expect(JSON.stringify(await throughOpengeni(server.url))).toBe(JSON.stringify([FIRST, LAST]));
    }
    server.state.pages = [[], []];
    expect(await throughOpengeni(server.url)).toEqual([]);
  });

  test(`${era} era: a paged list with malformed tools and no valid one fails, wherever they are`, async () => {
    const bad = { name: 7 };
    for (const pages of [
      [[bad], [bad]],
      [[bad], []],
      [[], [bad]],
      [[bad], [], []],
    ]) {
      server.state.pages = pages;
      await expect(throughOpengeni(server.url)).rejects.toThrow();
    }
  });

  test(`${era} era: a schema too deep to check costs only its own tool, over an event stream too`, async () => {
    let schema: Record<string, unknown> = { type: "object" };
    for (let depth = 0; depth < 5_000; depth += 1)
      schema = { type: "object", properties: { a: schema } };
    server.state.pages = [[FIRST, { name: "deep", inputSchema: schema }, LAST]];
    for (const eventStream of [false, true]) {
      server.state.eventStream = eventStream;
      try {
        const listed = (await throughOpengeni(server.url)) as { name: string }[];
        // The 2026 check does not look inside a schema, so it keeps the tool.
        const names = listed.map((tool) => tool.name);
        expect(names).toEqual(era === "2025" ? ["first", "last"] : ["first", "deep", "last"]);
      } finally {
        server.state.eventStream = false;
      }
    }
  });
}
