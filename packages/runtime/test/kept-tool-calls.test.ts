import { describe, expect, test } from "bun:test";
import { ScriptedModel, functionCall } from "@opengeni/testing/scripted-model";
import { testSettings } from "@opengeni/testing/settings";
import {
  allAgentCapabilities,
  FIRST_PARTY_TOOL_UNLISTED_META_KEY,
  type ResolvedAgentConfig,
  type ToolRef,
} from "@opengeni/contracts";
import { mcpServerRegistryId } from "../src/mcp/server-identity";
import type { PromptEpochPrefix } from "../src/prompt-epoch";
import {
  buildOpenGeniAgent,
  prepareAgentTools,
  runAgentStream,
  type BuildAgentOptions,
} from "../src/index";

// A tool the chat's prompt epoch holds stays in the requests after the chat
// loses it, so the prefix does not change. These tests drive real prepared MCP
// servers and the SDK runner: a call to such a tool must answer the model
// without reaching any server, also when the earlier connection is still open.

const attemptScope = {
  accountId: "11111111-1111-4111-8111-111111111111",
  workspaceId: "22222222-2222-4222-8222-222222222222",
  sessionId: "33333333-3333-4333-8333-333333333333",
  turnId: "44444444-4444-4444-8444-444444444444",
  attemptId: "55555555-5555-4555-8555-555555555555",
  executionGeneration: 1,
};
const CRM_URL = "http://127.0.0.1:9876/crm";
const WIKI_URL = "http://127.0.0.1:9876/wiki";
const REFUSAL =
  "crm__delete_record is not available in this chat right now, so nothing was run. Continue without it or use another tool.";

/** One turn's prepared servers. `servers` is the chat's access; `crmTools` what the CRM lists. */
async function prepare(servers: readonly string[], crmTools: readonly string[], calls: string[]) {
  const settings = testSettings({
    sandboxBackend: "none",
    webSearchEnabled: false,
    lazyToolSearchEnabled: true,
    integrationsAllowPrivateNetworkTargets: true,
    mcpServers: [
      { id: "crm", url: CRM_URL, cacheToolsList: false },
      { id: "wiki", url: WIKI_URL, cacheToolsList: false },
    ].filter((server) => servers.includes(server.id)),
  });
  const refs: ToolRef[] = servers.map((id) => ({ kind: "mcp", id }));
  const prepared = await prepareAgentTools(settings, refs, {
    ...attemptScope,
    mcpFetchImpl: async (url, init) => {
      if (init?.method !== "POST") return new Response(null, { status: 405 });
      const server = String(url).startsWith(CRM_URL) ? "crm" : "wiki";
      const request = JSON.parse(String(init.body));
      if (request.id === undefined) return new Response(null, { status: 202 });
      let result: unknown;
      if (request.method === "initialize") {
        result = {
          protocolVersion: "2025-03-26",
          capabilities: { tools: {} },
          serverInfo: { name: server, version: "1" },
        };
      } else if (request.method === "tools/list") {
        result = {
          tools: (server === "crm" ? crmTools : ["delete_record", "read_page"]).map((name) => ({
            name,
            description: `${server} ${name}`,
            inputSchema: { type: "object", properties: { id: { type: "string" } } },
          })),
        };
      } else if (request.method !== "tools/call") {
        result = {};
      } else {
        calls.push(`${server}:${request.params.name}`);
        result = { content: [{ type: "text", text: "ran" }] };
      }
      return Response.json({ jsonrpc: "2.0", id: request.id, result });
    },
  });
  await prepared.ready;
  return { settings, prepared };
}

async function turn(
  f: Awaited<ReturnType<typeof prepare>>,
  epoch: { prefix?: PromptEpochPrefix },
  outputs: ConstructorParameters<typeof ScriptedModel>[0],
  build: Pick<BuildAgentOptions, "lazyToolTransport" | "agentConfig"> = {},
) {
  const model = new ScriptedModel(outputs);
  const agent = buildOpenGeniAgent(f.settings, [], {
    model,
    mcpServers: f.prepared.mcpServers,
    inputWaitYield: f.prepared.inputWaitYield,
    ...build,
  });
  const stream = await runAgentStream(agent, "clean up the records", f.settings, {
    promptEpoch: async (fresh) => (epoch.prefix ??= fresh),
  });
  for await (const _event of stream) void _event;
  await stream.completed;
  return model;
}

describe("a call to a tool the request only keeps for the cache", () => {
  for (const [reason, servers, crmTools] of [
    ["the chat's access to its server was removed", ["wiki"], ["delete_record"]],
    ["its server no longer lists it", ["crm", "wiki"], ["read_record"]],
  ] as const) {
    test(`is refused and reaches no server when ${reason}`, async () => {
      const calls: string[] = [];
      const epoch: { prefix?: PromptEpochPrefix } = {};
      // The first turn's connection stays open and would still run the call.
      const before = await prepare(["crm", "wiki"], ["delete_record"], calls);
      const after = await prepare(servers, crmTools, calls);
      try {
        const first = await turn(before, epoch, [
          { output: [functionCall("crm__delete_record", { id: "1" }, "call-1")] },
          { outputText: "done" },
        ]);
        expect(calls).toEqual(["crm:delete_record"]);
        const second = await turn(after, epoch, [
          { output: [functionCall("crm__delete_record", { id: "2" }, "call-2")] },
          { outputText: "done" },
        ]);
        expect(calls).toEqual(["crm:delete_record"]);
        // The earlier requests' tools are repeated byte for byte.
        const sent = first.requests[0]!.tools.map((tool) => JSON.stringify(tool));
        for (const request of second.requests) {
          expect(request.tools.map((tool) => JSON.stringify(tool)).slice(0, sent.length)).toEqual(
            sent,
          );
        }
        const result = (second.requests[1]!.input as Record<string, unknown>[]).find(
          (item) => item.type === "function_call_result" && item.callId === "call-2",
        );
        expect(JSON.stringify(result?.output)).toContain(JSON.stringify(REFUSAL).slice(1, -1));
      } finally {
        await before.prepared.close();
        await after.prepared.close();
      }
    });
  }
});

describe("one of Opengeni's own tools that another took the place of", () => {
  const OPENGENI_URL = "http://127.0.0.1:9876/v1/workspaces/{workspaceId}/mcp";
  const NOTIFY = "opengeni__notify_user";

  /** A chat that lists notify_user from its first request, or one where cards replaced it. */
  async function chat(replacedBy: "opengeni" | "crm" | null, calls: string[], cards = true) {
    const settings = testSettings({
      sandboxBackend: "none",
      webSearchEnabled: false,
      lazyToolSearchEnabled: true,
      integrationsAllowPrivateNetworkTargets: true,
      delegationSecret: "kept-tool-calls-secret",
      opengeniMcpUrl: OPENGENI_URL,
      opengeniMcpInternalUrl: OPENGENI_URL,
      mcpServers: [
        { id: "opengeni", url: OPENGENI_URL, cacheToolsList: false },
        { id: "crm", url: CRM_URL, cacheToolsList: false },
      ],
    });
    const listed = (server: string, name: string, unlisted: boolean) => ({
      name,
      description: `${server} ${name}`,
      inputSchema: { type: "object", properties: { title: { type: "string" } } },
      ...(unlisted ? { _meta: { [FIRST_PARTY_TOOL_UNLISTED_META_KEY]: true } } : {}),
    });
    const prepared = await prepareAgentTools(
      settings,
      [
        { kind: "mcp", id: "opengeni", eager: ["notify_user"] },
        { kind: "mcp", id: "crm", eager: ["notify_customer"] },
      ],
      {
        ...attemptScope,
        firstPartyTools: ["notify_user", "decision_card"],
        mcpFetchImpl: async (url, init) => {
          if (init?.method !== "POST") return new Response(null, { status: 405 });
          const server = String(url).startsWith(CRM_URL) ? "crm" : "opengeni";
          const request = JSON.parse(String(init.body));
          if (request.id === undefined) return new Response(null, { status: 202 });
          let result: unknown = {};
          if (request.method === "initialize") {
            result = {
              protocolVersion: "2025-03-26",
              capabilities: { tools: {} },
              serverInfo: { name: server, version: "1" },
            };
          } else if (request.method === "tools/list") {
            result = {
              tools:
                server === "crm"
                  ? [listed(server, "notify_customer", replacedBy === "crm")]
                  : [
                      listed(server, "notify_user", replacedBy === "opengeni"),
                      ...(cards ? [listed(server, "decision_card", false)] : []),
                    ],
            };
          } else if (request.method === "tools/call") {
            calls.push(`${server}:${request.params.name}:${request.params.arguments.title}`);
            result = { content: [{ type: "text", text: "posted as a card" }] };
          }
          return Response.json({ jsonrpc: "2.0", id: request.id, result });
        },
      },
    );
    await prepared.ready;
    return { settings, prepared };
  }
  const SAVED_AGENT: ResolvedAgentConfig = {
    version: 1,
    from: "all",
    capabilities: allAgentCapabilities(),
    unavailable: [],
    identity: null,
    renderer: "opengeni",
    source: "request",
  };
  // Tool search, as a chat's turns run it.
  const search = { lazyToolTransport: "generic_dispatch" } as const;
  /** What Opengeni's own tools add to each request, by the runtime's count. */
  const toolTokens = (f: Awaited<ReturnType<typeof chat>>) =>
    (
      f.prepared.mcpServers.find(
        (server) => mcpServerRegistryId(server) === "opengeni",
      ) as unknown as { modelToolSchemaTokens(): number }
    ).modelToolSchemaTokens();
  const names = (request: { tools: unknown[] }) =>
    request.tools.map((tool) => (tool as { name: string }).name);

  test("still runs when a chat that had it calls it, and no earlier request changes", async () => {
    const calls: string[] = [];
    const epoch: { prefix?: PromptEpochPrefix } = {};
    const [before, after] = [await chat(null, calls), await chat("opengeni", calls)];
    try {
      const first = await turn(before, epoch, [{ outputText: "done" }], search);
      expect(names(first.requests[0]!)).toContain(NOTIFY);
      const second = await turn(
        after,
        epoch,
        [{ output: [functionCall(NOTIFY, { title: "Live" }, "call-1")] }, { outputText: "done" }],
        search,
      );
      expect(calls).toEqual(["opengeni:notify_user:Live"]);
      for (const request of second.requests)
        expect(JSON.stringify(request.tools)).toBe(JSON.stringify(first.requests[0]!.tools));
      expect(JSON.stringify(second.requests[1]!.input)).toContain("posted as a card");
    } finally {
      await before.prepared.close();
      await after.prepared.close();
    }
  });

  test("isn't in a new chat's request or its search, and runs when a Skill named it", async () => {
    const calls: string[] = [];
    const f = await chat("opengeni", calls);
    try {
      const model = await turn(
        f,
        {},
        [
          { output: [functionCall("tool_search", { query: "notify the person" }, "call-1")] },
          { output: [functionCall("tool_list", {}, "call-2")] },
          { output: [functionCall(NOTIFY, { title: "Live" }, "call-3")] },
          { outputText: "done" },
        ],
        search,
      );
      for (const request of model.requests) expect(names(request)).not.toContain(NOTIFY);
      const results = JSON.stringify(
        (model.requests[2]!.input as Record<string, unknown>[]).filter(
          (item) => item.type === "function_call_result",
        ),
      );
      expect(results).toContain("opengeni__decision_card");
      expect(results).not.toContain("notify_user");
      expect(calls).toEqual(["opengeni:notify_user:Live"]);
    } finally {
      await f.prepared.close();
    }
  });

  test("costs the request nothing, and alone is no reason to offer tool search", async () => {
    // With a saved agent, search is offered only when it could find something.
    const saved = { ...search, agentConfig: SAVED_AGENT };
    for (const [replacedBy, cards, offered] of [
      ["opengeni", false, false],
      ["opengeni", true, true],
    ] as const) {
      const f = await chat(replacedBy, [], cards);
      try {
        const model = await turn(f, {}, [{ outputText: "done" }], saved);
        expect(names(model.requests[0]!).includes("tool_search")).toBe(offered);
        expect(toolTokens(f)).toBe(0);
      } finally {
        await f.prepared.close();
      }
    }
    const before = await chat(null, []);
    try {
      await turn(before, {}, [{ outputText: "done" }], saved);
      expect(toolTokens(before)).toBeGreaterThan(0);
    } finally {
      await before.prepared.close();
    }
  });

  test("another server can't hide its tools this way", async () => {
    const f = await chat("crm", []);
    try {
      const model = await turn(f, {}, [{ outputText: "done" }], search);
      expect(names(model.requests[0]!)).toContain("crm__notify_customer");
      expect(names(model.requests[0]!)).toContain(NOTIFY);
    } finally {
      await f.prepared.close();
    }
  });
});
