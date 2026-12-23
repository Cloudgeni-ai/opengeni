import { describe, expect, test } from "bun:test";
import { ScriptedModel, functionCall } from "@opengeni/testing/scripted-model";
import { testSettings } from "@opengeni/testing/settings";
import type { ToolRef } from "@opengeni/contracts";
import type { PromptEpochPrefix } from "../src/prompt-epoch";
import { buildOpenGeniAgent, prepareAgentTools, runAgentStream } from "../src/index";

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
) {
  const model = new ScriptedModel(outputs);
  const agent = buildOpenGeniAgent(f.settings, [], {
    model,
    mcpServers: f.prepared.mcpServers,
    inputWaitYield: f.prepared.inputWaitYield,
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
