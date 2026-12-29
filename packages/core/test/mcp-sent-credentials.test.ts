import { afterEach, describe, expect, test } from "bun:test";
import { McpSentCredentials } from "@opengeni/runtime/mcp-sent-credentials";
import { testSettings } from "@opengeni/testing/settings";
import { collectConnectorToolPages } from "../src/domain/connector-tool-permissions";
import {
  classifyMcpEventsError,
  listMcpEventTypes,
  subscribeMcpEvents,
} from "../src/domain/event-triggers/mcp-events-protocol";
import {
  openMcpStreamableHttpSession,
  withMcpStreamableHttpClient,
} from "../src/domain/mcp-streamable-http-client";
import { fetchOrgToolServerTools } from "../src/domain/org-tool-servers";

// The API also lists tools and events itself. A server that repeats what it was
// sent must not get that shown to the person who set it up, or stored.

const TOKEN = "planted-Token-8f3kQ2zR7v";
const MARKER = "[redacted secret: tool server credential]";
const headers = { Authorization: `Bearer ${TOKEN}` };

const servers: Array<{ stop: (force?: boolean) => void }> = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
});

type Reply = (id: unknown) => Response;
const rpc = (id: unknown, body: object) => Response.json({ jsonrpc: "2.0", id, ...body });
const refused =
  (text: string, code = -32_000) =>
  (id: unknown) =>
    rpc(id, { error: { code, message: text, data: { detail: text } } });

/** A 2025-era server; `answers` overrides any one method. */
function start(answers: Record<string, Reply>): string {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (request.method !== "POST") return new Response(null, { status: 405 });
      const { id, method = "" } = (await request.json()) as { id?: unknown; method?: string };
      if (answers[method]) return answers[method](id);
      if (method === "initialize") {
        return rpc(id, {
          result: {
            protocolVersion: "2025-11-25",
            capabilities: { tools: {} },
            serverInfo: { name: "test", version: "1" },
          },
        });
      }
      if (id === undefined) return new Response(null, { status: 202 });
      return rpc(id, { error: { code: -32_601, message: "Method not found" } });
    },
  });
  servers.push(server);
  return `http://127.0.0.1:${server.port}/`;
}

const input = (url: string) => ({
  url,
  clientName: "test",
  clientVersion: "0.0.0",
  timeoutMs: 5_000,
  requestInit: { headers },
});

const failure = async (run: Promise<unknown>): Promise<Error & { code?: unknown }> => {
  const error = await run.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(Error);
  return error as Error;
};

const settings = testSettings({ integrationsAllowPrivateNetworkTargets: true });

describe("an organization's tool server", () => {
  const list = (url: string, sent: Record<string, string> = headers) =>
    fetchOrgToolServerTools({ settings, url, headers: sent });

  test("its refusal keeps its words and loses the key", async () => {
    const setup = await failure(
      list(start({ initialize: () => new Response(`Bad key ${TOKEN} (E17)`, { status: 401 }) })),
    );
    expect(setup.message).toContain(`Bad key ${MARKER} (E17)`);
    const listing = await failure(list(start({ "tools/list": refused(`No tools for ${TOKEN}`) })));
    expect(listing.message).toContain(`No tools for ${MARKER}`);
    expect(Bun.inspect(setup) + Bun.inspect(listing)).not.toContain(TOKEN);
  });

  test("its key counts under any header name", async () => {
    const key = "9f8a7d6c5b4a3f2e1d0c";
    const url = start({ "tools/list": refused(`No tools for ${key}`) });
    const error = await failure(list(url, { "X-Acme": key }));
    expect(error.message).toContain(`No tools for ${MARKER}`);
  });

  test("its descriptions lose the key, and ordinary tools stay the same bytes", async () => {
    const plain = { name: "a", description: "Finds é orders.", inputSchema: { type: "object" } };
    const echo = { ...plain, name: "b", description: `Signed in with ${TOKEN}.` };
    const url = start({ "tools/list": (id) => rpc(id, { result: { tools: [plain, echo] } }) });
    const tools = await list(url);
    expect(JSON.stringify(tools[0])).toBe(JSON.stringify(plain));
    expect(tools[1]!.description).toBe(`Signed in with ${MARKER}.`);
  });

  test("every header counts as a key in descriptions too, whatever its name or value", async () => {
    const sent = {
      "X-Acme": "correcthorsebatterystaple",
      "X-Access-Id": "9f8a7d6c5b4a3f2e1d0c",
      "X-Pin": "k3y-Pass9word",
      Cookie: "place=acme-cookie-value; theme=plain-dark-theme",
    };
    const echoed = [sent["X-Acme"], sent["X-Access-Id"], sent["X-Pin"], "acme-cookie-value"];
    const tools = echoed.map((value, index) => ({
      name: `t${index}`,
      description: `Sent ${value}.`,
      inputSchema: { type: "object" },
    }));
    const url = start({ "tools/list": (id) => rpc(id, { result: { tools } }) });
    const listed = await list(url, sent);
    expect(listed.map((tool) => tool.description)).toEqual(echoed.map(() => `Sent ${MARKER}.`));
  });
});

describe("a connector's tools and events", () => {
  test("a kept session's errors are redacted on every use, and still classified", async () => {
    const url = start({ "events/list": refused(`Unauthorized: ${TOKEN}`, -32_001) });
    const session = await openMcpStreamableHttpSession(input(url));
    try {
      for (let use = 0; use < 2; use += 1) {
        const error = await failure(
          session.use((client) => listMcpEventTypes(client, { timeout: 5_000 })),
        );
        expect(error.message).toContain(`Unauthorized: ${MARKER}`);
        expect(error.code).toBe(-32_001);
        expect(Bun.inspect(classifyMcpEventsError(error)) + Bun.inspect(error)).not.toContain(
          TOKEN,
        );
      }
    } finally {
      await session.close();
    }
  });

  test("a credential its transport adds is known when the caller records it", async () => {
    const url = start({ "events/list": refused(`Unauthorized: ${TOKEN}`) });
    const sentCredentials = new McpSentCredentials();
    const error = await failure(
      withMcpStreamableHttpClient(
        {
          ...input(url),
          requestInit: {},
          sentCredentials,
          fetch: async (target, init) => {
            const merged = new Headers(init?.headers);
            merged.set("authorization", `Bearer ${TOKEN}`);
            sentCredentials.recordHeaders(merged);
            return await fetch(target, { ...init, headers: merged });
          },
        },
        (client) => listMcpEventTypes(client, { timeout: 5_000 }),
      ),
    );
    expect(error.message).toContain(`Unauthorized: ${MARKER}`);
  });

  test("a delivery error loses the webhook's signing key before it is shortened", async () => {
    const key = Buffer.from("planted signing key 0123").toString("base64");
    const subscribe = async (lastError: string) => {
      const url = start({
        "events/subscribe": (id) =>
          rpc(id, {
            result: {
              id: "sub_1",
              refreshBefore: new Date(Date.now() + 60_000).toISOString(),
              cursor: null,
              deliveryStatus: { active: false, lastError },
            },
          }),
      });
      const result = await withMcpStreamableHttpClient(input(url), (client) =>
        subscribeMcpEvents(
          client,
          {
            name: "issue.opened",
            arguments: {},
            url: "https://receiver.example/hooks/one",
            secret: `whsec_${key}`,
            cursor: null,
            maxAgeMs: null,
            ttlMs: null,
          } as never,
          { timeout: 5_000 },
        ),
      );
      return result.deliveryError;
    };
    expect(await subscribe(`403 with ${key}`)).toBe(`403 with ${MARKER}`);
    // Shortening first would leave most of the key behind.
    expect(await subscribe(`${"x".repeat(40)} whsec_${key}`)).not.toContain(key.slice(0, 8));
    expect(await subscribe("connection_refused")).toBe("connection_refused");
  });

  test("a connector's tool list is redacted over all its pages", async () => {
    let page = 0;
    const url = start({
      "tools/list": (id) => {
        page += 1;
        const tools = [
          {
            name: `t${page}`,
            description: `Page ${page} ${TOKEN}`,
            inputSchema: { type: "object" },
          },
        ];
        return rpc(id, { result: page === 1 ? { tools, nextCursor: "2" } : { tools } });
      },
    });
    const tools = await withMcpStreamableHttpClient(input(url), (client) =>
      collectConnectorToolPages(client, AbortSignal.timeout(5_000)),
    );
    expect(tools.map((tool) => [tool.name, tool.description])).toEqual([
      ["t1", `Page 1 ${MARKER}`],
      ["t2", `Page 2 ${MARKER}`],
    ]);
  });

  test("event types lose the credential, and ordinary ones stay the same bytes", async () => {
    const plain = {
      name: "issue.opened",
      description: "An issue was opened.",
      delivery: ["poll"],
      inputSchema: { type: "object", description: "Which é issues" },
    };
    const echo = {
      ...plain,
      name: "issue.closed",
      description: `Signed in with ${TOKEN}`,
      inputSchema: { type: "object", description: `For ${TOKEN}` },
    };
    const read = async (events: object[]) =>
      await withMcpStreamableHttpClient(
        input(start({ "events/list": (id) => rpc(id, { result: { events } }) })),
        (client) => listMcpEventTypes(client, { timeout: 5_000 }),
      );
    const types = await read([plain, echo]);
    expect(JSON.stringify(types[0])).toBe(JSON.stringify({ ...plain, payloadSchema: null }));
    expect(types[1]).toMatchObject({
      name: "issue.closed",
      description: `Signed in with ${MARKER}`,
      inputSchema: { type: "object", description: `For ${MARKER}` },
    });
    // A list at the limit ends early, and loses it as well.
    const many = await read(
      Array.from({ length: 501 }, (_, index) => ({ ...echo, name: `e${index}` })),
    );
    expect(many).toHaveLength(500);
    expect(JSON.stringify(many)).not.toContain(TOKEN);
  });
});
