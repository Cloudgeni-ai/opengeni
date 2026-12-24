import { expect, test } from "bun:test";
import {
  Agent,
  RunContext,
  mcpToFunctionTool,
  type AgentOutputItem,
  type FunctionTool,
  type MCPServer,
} from "@openai/agents";
import { ScriptedModel, functionCall } from "@opengeni/testing/scripted-model";
import { testSettings } from "@opengeni/testing/settings";
import { agentToolView } from "../src/agent-tool-view";
import {
  buildOpenGeniAgent,
  prefixedMcpToolName,
  prepareAgentTools,
  runAgentStream,
  type ConnectorActionPolicyHooks,
} from "../src/index";
import { installRepeatedToolCallGuard } from "../src/repeated-tool-call-guard";
import type { ApprovalCapableAgent } from "../src/tools/approval-hooks";
import { installMcpToolWrapper } from "../src/tools/mcp-tool-wrappers";
import { isUnbuiltTool, onDemandMcpTool } from "../src/tools/on-demand-tool";

// A listed MCP tool is a stand-in until something needs the runnable tool.
// These tests hold it against the SDK's own tool: same request, same approval,
// same result, same error text.

type AnyTool = FunctionTool<any, any, any>;

const nested = {
  type: "object",
  properties: {
    id: { type: "string", description: "Record id" },
    options: { type: "object", properties: { deep: { type: "boolean" } } },
  },
  required: ["id"],
};
const descriptors = [
  { name: "loose", description: "Loose", inputSchema: nested },
  {
    name: "closed",
    description: "Closed",
    inputSchema: { ...nested, additionalProperties: false },
  },
  // The SDK converts an open schema to a strict one, with a deep copy.
  { name: "open", description: "Open", inputSchema: { ...nested, additionalProperties: true } },
  { name: "bare", inputSchema: { type: "object" } },
  { name: "with-hyphen", description: "The SDK renames this one", inputSchema: nested },
] as Parameters<typeof mcpToFunctionTool>[0][];

function plainServer(overrides: Partial<MCPServer> = {}): MCPServer {
  return {
    name: "plain",
    cacheToolsList: false,
    connect: async () => {},
    close: async () => {},
    listTools: async () => descriptors,
    callTool: async (name: string, args: unknown) => [
      { type: "text", text: `${name} ${JSON.stringify(args)}` },
    ],
    invalidateToolsCache: async () => {},
    ...overrides,
  } as unknown as MCPServer;
}

const requestFields = (tool: AnyTool) =>
  JSON.stringify([
    tool.type,
    tool.name,
    tool.description,
    tool.parameters,
    tool.strict,
    tool.deferLoading,
  ]);

for (const strict of [false, true]) {
  test(`a stand-in shows a request what the SDK's tool shows (convertSchemasToStrict: ${strict})`, () => {
    for (const descriptor of descriptors) {
      const eager = mcpToFunctionTool(descriptor, plainServer(), strict) as AnyTool;
      const listed = onDemandMcpTool(descriptor, plainServer(), strict, {}) as AnyTool;
      const kept = descriptor.name !== "with-hyphen";
      expect(isUnbuiltTool(listed)).toBe(kept);
      expect(requestFields(listed)).toBe(requestFields(eager));
      // Reading them built nothing, and every tool of one schema shares one copy.
      expect(isUnbuiltTool(listed)).toBe(kept);
      const again = onDemandMcpTool(descriptor, plainServer(), strict, {}) as AnyTool;
      if (kept) expect(again.parameters).toBe(listed.parameters);
      const shown = listed.parameters;
      expect(Object.keys(listed)).toEqual(Object.keys(eager));
      expect(isUnbuiltTool(listed)).toBe(false);
      expect(requestFields(listed)).toBe(requestFields(eager));
      if (kept) expect(listed.parameters).toBe(shown);
      expect(Object.getPrototypeOf(listed)).toBe(Object.prototype);
    }
  });
}

test("anything a stand-in does not answer itself comes from the runnable tool", () => {
  const make = () => onDemandMcpTool(descriptors[0]!, plainServer(), false, {}) as AnyTool;
  const spread = { ...make() };
  expect(typeof spread.invoke).toBe("function");
  expect(typeof spread.needsApproval).toBe("function");
  expect("invoke" in make()).toBe(true);
  expect((make() as Record<string, unknown>).noSuchKey).toBeUndefined();

  const deferred = make();
  deferred.deferLoading = true;
  expect(isUnbuiltTool(deferred)).toBe(true);
  expect({ ...deferred }.deferLoading).toBe(true);
  deferred.deferLoading = false;
  expect(deferred.deferLoading).toBe(false);

  const changed = make() as AnyTool & { exclusiveExecution?: boolean };
  changed.exclusiveExecution = true;
  expect({ ...changed }.exclusiveExecution).toBe(true);
  delete changed.exclusiveExecution;
  expect("exclusiveExecution" in changed).toBe(false);
});

test("wrappers apply in install order, once per tool, with state per agent and clone", async () => {
  const agent = new Agent({
    name: "a",
    mcpServers: [plainServer()],
    mcpConfig: { functionToolFactory: onDemandMcpTool },
  });
  const built: string[] = [];
  let instances = 0;
  for (const label of ["inner", "outer"]) {
    installMcpToolWrapper(agent as unknown as ApprovalCapableAgent, () => {
      const instance = ++instances;
      return () => (tool) => {
        built.push(`${label}${instance}:${tool.name}`);
        const invoke = tool.invoke.bind(tool);
        return { ...tool, invoke: async (...args) => `${label}(${await text(invoke(...args))})` };
      };
    });
  }
  const listed = await list(agent);
  expect(built).toEqual(["inner1:with_hyphen", "outer2:with_hyphen"]);
  built.length = 0;
  const call = async (tool: AnyTool) =>
    await tool.invoke(new RunContext(), '{"id":"1"}', {} as never);
  expect(await call(listed.get("loose")!)).toBe('outer(inner(loose {"id":"1"}))');
  expect(await call(listed.get("loose")!)).toBe('outer(inner(loose {"id":"1"}))');
  expect(built).toEqual(["inner1:loose", "outer2:loose"]);
  built.length = 0;
  const cloned = await list(agent.clone({}).clone({}));
  await call(cloned.get("closed")!);
  expect(built.filter((entry) => entry.endsWith(":closed"))).toEqual([
    "inner5:closed",
    "outer6:closed",
  ]);
});

test("a searched tool's agent view stays one object and unbuilt until its call", async () => {
  const agent = new Agent({ name: "a" });
  installRepeatedToolCallGuard(agent);
  const listed = onDemandMcpTool(descriptors[0]!, plainServer(), false, {}) as AnyTool;
  const view = agentToolView(agent, listed);
  expect(isUnbuiltTool(listed)).toBe(true);
  expect(isUnbuiltTool(view)).toBe(true);
  expect(requestFields(view)).toBe(requestFields(listed));
  expect(agentToolView(agent, listed)).toBe(view);
  expect(agentToolView(agent, view)).toBe(view);
  expect(await text(view.invoke(new RunContext(), '{"id":"1"}', {} as never))).toBe(
    'loose {"id":"1"}',
  );
  expect(agentToolView(agent, listed)).toBe(view);

  // A tool the runner's list already wrapped keeps that object.
  const running = onDemandMcpTool(descriptors[1]!, plainServer(), false, {}) as AnyTool;
  void running.invoke;
  expect(agentToolView(agent, running)).toBe(agentToolView(agent, running));
});

async function text(result: unknown): Promise<string> {
  const value = (await result) as string | { text?: string };
  return typeof value === "string" ? value : (value.text ?? JSON.stringify(value));
}

async function list(agent: Agent<any, any>): Promise<Map<string, AnyTool>> {
  const tools = await agent.getMcpTools(new RunContext());
  return new Map(tools.flatMap((tool) => (tool.type === "function" ? [[tool.name, tool]] : [])));
}

// ---- Every wrapper of a built agent, on the SDK's tools and on stand-ins.

const serverId = "records";
const model = (name: string) => prefixedMcpToolName(serverId, name);

async function builtAgent(eager: boolean, options: Record<string, unknown> = {}) {
  const log: unknown[] = [];
  const withdrawn = new Set<string>();
  const decision = { value: "ask" as "ask" | "allow" | "block" };
  const hooks: ConnectorActionPolicyHooks = {
    prepare: async (call) => {
      log.push(["prepare", call]);
      return { managed: true, decision: decision.value };
    },
    begin: async (call) => {
      log.push(["begin", call]);
      return { allowed: decision.value !== "block", managed: true, requestId: "request" } as never;
    },
    complete: async (...args) => {
      log.push(["complete", args]);
    },
  };
  const server = plainServer({
    name: serverId,
    listTools: async () => [
      ...descriptors.slice(0, 4),
      { name: "failing", description: "Fails", inputSchema: nested } as never,
      { name: "asking", description: "Asks", inputSchema: nested } as never,
    ],
    callTool: async (name: string, args: unknown) => {
      log.push(["call", name, args]);
      if (withdrawn.has(name)) throw new Error(`MCP error -32602: Tool ${name} not found`);
      if (name === "failing") throw new Error("the provider refused");
      return [{ type: "text", text: `${name} ran` }] as never;
    },
  });
  const config = {
    id: serverId,
    name: "Records",
    url: "https://records.invalid/mcp",
    cacheToolsList: false,
    requireApproval: ["asking"],
  };
  const settings = testSettings({
    sandboxBackend: "none",
    lazyToolSearchEnabled: true,
    codexToolSearchEnabled: true,
    mcpServers: [config],
  });
  const prepared = await prepareAgentTools(settings, [{ kind: "mcp", id: serverId }], {
    accountId: "11111111-1111-4111-8111-111111111111",
    workspaceId: "22222222-2222-4222-8222-222222222222",
    sessionId: "33333333-3333-4333-8333-333333333333",
    turnId: "44444444-4444-4444-8444-444444444444",
    attemptId: "55555555-5555-4555-8555-555555555555",
    executionGeneration: 1,
    connectorActionPolicy: hooks,
    localMcpServers: [{ id: serverId, server, resolvedConnectionId: "connection" }],
  });
  const agent = buildOpenGeniAgent(settings, [], {
    mcpServers: prepared.mcpServers,
    resolvedMcpConnectionIds: prepared.resolvedMcpConnectionIds,
    connectorActionPolicy: hooks,
    skillCatalog: [],
    ...options,
  } as never) as Agent<any, any>;
  if (eager) {
    const { functionToolFactory: _factory, ...rest } = agent.mcpConfig;
    agent.mcpConfig = rest;
  }
  return { agent, decision, log, prepared, settings, withdrawn };
}

type Built = Awaited<ReturnType<typeof builtAgent>>;

/** What a call by the runner does: ask for approval, then run. */
async function runCall(built: Built, tool: AnyTool, input: string, callId = "call-1") {
  const attempt = async (run: () => Promise<unknown>) => {
    try {
      return { value: await run() };
    } catch (error) {
      return { error: String(error) };
    }
  };
  let parsed: unknown;
  try {
    parsed = JSON.parse(input);
  } catch {
    parsed = undefined;
  }
  return {
    needsApproval: await attempt(async () =>
      parsed === undefined
        ? "unparsed"
        : await tool.needsApproval(new RunContext(), parsed as never, callId),
    ),
    output: await attempt(async () =>
      tool.invoke(new RunContext(), input, { toolCall: { callId, name: tool.name } } as never),
    ),
  };
}

const scenarios: Record<string, (built: Built, tools: Map<string, AnyTool>) => Promise<unknown>> = {
  "an ordinary call": (built, tools) => runCall(built, tools.get(model("closed"))!, '{"id":"1"}'),
  "an open schema": (built, tools) =>
    runCall(built, tools.get(model("open"))!, '{"id":"1","options":null}'),
  "arguments the schema rejects": (built, tools) =>
    runCall(built, tools.get(model("closed"))!, "{}"),
  "malformed JSON": (built, tools) => runCall(built, tools.get(model("closed"))!, "{"),
  "a call without an id": (built, tools) =>
    runCall(built, tools.get(model("closed"))!, '{"id":"1"}', null as never),
  "a provider error": (built, tools) => runCall(built, tools.get(model("failing"))!, '{"id":"1"}'),
  "a tool that asks": (built, tools) => runCall(built, tools.get(model("asking"))!, '{"id":"1"}'),
  "a blocked tool": (built, tools) => {
    built.decision.value = "block";
    return runCall(built, tools.get(model("asking"))!, '{"id":"1"}');
  },
  "an allowed tool": (built, tools) => {
    built.decision.value = "allow";
    return runCall(built, tools.get(model("asking"))!, '{"id":"1"}');
  },
  "a tool withdrawn between the request and the call": (built, tools) => {
    built.withdrawn.add("closed").add("asking");
    return Promise.all([
      runCall(built, tools.get(model("closed"))!, '{"id":"1"}'),
      runCall(built, tools.get(model("asking"))!, '{"id":"1"}', "call-2"),
    ]);
  },
  "a server closed between the request and the call": async (built, tools) => {
    await built.prepared.close();
    return await runCall(built, tools.get(model("closed"))!, '{"id":"1"}');
  },
};

for (const [name, scenario] of Object.entries(scenarios)) {
  for (const [mode, options] of Object.entries({
    attended: {},
    unattended: { unattendedNow: true },
    approved: { approvedToolCallIds: ["call-1", "call-2"] },
  })) {
    test(`${name} is the same as with the SDK's tools (${mode})`, async () => {
      const outcomes: unknown[] = [];
      for (const eager of [true, false]) {
        const built = await builtAgent(eager, options);
        try {
          // The runner lists tools on a clone.
          const tools = await list(built.agent.clone({}));
          expect([...tools.values()].some(isUnbuiltTool)).toBe(!eager);
          outcomes.push({ outcome: await scenario(built, tools), log: built.log });
        } finally {
          await built.prepared.close();
        }
      }
      expect(outcomes[1]).toEqual(outcomes[0]);
      expect(JSON.stringify(outcomes[1])).toBe(JSON.stringify(outcomes[0]));
    });
  }
}

test("each agent instance keeps one object per listed tool through its turn", async () => {
  const built = await builtAgent(false);
  try {
    const clone = built.agent.clone({});
    const step = await list(clone);
    const next = await list(clone);
    const original = await list(built.agent);
    expect([...next.keys()]).toEqual([...step.keys()]);
    for (const [name, tool] of next) {
      expect(tool).toBe(step.get(name)!);
      // Approval state belongs to one instance, so its tools do too.
      expect(tool).not.toBe(original.get(name)!);
    }
  } finally {
    await built.prepared.close();
  }
});

for (const transport of ["codex_native", "openai_native", "generic_dispatch"] as const) {
  test(`${transport}: a whole turn sends the same requests and builds only what it uses`, async () => {
    const turns: string[] = [];
    let unbuilt = 0;
    for (const eager of [true, false]) {
      const built = await builtAgent(eager, {
        lazyToolTransport: transport,
        toolPreparationReady: Promise.resolve(),
      });
      built.decision.value = "allow";
      try {
        const known = model("closed");
        const search = (
          transport === "generic_dispatch"
            ? functionCall("tool_search", { query: "", names: [known] }, "search")
            : {
                type: "tool_search_call",
                call_id: "search",
                execution: "client",
                status: "completed",
                arguments: { query: "", names: [known] },
              }
        ) as AgentOutputItem;
        const scripted = new ScriptedModel([
          { output: [search] },
          { output: [functionCall(known, { id: "1" }, "known")] },
          { output: [functionCall(model("nowhere"), { id: "1" }, "unknown")] },
          { outputText: "READY" },
        ]);
        const agent = built.agent.clone({ model: scripted });
        if (!eager) {
          const listMcpTools = agent.getMcpTools.bind(agent);
          agent.getMcpTools = async (context) => {
            const tools = await listMcpTools(context);
            unbuilt += tools.filter(isUnbuiltTool).length;
            return tools;
          };
        }
        const stream = await runAgentStream(agent, "Look it up", built.settings);
        for await (const _event of stream.toStream()) {
          /* drain */
        }
        await stream.completed;
        expect(stream.finalOutput).toBe("READY");
        expect(built.log.filter((entry) => (entry as string[])[0] === "call")).toHaveLength(1);
        turns.push(
          JSON.stringify(
            scripted.requests.map(({ input, tools, systemInstructions, modelSettings }) => ({
              input,
              tools,
              systemInstructions,
              modelSettings,
            })),
          ),
        );
      } finally {
        await built.prepared.close();
      }
    }
    expect(turns[1]).toBe(turns[0]!);
    expect(unbuilt).toBeGreaterThan(0);
  });
}
