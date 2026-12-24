import { expect, test } from "bun:test";
import { Agent, RunContext, tool, type AgentOutputItem, type MCPServer } from "@openai/agents";
import { ScriptedModel, functionCall } from "@opengeni/testing/scripted-model";
import { testSettings } from "@opengeni/testing/settings";
import { agentToolView } from "../src/agent-tool-view";
import {
  CommandCompletionDelivery,
  installCommandCompletionDelivery,
} from "../src/command-completion-delivery";
import { buildOpenGeniAgent, prepareAgentTools, runAgentStream } from "../src/index";
import {
  installRepeatedToolCallGuard,
  REPEATED_CALL_LIMIT,
  REPEATED_CALL_NOTICE,
} from "../src/repeated-tool-call-guard";
import { installSandboxSetupNoticeDelivery } from "../src/sandbox-setup-notices";

const TOOL = "fixture__lookup";

test("a tool's agent view is the object getAllTools lists, on the agent and its clones", async () => {
  const listed = tool({
    name: "lookup",
    description: "Look up",
    parameters: { type: "object", properties: {}, required: [], additionalProperties: false },
    strict: false,
    execute: () => "found",
  });
  const agent = new Agent({ name: "a", tools: [listed] });
  installRepeatedToolCallGuard(agent);
  installCommandCompletionDelivery(
    agent,
    new CommandCompletionDelivery({ take: async () => [] } as never),
  );
  installSandboxSetupNoticeDelivery(agent);
  const [fromList] = await agent.getAllTools(new RunContext());
  const view = agentToolView(agent, listed);
  expect(view).toBe(fromList!);
  expect(view).not.toBe(listed);
  expect(agentToolView(agent, view)).toBe(view);
  expect(agentToolView(agent.clone({}), listed)).toBe(view);
});

async function deferredFixture() {
  const calls = { invoke: 0 };
  const server: MCPServer = {
    name: "fixture",
    cacheToolsList: false,
    async connect() {},
    async close() {},
    async listTools() {
      return [
        {
          name: "lookup",
          description: "Look up a fixture",
          annotations: { readOnlyHint: true },
          inputSchema: { type: "object", properties: { id: { type: "string" } } },
        },
      ];
    },
    async callTool() {
      calls.invoke++;
      return [{ type: "text", text: "found" }];
    },
    async invalidateToolsCache() {},
  };
  const settings = testSettings({
    sandboxBackend: "none",
    lazyToolSearchEnabled: true,
    codexToolSearchEnabled: true,
    mcpServers: [{ id: "fixture", url: "https://fixture.invalid/mcp", cacheToolsList: false }],
  });
  const prepared = await prepareAgentTools(settings, [{ kind: "mcp", id: "fixture" }], {
    deferNonEagerUntilToolDemand: true,
    deferredPreparationStart: "provider-dispatch",
    localMcpServers: [{ id: "fixture", server }],
  });
  return { calls, prepared, settings };
}

// One model response both calls a deferred tool it remembers and searches for
// that same tool. The call binds through the missing-tool resolver and the
// search returns the tool to the runner; both must be one object, or the
// runner stops the turn ("returned a tool that conflicts with an existing
// available tool"). Either way the tool runs with the agent's tool wrappers:
// the repeat guard answers this read-only call after REPEATED_CALL_LIMIT identical results.
for (const transport of ["codex_native", "openai_native", "generic_dispatch"] as const) {
  for (const order of ["call first", "search first"] as const) {
    test(`${transport}: a call and a search for one deferred tool in one response (${order})`, async () => {
      const { calls, prepared, settings } = await deferredFixture();
      try {
        const call = (id: string) => functionCall(TOOL, { id: "a" }, id);
        const search = (
          transport === "generic_dispatch"
            ? functionCall("tool_search", { query: "", names: [TOOL] }, "search")
            : {
                type: "tool_search_call",
                call_id: "search",
                execution: "client",
                status: "completed",
                arguments: { query: "", names: [TOOL] },
              }
        ) as AgentOutputItem;
        const repeats = Array.from({ length: REPEATED_CALL_LIMIT }, (_, index) => ({
          output: [call(`repeat-${index}`)],
        }));
        const model = new ScriptedModel([
          { output: order === "call first" ? [call("first"), search] : [search, call("first")] },
          ...repeats,
          { outputText: "READY" },
        ]);
        const agent = buildOpenGeniAgent(settings, [], {
          mcpServers: prepared.mcpServers,
          skillCatalog: [],
          lazyToolTransport: transport,
          toolPreparationReady: prepared.ready!.then(() => undefined),
          startToolPreparation: prepared.startDeferredPreparation!,
        }).clone({ model });
        const stream = await runAgentStream(agent, "Look up the fixture", settings);
        for await (const _event of stream.toStream()) {
          /* drain */
        }
        await stream.completed;
        expect(stream.finalOutput).toBe("READY");
        expect(calls.invoke).toBe(REPEATED_CALL_LIMIT);
        expect(JSON.stringify(model.requests.at(-1)!.input)).toContain(REPEATED_CALL_NOTICE);
      } finally {
        await prepared.close();
      }
    });
  }
}
