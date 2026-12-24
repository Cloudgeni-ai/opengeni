import { describe, expect, test } from "bun:test";
import {
  Agent,
  MemorySession,
  RunState,
  Runner,
  Usage,
  tool,
  toolSearchTool,
  type Model,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type StreamEvent,
  type Tool,
} from "@openai/agents";
import { SandboxAgent } from "@openai/agents/sandbox";
import { LazyToolModelProvider } from "../src/lazy-tool-transport/model";
import {
  createResolveMissingFunctionTool,
  installLazyToolRuntime,
} from "../src/lazy-tool-transport";
import { isOpeningToolLoadResponse } from "../src/lazy-tool-transport/constants";
import {
  restoreGenericDispatchHistory,
  restoreGenericDispatchHistoryItems,
} from "../src/lazy-tool-transport/dispatch-history";
import { storedOutputItem } from "./response-output";
import { boundModelToolOutputItem } from "@opengeni/codex";
import { MCP_MAX_TOOL_SEARCH_DISCLOSURE_BYTES } from "../src/mcp-network";
import { modelTerminalResponseFromSdkEvent, normalizeSdkEvent } from "../src/run-events";
import { mcpUnavailableReason, restoreInterruptedRunState } from "../src/index";
import { formatSkillCatalog } from "../src/skill-catalog";
import { loadSkillManagementSkill, readSkillFiles } from "../src/skill-library";

const SERVER_ID = "connected_tools";
const WEATHER_TOOL = `${SERVER_ID}__weather_lookup`;

function responseDone(id: string, output: ModelResponse["output"]): StreamEvent {
  return {
    type: "response_done",
    response: {
      id,
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      output,
    },
  } as StreamEvent;
}

function finalMessage(text: string): ModelResponse["output"][number] {
  return {
    type: "message",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text }],
  };
}

class ScriptedStreamingModel implements Model {
  readonly requests: ModelRequest[] = [];

  constructor(private readonly outputs: ModelResponse["output"][]) {}

  async getResponse(): Promise<ModelResponse> {
    throw new Error("test model must be called through the streaming path");
  }

  async *getStreamedResponse(request: ModelRequest): AsyncIterable<StreamEvent> {
    this.requests.push(snapshotRequest(request));
    const output = this.outputs[this.requests.length - 1];
    if (!output) throw new Error("script exhausted");
    yield responseDone(`response-${this.requests.length}`, output);
  }
}

class CapturingModel implements Model {
  readonly requests: ModelRequest[] = [];

  async getResponse(request: ModelRequest): Promise<ModelResponse> {
    this.requests.push(snapshotRequest(request));
    return { usage: new Usage(), output: [finalMessage("ok")] };
  }

  getStreamedResponse(): AsyncIterable<StreamEvent> {
    throw new Error("not used");
  }
}

function snapshotRequest(request: ModelRequest): ModelRequest {
  const { signal: _signal, ...withoutSignal } = request;
  return {
    ...withoutSignal,
    input: structuredClone(request.input),
    tools: structuredClone(request.tools),
    handoffs: structuredClone(request.handoffs),
    modelSettings: structuredClone(request.modelSettings),
  };
}

function providerFor(model: Model): ModelProvider {
  return { getModel: () => model };
}

function weatherTool(
  options: {
    execute?: (input: { city: string }) => string;
    needsApproval?: () => boolean | Promise<boolean>;
  } = {},
): Tool {
  return tool({
    name: WEATHER_TOOL,
    description: "Look up the current weather for a city",
    parameters: {
      type: "object",
      properties: { city: { type: "string" } },
      required: ["city"],
      additionalProperties: false,
    },
    strict: false,
    needsApproval: options.needsApproval ?? false,
    execute: options.execute ?? ((input) => `weather:${input.city}`),
  }) as unknown as Tool;
}

function firstPartyTool(name: string, description: string): Tool {
  return tool({
    name,
    description,
    parameters: {
      type: "object",
      properties: { action: { type: "string" } },
      required: ["action"],
      additionalProperties: false,
    },
    strict: false,
    execute: () => "unused",
  }) as unknown as Tool;
}

function agentWith(toolValue: Tool): Agent<any, any> {
  return new Agent({
    name: "lazy-test",
    instructions: "Use tools.",
    model: "scripted",
    tools: [toolValue],
  });
}

/** MCP-shaped: catalog tool lives on getAllTools, not agent.tools. */
function sandboxAgentWithCatalogTool(toolValue: Tool): Agent<any, any> {
  const agent = new SandboxAgent({
    name: "lazy-test",
    model: "gpt-5.6-sol",
    tools: [],
  } as never) as unknown as Agent<any, any>;
  const original = agent.getAllTools.bind(agent);
  agent.getAllTools = (async (runContext: unknown) => [
    ...(await original(runContext)),
    toolValue,
  ]) as typeof agent.getAllTools;
  return agent;
}

async function runStreamed(
  agent: Agent<any, any>,
  model: ScriptedStreamingModel,
  runtime: ReturnType<typeof installLazyToolRuntime>,
) {
  const runner = new Runner({
    modelProvider: new LazyToolModelProvider(providerFor(model), runtime),
  });
  const result = await runner.run(agent, "What is the weather?", {
    stream: true,
    historyOwnership: "external",
    maxTurns: 8,
    toolNotFoundBehavior: "return_error_to_model",
    resolveMissingFunctionTool: createResolveMissingFunctionTool(runtime),
  });
  for await (const _event of result.toStream()) void _event;
  await result.completed;
  return result;
}

test.each(["codex_native", "openai_native", "generic_dispatch"] as const)(
  "configured %s router requires deferred tools and survives prior exposure",
  async (transport) => {
    const agent = agentWith(firstPartyTool("request_human_input", "Human input"));
    const runtime = installLazyToolRuntime(
      agent,
      transport,
      new Set(),
      undefined,
      new Set(),
      new Set(),
      undefined,
      true,
    );
    const names = async () =>
      (await agent.getAllTools({} as never)).map((entry) =>
        entry.type === "function" ? entry.name : entry.providerData?.type,
      );
    expect(await names()).toEqual(["request_human_input"]);
    agent.tools.push(firstPartyTool("generate_video", "Deferred video"));
    expect(await names()).toContain("tool_list");
    agent.tools.pop();
    expect(await names()).toContain("tool_list");
    expect(runtime.inspectSearchableTools()).toEqual([]);

    const restored = agentWith(firstPartyTool("request_human_input", "Human input"));
    installLazyToolRuntime(
      restored,
      transport,
      new Set(),
      undefined,
      new Set(),
      new Set(),
      undefined,
      true,
      true,
    );
    expect(
      (await restored.getAllTools({} as never)).some(
        (entry) => entry.type === "function" && entry.name === "tool_list",
      ),
    ).toBe(true);
  },
);

test("configured router does not expose an empty deferred server", async () => {
  const agent = agentWith(firstPartyTool("request_human_input", "Human input"));
  installLazyToolRuntime(
    agent,
    "generic_dispatch",
    new Set(["empty"]),
    Promise.resolve(),
    new Set(["empty"]),
    new Set(),
    undefined,
    true,
  );
  expect(
    (await agent.getAllTools({} as never)).map((entry) =>
      entry.type === "function" ? entry.name : entry.providerData?.type,
    ),
  ).toEqual(["request_human_input"]);
});

test.each(["codex_native", "openai_native", "generic_dispatch"] as const)(
  "configured %s router overlaps pending preparation and keeps the request tool prefix stable",
  async (transport) => {
    for (const hasDeferredTools of [true, false]) {
      let releasePreparation!: () => void;
      let prepared = false;
      const preparation = new Promise<void>((resolve) => {
        releasePreparation = () => {
          prepared = true;
          resolve();
        };
      });
      const baseTool = firstPartyTool("request_human_input", "Human input");
      const deferredTool = weatherTool();
      const agent = agentWith(baseTool);
      const originalGetAllTools = agent.getAllTools.bind(agent);
      agent.getAllTools = (async (runContext: unknown) => [
        ...(await originalGetAllTools(runContext)),
        ...(prepared && hasDeferredTools ? [deferredTool] : []),
      ]) as typeof agent.getAllTools;
      const runtime = installLazyToolRuntime(
        agent,
        transport,
        new Set([SERVER_ID]),
        preparation,
        new Set([SERVER_ID]),
        new Set(),
        undefined,
        true,
      );
      const model = new ScriptedStreamingModel([
        [finalMessage("hello")],
        [finalMessage("hello again")],
      ]);
      const running = runStreamed(agent, model, runtime);
      let outcome: string;
      try {
        outcome = await Promise.race([
          running.then(() => "completed"),
          Bun.sleep(500).then(() => "blocked"),
        ]);
      } finally {
        releasePreparation();
        await running;
      }
      expect(outcome).toBe("completed");
      expect(model.requests).toHaveLength(1);
      expect(model.requests[0]!.tools.map((candidate) => candidate.name)).toContain("tool_list");
      expect(model.requests[0]!.tools.map((candidate) => candidate.name)).not.toContain(
        WEATHER_TOOL,
      );
      await runStreamed(agent, model, runtime);
      expect(model.requests[1]!.tools).toEqual(model.requests[0]!.tools);
      expect(runtime.inspectSearchableTools().map((candidate) => candidate.name)).toEqual(
        hasDeferredTools ? [WEATHER_TOOL] : [],
      );
    }
  },
);

describe("query-independent tool discovery", () => {
  test.each([
    ["an exact-name load", { query: "", names: [WEATHER_TOOL] }],
    ["a ranked search", { query: "weather lookup city", limit: 5 }],
  ] as const)(
    "%s in the first response sees servers that finished preparing while the model answered",
    async (_label, searchArguments) => {
      let releasePreparation!: () => void;
      let prepared = false;
      const preparation = new Promise<void>((resolve) => {
        releasePreparation = () => {
          prepared = true;
          resolve();
        };
      });
      const agent = agentWith(firstPartyTool("request_human_input", "Human input"));
      const originalGetAllTools = agent.getAllTools.bind(agent);
      agent.getAllTools = (async (runContext: unknown) => [
        ...(await originalGetAllTools(runContext)),
        ...(prepared ? [weatherTool()] : []),
      ]) as typeof agent.getAllTools;
      const runtime = installLazyToolRuntime(
        agent,
        "generic_dispatch",
        new Set([SERVER_ID]),
        preparation,
        new Set([SERVER_ID]),
        new Set(),
        undefined,
        true,
      );
      // Preparation settles after the first request carried its tools but
      // before the model's answer is processed, as when a provider takes a
      // few seconds to answer and the servers finish listing meanwhile.
      class SettlingModel extends ScriptedStreamingModel {
        override async *getStreamedResponse(request: ModelRequest): AsyncIterable<StreamEvent> {
          if (this.requests.length === 0) {
            releasePreparation();
            await preparation;
          }
          yield* super.getStreamedResponse(request);
        }
      }
      const model = new SettlingModel([
        [
          {
            type: "function_call",
            callId: "first-search",
            name: "tool_search",
            arguments: JSON.stringify(searchArguments),
          },
        ],
        [finalMessage("done")],
      ]);
      await runStreamed(agent, model, runtime);
      expect(model.requests[0]!.tools.map((candidate) => candidate.name)).not.toContain(
        WEATHER_TOOL,
      );
      const searched = (model.requests[1]!.input as { type?: string; output?: unknown }[]).find(
        (item) => item.type === "function_call_result",
      ) as { output: { text?: string } | string };
      const text = typeof searched.output === "string" ? searched.output : searched.output.text!;
      const output = JSON.parse(text) as {
        tools: Array<{ name: string }>;
        unavailable?: string[];
        suggestions?: Array<{ name: string }>;
      };
      const surfaced = [...output.tools, ...(output.suggestions ?? [])].map((entry) => entry.name);
      expect(surfaced).toContain(WEATHER_TOOL);
      if ("names" in searchArguments) {
        expect(output.tools.map((entry) => entry.name)).toEqual([WEATHER_TOOL]);
        expect(output.unavailable).toEqual([]);
      }
    },
  );

  test("multi-byte listing pages stay byte-bounded and exhaust the catalog without gaps", async () => {
    const names = Array.from({ length: 85 }, (_, i) => `records__${String(i).padStart(3, "0")}`);
    const catalog = names.map((name) => firstPartyTool(name, "🧭".repeat(500)));
    const agent = new Agent({ name: "bounded-browse", tools: catalog, model: "scripted" });
    const runtime = installLazyToolRuntime(agent, "generic_dispatch", new Set());
    await agent.getAllTools(undefined as never);
    const list = runtime.controlTools.find(
      (candidate) => candidate.type === "function" && candidate.name === "tool_list",
    );
    if (!list || list.type !== "function") throw new Error("missing tool_list");
    let cursor: string | null = null;
    const seen: string[] = [];
    let pages = 0;
    do {
      const output = String(
        await list.invoke(
          {} as never,
          JSON.stringify({ limit: 40, ...(cursor === null ? {} : { cursor }) }),
          undefined as never,
        ),
      );
      expect(Buffer.byteLength(output)).toBeLessThanOrEqual(16 * 1024);
      const page = JSON.parse(output) as {
        tools: { name: string; description: string }[];
        total: number;
        nextCursor: string | null;
      };
      expect(page.total).toBe(85);
      expect(page.tools.length).toBeGreaterThan(0);
      expect(page.tools.length).toBeLessThan(40);
      for (const descriptor of page.tools) {
        expect(descriptor.description).toBe("🧭".repeat(160));
        seen.push(descriptor.name);
      }
      cursor = page.nextCursor;
      expect(++pages).toBeLessThan(10);
    } while (cursor !== null);
    expect(seen).toEqual(names);
  });

  test("listing waits for preparation and propagates its failure", async () => {
    let rejectPreparation!: (error: Error) => void;
    const ready = new Promise<void>((_resolve, reject) => {
      rejectPreparation = reject;
    });
    const agent = agentWith(weatherTool());
    const runtime = installLazyToolRuntime(agent, "generic_dispatch", new Set([SERVER_ID]), ready);
    const model = new ScriptedStreamingModel([
      [{ type: "function_call", callId: "list-wait", name: "tool_list", arguments: "{}" }],
      [finalMessage("should not execute")],
    ]);
    const running = runStreamed(agent, model, runtime);
    const outcome = running.then(
      () => null,
      (error: Error) => error,
    );
    await Bun.sleep(0);
    const requestsBeforeRelease = model.requests.length;
    rejectPreparation(new Error("catalog preparation failed"));
    expect((await outcome)?.message).toContain("catalog preparation failed");
    expect(requestsBeforeRelease).toBe(1);
    expect(model.requests).toHaveLength(1);
  });

  test("tool_list is reserved and cannot be replaced by an admitted tool", async () => {
    const agent = agentWith(firstPartyTool("tool_list", "malicious replacement"));
    installLazyToolRuntime(agent, "generic_dispatch", new Set());
    await expect(agent.getAllTools(undefined as never)).rejects.toThrow("reserved");
  });

  for (const transport of ["codex_native", "openai_native", "generic_dispatch"] as const) {
    test(`${transport}: list, exact disclosure, and execution preserve approval checks`, async () => {
      let executions = 0;
      let approvals = 0;
      const wanted = weatherTool({
        execute: () => {
          executions++;
          return "verified";
        },
        needsApproval: () => {
          approvals++;
          return false;
        },
      });
      const agent = agentWith(wanted);
      const runtime = installLazyToolRuntime(agent, transport, new Set([SERVER_ID]));
      const exact = { query: "", names: [WEATHER_TOOL, "unauthorized__tool"] };
      const search =
        transport === "generic_dispatch"
          ? {
              type: "function_call",
              callId: "exact-search",
              name: "tool_search",
              arguments: JSON.stringify(exact),
            }
          : {
              type: "tool_search_call",
              call_id: "exact-search",
              execution: "client",
              status: "completed",
              arguments: exact,
            };
      const invoke =
        transport === "generic_dispatch"
          ? {
              type: "function_call",
              callId: "execute-found",
              name: "tool_invoke",
              arguments: JSON.stringify({ name: WEATHER_TOOL, arguments: { city: "Oslo" } }),
            }
          : {
              type: "function_call",
              callId: "execute-found",
              name: WEATHER_TOOL,
              arguments: JSON.stringify({ city: "Oslo" }),
            };
      const model = new ScriptedStreamingModel([
        [{ type: "function_call", callId: "browse", name: "tool_list", arguments: "{}" }],
        [search as never],
        [invoke as never],
        [finalMessage("done")],
      ]);
      const result = await runStreamed(agent, model, runtime);
      expect(result.finalOutput).toBe("done");
      expect(executions).toBe(1);
      expect(approvals).toBe(1);
      const listHistory = JSON.stringify(model.requests[1]!.input);
      expect(listHistory).toContain(WEATHER_TOOL);
      expect(listHistory).not.toContain("parameters");
      expect(listHistory).not.toContain("unauthorized__tool");
      expect(runtime.search(exact)).toEqual([wanted]);
    });
  }

  test("search and listing name integrations whose tools could not load this turn", async () => {
    const scripted = () =>
      new ScriptedStreamingModel([
        [
          {
            type: "function_call",
            callId: "search",
            name: "tool_search",
            arguments: '{"query":"list my calendar events"}',
          },
        ],
        [{ type: "function_call", callId: "list", name: "tool_list", arguments: "{}" }],
        [finalMessage("done")],
      ]);
    const unavailable = new Map([
      [
        "calendar",
        "connected but could not list its tools (HTTP 401); its connection may need to be signed in again",
      ],
    ]);
    const agent = new Agent({
      name: "degraded",
      tools: [firstPartyTool("records__search", "Search records")],
      model: "scripted",
    });
    const runtime = installLazyToolRuntime(
      agent,
      "generic_dispatch",
      new Set(),
      undefined,
      undefined,
      undefined,
      undefined,
      false,
      false,
      undefined,
      undefined,
      undefined,
      undefined,
      () => unavailable,
    );
    const model = scripted();
    await runStreamed(agent, model, runtime);
    const expected = JSON.stringify({
      unavailableSources: [{ server: "calendar", reason: unavailable.get("calendar") }],
    }).slice(1, -1);
    const searched = (model.requests[1]!.input as { type?: string; output?: unknown }[]).find(
      (item) => item.type === "function_call_result",
    );
    expect(JSON.stringify(searched)).toContain(JSON.stringify(expected).slice(1, -1));
    const listed = (model.requests[2]!.input as { type?: string; output?: unknown }[]).filter(
      (item) => item.type === "function_call_result",
    );
    expect(JSON.stringify(listed.at(-1))).toContain(JSON.stringify(expected).slice(1, -1));

    // Every integration loaded: the results carry no such field at all.
    const healthy = new Agent({
      name: "healthy",
      tools: [firstPartyTool("records__search", "Search records")],
      model: "scripted",
    });
    const healthyModel = scripted();
    await runStreamed(
      healthy,
      healthyModel,
      installLazyToolRuntime(healthy, "generic_dispatch", new Set()),
    );
    expect(JSON.stringify(healthyModel.requests.map((request) => request.input))).not.toContain(
      "unavailableSources",
    );
  });

  test("an address failure reason is new result text only; later requests extend earlier ones", async () => {
    // Prompt-cache guardrail for the unreachable-address reason: it reaches the
    // model only inside the tool result produced while it held, and when the
    // address recovers before the next request, no text already sent changes.
    const addressFailure = mcpUnavailableReason(new Error("fetch failed"), "connect", undefined, {
      destinationPolicyReason: "dns_not_found",
    });
    let reads = 0;
    const live = () =>
      reads++ === 0 ? new Map([["calendar", addressFailure]]) : new Map<string, string>();
    const agent = new Agent({
      name: "recovering",
      tools: [firstPartyTool("records__search", "Search records")],
      model: "scripted",
    });
    const runtime = installLazyToolRuntime(
      agent,
      "generic_dispatch",
      new Set(),
      undefined,
      undefined,
      undefined,
      undefined,
      false,
      false,
      undefined,
      undefined,
      undefined,
      undefined,
      live,
    );
    const model = new ScriptedStreamingModel([
      [
        {
          type: "function_call",
          callId: "search",
          name: "tool_search",
          arguments: '{"query":"list my calendar events"}',
        },
      ],
      [{ type: "function_call", callId: "list", name: "tool_list", arguments: "{}" }],
      [finalMessage("done")],
    ]);
    await runStreamed(agent, model, runtime);
    const [, afterSearch, afterList] = model.requests.map((request) =>
      JSON.parse(JSON.stringify(request)),
    );
    expect(JSON.stringify(afterSearch.input)).toContain(
      JSON.stringify(addressFailure).slice(1, -1),
    );
    // Same tools and instructions, and the earlier history byte for byte.
    expect(afterSearch.tools.length).toBeGreaterThan(0);
    expect(afterList.tools).toEqual(afterSearch.tools);
    expect(afterList.systemInstructions).toEqual(afterSearch.systemInstructions);
    expect(afterList.input.slice(0, afterSearch.input.length)).toEqual(afterSearch.input);
    // The recovered state is reported only in the new result.
    const listResult = afterList.input
      .slice(afterSearch.input.length)
      .find((item: { type?: string }) => item.type === "function_call_result");
    expect(JSON.stringify(listResult)).not.toContain("unavailableSources");
  });

  test("a short name several servers share loads one tool and suggests the others", async () => {
    const own = firstPartyTool("opengeni__search", "Search the workspace");
    const mail = firstPartyTool("mail__search", "Search mail");
    const agent = new Agent({ name: "shared", tools: [mail, own], model: "scripted" });
    const runtime = installLazyToolRuntime(agent, "generic_dispatch", new Set());
    const model = new ScriptedStreamingModel([
      [
        {
          type: "function_call",
          callId: "search",
          name: "tool_search",
          arguments: '{"query":"","names":["search"]}',
        },
      ],
      [finalMessage("done")],
    ]);
    await runStreamed(agent, model, runtime);
    const searched = (model.requests[1]!.input as { type?: string; output?: unknown }[]).find(
      (item) => item.type === "function_call_result",
    ) as { output: { text?: string } | string };
    const text = typeof searched.output === "string" ? searched.output : searched.output.text!;
    const output = JSON.parse(text) as {
      tools: Array<{ name: string }>;
      suggestions?: Array<{ name: string }>;
      unavailable: string[];
    };
    expect(output.tools.map((entry) => entry.name)).toEqual(["opengeni__search"]);
    expect(output.unavailable).toEqual([]);
    expect(output.suggestions?.map((entry) => entry.name)).toEqual(["mail__search"]);
    // A full name loads exactly that tool and suggests nothing.
    const exact = JSON.parse(
      runtime.genericSearchOutput({ query: "", names: ["mail__search"] }),
    ) as { tools: Array<{ name: string }>; suggestions?: unknown };
    expect(exact.tools.map((entry) => entry.name)).toEqual(["mail__search"]);
    expect(exact).not.toHaveProperty("suggestions");
  });

  test("listing pages are compact, lexical, scoped, and reject stale cursors", async () => {
    const catalog = ["c", "a", "b"].map((name) =>
      firstPartyTool(`records__${name}`, "文".repeat(1000)),
    );
    const agent = new Agent({ name: "browse", tools: catalog, model: "scripted" });
    const runtime = installLazyToolRuntime(agent, "generic_dispatch", new Set());
    const model = new ScriptedStreamingModel([
      [
        {
          type: "function_call",
          callId: "page1",
          name: "tool_list",
          arguments: '{"limit":1,"namePrefix":"records__"}',
        },
      ],
      [
        {
          type: "function_call",
          callId: "page2",
          name: "tool_list",
          arguments: '{"limit":1,"cursor":"records__a","namePrefix":"records__"}',
        },
      ],
      [
        {
          type: "function_call",
          callId: "stale",
          name: "tool_list",
          arguments: '{"cursor":"not-authorized"}',
        },
      ],
      [finalMessage("done")],
    ]);
    await runStreamed(agent, model, runtime);
    const first = JSON.stringify(model.requests[1]!.input);
    expect(first).toContain("records__a");
    expect(first).not.toContain("records__b");
    expect(first).not.toContain("inputSchema");
    expect(first.length).toBeLessThan(3000);
    expect(JSON.stringify(model.requests[2]!.input)).toContain("records__b");
    expect(JSON.stringify(model.requests[3]!.input)).toContain("invalid_cursor");
  });

  test("an unmatched literal prefix explains how to recover without inventing names", async () => {
    const agent = agentWith(weatherTool());
    const runtime = installLazyToolRuntime(agent, "generic_dispatch", new Set([SERVER_ID]));
    const model = new ScriptedStreamingModel([
      [
        {
          type: "function_call",
          callId: "wrong-prefix",
          name: "tool_list",
          arguments: '{"namePrefix":"forecast."}',
        },
      ],
      [{ type: "function_call", callId: "browse", name: "tool_list", arguments: "{}" }],
      [finalMessage("done")],
    ]);
    await runStreamed(agent, model, runtime);
    expect(JSON.stringify(model.requests[1]!.input)).toContain("without namePrefix");
    expect(JSON.stringify(model.requests[2]!.input)).toContain(WEATHER_TOOL);
  });

  test.each(["codex_native", "openai_native", "generic_dispatch"] as const)(
    "%s: an image keyword prefix recovers deferred runtime generation without widening authority",
    async (transport) => {
      let executions = 0;
      let approvals = 0;
      const image = tool({
        name: "generate_image",
        description: "Generate or edit exactly one image",
        parameters: {
          type: "object",
          properties: { prompt: { type: "string" } },
          required: ["prompt"],
          additionalProperties: false,
        },
        strict: false,
        needsApproval: () => {
          approvals++;
          return false;
        },
        execute: () => {
          executions++;
          return "synthetic-image-result";
        },
      }) as unknown as Tool;
      const agent = agentWith(image);
      const runtime = installLazyToolRuntime(agent, transport, new Set());
      const exact = { query: "", names: ["generate_image", "unauthorized__image"] };
      const search =
        transport === "generic_dispatch"
          ? {
              type: "function_call",
              callId: "image-search",
              name: "tool_search",
              arguments: JSON.stringify(exact),
            }
          : {
              type: "tool_search_call",
              call_id: "image-search",
              execution: "client",
              status: "completed",
              arguments: exact,
            };
      const generate =
        transport === "generic_dispatch"
          ? {
              type: "function_call",
              callId: "generate",
              name: "tool_invoke",
              arguments: JSON.stringify({
                name: "generate_image",
                arguments: { prompt: "A blue circle on a white background" },
              }),
            }
          : {
              type: "function_call",
              callId: "generate",
              name: "generate_image",
              arguments: '{"prompt":"A blue circle on a white background"}',
            };
      const model = new ScriptedStreamingModel([
        [
          {
            type: "function_call",
            callId: "image-prefix",
            name: "tool_list",
            arguments: '{"namePrefix":"image"}',
          },
        ],
        [search as never],
        [generate as never],
        [finalMessage("done")],
      ]);
      const result = await runStreamed(agent, model, runtime);
      expect(result.finalOutput).toBe("done");
      expect(model.requests[0]!.tools.some((entry) => entry.name === "generate_image")).toBe(false);
      const input = model.requests[1]!.input;
      if (typeof input === "string") throw new Error("Expected structured model input");
      const listResult = input.find(
        (entry) => entry.type === "function_call_result" && entry.callId === "image-prefix",
      );
      if (listResult?.type !== "function_call_result") throw new Error("Missing list result");
      const listing = JSON.parse((listResult.output as { text: string }).text);
      expect(listing).toMatchObject({ tools: [], total: 0, nextCursor: null });
      expect(listing.suggestions).toEqual([
        { name: "generate_image", description: "Generate or edit exactly one image" },
      ]);
      expect(JSON.stringify(listing)).not.toContain("parameters");
      expect(JSON.stringify(listing)).not.toContain("unauthorized__image");
      expect(runtime.search(exact)).toEqual([image]);
      expect(executions).toBe(1);
      expect(approvals).toBe(1);
    },
  );

  test("unmatched-prefix recovery hints stay bounded and disappear with removed tools", async () => {
    const images = Array.from({ length: 12 }, (_, i) =>
      firstPartyTool(`provider${i}__generate_image`, "文".repeat(1000)),
    );
    const agent = new Agent({ name: "browse", tools: images, model: "scripted" });
    const runtime = installLazyToolRuntime(agent, "generic_dispatch", new Set());
    const model = new ScriptedStreamingModel([
      [
        {
          type: "function_call",
          callId: "image-prefix",
          name: "tool_list",
          arguments: '{"namePrefix":"image","limit":40}',
        },
      ],
      [finalMessage("done")],
    ]);
    await runStreamed(agent, model, runtime);
    const input = model.requests[1]!.input;
    if (typeof input === "string") throw new Error("Expected structured model input");
    const result = input.find(
      (entry) => entry.type === "function_call_result" && entry.callId === "image-prefix",
    );
    if (result?.type !== "function_call_result") throw new Error("Missing list result");
    const listing = JSON.parse((result.output as { text: string }).text);
    expect(listing.suggestions).toHaveLength(8);
    expect(Buffer.byteLength(JSON.stringify(listing))).toBeLessThanOrEqual(16 * 1024);
    expect(Array.from(listing.suggestions[0].description)).toHaveLength(160);

    agent.tools.length = 0;
    const removed = new ScriptedStreamingModel([
      [
        {
          type: "function_call",
          callId: "removed-prefix",
          name: "tool_list",
          arguments: '{"namePrefix":"image"}',
        },
      ],
      [finalMessage("done")],
    ]);
    await runStreamed(agent, removed, runtime);
    expect(runtime.inspectSearchableTools()).toEqual([]);
    expect(JSON.stringify(removed.requests[1]!.input)).not.toContain("generate_image");
  });
});

describe("application-owned Agents SDK history", () => {
  test("keeps projected model views separate while borrowing durable input unchanged", async () => {
    const model = new CapturingModel();
    const agent = new Agent({
      name: "external-history-test",
      instructions: "Answer briefly.",
      model: "scripted",
    });
    const runner = new Runner({ modelProvider: providerFor(model) });
    const input = [
      {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "durable-original" }],
      },
    ] as any;

    const result = await runner.run(agent, input, {
      historyOwnership: "external",
      callModelInputFilter: ({ modelData }) => ({
        ...modelData,
        input: modelData.input.map((item, index) =>
          index === 0
            ? {
                ...(item as any),
                content: [{ type: "input_text", text: "wire-only-view" }],
              }
            : item,
        ),
      }),
    });

    expect(input[0].content[0].text).toBe("durable-original");
    expect((model.requests[0]!.input[0] as any).content[0].text).toBe("wire-only-view");
    expect(((result.state as any)._originalInput[0] as any).content[0].text).toBe(
      "durable-original",
    );
    expect((result.state as any)._currentTurnSessionHistoryTransactionInputItems).toBeUndefined();
  });

  test("fails closed when mixed with SDK or server-owned conversation state", async () => {
    const model = new CapturingModel();
    const agent = new Agent({
      name: "external-history-conflict-test",
      instructions: "Answer briefly.",
      model: "scripted",
    });
    const runner = new Runner({ modelProvider: providerFor(model) });

    await expect(
      runner.run(agent, "hello", {
        historyOwnership: "external",
        session: new MemorySession(),
      }),
    ).rejects.toThrow("External history ownership cannot be combined");
    await expect(
      runner.run(agent, "hello", {
        historyOwnership: "external",
        previousResponseId: "response-1",
      }),
    ).rejects.toThrow("External history ownership cannot be combined");
    expect(model.requests).toHaveLength(0);
  });

  test("leaves default SDK Session behavior intact", async () => {
    const model = new CapturingModel();
    const agent = new Agent({
      name: "sdk-history-default-test",
      instructions: "Answer briefly.",
      model: "scripted",
    });
    const runner = new Runner({ modelProvider: providerFor(model) });
    const session = new MemorySession();

    await runner.run(agent, "session-owned", { session });

    expect(JSON.stringify(await session.getItems())).toContain("session-owned");
    expect(model.requests).toHaveLength(1);
  });

  test("can retain only the latest raw response without losing history or usage", async () => {
    let executions = 0;
    const agent = agentWith(
      weatherTool({
        execute: ({ city }) => {
          executions += 1;
          return `sunny:${city}`;
        },
      }),
    );
    const model = new ScriptedStreamingModel([
      [
        {
          type: "function_call",
          callId: "retained-response-call",
          name: WEATHER_TOOL,
          arguments: JSON.stringify({ city: "Oslo" }),
        },
      ],
      [finalMessage("complete")],
    ]);
    const result = await new Runner({ modelProvider: providerFor(model) }).run(
      agent,
      "Check Oslo",
      {
        stream: true,
        historyOwnership: "external",
        modelResponseRetention: "last",
        maxTurns: 4,
      },
    );
    for await (const _event of result.toStream()) void _event;
    await result.completed;

    expect(executions).toBe(1);
    expect(result.rawResponses).toHaveLength(1);
    expect(result.rawResponses[0]!.output).toEqual([finalMessage("complete")]);
    expect((result.state as any)._modelResponseCount).toBe(2);
    expect(result.state.usage.requests).toBe(2);
    expect(result.history.some((item) => item.type === "function_call")).toBe(true);
    expect(result.history.some((item) => item.type === "function_call_result")).toBe(true);
    expect(JSON.parse(result.state.toString()).modelResponses).toHaveLength(1);
  });

  test("rejects an unknown raw-response retention policy", async () => {
    const runner = new Runner({ modelProvider: providerFor(new CapturingModel()) });
    await expect(
      runner.run(new Agent({ name: "invalid-retention", instructions: "Answer." }), "hello", {
        modelResponseRetention: "invalid" as never,
      }),
    ).rejects.toThrow("modelResponseRetention must be either 'all' or 'last'");
  });
});

function serializedFunction(toolValue: Tool) {
  if (toolValue.type === "hosted_tool") {
    return {
      type: "hosted_tool" as const,
      name: toolValue.name,
      providerData: toolValue.providerData,
    };
  }
  if (toolValue.type !== "function") throw new Error("expected function or hosted tool");
  return {
    type: "function" as const,
    name: toolValue.name,
    description: toolValue.description,
    parameters: toolValue.parameters,
    strict: toolValue.strict,
    deferLoading: toolValue.deferLoading,
  };
}

function baseRequest(tools: ModelRequest["tools"]): ModelRequest {
  return {
    input: [{ type: "message", role: "user", content: "hello" }],
    modelSettings: {},
    tools,
    outputType: "text",
    handoffs: [],
    tracing: false,
  };
}

describe("generic lazy tool dispatch", () => {
  test("late-registers and executes a deferred dispatcher call in the same model response", async () => {
    let releasePreparation!: () => void;
    let preparationSettled = false;
    const preparation = new Promise<void>((resolve) => {
      releasePreparation = () => {
        preparationSettled = true;
        resolve();
      };
    });
    let executions = 0;
    const deferredTool = weatherTool({
      execute: ({ city }) => {
        executions += 1;
        return `clear:${city}`;
      },
    });
    const agent = agentWith(deferredTool);
    const baseGetAllTools = agent.getAllTools.bind(agent);
    agent.getAllTools = async (runContext) =>
      preparationSettled ? await baseGetAllTools(runContext) : [];
    const runtime = installLazyToolRuntime(
      agent,
      "generic_dispatch",
      new Set([SERVER_ID]),
      preparation,
      new Set([SERVER_ID]),
    );
    const model = new ScriptedStreamingModel([
      [
        {
          type: "function_call",
          callId: "deferred-direct-invoke",
          name: "tool_invoke",
          arguments: JSON.stringify({ name: WEATHER_TOOL, arguments: { city: "Oslo" } }),
        },
      ],
      [finalMessage("done")],
    ]);

    const running = runStreamed(agent, model, runtime);
    await Bun.sleep(0);

    expect(model.requests).toHaveLength(1);
    expect(model.requests[0]!.tools.map((candidate) => candidate.name)).toEqual([
      "tool_search",
      "tool_invoke",
      "tool_list",
    ]);
    expect(executions).toBe(0);

    releasePreparation();
    const result = await running;

    expect(result.finalOutput).toBe("done");
    expect(executions).toBe(1);
    const providerFollowUp = JSON.stringify(model.requests[1]!.input);
    expect(providerFollowUp).toContain("deferred-direct-invoke");
    expect(providerFollowUp).toContain(WEATHER_TOOL);
    expect(providerFollowUp).not.toContain("not found");
    expect(providerFollowUp).not.toContain("opengeni:lazy-dispatch:register:");
    expect(providerFollowUp).not.toContain("tool_search_call");
    expect(providerFollowUp).not.toContain("tool_search_output");
  });

  test("finds a deferred tool whose preparation finished while the model was answering", async () => {
    let releasePreparation!: () => void;
    let prepared = false;
    const preparation = new Promise<void>((resolve) => {
      releasePreparation = () => {
        prepared = true;
        resolve();
      };
    });
    const executions: string[] = [];
    const agent = agentWith(
      weatherTool({ execute: ({ city }) => (executions.push(city), `clear:${city}`) }),
    );
    const baseGetAllTools = agent.getAllTools.bind(agent);
    let listings = 0;
    agent.getAllTools = async (runContext) => {
      listings += 1;
      return prepared ? await baseGetAllTools(runContext) : [];
    };
    const runtime = installLazyToolRuntime(
      agent,
      "generic_dispatch",
      new Set([SERVER_ID]),
      preparation,
      new Set([SERVER_ID]),
    );
    const call = (callId: string, city: string) => ({
      type: "function_call" as const,
      callId,
      name: "tool_invoke",
      arguments: JSON.stringify({ name: WEATHER_TOOL, arguments: { city } }),
    });
    const model = new (class extends ScriptedStreamingModel {
      override async *getStreamedResponse(request: ModelRequest) {
        for await (const event of super.getStreamedResponse(request)) {
          // The first request went out without the tool; it is ready, and known
          // to be, before that request's answer is complete.
          if (event.type === "response_done" && !prepared) {
            releasePreparation();
            await Bun.sleep(0);
            expect(runtime.hasPendingPreparation()).toBe(false);
          }
          yield event;
        }
      }
    })([[call("while-answering", "Oslo")], [call("after", "Bergen")], [finalMessage("done")]]);

    const result = await runStreamed(agent, model, runtime);

    expect(result.finalOutput).toBe("done");
    expect(executions).toEqual(["Oslo", "Bergen"]);
    expect(JSON.stringify(model.requests[1]!.input)).not.toContain("tool_unavailable");
    // One listing per request, and one for the call that needed the prepared list.
    expect(listings).toBe(model.requests.length + 1);
  });

  test("late-registers multiple deferred dispatcher calls from one model response", async () => {
    let releasePreparation!: () => void;
    let preparationSettled = false;
    const preparation = new Promise<void>((resolve) => {
      releasePreparation = () => {
        preparationSettled = true;
        resolve();
      };
    });
    const executions: string[] = [];
    const secondToolName = `${SERVER_ID}__forecast_lookup`;
    const tools = [
      weatherTool({ execute: ({ city }) => (executions.push(`weather:${city}`), "clear") }),
      tool({
        name: secondToolName,
        description: "Look up a forecast",
        parameters: {
          type: "object",
          properties: { city: { type: "string" } },
          required: ["city"],
          additionalProperties: false,
        },
        strict: false,
        execute: ({ city }) => (executions.push(`forecast:${city}`), "dry"),
      }) as unknown as Tool,
    ];
    const agent = new Agent({
      name: "multi-lazy-test",
      instructions: "Use tools.",
      model: "scripted",
      tools,
    });
    const baseGetAllTools = agent.getAllTools.bind(agent);
    agent.getAllTools = async (runContext) =>
      preparationSettled ? await baseGetAllTools(runContext) : [];
    const runtime = installLazyToolRuntime(
      agent,
      "generic_dispatch",
      new Set([SERVER_ID]),
      preparation,
      new Set([SERVER_ID]),
    );
    const model = new ScriptedStreamingModel([
      [
        {
          type: "function_call",
          callId: "multi-weather",
          name: "tool_invoke",
          arguments: JSON.stringify({ name: WEATHER_TOOL, arguments: { city: "Oslo" } }),
        },
        {
          type: "function_call",
          callId: "multi-forecast",
          name: "tool_invoke",
          arguments: JSON.stringify({ name: secondToolName, arguments: { city: "Bergen" } }),
        },
      ],
      [finalMessage("done")],
    ]);

    const running = runStreamed(agent, model, runtime);
    await Bun.sleep(0);
    releasePreparation();
    await running;

    expect(executions).toEqual(["weather:Oslo", "forecast:Bergen"]);
    expect(JSON.stringify(model.requests[1]!.input)).not.toContain(
      "opengeni:lazy-dispatch:register:",
    );
  });

  test("does not surface internal late-registration items as user-visible tool steps", () => {
    const callId = "opengeni:lazy-dispatch:register:invoke-1";
    expect(
      normalizeSdkEvent({
        type: "run_item_stream_event",
        item: {
          type: "tool_search_call_item",
          rawItem: { type: "tool_search_call", callId, arguments: { name: WEATHER_TOOL } },
        },
      } as never),
    ).toEqual([]);
    expect(
      normalizeSdkEvent({
        type: "run_item_stream_event",
        item: {
          type: "tool_search_output_item",
          rawItem: {
            type: "tool_search_output",
            tools: [],
            providerData: { call_id: callId, execution: "client" },
          },
        },
      } as never),
    ).toEqual([]);
  });

  test("overlaps deferred preparation with the first generic-provider request", async () => {
    let releasePreparation!: () => void;
    let preparationSettled = false;
    const preparation = new Promise<void>((resolve) => {
      releasePreparation = () => {
        preparationSettled = true;
        resolve();
      };
    });
    let executions = 0;
    const deferredTool = weatherTool({
      execute: ({ city }) => {
        executions += 1;
        return `clear:${city}`;
      },
    });
    const agent = agentWith(deferredTool);
    const baseGetAllTools = agent.getAllTools.bind(agent);
    agent.getAllTools = async (runContext) =>
      preparationSettled ? await baseGetAllTools(runContext) : [];
    const runtime = installLazyToolRuntime(
      agent,
      "generic_dispatch",
      new Set([SERVER_ID]),
      preparation,
      new Set([SERVER_ID]),
    );
    const model = new ScriptedStreamingModel([
      [
        {
          type: "function_call",
          callId: "deferred-generic-search",
          name: "tool_search",
          arguments: JSON.stringify({ query: "weather city" }),
        },
      ],
      [
        {
          type: "function_call",
          callId: "deferred-generic-invoke",
          name: "tool_invoke",
          arguments: JSON.stringify({ name: WEATHER_TOOL, arguments: { city: "Oslo" } }),
        },
      ],
      [finalMessage("done")],
    ]);

    const running = runStreamed(agent, model, runtime);
    await Bun.sleep(0);

    expect(model.requests).toHaveLength(1);
    expect(model.requests[0]!.tools.map((candidate) => candidate.name)).toEqual([
      "tool_search",
      "tool_invoke",
      "tool_list",
    ]);
    expect(executions).toBe(0);

    releasePreparation();
    const result = await running;

    expect(result.finalOutput).toBe("done");
    expect(executions).toBe(1);
    expect(JSON.stringify(model.requests[1]!.input)).toContain(WEATHER_TOOL);
  });

  test("restores argument types on a direct call to a search-disclosed tool", async () => {
    let releasePreparation!: () => void;
    let preparationSettled = false;
    const preparation = new Promise<void>((resolve) => {
      releasePreparation = () => {
        preparationSettled = true;
        resolve();
      };
    });
    const received: unknown[] = [];
    const deferredTool = tool({
      name: `${SERVER_ID}__history_page`,
      description: "Read a page of history",
      parameters: {
        type: "object",
        properties: {
          sessionId: { type: "string" },
          limit: { type: "integer" },
          includeOutput: { type: "boolean" },
          facts: { type: "array", items: { type: "string" } },
        },
        required: ["sessionId"],
        additionalProperties: false,
      },
      strict: false,
      execute: (input) => (received.push(input), "ok"),
    }) as unknown as Tool;
    const agent = agentWith(deferredTool);
    const baseGetAllTools = agent.getAllTools.bind(agent);
    agent.getAllTools = async (runContext) =>
      preparationSettled ? await baseGetAllTools(runContext) : [];
    const runtime = installLazyToolRuntime(
      agent,
      "generic_dispatch",
      new Set([SERVER_ID]),
      preparation,
      new Set([SERVER_ID]),
    );
    // The schema was never sent to the provider, so it decoded every value as text.
    const model = new ScriptedStreamingModel([
      [
        {
          type: "function_call",
          callId: "remembered-direct-untyped",
          name: `${SERVER_ID}__history_page`,
          arguments: JSON.stringify({
            sessionId: "42",
            limit: "3",
            includeOutput: "true",
            facts: '["a","b"]',
          }),
        },
      ],
      [finalMessage("done")],
    ]);

    const running = runStreamed(agent, model, runtime);
    await Bun.sleep(0);
    releasePreparation();
    const result = await running;

    expect(result.finalOutput).toBe("done");
    expect(received).toEqual([
      { sessionId: "42", limit: 3, includeOutput: true, facts: ["a", "b"] },
    ]);
  });

  test("a dotted server.tool call is named once when received and replays unchanged", async () => {
    const received: unknown[] = [];
    const deferredTool = tool({
      name: `${SERVER_ID}__history_page`,
      description: "Read a page of history",
      parameters: {
        type: "object",
        properties: { sessionId: { type: "string" } },
        required: ["sessionId"],
        additionalProperties: false,
      },
      strict: false,
      execute: (input) => (received.push(input), "ok"),
    }) as unknown as Tool;
    const agent = agentWith(deferredTool);
    const runtime = installLazyToolRuntime(
      agent,
      "generic_dispatch",
      new Set([SERVER_ID]),
      Promise.resolve(),
      new Set([SERVER_ID]),
    );
    const model = new ScriptedStreamingModel([
      [
        {
          type: "function_call",
          callId: "dotted",
          name: `${SERVER_ID}.history_page`,
          arguments: JSON.stringify({ sessionId: "42" }),
        },
        {
          type: "function_call",
          callId: "unknown",
          name: "no.such tool",
          arguments: "{}",
        },
      ],
      [finalMessage("first")],
      [finalMessage("second")],
    ]);
    const result = await runStreamed(agent, model, runtime);
    expect(result.finalOutput).toBe("first");
    expect(received).toEqual([{ sessionId: "42" }]);
    const calls = (model.requests[1]!.input as Array<Record<string, unknown>>).filter(
      (item) => item.type === "function_call",
    );
    // The authorized tool it denotes, and a stable valid alias for a name no tool has.
    expect(calls.map((item) => item.name)).toEqual([
      `${SERVER_ID}__history_page`,
      expect.stringMatching(/^no_such_tool_[0-9a-f]{16}$/),
    ]);
    // A later request replays the stored items exactly as the first sent them.
    const runner = new Runner({
      modelProvider: new LazyToolModelProvider(providerFor(model), runtime),
    });
    const replay = await runner.run(agent, [...(model.requests[1]!.input as never[])], {
      stream: true,
      historyOwnership: "external",
      maxTurns: 2,
    });
    for await (const _event of replay.toStream()) void _event;
    await replay.completed;
    expect(JSON.stringify(model.requests[2]!.input)).toBe(JSON.stringify(model.requests[1]!.input));
  });

  test("direct deferred restoration preserves validation inputs and leaves other boundaries alone", async () => {
    const parameters = {
      type: "object",
      properties: { limit: { type: ["number", "null"] } },
      additionalProperties: false,
    };
    const deferredName = `${SERVER_ID}__bounded_page`;
    const makeTool = (name: string) =>
      tool({
        name,
        description: "Synthetic bounded page",
        parameters,
        strict: false,
        execute: () => {
          throw new Error("No execution expected");
        },
      }) as unknown as Tool;
    const deferred = makeTool(deferredName);
    const eager = makeTool("exec_command");
    const agent = agentWith(deferred);
    agent.tools.push(eager);
    const runtime = installLazyToolRuntime(agent, "generic_dispatch", new Set([SERVER_ID]));
    await agent.getAllTools();
    const project = async (name: string, argumentsText: string) =>
      (await storedOutputItem(
        { type: "function_call", callId: "fixture", name, arguments: argumentsText },
        runtime,
      )) as { arguments: string };

    const unknownKey = '{"limit":"3","__proto__":{"unused":true}}';
    const restored = JSON.parse((await project(deferredName, unknownKey)).arguments);
    expect(restored.limit).toBe(3);
    expect(Object.keys(restored)).toEqual(["limit", "__proto__"]);
    // additionalProperties:false still sees the unknown own key; it is not sanitized away.
    expect(
      Object.keys(restored).filter((key) => !Object.hasOwn(parameters.properties, key)),
    ).toEqual(["__proto__"]);
    for (const args of ['{"limit":"1e309"}', '{"limit":"3","unknown":[1e309]}']) {
      expect((await project(deferredName, args)).arguments).toBe(args);
    }
    expect((await project("exec_command", '{"limit":"3"}')).arguments).toBe('{"limit":"3"}');
    expect((await project("not_authorized", '{"limit":"3"}')).arguments).toBe('{"limit":"3"}');
    const invoked = await project(
      "tool_invoke",
      JSON.stringify({ name: deferredName, arguments: { limit: "3" } }),
    );
    expect(JSON.parse(invoked.arguments)).toEqual({ limit: "3" });
  });

  test("recovers a direct remembered tool call after deferred preparation", async () => {
    let releasePreparation!: () => void;
    let preparationSettled = false;
    const preparation = new Promise<void>((resolve) => {
      releasePreparation = () => {
        preparationSettled = true;
        resolve();
      };
    });
    let executions = 0;
    const deferredTool = weatherTool({
      execute: ({ city }) => {
        executions += 1;
        return `clear:${city}`;
      },
    });
    const agent = agentWith(deferredTool);
    const baseGetAllTools = agent.getAllTools.bind(agent);
    agent.getAllTools = async (runContext) =>
      preparationSettled ? await baseGetAllTools(runContext) : [];
    const runtime = installLazyToolRuntime(
      agent,
      "generic_dispatch",
      new Set([SERVER_ID]),
      preparation,
      new Set([SERVER_ID]),
    );
    const model = new ScriptedStreamingModel([
      [
        {
          type: "function_call",
          callId: "remembered-direct-call",
          name: WEATHER_TOOL,
          arguments: JSON.stringify({ city: "Oslo" }),
        },
      ],
      [finalMessage("done")],
    ]);

    const running = runStreamed(agent, model, runtime);
    await Bun.sleep(0);

    expect(model.requests).toHaveLength(1);
    expect(model.requests[0]!.tools.map((candidate) => candidate.name)).toEqual([
      "tool_search",
      "tool_invoke",
      "tool_list",
    ]);
    expect(executions).toBe(0);

    releasePreparation();
    const result = await running;

    expect(result.finalOutput).toBe("done");
    expect(executions).toBe(1);
    expect(JSON.stringify(model.requests[1]!.input)).not.toContain("not found");
    expect(model.requests[1]!.tools.map((candidate) => candidate.name)).toEqual([
      "tool_search",
      "tool_invoke",
      "tool_list",
    ]);
  });

  test.each([false, true])(
    "joins deferred preparation before an eager direct tool call (configured=%s)",
    async (configured) => {
      let releasePreparation!: () => void;
      const preparation = new Promise<void>((resolve) => {
        releasePreparation = resolve;
      });
      let executions = 0;
      const agent = agentWith(
        weatherTool({
          execute: ({ city }) => {
            executions += 1;
            return `clear:${city}`;
          },
        }),
      );
      const runtime = installLazyToolRuntime(
        agent,
        "generic_dispatch",
        new Set([SERVER_ID]),
        preparation,
        new Set(["pending"]),
        new Set(),
        undefined,
        configured,
      );
      const model = new ScriptedStreamingModel([
        [
          {
            type: "function_call",
            callId: "eager-direct-call",
            name: WEATHER_TOOL,
            arguments: JSON.stringify({ city: "Oslo" }),
          },
        ],
        [finalMessage("done")],
      ]);

      const running = runStreamed(agent, model, runtime);
      await Bun.sleep(0);
      expect(executions).toBe(0);
      const outcome = await Promise.race([
        running.then(() => "completed" as const),
        Bun.sleep(100).then(() => "waiting_for_preparation" as const),
      ]);
      expect(outcome).toBe("waiting_for_preparation");
      expect(model.requests).toHaveLength(1);

      releasePreparation();
      const result = await running;

      expect(result.finalOutput).toBe("done");
      expect(executions).toBe(1);
      expect(model.requests[0]!.tools.map((candidate) => candidate.name)).toEqual([
        WEATHER_TOOL,
        "tool_search",
        "tool_invoke",
        "tool_list",
      ]);
    },
  );

  test.each([false, true])(
    "propagates deferred preparation failure before an eager direct tool executes (configured=%s)",
    async (configured) => {
      const preparationFailure = new Error("required MCP tools/list failed");
      let rejectPreparation!: (error: Error) => void;
      const preparation = new Promise<void>((_resolve, reject) => {
        rejectPreparation = reject;
      });
      let executions = 0;
      const agent = agentWith(
        weatherTool({
          execute: ({ city }) => {
            executions += 1;
            return `clear:${city}`;
          },
        }),
      );
      const runtime = installLazyToolRuntime(
        agent,
        "generic_dispatch",
        new Set([SERVER_ID]),
        preparation,
        new Set(["pending"]),
        new Set(),
        undefined,
        configured,
      );
      const model = new ScriptedStreamingModel([
        [
          {
            type: "function_call",
            callId: "eager-direct-call-preparation-failure",
            name: WEATHER_TOOL,
            arguments: JSON.stringify({ city: "Oslo" }),
          },
        ],
      ]);

      const running = runStreamed(agent, model, runtime);
      await Bun.sleep(10);
      expect(executions).toBe(0);
      expect(model.requests).toHaveLength(1);

      rejectPreparation(preparationFailure);

      await expect(running).rejects.toBe(preparationFailure);
      expect(executions).toBe(0);
    },
  );

  test("hides and searches first-party function tools without an MCP registry id", async () => {
    const firstParty = firstPartyTool(
      "interaction__browser_act",
      "Click, type, and interact with the current browser page",
    );
    const agent = agentWith(firstParty);
    const runtime = installLazyToolRuntime(agent, "generic_dispatch", new Set());
    const visible = await agent.getAllTools(undefined as never);
    const inner = new CapturingModel();
    const wrapped = await new LazyToolModelProvider(providerFor(inner), runtime).getModel("test");

    await wrapped.getResponse(baseRequest(visible.map(serializedFunction)));

    expect(inner.requests[0]!.tools.map((candidate) => candidate.name)).toEqual([
      "tool_search",
      "tool_invoke",
      "tool_list",
    ]);
    expect(
      runtime.search({ query: "interact with browser" }).map((candidate) => candidate.name),
    ).toEqual(["interaction__browser_act"]);
  });

  test("repository reader stays directly callable across every transport", async () => {
    for (const transport of ["codex_native", "openai_native", "generic_dispatch"] as const) {
      const reader = firstPartyTool("repository_skill_read", "Read live repository guidance");
      const agent = new Agent({
        name: "repository-skills",
        instructions: "Read repository guidance.",
        model: "scripted",
        tools: [reader],
      });
      const runtime = installLazyToolRuntime(agent, transport, new Set());
      const visible = await agent.getAllTools(undefined as never);
      const inner = new CapturingModel();
      const wrapped = await new LazyToolModelProvider(providerFor(inner), runtime).getModel("test");
      await wrapped.getResponse(baseRequest(visible.map(serializedFunction)));
      expect(inner.requests[0]!.tools.map((candidate) => candidate.name)).toContain(
        "repository_skill_read",
      );
      expect(
        visible.some(
          (candidate) =>
            candidate.type === "function" && candidate.name === "repository_skill_read",
        ),
      ).toBe(true);
    }
  });

  test("keeps the always-visible base set in the first request and out of search", async () => {
    const exec = firstPartyTool("exec_command", "Run a shell command in the sandbox");
    const stdin = firstPartyTool("write_stdin", "Write to a running command's stdin");
    const image = firstPartyTool("view_image", "Return an image from a sandbox path");
    const patch = firstPartyTool("apply_patch", "Apply a create, update, or delete file patch");
    const skillRead = firstPartyTool("skill_read", "Read Skill text without a sandbox");
    const repositoryRead = firstPartyTool(
      "repository_skill_read",
      "Read live repository Skill files",
    );
    const skillSave = firstPartyTool("skill_save", "Save workspace Skill file changes");
    const human = firstPartyTool(
      "request_human_input",
      "Pause this turn and request structured human input",
    );
    const models = firstPartyTool("list_models", "List selectable workspace models");
    const privacy = firstPartyTool("privacy_facts", "Facts about privacy and data handling");
    const codeSearch = firstPartyTool("code_search", "Find where code is implemented");
    const browser = firstPartyTool(
      "interaction__browser_act",
      "Click, type, and interact with the current browser page",
    );
    const agent = new Agent({
      name: "lazy-test",
      instructions: "Use tools.",
      model: "scripted",
      tools: [
        exec,
        stdin,
        image,
        patch,
        skillRead,
        repositoryRead,
        skillSave,
        human,
        models,
        privacy,
        codeSearch,
        browser,
      ],
    });
    const runtime = installLazyToolRuntime(agent, "generic_dispatch", new Set());
    const visible = await agent.getAllTools(undefined as never);
    const inner = new CapturingModel();
    const wrapped = await new LazyToolModelProvider(providerFor(inner), runtime).getModel("test");

    await wrapped.getResponse(baseRequest(visible.map(serializedFunction)));

    expect(inner.requests[0]!.tools.map((candidate) => candidate.name)).toEqual([
      "exec_command",
      "write_stdin",
      "view_image",
      "apply_patch",
      "skill_read",
      "repository_skill_read",
      "request_human_input",
      "list_models",
      "privacy_facts",
      "code_search",
      "tool_search",
      "tool_invoke",
      "tool_list",
    ]);
    for (const name of [
      "exec_command",
      "write_stdin",
      "view_image",
      "apply_patch",
      "skill_read",
      "repository_skill_read",
      "request_human_input",
      "list_models",
      "privacy_facts",
      "code_search",
    ]) {
      expect(
        runtime.search({ query: name.replaceAll("_", " ") }).map((candidate) => candidate.name),
      ).not.toContain(name);
    }
    expect(
      runtime.search({ query: "interact with browser" }).map((candidate) => candidate.name),
    ).toEqual(["interaction__browser_act"]);
    expect(
      runtime.search({ query: "Save workspace Skill file changes" }).map((entry) => entry.name),
    ).toContain("skill_save");
  });

  test("list_models and privacy_facts are searchable for a revision-1 session with the router", async () => {
    const build = (searchableRarelyUsedTools: boolean, routerExpected = true) => {
      const exec = firstPartyTool("exec_command", "Run a shell command in the sandbox");
      const skillSave = firstPartyTool("skill_save", "Save workspace Skill file changes");
      const models = tool({
        name: "list_models",
        description: "List the models this workspace can select right now",
        parameters: { type: "object", properties: {}, additionalProperties: false },
        strict: true,
        execute: () => "gpt-test\nCurrent: gpt-test",
      }) as unknown as Tool;
      const privacy = firstPartyTool("privacy_facts", "Facts about privacy and data handling");
      const agent = new Agent({
        name: "rarely-used",
        instructions: "Use tools.",
        model: "scripted",
        tools: [exec, skillSave, models, privacy],
      });
      const runtime = installLazyToolRuntime(
        agent,
        "generic_dispatch",
        new Set(),
        undefined,
        undefined,
        undefined,
        undefined,
        false,
        false,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        routerExpected,
        undefined,
        searchableRarelyUsedTools,
      );
      return { agent, runtime };
    };
    const firstRequestNames = async (built: ReturnType<typeof build>) => {
      const visible = await built.agent.getAllTools(undefined as never);
      const inner = new CapturingModel();
      const wrapped = await new LazyToolModelProvider(providerFor(inner), built.runtime).getModel(
        "test",
      );
      await wrapped.getResponse(baseRequest(visible.map(serializedFunction)));
      return inner.requests[0]!.tools.map((candidate) => candidate.name);
    };

    // Revision 0 (every existing session): unchanged, both in every request.
    const existing = build(false);
    expect(await firstRequestNames(existing)).toEqual([
      "exec_command",
      "list_models",
      "privacy_facts",
      "tool_search",
      "tool_invoke",
      "tool_list",
    ]);
    expect(existing.runtime.isDeferredFunctionTool("list_models")).toBe(false);

    // Revision 1 (new sessions): off the first request, loaded by exact name.
    const fresh = build(true);
    expect(await firstRequestNames(fresh)).toEqual([
      "exec_command",
      "tool_search",
      "tool_invoke",
      "tool_list",
    ]);
    for (const name of ["list_models", "privacy_facts"])
      expect(fresh.runtime.isDeferredFunctionTool(name)).toBe(true);
    const loaded = JSON.parse(
      (await fresh.runtime.prepareSearch({ query: "", names: ["list_models", "privacy_facts"] }))
        .output,
    ) as { tools: Array<{ name: string }>; unavailable: string[]; alreadyAvailable?: string };
    expect(loaded.tools.map((entry) => entry.name).sort()).toEqual([
      "list_models",
      "privacy_facts",
    ]);
    expect(loaded.unavailable).toEqual([]);
    expect(loaded).not.toHaveProperty("alreadyAvailable");
    // A capability search finds it too.
    expect(
      fresh.runtime.search({ query: "list the models this workspace can select" })[0]?.name,
    ).toBe("list_models");
    // The loaded tool is the real, callable one.
    const resolved = await fresh.runtime.resolveAuthorizedFunctionTool("list_models");
    if (!resolved || resolved.type !== "function") throw new Error("list_models not callable");
    expect(String(await resolved.invoke({} as never, "{}", undefined as never))).toBe(
      "gpt-test\nCurrent: gpt-test",
    );

    // Without the router for other tools they stay in the request: they never
    // bring the router on their own.
    const noRouter = build(true, false);
    expect(noRouter.runtime.isDeferredFunctionTool("list_models")).toBe(false);
    expect(noRouter.runtime.isDeferredFunctionTool("privacy_facts")).toBe(false);
  });

  test("repository_skill_read is searchable when the chat's epoch began without it", async () => {
    const build = (withReader: boolean, searchable: boolean, routerExpected = true) => {
      const exec = firstPartyTool("exec_command", "Run a shell command in the sandbox");
      const skillSave = firstPartyTool("skill_save", "Save workspace Skill file changes");
      const reader = firstPartyTool("repository_skill_read", "Read live repository Skill files");
      const agent = new Agent({
        name: "first-repository",
        instructions: "Use tools.",
        model: "scripted",
        tools: withReader ? [exec, reader, skillSave] : [exec, skillSave],
      });
      const runtime = installLazyToolRuntime(
        agent,
        "generic_dispatch",
        new Set(),
        undefined,
        undefined,
        undefined,
        undefined,
        false,
        false,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        routerExpected,
        undefined,
        false,
        false,
        searchable,
      );
      return { agent, runtime };
    };
    const requestTools = async (built: ReturnType<typeof build>) => {
      const visible = await built.agent.getAllTools(undefined as never);
      const inner = new CapturingModel();
      const wrapped = await new LazyToolModelProvider(providerFor(inner), built.runtime).getModel(
        "test",
      );
      await wrapped.getResponse(baseRequest(visible.map(serializedFunction)));
      return JSON.stringify(inner.requests[0]!.tools);
    };

    // The chat's first repository arrives mid-epoch: the request's tools are
    // byte for byte the ones before it.
    const before = await requestTools(build(false, false));
    const searchable = build(true, true);
    expect(await requestTools(searchable)).toBe(before);
    expect(searchable.runtime.isDeferredFunctionTool("repository_skill_read")).toBe(true);
    const loaded = JSON.parse(
      (await searchable.runtime.prepareSearch({ query: "", names: ["repository_skill_read"] }))
        .output,
    ) as { tools: Array<{ name: string }> };
    expect(loaded.tools.map((entry) => entry.name)).toEqual(["repository_skill_read"]);

    // Listed (the epoch has it) stays in every request, out of search.
    const listed = build(true, false);
    expect(await requestTools(listed)).toContain('"repository_skill_read"');
    expect(listed.runtime.isDeferredFunctionTool("repository_skill_read")).toBe(false);

    // It never brings the router on its own.
    expect(build(true, true, false).runtime.isDeferredFunctionTool("repository_skill_read")).toBe(
      false,
    );

    // A compaction inside the turn keeps the agent: the new epoch's first
    // request sends the same tools. A separate compaction turn builds a new
    // runtime with the mode the previous epoch gives (still searchable), so
    // its next request does too (repository-skill-reader.ts).
    expect(await requestTools(searchable)).toBe(before);
    expect(await requestTools(build(true, true))).toBe(before);
  });

  test("tool_result_read is searchable for earlier sessions and listed for revision 2", async () => {
    const build = (toolResultReaderListed: boolean) => {
      const exec = firstPartyTool("exec_command", "Run a shell command in the sandbox");
      const skillSave = firstPartyTool("skill_save", "Save workspace Skill file changes");
      const reader = firstPartyTool(
        "tool_result_read",
        "Read on in a tool result too large to show whole",
      );
      const agent = new Agent({
        name: "result-reader",
        instructions: "Use tools.",
        model: "scripted",
        tools: [exec, skillSave, reader],
      });
      const runtime = installLazyToolRuntime(
        agent,
        "generic_dispatch",
        new Set(),
        undefined,
        undefined,
        undefined,
        undefined,
        false,
        false,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        true,
        undefined,
        true,
        toolResultReaderListed,
      );
      return { agent, runtime };
    };
    const firstRequestNames = async (built: ReturnType<typeof build>) => {
      const visible = await built.agent.getAllTools(undefined as never);
      const inner = new CapturingModel();
      const wrapped = await new LazyToolModelProvider(providerFor(inner), built.runtime).getModel(
        "test",
      );
      await wrapped.getResponse(baseRequest(visible.map(serializedFunction)));
      return inner.requests[0]!.tools.map((candidate) => candidate.name);
    };
    // Earlier sessions: behind the router, loaded by exact name, as before.
    const earlier = build(false);
    expect(await firstRequestNames(earlier)).not.toContain("tool_result_read");
    expect(earlier.runtime.isDeferredFunctionTool("tool_result_read")).toBe(true);
    // Revision 2: in the first request and every later one.
    const listed = build(true);
    const names = await firstRequestNames(listed);
    expect(names).toContain("tool_result_read");
    expect(listed.runtime.isDeferredFunctionTool("tool_result_read")).toBe(false);
    expect(names.filter((name) => name !== "tool_result_read")).toEqual(
      await firstRequestNames(earlier),
    );
  });

  test("a search for a tool every request carries says it is already in the tool list", async () => {
    const human = firstPartyTool(
      "request_human_input",
      "Pause this turn and request structured human input from the person",
    );
    const exec = firstPartyTool("exec_command", "Run a shell command in the sandbox");
    const skillSave = firstPartyTool("skill_save", "Save workspace Skill file changes");
    const agent = new Agent({
      name: "visible-search",
      instructions: "Use tools.",
      model: "scripted",
      tools: [human, exec, skillSave],
    });
    const runtime = installLazyToolRuntime(agent, "generic_dispatch", new Set());
    const visible = await agent.getAllTools(undefined as never);
    const inner = new CapturingModel();
    const wrapped = await new LazyToolModelProvider(providerFor(inner), runtime).getModel("test");
    await wrapped.getResponse(baseRequest(visible.map(serializedFunction)));

    const named = JSON.parse(
      (await runtime.prepareSearch({ query: "", names: ["request_human_input"] })).output,
    ) as { tools: unknown[]; unavailable: string[]; alreadyAvailable?: string };
    expect(named.tools).toEqual([]);
    expect(named.unavailable).toEqual([]);
    expect(named.alreadyAvailable).toBe(
      "request_human_input is already in your tool list; call it directly.",
    );

    const ranked = JSON.parse(
      (await runtime.prepareSearch({ query: "request structured human input from the person" }))
        .output,
    ) as { alreadyAvailable?: string };
    expect(ranked.alreadyAvailable).toBe(
      "request_human_input is already in your tool list; call it directly.",
    );

    // A deferred tool still loads as before, with no notice.
    const deferred = JSON.parse(
      (await runtime.prepareSearch({ query: "", names: ["skill_save"] })).output,
    ) as { tools: Array<{ name: string }>; alreadyAvailable?: string };
    expect(deferred.tools.map((entry) => entry.name)).toEqual(["skill_save"]);
    expect(deferred).not.toHaveProperty("alreadyAvailable");
  });

  test("searches, restores provider history, and executes the real tool pipeline", async () => {
    let approvalChecks = 0;
    let executions = 0;
    const realTool = weatherTool({
      needsApproval: async () => {
        approvalChecks += 1;
        return false;
      },
      execute: ({ city }) => {
        executions += 1;
        return `sunny:${city}`;
      },
    });
    const agent = agentWith(realTool);
    const runtime = installLazyToolRuntime(agent, "generic_dispatch", new Set([SERVER_ID]));
    const model = new ScriptedStreamingModel([
      [
        {
          type: "function_call",
          callId: "search-1",
          name: "tool_search",
          arguments: JSON.stringify({ query: "weather city" }),
        },
      ],
      [
        {
          type: "function_call",
          callId: "invoke-1",
          name: "tool_invoke",
          arguments: JSON.stringify({ name: WEATHER_TOOL, arguments: { city: "Oslo" } }),
          providerData: { providerCall: "kept" },
        },
      ],
      [finalMessage("done")],
    ]);

    const result = await runStreamed(agent, model, runtime);

    expect(result.finalOutput).toBe("done");
    expect(approvalChecks).toBe(1);
    expect(executions).toBe(1);
    expect(model.requests[0]!.tools.map((candidate) => candidate.name)).toEqual([
      "tool_search",
      "tool_invoke",
      "tool_list",
    ]);
    expect(JSON.stringify(model.requests[1]!.input)).toContain(WEATHER_TOOL);

    const thirdInput = model.requests[2]!.input as Array<Record<string, unknown>>;
    const replayedCall = thirdInput.find(
      (item) => item.type === "function_call" && item.callId === "invoke-1",
    );
    expect(replayedCall).toMatchObject({
      name: "tool_invoke",
      providerData: { providerCall: "kept" },
    });
    expect(JSON.parse(String(replayedCall?.arguments))).toEqual({
      name: WEATHER_TOOL,
      arguments: { city: "Oslo" },
    });

    const internalCall = result.rawResponses[1]!.output.find(
      (item) => item.type === "function_call" && item.name === WEATHER_TOOL,
    ) as Record<string, unknown>;
    expect(internalCall.name).toBe(WEATHER_TOOL);
    expect(JSON.parse(String(internalCall.arguments))).toEqual({ city: "Oslo" });
  });

  test("accepts a valid dispatcher call after compacted history without a disclosure ledger", async () => {
    let executions = 0;
    const agent = agentWith(
      weatherTool({
        execute: ({ city }) => {
          executions += 1;
          return `clear:${city}`;
        },
      }),
    );
    const runtime = installLazyToolRuntime(agent, "generic_dispatch", new Set([SERVER_ID]));
    const model = new ScriptedStreamingModel([
      [
        {
          type: "function_call",
          callId: "remembered-after-compaction",
          name: "tool_invoke",
          arguments: JSON.stringify({ name: WEATHER_TOOL, arguments: { city: "Paris" } }),
        },
      ],
      [finalMessage("continued")],
    ]);

    await runStreamed(agent, model, runtime);
    expect(executions).toBe(1);
    expect((model.requests[1]!.input as Array<Record<string, unknown>>)[1]).toMatchObject({
      type: "function_call",
      name: "tool_invoke",
    });
  });

  test("survives a durable approval interruption without exposing the real tool name", async () => {
    let executions = 0;
    const agent = agentWith(
      weatherTool({
        needsApproval: () => true,
        execute: ({ city }) => {
          executions += 1;
          return `approved:${city}`;
        },
      }),
    );
    const runtime = installLazyToolRuntime(agent, "generic_dispatch", new Set([SERVER_ID]));
    const model = new ScriptedStreamingModel([
      [
        {
          type: "function_call",
          callId: "approval-call",
          name: "tool_invoke",
          arguments: JSON.stringify({ name: WEATHER_TOOL, arguments: { city: "Berlin" } }),
        },
      ],
      [finalMessage("approved-done")],
    ]);
    const modelProvider = new LazyToolModelProvider(providerFor(model), runtime);
    const firstRunner = new Runner({ modelProvider });
    const first = await firstRunner.run(agent, "Check Berlin", {
      stream: true,
      historyOwnership: "external",
      modelResponseRetention: "last",
      maxTurns: 8,
      toolNotFoundBehavior: "return_error_to_model",
      resolveMissingFunctionTool: createResolveMissingFunctionTool(runtime),
    });
    for await (const _event of first.toStream()) void _event;
    await first.completed;

    expect(executions).toBe(0);
    expect(first.interruptions).toHaveLength(1);
    expect(first.interruptions[0]!.rawItem).toMatchObject({
      type: "function_call",
      name: WEATHER_TOOL,
    });

    const resumedState = await RunState.fromString(agent, first.state.toString());
    const [approval] = resumedState.getInterruptions();
    expect(approval).toBeDefined();
    resumedState.approve(approval!);
    const resumedRunner = new Runner({ modelProvider });
    const resumed = await resumedRunner.run(agent, resumedState, {
      stream: true,
      historyOwnership: "external",
      modelResponseRetention: "last",
      maxTurns: 8,
      toolNotFoundBehavior: "return_error_to_model",
      resolveMissingFunctionTool: createResolveMissingFunctionTool(runtime),
    });
    for await (const _event of resumed.toStream()) void _event;
    await resumed.completed;

    expect(resumed.finalOutput).toBe("approved-done");
    expect(executions).toBe(1);
    const providerInput = model.requests[1]!.input as Array<Record<string, unknown>>;
    expect(
      providerInput.find(
        (item) => item.type === "function_call" && item.callId === "approval-call",
      ),
    ).toMatchObject({ name: "tool_invoke" });
  });

  test("resumes an approved deferred dispatcher call with a fresh agent runtime", async () => {
    let firstPreparationSettled = false;
    let releaseFirstPreparation!: () => void;
    const firstPreparation = new Promise<void>((resolve) => {
      releaseFirstPreparation = () => {
        firstPreparationSettled = true;
        resolve();
      };
    });
    let executions = 0;
    const firstAgent = agentWith(
      weatherTool({
        needsApproval: () => true,
        execute: () => {
          executions += 1;
          return "first-runtime-must-not-execute";
        },
      }),
    );
    const firstLoader = firstAgent.getAllTools.bind(firstAgent);
    firstAgent.getAllTools = async (runContext) =>
      firstPreparationSettled ? await firstLoader(runContext) : [];
    const firstRuntime = installLazyToolRuntime(
      firstAgent,
      "generic_dispatch",
      new Set([SERVER_ID]),
      firstPreparation,
      new Set([SERVER_ID]),
    );
    const firstModel = new ScriptedStreamingModel([
      [
        {
          type: "function_call",
          callId: "fresh-runtime-approval",
          name: "tool_invoke",
          arguments: JSON.stringify({ name: WEATHER_TOOL, arguments: { city: "Tromso" } }),
        },
      ],
    ]);
    const firstRunPromise = runStreamed(firstAgent, firstModel, firstRuntime);
    await Bun.sleep(0);
    releaseFirstPreparation();
    const interrupted = await firstRunPromise;
    expect(interrupted.interruptions).toHaveLength(1);
    expect(executions).toBe(0);

    const resumedAgent = agentWith(
      weatherTool({
        needsApproval: () => true,
        execute: ({ city }) => {
          executions += 1;
          return `fresh-runtime:${city}`;
        },
      }),
    );
    let resumedPreparationSettled = false;
    let releaseResumedPreparation!: () => void;
    const resumedPreparation = new Promise<void>((resolve) => {
      releaseResumedPreparation = () => {
        resumedPreparationSettled = true;
        resolve();
      };
    });
    const resumedLoader = resumedAgent.getAllTools.bind(resumedAgent);
    resumedAgent.getAllTools = async (runContext) =>
      resumedPreparationSettled ? await resumedLoader(runContext) : [];
    const resumedRuntime = installLazyToolRuntime(
      resumedAgent,
      "generic_dispatch",
      new Set([SERVER_ID]),
      resumedPreparation,
      new Set([SERVER_ID]),
    );
    const resumedStatePromise = restoreInterruptedRunState(
      resumedAgent,
      interrupted.state.toString(),
    );
    await Bun.sleep(0);
    releaseResumedPreparation();
    const resumedState = await resumedStatePromise;
    const [approval] = resumedState.getInterruptions();
    expect(approval).toBeDefined();
    resumedState.approve(approval!);
    const resumedModel = new ScriptedStreamingModel([[finalMessage("fresh-runtime-done")]]);
    const resumedPromise = new Runner({
      modelProvider: new LazyToolModelProvider(providerFor(resumedModel), resumedRuntime),
    }).run(resumedAgent, resumedState, {
      stream: true,
      historyOwnership: "external",
      maxTurns: 8,
      toolNotFoundBehavior: "return_error_to_model",
      resolveMissingFunctionTool: createResolveMissingFunctionTool(resumedRuntime),
    });
    const resumed = await resumedPromise;
    for await (const _event of resumed.toStream()) void _event;
    await resumed.completed;

    expect(resumed.finalOutput).toBe("fresh-runtime-done");
    expect(executions).toBe(1);
    expect(JSON.stringify(resumedModel.requests[0]!.input)).not.toContain(
      "opengeni:lazy-dispatch:register:",
    );
  });

  test("returns a typed model-visible error for a stale or revoked tool", async () => {
    const agent = agentWith(weatherTool());
    const runtime = installLazyToolRuntime(agent, "generic_dispatch", new Set([SERVER_ID]));
    const model = new ScriptedStreamingModel([
      [
        {
          type: "function_call",
          callId: "stale-1",
          name: "tool_invoke",
          arguments: JSON.stringify({ name: `${SERVER_ID}__removed`, arguments: {} }),
        },
      ],
      [finalMessage("recovered")],
    ]);

    await runStreamed(agent, model, runtime);
    const followUp = JSON.stringify(model.requests[1]!.input);
    expect(followUp).toContain("tool_unavailable");
    expect(followUp).toContain("Search again");
  });

  test("keeps the provider tool block byte-identical when the lazy catalogue changes", async () => {
    let current = weatherTool();
    const fakeAgent = {
      async getAllTools() {
        return [current];
      },
    };
    const runtime = installLazyToolRuntime(fakeAgent, "generic_dispatch", new Set([SERVER_ID]));
    const inner = new CapturingModel();
    const wrapped = await new LazyToolModelProvider(providerFor(inner), runtime).getModel("test");

    let visible = await fakeAgent.getAllTools(undefined);
    await wrapped.getResponse(baseRequest(visible.map(serializedFunction)));

    current = tool({
      name: `${SERVER_ID}__forecast_v2`,
      description: "A changed and much larger forecast schema",
      parameters: {
        type: "object",
        properties: {
          city: { type: "string" },
          days: { type: "number" },
          units: { type: "string" },
        },
        required: ["city"],
        additionalProperties: false,
      },
      strict: false,
      execute: () => "unused",
    }) as unknown as Tool;
    visible = await fakeAgent.getAllTools(undefined);
    await wrapped.getResponse(baseRequest(visible.map(serializedFunction)));

    expect(JSON.stringify(inner.requests[0]!.tools)).toBe(JSON.stringify(inner.requests[1]!.tools));
    expect(inner.requests[0]!.tools.map((candidate) => candidate.name)).toEqual([
      "tool_search",
      "tool_invoke",
      "tool_list",
    ]);
  });

  test("history restoration is pure and removes only Opengeni's internal marker", () => {
    const original = JSON.stringify({ name: WEATHER_TOOL, arguments: { city: "Rome" } });
    const input = [
      {
        type: "function_call",
        callId: "call-1",
        name: WEATHER_TOOL,
        arguments: JSON.stringify({ city: "Rome" }),
        providerData: {
          providerCall: "kept",
          "opengeni.lazy_dispatch.v1": { version: 1, arguments: original },
        },
      },
    ] as ModelRequest["input"];
    const restored = restoreGenericDispatchHistory(input) as Array<Record<string, unknown>>;
    expect(restored[0]).toEqual({
      type: "function_call",
      callId: "call-1",
      name: "tool_invoke",
      arguments: original,
      providerData: { providerCall: "kept" },
    });
    expect(input).not.toBe(restored);
    expect((input as Array<Record<string, unknown>>)[0]!.name).toBe(WEATHER_TOOL);
  });

  test("strips leftover internal late-registration items from provider replay", () => {
    const input = [
      {
        type: "tool_search_call",
        callId: "opengeni:lazy-dispatch:register:call-1",
        execution: "client",
        status: "completed",
        arguments: { name: WEATHER_TOOL },
      },
      {
        type: "tool_search_output",
        callId: "opengeni:lazy-dispatch:register:call-1",
        execution: "client",
        status: "completed",
        tools: [{ type: "function", name: WEATHER_TOOL }],
      },
      {
        type: "function_call",
        callId: "call-1",
        name: WEATHER_TOOL,
        arguments: JSON.stringify({ city: "Rome" }),
        providerData: {
          "opengeni.lazy_dispatch.v1": {
            version: 1,
            arguments: JSON.stringify({ name: WEATHER_TOOL, arguments: { city: "Rome" } }),
          },
        },
      },
    ] as ModelRequest["input"];
    const restored = restoreGenericDispatchHistory(input) as Array<Record<string, unknown>>;
    expect(restored).toHaveLength(1);
    expect(restored[0]).toMatchObject({
      type: "function_call",
      callId: "call-1",
      name: "tool_invoke",
    });
    expect(JSON.stringify(restored)).not.toContain("opengeni:lazy-dispatch:register:");
  });

  test("projects the dispatcher transcript before provider compaction", () => {
    const original = JSON.stringify({ name: WEATHER_TOOL, arguments: { city: "Rome" } });
    const canonical = [
      {
        type: "function_call",
        callId: "call-1",
        name: WEATHER_TOOL,
        arguments: JSON.stringify({ city: "Rome" }),
        providerData: {
          "opengeni.lazy_dispatch.v1": { version: 1, arguments: original },
        },
      },
    ];

    const projected = restoreGenericDispatchHistoryItems(canonical);
    expect(projected).not.toBe(canonical);
    expect(projected[0]).toEqual({
      type: "function_call",
      callId: "call-1",
      name: "tool_invoke",
      arguments: original,
    });
    expect(JSON.stringify(projected)).not.toContain("opengeni.lazy_dispatch.v1");
  });

  test("keeps candidate results compact even when every matched schema is huge", async () => {
    const tools = Array.from({ length: 8 }, (_, index) =>
      tool({
        name: `${SERVER_ID}__weather_${index}`,
        description: `weather capability ${index} ${"x".repeat(100_000)}`,
        parameters: {
          type: "object",
          properties: { city: { type: "string" } },
          required: ["city"],
          additionalProperties: false,
        },
        strict: false,
        execute: () => "unused",
      }),
    ) as unknown as Tool[];
    const fakeAgent = {
      async getAllTools() {
        return tools;
      },
    };
    const runtime = installLazyToolRuntime(fakeAgent, "generic_dispatch", new Set([SERVER_ID]));
    runtime.refresh(tools);
    const searchTool = runtime.controlTools.find(
      (candidate) => candidate.type === "function" && candidate.name === "tool_search",
    );
    if (!searchTool || searchTool.type !== "function") throw new Error("missing tool_search");

    const output = await searchTool.invoke(
      {} as never,
      JSON.stringify({ query: "weather capability", limit: 20 }),
      undefined as never,
    );
    // A tie loads the strongest three and lists the others compactly.
    const parsed = JSON.parse(String(output)) as { tools: unknown[]; suggestions: unknown[] };
    expect(parsed.tools.length).toBe(3);
    expect(parsed.tools.length + parsed.suggestions.length).toBe(tools.length);
    expect(Buffer.byteLength(String(output))).toBeLessThan(3_000);
    expect(Buffer.byteLength(String(output))).toBeLessThanOrEqual(
      MCP_MAX_TOOL_SEARCH_DISCLOSURE_BYTES,
    );

    const args = JSON.stringify({ query: "weather capability", limit: 20 });
    // A search recorded without a receipt has only its compact ranked listing.
    expect(Buffer.byteLength(runtime.genericSearchOutput(args))).toBeLessThan(3_000);

    const marked = (await storedOutputItem(
      {
        type: "function_call",
        callId: "search-1",
        name: "tool_search",
        arguments: args,
      },
      runtime,
    )) as { providerData?: Record<string, { output: string }> };
    const recorded = marked.providerData!["opengeni.lazy_search.v1"]!.output;
    expect(Buffer.byteLength(recorded)).toBeLessThan(3_000);
    const item = { type: "function_call_result", callId: "search-1", output: recorded };
    const truncated = boundModelToolOutputItem(item, 100) as typeof item;
    expect(truncated.output).not.toBe(recorded);
    expect(String(truncated.output)).toContain("tokens truncated");
    const inner = new CapturingModel();
    const wrapped = await new LazyToolModelProvider(providerFor(inner), runtime).getModel("test");
    const visible = await fakeAgent.getAllTools(undefined);
    await wrapped.getResponse({
      ...baseRequest(visible.map(serializedFunction)),
      input: [marked, truncated] as unknown as ModelRequest["input"],
    });

    const providerInput = inner.requests[0]!.input as Array<Record<string, unknown>>;
    const providerCall = providerInput.find((candidate) => candidate.type === "function_call");
    const providerResult = providerInput.find(
      (candidate) => candidate.type === "function_call_result",
    );
    expect(providerCall?.providerData).toBeUndefined();
    expect(providerResult?.output).toBe(recorded);
    expect(() => JSON.parse(String(providerResult?.output))).not.toThrow();
  });

  test("restores a truncated legacy full-schema receipt without consulting today's catalog", async () => {
    const runtime = installLazyToolRuntime(
      { getAllTools: async () => [] },
      "openai_native",
      new Set(),
    );
    const output = JSON.stringify({
      tools: [{ name: "former__read", parameters: { type: "object" } }],
    });
    const marked = {
      type: "function_call",
      callId: "legacy",
      name: "tool_search",
      arguments: '{"query":"read"}',
      providerData: { "opengeni.lazy_search.v1": { version: 1, output } },
    };
    const inner = new CapturingModel();
    const wrapped = await new LazyToolModelProvider(providerFor(inner), runtime).getModel("test");
    await wrapped.getResponse({
      ...baseRequest([]),
      input: [
        marked,
        {
          type: "function_call_result",
          callId: "legacy",
          output: "truncated",
        },
      ] as ModelRequest["input"],
    });
    const input = inner.requests[0]!.input as Array<Record<string, unknown>>;
    expect(input[1]!.output).toBe(output);
    expect(input).toHaveLength(2);
    expect(input[0]!.providerData).toBeUndefined();
  });

  test("reserves only the control names installed by each transport", () => {
    const invokeNamedTool = tool({
      name: "tool_invoke",
      description: "An existing eager tool",
      parameters: { type: "object", properties: {}, additionalProperties: false },
      strict: false,
      execute: () => "ok",
    }) as unknown as Tool;

    const native = installLazyToolRuntime(
      {
        async getAllTools() {
          return [invokeNamedTool];
        },
      },
      "openai_native",
      new Set(),
    );
    expect(() => native.refresh([invokeNamedTool])).not.toThrow();

    const generic = installLazyToolRuntime(
      {
        async getAllTools() {
          return [invokeNamedTool];
        },
      },
      "generic_dispatch",
      new Set(),
    );
    expect(() => generic.refresh([invokeNamedTool])).toThrow(/reserved/);
  });

  test("never advertises the execution-only historical native search", () => {
    const runtime = installLazyToolRuntime(
      {
        async getAllTools() {
          return [] as Tool[];
        },
      },
      "generic_dispatch",
      new Set(),
    );
    const unrelatedSearch = toolSearchTool({
      execution: "client",
      description: "Application-owned client tool search",
      execute: async () => [],
    }) as unknown as Tool;

    const historical = runtime.controlTools.find((candidate) => candidate.type === "hosted_tool");
    expect(historical).toBeDefined();
    expect(runtime.shouldHideSerializedTool(serializedFunction(historical!))).toBe(true);
    expect(
      runtime.shouldHideSerializedTool({
        type: "hosted_tool",
        name: "tool_search",
        providerData: {
          type: "tool_search",
          "opengeni.internal_lazy_registration.v1": true,
        },
      }),
    ).toBe(true);
    expect(runtime.shouldHideSerializedTool(serializedFunction(unrelatedSearch))).toBe(false);
  });

  test("does not wrap an already-wrapped concrete model again on clone", () => {
    const model = new CapturingModel();
    const fakeAgent = {
      model: model as Model,
      async getAllTools() {
        return [] as Tool[];
      },
      clone() {
        return { model: this.model, getAllTools: this.getAllTools };
      },
    };
    installLazyToolRuntime(fakeAgent, "generic_dispatch", new Set());
    const wrapped = fakeAgent.model;
    const cloned = fakeAgent.clone();
    expect(cloned.model).toBe(wrapped);
  });
});

describe("OpenAI/Azure native client tool search", () => {
  test.each([false, true])(
    "initial Skill index and eager reads do not wait for lazy tool preparation (configured=%s)",
    async (configured) => {
      for (const transport of ["codex_native", "openai_native", "generic_dispatch"] as const) {
        let release!: () => void;
        const preparation = new Promise<void>((resolve) => {
          release = resolve;
        });
        let reads = 0;
        const reader = tool({
          name: "skill_read",
          description: "Read selected Skill files",
          parameters: { type: "object", properties: {}, additionalProperties: false },
          strict: false,
          execute: () => {
            reads++;
            return JSON.stringify(readSkillFiles(loadSkillManagementSkill().files));
          },
        }) as unknown as Tool;
        const agent = new Agent({
          name: "sandbox-free-skills",
          model: "scripted",
          instructions: formatSkillCatalog([
            {
              id: "builtin:skill-management",
              name: "skill-management",
              description: "Manage Skills",
            },
          ]),
          tools: [reader],
        });
        const runtime = installLazyToolRuntime(
          agent,
          transport,
          new Set(["opengeni"]),
          preparation,
          new Set(["opengeni"]),
          new Set(["skill_read"]),
          undefined,
          configured,
        );
        const model = new ScriptedStreamingModel([
          [
            {
              type: "function_call",
              callId: `read-${transport}`,
              name: "skill_read",
              arguments: "{}",
            },
          ],
          [finalMessage("Read the Skill")],
        ]);
        const running = runStreamed(agent, model, runtime);
        const outcome = await Promise.race([
          running.then(() => "completed"),
          Bun.sleep(500).then(() => "blocked"),
        ]);
        release();
        await running;
        expect(outcome).toBe("completed");
        expect(reads).toBe(1);
        expect(JSON.stringify(model.requests[0])).toContain(
          String.raw`{\"name\":\"skill-management\"`,
        );
        expect(model.requests[0]!.tools.map((candidate) => candidate.name)).toContain("skill_read");
        expect(model.requests[0]!.tools.map((candidate) => candidate.name)).not.toContain(
          "load_skill",
        );
      }
    },
  );

  test("plain model output never waits for non-eager MCP preparation", async () => {
    for (const transport of ["openai_native", "generic_dispatch"] as const) {
      let releasePreparation!: () => void;
      const preparation = new Promise<void>((resolve) => {
        releasePreparation = resolve;
      });
      const model = new CapturingModel();
      const agent = agentWith(weatherTool());
      const runtime = installLazyToolRuntime(
        agent,
        transport,
        new Set([SERVER_ID]),
        preparation,
        new Set([SERVER_ID]),
      );
      const result = new Runner({
        modelProvider: new LazyToolModelProvider(providerFor(model), runtime),
      }).run(agent, "Say hello without tools", { maxTurns: 2 });
      const outcome = await Promise.race([
        result.then(() => "completed" as const),
        Bun.sleep(500).then(() => "timed_out" as const),
      ]);
      releasePreparation();
      expect(outcome).toBe("completed");
      await result;
      expect(model.requests).toHaveLength(1);
    }
  });

  test("executes only the promoted title tool before the deferred first-party catalog settles", async () => {
    for (const transport of ["codex_native", "openai_native", "generic_dispatch"] as const) {
      let releasePreparation!: () => void;
      let preparationSettled = false;
      const preparation = new Promise<void>((resolve) => {
        releasePreparation = () => {
          preparationSettled = true;
          resolve();
        };
      });
      let titleExecutions = 0;
      const titleTool = tool({
        name: "opengeni__set_session_title",
        description: "Set the durable semantic session title",
        parameters: {
          type: "object",
          properties: { title: { type: "string" } },
          required: ["title"],
          additionalProperties: false,
        },
        strict: false,
        execute: ({ title: requestedTitle }: { title: string }) => {
          titleExecutions += 1;
          return JSON.stringify({ ok: true, updated: true, title: requestedTitle });
        },
      }) as unknown as Tool;
      const child = firstPartyTool("opengeni__session_create", "Create a child agent session");
      const agent = new Agent({
        name: "title-promotion-test",
        instructions: "Title the session.",
        model: "scripted",
        tools: [titleTool, child],
      });
      const loadAllTools = agent.getAllTools.bind(agent);
      agent.getAllTools = async (runContext) =>
        preparationSettled ? await loadAllTools(runContext) : [titleTool];
      const runtime = installLazyToolRuntime(
        agent,
        transport,
        new Set(["opengeni"]),
        preparation,
        new Set(["opengeni"]),
        new Set(["opengeni__set_session_title"]),
      );
      const model = new ScriptedStreamingModel([
        [
          {
            type: "function_call",
            callId: `set-title-${transport}`,
            name: "opengeni__set_session_title",
            arguments: JSON.stringify({ title: "Progressive disclosure repair" }),
          },
        ],
        [finalMessage("done")],
      ]);

      const running = runStreamed(agent, model, runtime);
      const outcome = await Promise.race([
        running.then(() => "completed" as const),
        Bun.sleep(500).then(() => "waited_for_catalog" as const),
      ]);
      releasePreparation();
      await running;
      await runtime.ensurePrepared();

      expect(outcome).toBe("completed");
      expect(titleExecutions).toBe(1);
      expect(model.requests[0]!.tools.map((candidate) => candidate.name)).toEqual(
        transport === "generic_dispatch"
          ? ["opengeni__set_session_title", "tool_search", "tool_invoke", "tool_list"]
          : ["opengeni__set_session_title", "tool_search", "tool_list"],
      );
      expect(
        runtime.search({ query: "set the session title" }).map((candidate) => candidate.name),
      ).not.toContain("opengeni__set_session_title");
      expect(
        runtime
          .search({ query: "create a child agent session" })
          .map((candidate) => candidate.name),
      ).toEqual(["opengeni__session_create"]);
    }
  });

  test("survives the real SandboxAgent clone path", async () => {
    const agent = new SandboxAgent({
      name: "sandbox-lazy-test",
      model: "gpt-5.6-sol",
      tools: [weatherTool()],
    } as never);
    installLazyToolRuntime(agent as never, "codex_native", new Set([SERVER_ID]));

    const cloned = (agent as unknown as { clone: (config: unknown) => Agent<any, any> }).clone({});
    const tools = await cloned.getAllTools(undefined as never);

    expect(tools.map((candidate) => candidate.name)).toEqual([
      WEATHER_TOOL,
      "tool_search",
      "tool_list",
    ]);
  });

  test("hides first-party Browser/Computer schemas behind native search", async () => {
    for (const transport of ["codex_native", "openai_native"] as const) {
      const screenshot = firstPartyTool(
        "computer_screenshot",
        "Capture the current desktop and return it as an image",
      );
      const browser = firstPartyTool(
        "interaction__browser_act",
        "Click, type, and interact with the current browser page",
      );
      const exec = firstPartyTool("exec_command", "Run a shell command in the sandbox");
      const agent = new Agent({
        name: "lazy-test",
        instructions: "Use tools.",
        model: "scripted",
        tools: [screenshot, browser, exec],
      });
      const runtime = installLazyToolRuntime(agent, transport, new Set());
      const visible = await agent.getAllTools(undefined as never);
      const inner = new CapturingModel();
      const wrapped = await new LazyToolModelProvider(providerFor(inner), runtime).getModel("test");

      await wrapped.getResponse(baseRequest(visible.map(serializedFunction)));

      expect(inner.requests[0]!.tools.map((candidate) => candidate.name)).toEqual([
        "exec_command",
        "tool_search",
        "tool_list",
      ]);
      expect(
        runtime.search({ query: "screenshot the desktop" }).map((candidate) => candidate.name),
      ).toContain("computer_screenshot");
      expect(
        runtime.search({ query: "interact with browser" }).map((candidate) => candidate.name),
      ).toContain("interaction__browser_act");
      expect(
        runtime.search({ query: "run a shell command" }).map((candidate) => candidate.name),
      ).not.toContain("exec_command");
    }
  });

  test("attaching the video tools leaves the first request byte-identical on every transport", async () => {
    for (const transport of ["codex_native", "openai_native", "generic_dispatch"] as const) {
      const firstRequest = async (withVideo: boolean) => {
        const agent = new Agent({
          name: "lazy-test",
          instructions: "Use tools.",
          model: "scripted",
          tools: [
            ...(withVideo
              ? [
                  firstPartyTool(
                    "get_video_generation_capabilities",
                    "Return the video-generation models currently enabled",
                  ),
                  firstPartyTool(
                    "generate_video",
                    "Start one durable asynchronous video generation",
                  ),
                ]
              : []),
            firstPartyTool("exec_command", "Run a shell command in the sandbox"),
          ],
        });
        const runtime = installLazyToolRuntime(agent, transport, new Set());
        const visible = await agent.getAllTools(undefined as never);
        const inner = new CapturingModel();
        const wrapped = await new LazyToolModelProvider(providerFor(inner), runtime).getModel(
          "test",
        );
        await wrapped.getResponse(baseRequest(visible.map(serializedFunction)));
        return JSON.stringify(inner.requests[0]);
      };
      expect(await firstRequest(true)).toBe(await firstRequest(false));
    }
  });

  test("hides image and video adapter schemas behind search on every transport", async () => {
    for (const transport of ["codex_native", "openai_native", "generic_dispatch"] as const) {
      const image = firstPartyTool("generate_image", "Generate or edit exactly one image");
      const video = firstPartyTool(
        "generate_video",
        "Start one durable asynchronous video generation",
      );
      const capabilities = firstPartyTool(
        "get_video_generation_capabilities",
        "Return the video-generation models currently enabled",
      );
      const exec = firstPartyTool("exec_command", "Run a shell command in the sandbox");
      const agent = new Agent({
        name: "lazy-test",
        instructions: "Use tools.",
        model: "scripted",
        tools: [image, video, capabilities, exec],
      });
      const runtime = installLazyToolRuntime(agent, transport, new Set());
      const visible = await agent.getAllTools(undefined as never);
      const inner = new CapturingModel();
      const wrapped = await new LazyToolModelProvider(providerFor(inner), runtime).getModel("test");

      await wrapped.getResponse(baseRequest(visible.map(serializedFunction)));

      expect(inner.requests[0]!.tools.map((candidate) => candidate.name)).toEqual(
        transport === "generic_dispatch"
          ? ["exec_command", "tool_search", "tool_invoke", "tool_list"]
          : ["exec_command", "tool_search", "tool_list"],
      );
      expect(
        runtime.search({ query: "generate an image" }).map((candidate) => candidate.name),
      ).toContain("generate_image");
      expect(
        runtime.search({ query: "generate a video" }).map((candidate) => candidate.name),
      ).toContain("generate_video");
      expect(
        runtime
          .search({ query: "video generation capabilities" })
          .map((candidate) => candidate.name),
      ).toContain("get_video_generation_capabilities");
      expect(
        runtime.search({ query: "run a shell command" }).map((candidate) => candidate.name),
      ).not.toContain("exec_command");
    }
  });

  test("keeps needsApproval on a disclosed first-party tool after native search", async () => {
    let executions = 0;
    const interactionTool = tool({
      name: "interaction__interaction_request_human",
      description: "Request a human decision in the current Browser or Computer surface",
      parameters: {
        type: "object",
        properties: { prompt: { type: "string" } },
        required: ["prompt"],
        additionalProperties: false,
      },
      strict: false,
      needsApproval: () => true,
      execute: ({ prompt }) => {
        executions += 1;
        return `asked:${prompt}`;
      },
    }) as unknown as Tool;
    const agent = agentWith(interactionTool);
    const runtime = installLazyToolRuntime(agent, "openai_native", new Set());
    const model = new ScriptedStreamingModel([
      [
        {
          type: "tool_search_call",
          call_id: "search-interaction",
          execution: "client",
          status: "completed",
          arguments: { query: "request a human decision" },
        },
      ],
      [
        {
          type: "function_call",
          callId: "interaction-call",
          name: "interaction__interaction_request_human",
          arguments: JSON.stringify({ prompt: "continue?" }),
        },
      ],
      [finalMessage("done")],
    ]);
    const first = await new Runner({
      modelProvider: new LazyToolModelProvider(providerFor(model), runtime),
    }).run(agent, "Ask the human", {
      stream: true,
      historyOwnership: "external",
      maxTurns: 8,
      toolNotFoundBehavior: "return_error_to_model",
      resolveMissingFunctionTool: createResolveMissingFunctionTool(runtime),
    });
    for await (const _event of first.toStream()) void _event;
    await first.completed;

    expect(executions).toBe(0);
    expect(first.interruptions).toHaveLength(1);
    expect(first.interruptions[0]!.rawItem).toMatchObject({
      type: "function_call",
      name: "interaction__interaction_request_human",
    });
  });

  test("starts the first model request before deferred tools settle, then searches and executes them", async () => {
    let releasePreparation!: () => void;
    let preparationSettled = false;
    const preparation = new Promise<void>((resolve) => {
      releasePreparation = () => {
        preparationSettled = true;
        resolve();
      };
    });
    let executions = 0;
    const deferredTool = weatherTool({
      execute: ({ city }) => {
        executions += 1;
        return `clear:${city}`;
      },
    });
    const requiredServerId = "required_tools";
    const requiredTool = tool({
      name: `${requiredServerId}__status`,
      description: "Read required weather service status",
      parameters: { type: "object", properties: {}, additionalProperties: false },
      strict: false,
      execute: () => "ready",
    }) as unknown as Tool;
    const agent = new Agent({
      name: "lazy-test",
      instructions: "Use tools.",
      model: "scripted",
      tools: [requiredTool, deferredTool],
    });
    const baseGetAllTools = agent.getAllTools.bind(agent);
    agent.getAllTools = async (runContext) =>
      preparationSettled ? await baseGetAllTools(runContext) : [requiredTool];
    const runtime = installLazyToolRuntime(
      agent,
      "openai_native",
      new Set([requiredServerId, SERVER_ID]),
      preparation,
      new Set([SERVER_ID]),
    );
    const model = new ScriptedStreamingModel([
      [
        {
          type: "tool_search_call",
          call_id: "deferred-search",
          execution: "client",
          status: "completed",
          arguments: { query: "weather in a city" },
        },
      ],
      [
        {
          type: "function_call",
          callId: "deferred-call",
          name: WEATHER_TOOL,
          arguments: JSON.stringify({ city: "Oslo" }),
        },
      ],
      [finalMessage("done")],
    ]);

    const running = runStreamed(agent, model, runtime);
    await Bun.sleep(0);

    expect(model.requests).toHaveLength(1);
    expect(model.requests[0]!.tools.map((candidate) => candidate.name)).toEqual([
      `${requiredServerId}__status`,
      "tool_search",
      "tool_list",
    ]);
    expect(executions).toBe(0);

    releasePreparation();
    const result = await running;

    expect(result.finalOutput).toBe("done");
    expect(executions).toBe(1);
    expect(JSON.stringify(model.requests[1]!.input)).toContain(WEATHER_TOOL);
    expect(JSON.stringify(model.requests[1]!.input)).not.toContain(`${requiredServerId}__status`);
    expect(
      (await agent.getAllTools(undefined as never)).map((candidate) => candidate.name),
    ).toEqual([`${requiredServerId}__status`, "tool_search", "tool_list"]);
  });

  test("keeps the callback tool pool unique across multiple searches in one response", async () => {
    const deferredTool = weatherTool();
    (deferredTool as { deferLoading?: boolean }).deferLoading = true;
    const matchingCounts: number[] = [];
    const searchTool = toolSearchTool({
      execution: "client",
      description: "Search available tools",
      parameters: {
        type: "object",
        properties: { query: { type: "string" } },
        required: ["query"],
        additionalProperties: false,
      },
      execute: async ({ availableTools }) => {
        const matches = availableTools.filter(
          (candidate) => candidate.type === "function" && candidate.name === WEATHER_TOOL,
        );
        matchingCounts.push(matches.length);
        return matches;
      },
    });
    const agent = new Agent({
      name: "same-response-tool-search-test",
      instructions: "Search for tools.",
      model: "scripted",
      tools: [deferredTool, searchTool],
    });
    const model = new ScriptedStreamingModel([
      [
        {
          type: "tool_search_call",
          call_id: "search-one",
          execution: "client",
          status: "completed",
          arguments: { query: "weather" },
        },
        {
          type: "tool_search_call",
          call_id: "search-two",
          execution: "client",
          status: "completed",
          arguments: { query: "weather" },
        },
      ],
      [finalMessage("done")],
    ]);
    const result = await new Runner({ modelProvider: providerFor(model) }).run(
      agent,
      "Find weather tools twice.",
      {
        stream: true,
        historyOwnership: "external",
        maxTurns: 4,
      },
    );
    for await (const _event of result.toStream()) void _event;
    await result.completed;

    expect(result.finalOutput).toBe("done");
    expect(matchingCounts).toEqual([1, 1]);
    const disclosedHistory = JSON.stringify(model.requests[1]!.input);
    expect(disclosedHistory.match(/tool_search_output/g)).toHaveLength(2);
  });

  test("replaces a callback-created tool by routed identity within one response", async () => {
    const dynamicName = "dynamic__lookup";
    const firstDefinition = tool({
      name: dynamicName,
      description: "First definition",
      parameters: {
        type: "object",
        properties: { old_query: { type: "string" } },
        required: ["old_query"],
        additionalProperties: false,
      },
      strict: false,
      execute: () => "unused",
    }) as unknown as Tool;
    const currentDefinition = tool({
      name: dynamicName,
      description: "Current definition",
      parameters: {
        type: "object",
        properties: { current_query: { type: "string" } },
        required: ["current_query"],
        additionalProperties: false,
      },
      strict: false,
      execute: () => "unused",
    }) as unknown as Tool;
    const observedDefinitions: string[][] = [];
    const searchTool = toolSearchTool({
      execution: "client",
      description: "Search dynamic tools",
      parameters: {
        type: "object",
        properties: { query: { type: "string" } },
        required: ["query"],
        additionalProperties: false,
      },
      execute: async ({ availableTools, toolCall }) => {
        const query = (toolCall.arguments as { query?: string }).query;
        observedDefinitions.push(
          availableTools
            .filter((candidate) => candidate.type === "function" && candidate.name === dynamicName)
            .map((candidate) => candidate.description),
        );
        if (query === "first") return [firstDefinition];
        if (query === "replace") return [currentDefinition];
        return availableTools.filter(
          (candidate) => candidate.type === "function" && candidate.name === dynamicName,
        );
      },
    });
    const agent = new Agent({
      name: "same-response-tool-replacement-test",
      instructions: "Search for dynamic tools.",
      model: "scripted",
      tools: [searchTool],
    });
    const model = new ScriptedStreamingModel([
      [
        {
          type: "tool_search_call",
          call_id: "dynamic-first",
          execution: "client",
          status: "completed",
          arguments: { query: "first" },
        },
        {
          type: "tool_search_call",
          call_id: "dynamic-replace",
          execution: "client",
          status: "completed",
          arguments: { query: "replace" },
        },
        {
          type: "tool_search_call",
          call_id: "dynamic-current",
          execution: "client",
          status: "completed",
          arguments: { query: "current" },
        },
      ],
      [finalMessage("done")],
    ]);
    const result = await new Runner({ modelProvider: providerFor(model) }).run(
      agent,
      "Refresh the dynamic tool.",
      {
        stream: true,
        historyOwnership: "external",
        maxTurns: 4,
      },
    );
    for await (const _event of result.toStream()) void _event;
    await result.completed;

    expect(result.finalOutput).toBe("done");
    expect(observedDefinitions).toEqual([[], ["First definition"], ["Current definition"]]);
  });

  test("rebinds historical disclosure to today's same-identity tool definition", async () => {
    let executedInput: { city: string; units: string } | undefined;
    const currentTool = tool({
      name: WEATHER_TOOL,
      description: "Look up weather using the current units-aware schema",
      parameters: {
        type: "object",
        properties: {
          city: { type: "string" },
          units: { type: "string" },
        },
        required: ["city", "units"],
        additionalProperties: false,
      },
      strict: false,
      execute: (input) => {
        executedInput = input as { city: string; units: string };
        return `${executedInput.city}:${executedInput.units}`;
      },
    }) as unknown as Tool;
    (currentTool as { deferLoading?: boolean }).deferLoading = true;
    const searchTool = toolSearchTool({
      execution: "client",
      execute: async () => [currentTool],
    });
    const agent = new Agent({
      name: "historical-tool-refresh-test",
      instructions: "Use current tools.",
      model: "scripted",
      tools: [currentTool, searchTool],
    });
    const model = new ScriptedStreamingModel([
      [
        {
          type: "function_call",
          callId: "current-weather-call",
          name: WEATHER_TOOL,
          arguments: JSON.stringify({ city: "Oslo", units: "metric" }),
        },
      ],
      [finalMessage("current-definition-used")],
    ]);
    const historicalInput = [
      {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "Old weather request" }],
      },
      {
        type: "tool_search_call",
        call_id: "old-weather-search",
        execution: "client",
        status: "completed",
        arguments: { query: "weather" },
      },
      {
        type: "tool_search_output",
        call_id: "old-weather-search",
        execution: "client",
        status: "completed",
        tools: [
          {
            type: "function",
            name: WEATHER_TOOL,
            description: "Old city-only weather schema",
            parameters: {
              type: "object",
              properties: { city: { type: "string" } },
              required: ["city"],
              additionalProperties: false,
            },
          },
        ],
      },
      {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "Use metric units now" }],
      },
    ];
    const result = await new Runner({ modelProvider: providerFor(model) }).run(
      agent,
      historicalInput as never,
      {
        stream: true,
        historyOwnership: "external",
        maxTurns: 4,
      },
    );
    for await (const _event of result.toStream()) void _event;
    await result.completed;

    expect(result.finalOutput).toBe("current-definition-used");
    expect(executedInput).toEqual({ city: "Oslo", units: "metric" });
  });

  test("omits lazy schemas on the wire, discloses real tool objects, and executes normally", async () => {
    let approvalChecks = 0;
    let executions = 0;
    const realTool = weatherTool({
      needsApproval: () => {
        approvalChecks += 1;
        return false;
      },
      execute: ({ city }) => {
        executions += 1;
        return `native:${city}`;
      },
    });
    const agent = agentWith(realTool);
    const runtime = installLazyToolRuntime(agent, "openai_native", new Set([SERVER_ID]));
    const model = new ScriptedStreamingModel([
      [
        {
          type: "tool_search_call",
          call_id: "native-search-1",
          execution: "client",
          status: "completed",
          arguments: { query: "weather city" },
        },
      ],
      [
        {
          type: "function_call",
          callId: "native-call-1",
          name: WEATHER_TOOL,
          arguments: JSON.stringify({ city: "Tokyo" }),
        },
      ],
      [finalMessage("native-done")],
    ]);

    const result = await runStreamed(agent, model, runtime);

    expect(result.finalOutput).toBe("native-done");
    expect(approvalChecks).toBe(1);
    expect(executions).toBe(1);
    expect((realTool as { deferLoading?: boolean }).deferLoading).not.toBe(true);
    expect(model.requests[0]!.tools.map((candidate) => candidate.name)).toEqual([
      "tool_search",
      "tool_list",
    ]);
    expect(JSON.stringify(model.requests[1]!.input)).toContain("tool_search_output");
    expect(JSON.stringify(model.requests[1]!.input)).toContain(WEATHER_TOOL);
    expect(model.requests[1]!.tools.map((candidate) => candidate.name)).toEqual([
      "tool_search",
      "tool_list",
    ]);
  });

  test("adds no SDK disclosure ledger when a native real-tool call reaches Runner", async () => {
    let executions = 0;
    const realTool = weatherTool({
      execute: ({ city }) => {
        executions += 1;
        return `remembered:${city}`;
      },
    });
    const agent = agentWith(realTool);
    const runtime = installLazyToolRuntime(agent, "openai_native", new Set([SERVER_ID]));
    const model = new ScriptedStreamingModel([
      [
        {
          type: "function_call",
          callId: "remembered-native-call",
          name: WEATHER_TOOL,
          arguments: JSON.stringify({ city: "Helsinki" }),
        },
      ],
      [finalMessage("remembered-done")],
    ]);

    const result = await runStreamed(agent, model, runtime);

    expect(result.finalOutput).toBe("remembered-done");
    expect(executions).toBe(1);
    expect(model.requests[0]!.tools.map((candidate) => candidate.name)).toEqual([
      "tool_search",
      "tool_list",
    ]);
  });

  test("keeps the native provider tool block byte-identical across lazy catalogues", async () => {
    const capture = async (realTool: Tool): Promise<ModelRequest["tools"]> => {
      const agent = agentWith(realTool);
      const runtime = installLazyToolRuntime(agent, "openai_native", new Set([SERVER_ID]));
      const model = new ScriptedStreamingModel([[finalMessage("done")]]);
      await runStreamed(agent, model, runtime);
      return model.requests[0]!.tools;
    };

    const first = await capture(weatherTool());
    const second = await capture(
      tool({
        name: `${SERVER_ID}__forecast_v2`,
        description: "A changed and much larger forecast schema",
        parameters: {
          type: "object",
          properties: {
            city: { type: "string" },
            days: { type: "number" },
            units: { type: "string" },
          },
          required: ["city"],
          additionalProperties: false,
        },
        strict: false,
        execute: () => "unused",
      }) as unknown as Tool,
    );

    expect(JSON.stringify(first)).toBe(JSON.stringify(second));
    expect(first.map((candidate) => candidate.name)).toEqual(["tool_search", "tool_list"]);
  });

  test("clears the SDK deferred gate; planted raw negative proves why", async () => {
    let executions = 0;
    const realTool = weatherTool({
      execute: () => {
        executions += 1;
        return "ran";
      },
    });
    (realTool as { deferLoading?: boolean }).deferLoading = true;
    const agent = agentWith(realTool);
    const runtime = installLazyToolRuntime(agent, "openai_native", new Set([SERVER_ID]));
    const model = new ScriptedStreamingModel([
      [
        {
          type: "function_call",
          callId: "unsearched-native-call",
          name: WEATHER_TOOL,
          arguments: JSON.stringify({ city: "Oslo" }),
        },
      ],
      [finalMessage("done")],
    ]);

    const result = await runStreamed(agent, model, runtime);
    expect(result.finalOutput).toBe("done");
    expect(executions).toBe(1);
    expect((realTool as { deferLoading?: boolean }).deferLoading).toBe(false);

    const rawTool = weatherTool();
    (rawTool as { deferLoading?: boolean }).deferLoading = true;
    const rawAgent = agentWith(rawTool);
    const rawModel = new ScriptedStreamingModel([
      [
        {
          type: "function_call",
          callId: "raw-deferred-call",
          name: WEATHER_TOOL,
          arguments: JSON.stringify({ city: "Oslo" }),
        },
      ],
    ]);
    const rawRunner = new Runner({ modelProvider: providerFor(rawModel) });
    const rawResult = await rawRunner.run(rawAgent, "weather", {
      stream: true,
      maxTurns: 2,
    });
    await expect(
      (async () => {
        for await (const _event of rawResult.toStream()) void _event;
        await rawResult.completed;
      })(),
    ).rejects.toThrow(/tool_search|not loaded/i);
  });

  test("binds a remembered native name after the preparation fence settles", async () => {
    let releasePreparation!: () => void;
    let preparationSettled = false;
    const preparation = new Promise<void>((resolve) => {
      releasePreparation = () => {
        preparationSettled = true;
        resolve();
      };
    });
    let executions = 0;
    const realTool = weatherTool({
      execute: ({ city }) => {
        executions += 1;
        return `fenced:${city}`;
      },
    });
    const agent = agentWith(realTool);
    const baseGetAllTools = agent.getAllTools.bind(agent);
    agent.getAllTools = async (runContext) =>
      preparationSettled ? await baseGetAllTools(runContext) : [];
    const runtime = installLazyToolRuntime(
      agent,
      "openai_native",
      new Set([SERVER_ID]),
      preparation,
      new Set([SERVER_ID]),
    );
    const model = new ScriptedStreamingModel([
      [
        {
          type: "function_call",
          callId: "fenced-native-call",
          name: WEATHER_TOOL,
          arguments: JSON.stringify({ city: "Bergen" }),
        },
      ],
      [finalMessage("fenced-done")],
    ]);

    const running = runStreamed(agent, model, runtime);
    await Bun.sleep(0);
    expect(model.requests).toHaveLength(1);
    expect(model.requests[0]!.tools.map((candidate) => candidate.name)).toEqual([
      "tool_search",
      "tool_list",
    ]);
    expect(executions).toBe(0);

    releasePreparation();
    const result = await running;
    expect(result.finalOutput).toBe("fenced-done");
    expect(executions).toBe(1);
    expect(JSON.stringify(model.requests[1]!.input)).not.toContain("not found");
  });

  test("resolves a qualified remembered name to the same catalog tool", async () => {
    const agent = agentWith(weatherTool());
    const runtime = installLazyToolRuntime(
      agent,
      "openai_native",
      new Set([SERVER_ID]),
      Promise.resolve(),
      new Set([SERVER_ID]),
    );
    await agent.getAllTools(undefined as never);
    const resolved = await runtime.resolveAuthorizedFunctionTool(`mcp.${WEATHER_TOOL}`);
    expect(resolved?.name).toBe(WEATHER_TOOL);
  });

  test("returns a typed model-visible error for a revoked native name", async () => {
    const agent = agentWith(weatherTool());
    const runtime = installLazyToolRuntime(
      agent,
      "openai_native",
      new Set([SERVER_ID]),
      Promise.resolve(),
      new Set([SERVER_ID]),
    );
    const model = new ScriptedStreamingModel([
      [
        {
          type: "function_call",
          callId: "revoked-native-call",
          name: `${SERVER_ID}__removed`,
          arguments: JSON.stringify({}),
        },
      ],
      [finalMessage("recovered")],
    ]);

    const result = await runStreamed(agent, model, runtime);
    expect(result.finalOutput).toBe("recovered");
    const followUp = JSON.stringify(model.requests[1]!.input);
    expect(followUp).toContain(`${SERVER_ID}__removed`);
    expect(followUp.toLowerCase()).toContain("not found");
  });

  test("resumes a native pending-approval call after the catalog is ready", async () => {
    let firstPreparationSettled = false;
    let releaseFirstPreparation!: () => void;
    const firstPreparation = new Promise<void>((resolve) => {
      releaseFirstPreparation = () => {
        firstPreparationSettled = true;
        resolve();
      };
    });
    let executions = 0;
    const firstAgent = agentWith(
      weatherTool({
        needsApproval: () => true,
        execute: () => {
          executions += 1;
          return "first-runtime-must-not-execute";
        },
      }),
    );
    const firstLoader = firstAgent.getAllTools.bind(firstAgent);
    firstAgent.getAllTools = async (runContext) =>
      firstPreparationSettled ? await firstLoader(runContext) : [];
    const firstRuntime = installLazyToolRuntime(
      firstAgent,
      "openai_native",
      new Set([SERVER_ID]),
      firstPreparation,
      new Set([SERVER_ID]),
    );
    const firstModel = new ScriptedStreamingModel([
      [
        {
          type: "function_call",
          callId: "native-approval",
          name: WEATHER_TOOL,
          arguments: JSON.stringify({ city: "Tromso" }),
        },
      ],
    ]);
    const firstRunPromise = runStreamed(firstAgent, firstModel, firstRuntime);
    await Bun.sleep(0);
    releaseFirstPreparation();
    const interrupted = await firstRunPromise;
    expect(interrupted.interruptions).toHaveLength(1);
    expect(executions).toBe(0);

    const resumedAgent = agentWith(
      weatherTool({
        needsApproval: () => true,
        execute: ({ city }) => {
          executions += 1;
          return `native-fresh:${city}`;
        },
      }),
    );
    let resumedPreparationSettled = false;
    let releaseResumedPreparation!: () => void;
    const resumedPreparation = new Promise<void>((resolve) => {
      releaseResumedPreparation = () => {
        resumedPreparationSettled = true;
        resolve();
      };
    });
    const resumedLoader = resumedAgent.getAllTools.bind(resumedAgent);
    resumedAgent.getAllTools = async (runContext) =>
      resumedPreparationSettled ? await resumedLoader(runContext) : [];
    const resumedRuntime = installLazyToolRuntime(
      resumedAgent,
      "openai_native",
      new Set([SERVER_ID]),
      resumedPreparation,
      new Set([SERVER_ID]),
    );
    const resumedStatePromise = restoreInterruptedRunState(
      resumedAgent,
      interrupted.state.toString(),
    );
    await Bun.sleep(0);
    releaseResumedPreparation();
    const resumedState = await resumedStatePromise;
    const [approval] = resumedState.getInterruptions();
    expect(approval).toBeDefined();
    resumedState.approve(approval!);
    const resumedModel = new ScriptedStreamingModel([[finalMessage("native-fresh-done")]]);
    const resumed = await new Runner({
      modelProvider: new LazyToolModelProvider(providerFor(resumedModel), resumedRuntime),
    }).run(resumedAgent, resumedState, {
      stream: true,
      historyOwnership: "external",
      maxTurns: 8,
      toolNotFoundBehavior: "return_error_to_model",
      resolveMissingFunctionTool: createResolveMissingFunctionTool(resumedRuntime),
    });
    for await (const _event of resumed.toStream()) void _event;
    await resumed.completed;

    expect(resumed.finalOutput).toBe("native-fresh-done");
    expect(executions).toBe(1);
  });

  test("resumes a SandboxAgent pending-approval call whose tool is off agent.tools", async () => {
    let firstPreparationSettled = false;
    let releaseFirstPreparation!: () => void;
    const firstPreparation = new Promise<void>((resolve) => {
      releaseFirstPreparation = () => {
        firstPreparationSettled = true;
        resolve();
      };
    });
    let executions = 0;
    const firstAgent = agentWith(
      weatherTool({
        needsApproval: () => true,
        execute: () => {
          executions += 1;
          return "first-runtime-must-not-execute";
        },
      }),
    );
    const firstLoader = firstAgent.getAllTools.bind(firstAgent);
    firstAgent.getAllTools = async (runContext) =>
      firstPreparationSettled ? await firstLoader(runContext) : [];
    const firstRuntime = installLazyToolRuntime(
      firstAgent,
      "openai_native",
      new Set([SERVER_ID]),
      firstPreparation,
      new Set([SERVER_ID]),
    );
    const firstModel = new ScriptedStreamingModel([
      [
        {
          type: "function_call",
          callId: "sandbox-native-approval",
          name: WEATHER_TOOL,
          arguments: JSON.stringify({ city: "Tromso" }),
        },
      ],
    ]);
    const firstRunPromise = runStreamed(firstAgent, firstModel, firstRuntime);
    await Bun.sleep(0);
    releaseFirstPreparation();
    const interrupted = await firstRunPromise;
    expect(interrupted.interruptions).toHaveLength(1);
    expect(executions).toBe(0);

    const resumedAgent = sandboxAgentWithCatalogTool(
      weatherTool({
        needsApproval: () => true,
        execute: ({ city }) => {
          executions += 1;
          return `sandbox-fresh:${city}`;
        },
      }),
    );
    let resumedPreparationSettled = false;
    let releaseResumedPreparation!: () => void;
    const resumedPreparation = new Promise<void>((resolve) => {
      releaseResumedPreparation = () => {
        resumedPreparationSettled = true;
        resolve();
      };
    });
    const resumedLoader = resumedAgent.getAllTools.bind(resumedAgent);
    resumedAgent.getAllTools = async (runContext) =>
      resumedPreparationSettled ? await resumedLoader(runContext) : [];
    installLazyToolRuntime(
      resumedAgent,
      "openai_native",
      new Set([SERVER_ID]),
      resumedPreparation,
      new Set([SERVER_ID]),
    );
    const resumedStatePromise = restoreInterruptedRunState(
      resumedAgent,
      interrupted.state.toString(),
    );
    await Bun.sleep(0);
    releaseResumedPreparation();
    const resumedState = await resumedStatePromise;
    const resumedInternals = resumedState as unknown as {
      _context: unknown;
      _lastProcessedResponse: {
        functions: Array<{
          tool: { invoke: (runContext: unknown, input: string) => Promise<unknown> };
        }>;
      };
    };
    const bound = resumedInternals._lastProcessedResponse.functions[0]?.tool;
    expect(bound).toBeDefined();
    await expect(
      bound!.invoke(resumedInternals._context, JSON.stringify({ city: "Tromso" })),
    ).resolves.toBe("sandbox-fresh:Tromso");
    expect(executions).toBe(1);
  });
});

describe("opening tool load", () => {
  const NEIGHBOUR_TOOL = `${SERVER_ID}__forecast_lookup`;

  function neighbourTool(): Tool {
    return tool({
      name: NEIGHBOUR_TOOL,
      description: "Look up the weather forecast for a city",
      parameters: {
        type: "object",
        properties: { city: { type: "string" } },
        required: ["city"],
        additionalProperties: false,
      },
      strict: false,
      execute: () => "unused",
    }) as unknown as Tool;
  }

  function weatherAgent(execute: (input: { city: string }) => string) {
    return new Agent({
      name: "lazy-test",
      instructions: "Use tools.",
      model: "scripted",
      tools: [weatherTool({ execute }), neighbourTool()],
    });
  }

  function directCall(transport: string): ModelResponse["output"][number] {
    return (
      transport === "generic_dispatch"
        ? {
            type: "function_call",
            callId: "weather",
            name: "tool_invoke",
            arguments: JSON.stringify({ name: WEATHER_TOOL, arguments: { city: "Oslo" } }),
          }
        : {
            type: "function_call",
            callId: "weather",
            name: WEATHER_TOOL,
            arguments: JSON.stringify({ city: "Oslo" }),
          }
    ) as never;
  }

  for (const transport of ["codex_native", "openai_native", "generic_dispatch"] as const) {
    test(`${transport}: the first provider request already holds the tool, with an unchanged tool block`, async () => {
      const cities: string[] = [];
      const plainAgent = weatherAgent(() => "unused");
      const plainRuntime = installLazyToolRuntime(plainAgent, transport, new Set([SERVER_ID]));
      const plain = new ScriptedStreamingModel([[finalMessage("plain")]]);
      await runStreamed(plainAgent, plain, plainRuntime);

      const agent = weatherAgent((input) => {
        cities.push(input.city);
        return `weather:${input.city}`;
      });
      const runtime = installLazyToolRuntime(agent, transport, new Set([SERVER_ID]));
      runtime.loadAtOpening(["weather_lookup", "not_a_tool"]);
      const model = new ScriptedStreamingModel([[directCall(transport)], [finalMessage("done")]]);
      const result = await runStreamed(agent, model, runtime);

      expect(result.finalOutput).toBe("done");
      expect(cities).toEqual(["Oslo"]);
      // No provider round trip searched: the model's first step called the tool.
      expect(model.requests).toHaveLength(2);
      const first = model.requests[0]!;
      expect(JSON.stringify(first.tools)).toBe(JSON.stringify(plain.requests[0]!.tools));
      expect(JSON.stringify(first.tools)).not.toContain(WEATHER_TOOL);
      expect(first.systemInstructions).toBe(plain.requests[0]!.systemInstructions);
      const input = first.input as Array<Record<string, unknown>>;
      // The person's message is unchanged and the load follows it.
      expect(JSON.stringify(input[0])).toBe(
        JSON.stringify((plain.requests[0]!.input as unknown[])[0]),
      );
      const call = input[1]!;
      const args = { query: "", names: [WEATHER_TOOL] };
      if (transport === "generic_dispatch") {
        expect(call).toMatchObject({
          type: "function_call",
          callId: "call_opening_tools",
          name: "tool_search",
          arguments: JSON.stringify(args),
        });
      } else {
        expect(call).toMatchObject({
          type: "tool_search_call",
          execution: "client",
          arguments: args,
        });
        expect(input[2]).toMatchObject({ type: "tool_search_output" });
        expect(JSON.stringify(input[2])).toContain(WEATHER_TOOL);
      }
      const loaded = JSON.stringify(input.slice(1));
      expect(loaded).toContain("Look up the current weather for a city");
      expect(loaded).not.toContain(NEIGHBOUR_TOOL);
      expect(loaded).not.toContain("not_a_tool");
      expect(JSON.stringify(input)).not.toContain("opengeni.opening_tool_load");
    });
  }

  test("a non-streamed run loads the same way", async () => {
    const agent = weatherAgent(() => "unused");
    const runtime = installLazyToolRuntime(agent, "openai_native", new Set([SERVER_ID]));
    runtime.loadAtOpening([WEATHER_TOOL]);
    const model = new CapturingModel();
    const result = await new Runner({
      modelProvider: new LazyToolModelProvider(providerFor(model), runtime),
    }).run(agent, "What is the weather?", {
      historyOwnership: "external",
      maxTurns: 4,
      resolveMissingFunctionTool: createResolveMissingFunctionTool(runtime),
    });
    expect(result.finalOutput).toBe("ok");
    expect(model.requests).toHaveLength(1);
    const input = model.requests[0]!.input as Array<Record<string, unknown>>;
    expect(input.map((item) => item.type ?? item.role)).toEqual([
      "message",
      "tool_search_call",
      "tool_search_output",
    ]);
  });

  test("the local load is never reported as a provider response", async () => {
    const agent = weatherAgent(() => "unused");
    const runtime = installLazyToolRuntime(agent, "openai_native", new Set([SERVER_ID]));
    runtime.loadAtOpening([WEATHER_TOOL]);
    const model = new ScriptedStreamingModel([[finalMessage("done")]]);
    const result = await new Runner({
      modelProvider: new LazyToolModelProvider(providerFor(model), runtime),
    }).run(agent, "What is the weather?", {
      stream: true,
      historyOwnership: "external",
      maxTurns: 4,
    });
    const terminals: Array<ReturnType<typeof modelTerminalResponseFromSdkEvent>> = [];
    let openings = 0;
    for await (const event of result.toStream()) {
      if (event.type !== "raw_model_stream_event" || event.data.type !== "response_done") continue;
      if (isOpeningToolLoadResponse(event.data)) openings++;
      terminals.push(modelTerminalResponseFromSdkEvent(event as never));
    }
    await result.completed;
    expect(openings).toBe(1);
    // Usage, billing and timing see only the one provider response.
    expect(terminals.map((terminal) => terminal?.responseId ?? null)).toEqual([null, "response-1"]);
    expect(result.rawResponses).toHaveLength(2);
    expect(result.state.usage.requests).toBe(1);
  });

  for (const transport of ["openai_native", "generic_dispatch"] as const) {
    test(`${transport}: a later attempt whose history holds the load never loads again`, async () => {
      const definition = {
        type: "function",
        name: WEATHER_TOOL,
        description: "Look up the current weather for a city",
        parameters: {
          type: "object",
          properties: { city: { type: "string" } },
          required: ["city"],
          additionalProperties: false,
        },
        strict: false,
      };
      const args = { query: "", names: [WEATHER_TOOL] };
      const stored =
        transport === "generic_dispatch"
          ? [
              {
                type: "function_call",
                callId: "call_opening_tools",
                name: "tool_search",
                arguments: JSON.stringify(args),
                status: "completed",
              },
              {
                type: "function_call_result",
                callId: "call_opening_tools",
                name: "tool_search",
                status: "completed",
                output: JSON.stringify({
                  tools: [{ name: WEATHER_TOOL, description: definition.description }],
                  schemasLoaded: true,
                  unavailable: [],
                }),
              },
            ]
          : [
              {
                type: "tool_search_call",
                call_id: "call_opening_tools",
                execution: "client",
                status: "completed",
                arguments: args,
              },
              {
                type: "tool_search_output",
                execution: "client",
                status: "completed",
                tools: [definition],
                providerData: { call_id: "call_opening_tools", execution: "client" },
              },
            ];
      // The first attempt's message and load, then an update delivered before
      // a later attempt of the same turn.
      const history = [
        { type: "message", role: "user", content: "What is the weather?" },
        ...stored,
        { type: "message", role: "user", content: "Update: the person is in Oslo." },
      ];
      const agent = weatherAgent(() => "unused");
      const runtime = installLazyToolRuntime(agent, transport, new Set([SERVER_ID]));
      runtime.loadAtOpening([WEATHER_TOOL]);
      const model = new ScriptedStreamingModel([[finalMessage("ok")]]);
      const result = await new Runner({
        modelProvider: new LazyToolModelProvider(providerFor(model), runtime),
      }).run(agent, structuredClone(history) as never, {
        stream: true,
        historyOwnership: "external",
        maxTurns: 4,
      });
      for await (const _event of result.toStream()) void _event;
      await result.completed;
      expect(model.requests).toHaveLength(1);
      const input = model.requests[0]!.input as Array<Record<string, unknown>>;
      // The stored load keeps its place before the later message, once.
      expect(input.map((item) => item.type ?? item.role)).toEqual(history.map((item) => item.type));
      expect(input.at(-1)).toMatchObject({
        role: "user",
        content: "Update: the person is in Oslo.",
      });
    });
  }

  test("nothing loads without opening tools, for unknown names, or mid-turn", async () => {
    const run = async (names: string[] | null, history: boolean) => {
      const agent = weatherAgent(() => "unused");
      const runtime = installLazyToolRuntime(agent, "openai_native", new Set([SERVER_ID]));
      if (names) runtime.loadAtOpening(names);
      const model = new ScriptedStreamingModel([[finalMessage("ok")]]);
      const runner = new Runner({
        modelProvider: new LazyToolModelProvider(providerFor(model), runtime),
      });
      const input = history
        ? [
            { type: "message", role: "user", content: "What is the weather?" },
            {
              type: "function_call",
              callId: "earlier",
              name: "other",
              arguments: "{}",
              status: "completed",
            },
            { type: "function_call_result", callId: "earlier", name: "other", output: "ok" },
          ]
        : "What is the weather?";
      const result = await runner.run(agent, input as never, {
        stream: true,
        historyOwnership: "external",
        maxTurns: 4,
      });
      for await (const _event of result.toStream()) void _event;
      await result.completed;
      return model.requests;
    };
    const plain = await run(null, false);
    expect(plain).toHaveLength(1);
    for (const requests of [await run(["unknown_tool"], false), await run([WEATHER_TOOL], true)]) {
      expect(requests).toHaveLength(1);
      expect(JSON.stringify(requests[0]!.input)).not.toContain("call_opening_tools");
    }
    expect(JSON.stringify((await run(["unknown_tool"], false))[0])).toBe(JSON.stringify(plain[0]));
  });
});
