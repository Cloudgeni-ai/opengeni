import { describe, expect, test } from "bun:test";
import {
  Agent,
  Runner,
  tool,
  type Model,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type StreamEvent,
  type Tool,
  Usage,
} from "@openai/agents";
import type { ResolvedModelProvider } from "@opengeni/config";
import { testSettings } from "@opengeni/testing/settings";
import { z } from "zod";
import { LazyToolModelProvider } from "../src/lazy-tool-transport/model";
import {
  LazyToolRuntime,
  createResolveMissingFunctionTool,
  installLazyToolRuntime,
} from "../src/lazy-tool-transport";
import { expandInteractionFamilyDisclosures } from "../src/lazy-tool-transport/family-disclosures";
import {
  restoreGenericDispatchHistoryItems,
  transformGenericDispatchResponse,
} from "../src/lazy-tool-transport/dispatch-history";
import { anthropicMessages } from "../src/anthropic-messages/messages";
import { baseModelInputFilterForSettings } from "../src/model-input";
import { modelRequestPolicyForProvider } from "../src/model-provider-request-policy";
import {
  OpenGeniChatCompletionsModel,
  OpenGeniResponsesModel,
} from "../src/model-provider-routing";
import { ReplayableJsonOpenAI, requestBodyText } from "../src/replayable-json-body";
import { interactionToolInputJsonSchema } from "../src/interaction-tool-json-schema";
import { projectHistoryForProvider, TOOL_DISCLOSURE_KEY } from "../src/provider-history-adapter";

const OPEN = "interaction__browser_open";
const OBSERVE = "interaction__browser_observe";
const ACT = "interaction__browser_act";
const MARKER = "opengeni.family_disclosure.v1";

function interactionTool(name: string, executions: string[]): Tool {
  return tool({
    name,
    description: `${name} description`,
    parameters: {
      type: "object",
      properties: { browserSessionId: { type: "string" } },
      additionalProperties: false,
    },
    strict: false,
    execute: () => {
      executions.push(name);
      return JSON.stringify({ ok: true, tool: name });
    },
  }) as unknown as Tool;
}

function responseDone(id: string, output: ModelResponse["output"]): StreamEvent {
  return {
    type: "response_done",
    response: { id, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, output },
  } as StreamEvent;
}

class ScriptedModel implements Model {
  readonly requests: ModelRequest[] = [];
  constructor(private readonly outputs: ModelResponse["output"][]) {}
  async getResponse(): Promise<ModelResponse> {
    throw new Error("streaming only");
  }
  async *getStreamedResponse(request: ModelRequest): AsyncIterable<StreamEvent> {
    const { signal: _signal, ...rest } = request;
    this.requests.push({
      ...rest,
      input: structuredClone(request.input),
      tools: structuredClone(request.tools),
    } as ModelRequest);
    const output = this.outputs[this.requests.length - 1];
    if (!output) throw new Error("script exhausted");
    yield responseDone(`response-${this.requests.length}`, output);
  }
}

function call(callId: string, name: string): ModelResponse["output"][number] {
  return { type: "function_call", callId, name, arguments: "{}", status: "completed" };
}

const done: ModelResponse["output"][number] = {
  type: "message",
  role: "assistant",
  status: "completed",
  content: [{ type: "output_text", text: "done" }],
};

async function runBrowserTask(
  transport: "codex_native" | "openai_native" | "generic_dispatch",
  directGenericCall = false,
) {
  const executions: string[] = [];
  const agent = new Agent({
    name: "family-test",
    instructions: "Use tools.",
    model: "scripted",
    tools: [
      interactionTool(OPEN, executions),
      interactionTool(OBSERVE, executions),
      interactionTool(ACT, executions),
      interactionTool("connected__weather_lookup", executions),
    ],
  });
  const runtime = installLazyToolRuntime(agent, transport, new Set());
  const act =
    transport === "generic_dispatch" && !directGenericCall
      ? {
          type: "function_call" as const,
          callId: "act-1",
          name: "tool_invoke",
          arguments: JSON.stringify({ name: ACT, arguments: {} }),
          status: "completed" as const,
        }
      : call("act-1", ACT);
  const model = new ScriptedModel([[call("open-1", OPEN)], [act], [done]]);
  const runner = new Runner({
    modelProvider: new LazyToolModelProvider(
      { getModel: () => model } satisfies ModelProvider,
      runtime,
    ),
  });
  const result = await runner.run(agent, "Open the page and click submit", {
    stream: true,
    historyOwnership: "external",
    maxTurns: 6,
    toolNotFoundBehavior: "return_error_to_model",
    resolveMissingFunctionTool: createResolveMissingFunctionTool(runtime),
    callModelInputFilter: baseModelInputFilterForSettings(testSettings({ sandboxBackend: "none" })),
  });
  for await (const _event of result.toStream()) void _event;
  await result.completed;
  return { model, executions };
}

function itemTypes(input: ModelRequest["input"]): string[] {
  return (input as Array<Record<string, unknown>>).map((item) =>
    item.type === "function_call" || item.type === "function_call_result"
      ? `${String(item.type)}:${String(item.name)}`
      : String(item.type ?? item.role),
  );
}

function disclosedNames(item: Record<string, unknown>): string[] {
  const disclosure = (item.providerData as Record<string, { tools: { name: string }[] }>)[
    TOOL_DISCLOSURE_KEY
  ]!;
  return disclosure.tools.map((entry) => entry.name);
}

describe("interaction family disclosure", () => {
  test.each(["codex_native", "openai_native"] as const)(
    "%s: browser_open's step is followed by one tool declaration, and the tools bind by name",
    async (transport) => {
      const { model, executions } = await runBrowserTask(transport);
      const firstTools = model.requests[0]!.tools.map((candidate) => candidate.name);
      expect(firstTools).toContain(OPEN);
      expect(firstTools).not.toContain(ACT);
      expect(firstTools).not.toContain(OBSERVE);

      expect(executions).toEqual([OPEN, ACT]);
      const second = model.requests[1]!.input as Array<Record<string, unknown>>;
      expect(itemTypes(second).slice(-3)).toEqual([
        `function_call:${OPEN}`,
        `function_call_result:${OPEN}`,
        "message",
      ]);
      const declaration = second.at(-1)!;
      expect(declaration.role).toBe("developer");
      expect(disclosedNames(declaration)).toEqual([OBSERVE, ACT]);
      // No search happened, so no search items appear.
      expect(itemTypes(second).filter((type) => type.includes("tool_search"))).toEqual([]);
      // Native transports have no tool_invoke router. Where a route needs the
      // text form, it asks the model to load the tools with native tool_search.
      expect(String(declaration.content)).toBe(
        `These tools are now available: ${OBSERVE}, ${ACT}. Load them with tool_search using names ${JSON.stringify([OBSERVE, ACT])}, then call them by name.`,
      );

      // A verified route sees the standard Responses form.
      const wire = projectHistoryForProvider(second, "responses", {
        declaresAdditionalTools: true,
      }).at(-1)!;
      expect(wire.type).toBe("unknown");
      expect((wire.providerData as Record<string, unknown>).type).toBe("additional_tools");
      // Any other Responses route gets the developer-message form.
      const fallback = projectHistoryForProvider(second, "responses").at(-1)!;
      expect(fallback.providerData).toEqual({
        type: "message",
        role: "developer",
        content: declaration.content,
      });

      // Later requests reproduce the identical prefix, and the marker never
      // reaches the provider.
      const third = model.requests[2]!.input;
      expect(JSON.stringify((third as unknown[]).slice(0, second.length))).toBe(
        JSON.stringify(second),
      );
      for (const request of model.requests) {
        expect(JSON.stringify(request.input)).not.toContain(MARKER);
      }
    },
  );

  test.each([false, true])(
    "generic dispatch: the declaration is not a search, and tools run via tool_invoke or by name (direct %p)",
    async (direct) => {
      const { model, executions } = await runBrowserTask("generic_dispatch", direct);
      const firstTools = model.requests[0]!.tools.map((candidate) => candidate.name);
      expect(firstTools).toContain(OPEN);
      expect(firstTools).not.toContain(ACT);
      expect(executions).toEqual([OPEN, ACT]);
      const second = model.requests[1]!.input as Array<Record<string, unknown>>;
      expect(itemTypes(second).slice(-2)).toEqual([`function_call_result:${OPEN}`, "message"]);
      expect(disclosedNames(second.at(-1)!)).toEqual([OBSERVE, ACT]);
      // The text offers tool_invoke alone: a provider that only accepts
      // declared tool names would run another tool for a call by name. Such a
      // call is still bound when a provider passes it through (direct true).
      expect(String(second.at(-1)!.content)).toStartWith(
        "These tools are now available through tool_invoke: pass the tool's exact name and a nested arguments object. Do not call one by its own name, which may run a different tool. Definitions:\n",
      );
      expect(JSON.stringify(second)).not.toContain("tool_search");
      for (const request of model.requests) {
        expect(JSON.stringify(request.input)).not.toContain(MARKER);
      }
    },
  );

  test.each(["openai_native", "generic_dispatch"] as const)(
    "%s: reading a Skill loads the tools it declares, by reference name, after its result",
    async (transport) => {
      const executions: string[] = [];
      const agent = new Agent({
        name: "skill-tools-test",
        instructions: "Use tools.",
        model: "scripted",
        tools: [
          interactionTool("skill_read", executions),
          interactionTool("records_swap", executions),
          interactionTool("records_get_line", executions),
          interactionTool("unrelated_tool", executions),
        ],
      });
      const references = new Map(
        ["records_swap", "records_get_line"].map((wireName) => [
          wireName,
          {
            wireName,
            namespace: "records",
            namespaceBase: "records",
            registryId: "account-0123",
            toolName: wireName.replace("records_", "records-"),
          },
        ]),
      );
      const runtime = installLazyToolRuntime(
        agent,
        transport,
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
        () => references,
      );
      const asked: unknown[] = [];
      runtime.callDisclosure = (name) =>
        name === "skill_read"
          ? async (args) => {
              asked.push(args);
              return ["records.records-swap", "records__records-get_line", "missing.tool"];
            }
          : undefined;
      const read = {
        type: "function_call" as const,
        callId: "read-1",
        name: "skill_read",
        arguments: JSON.stringify({ skill: "records-help" }),
        status: "completed" as const,
      };
      const model = new ScriptedModel([[read], [call("swap-1", "records_swap")], [done]]);
      const runner = new Runner({
        modelProvider: new LazyToolModelProvider(
          { getModel: () => model } satisfies ModelProvider,
          runtime,
        ),
      });
      const result = await runner.run(agent, "Swap the record", {
        stream: true,
        historyOwnership: "external",
        maxTurns: 6,
        toolNotFoundBehavior: "return_error_to_model",
        resolveMissingFunctionTool: createResolveMissingFunctionTool(runtime),
        callModelInputFilter: baseModelInputFilterForSettings(
          testSettings({ sandboxBackend: "none" }),
        ),
      });
      for await (const _event of result.toStream()) void _event;
      await result.completed;

      expect(asked).toEqual([{ skill: "records-help" }]);
      expect(executions).toEqual(["skill_read", "records_swap"]);
      const second = model.requests[1]!.input as Array<Record<string, unknown>>;
      expect(itemTypes(second).slice(-2)).toEqual(["function_call_result:skill_read", "message"]);
      expect(disclosedNames(second.at(-1)!)).toEqual(["records_swap", "records_get_line"]);
      const third = model.requests[2]!.input;
      expect(JSON.stringify((third as unknown[]).slice(0, second.length))).toBe(
        JSON.stringify(second),
      );
    },
  );

  test("does not repeat tools the history already disclosed", () => {
    const marker = {
      version: 1,
      tools: [
        { type: "function", name: OBSERVE, description: "", parameters: {} },
        { type: "function", name: ACT, description: "", parameters: {} },
      ],
    };
    const history = [
      { type: "tool_search_call", call_id: "s1", execution: "client", arguments: {} },
      {
        type: "tool_search_output",
        call_id: "s1",
        execution: "client",
        tools: [{ type: "function", name: ACT }],
      },
      { type: "function_call", callId: "o1", name: OPEN, providerData: { [MARKER]: marker } },
      { type: "function_call_result", callId: "o1", name: OPEN, output: "{}" },
      { type: "message", role: "assistant", content: "opened" },
      { type: "function_call", callId: "o2", name: OPEN, providerData: { [MARKER]: marker } },
      { type: "function_call_result", callId: "o2", name: OPEN, output: "{}" },
    ];
    const expanded = expandInteractionFamilyDisclosures(history) as Array<Record<string, unknown>>;
    // One declaration, after the first open's step; the second open adds nothing new.
    expect(expanded.length).toBe(history.length + 1);
    expect(expanded[4]!.role).toBe("developer");
    expect(disclosedNames(expanded[4]!)).toEqual([OBSERVE]);
    // Expanding is pure and identity-stable, and the marker is removed by the projection.
    expect(expandInteractionFamilyDisclosures(history)[4]).toBe(expanded[4]);
    expect(JSON.stringify(restoreGenericDispatchHistoryItems(expanded))).not.toContain(MARKER);
  });

  test("an entry call inside a parallel step declares its tools after all of that step's results", () => {
    const marker = (name: string) => ({
      version: 1,
      tools: [{ type: "function", name, description: "", parameters: {} }],
    });
    const exec = (callId: string) => ({
      type: "function_call",
      callId,
      name: "exec_command",
      arguments: "{}",
      status: "completed",
    });
    const entry = (callId: string, name: string, disclosed: string) => ({
      type: "function_call",
      callId,
      name,
      arguments: "{}",
      status: "completed",
      providerData: { [MARKER]: marker(disclosed) },
    });
    const result = (callId: string, name: string) => ({
      type: "function_call_result",
      callId,
      name,
      status: "completed",
      output: { type: "text", text: callId },
    });
    const history = [
      { type: "message", role: "user", content: "check the page, the screen and the logs" },
      exec("toolu_01First"),
      entry("toolu_01Open", OPEN, OBSERVE),
      entry("toolu_01Computer", "interaction__computer_open", "interaction__computer_observe"),
      exec("toolu_01Fourth"),
      result("toolu_01First", "exec_command"),
      result("toolu_01Open", OPEN),
      result("toolu_01Computer", "interaction__computer_open"),
      result("toolu_01Fourth", "exec_command"),
    ];
    const expanded = restoreGenericDispatchHistoryItems(
      expandInteractionFamilyDisclosures(history),
    ) as Array<Record<string, unknown>>;
    // One declaration for both families, after the step's last result.
    expect(expanded).toHaveLength(history.length + 1);
    expect(expanded.slice(0, history.length)).toEqual(
      restoreGenericDispatchHistoryItems(history) as Array<Record<string, unknown>>,
    );
    expect(disclosedNames(expanded.at(-1)!)).toEqual([OBSERVE, "interaction__computer_observe"]);

    // Claude receives one uninterrupted results message, then the system declaration.
    const claude = anthropicMessages(
      projectHistoryForProvider(expanded, "anthropic-messages") as ModelRequest["input"],
    );
    expect(claude.map((message) => message.role)).toEqual(["user", "assistant", "user", "system"]);
    expect(
      claude[2]!.content.map((block) => (block as { tool_use_id?: string }).tool_use_id),
    ).toEqual(["toolu_01First", "toolu_01Open", "toolu_01Computer", "toolu_01Fourth"]);

    // Chat answers every call before the system declaration.
    const chat = projectHistoryForProvider(expanded, "chat");
    expect(chat.slice(0, -1)).toEqual(expanded.slice(0, -1));
    expect(chat.at(-1)!.role).toBe("system");

    // A later step leaves the declaration where it was.
    const next = [...history, { type: "message", role: "assistant", content: "done" }];
    const later = expandInteractionFamilyDisclosures(next) as Array<Record<string, unknown>>;
    expect(later.length).toBe(next.length + 1);
    expect(later[history.length]).toBe(expandInteractionFamilyDisclosures(history).at(-1));
  });

  test("a tagged union with two members for one tag shows one entry", () => {
    const schema = interactionToolInputJsonSchema(
      z.object({
        placement: z.union([
          z.object({ kind: z.literal("box"), boxId: z.string() }).strict(),
          z.object({ kind: z.literal("device"), deviceId: z.string() }).strict(),
          z.object({ kind: z.literal("device") }).strict(),
        ]),
      }),
    );
    const placement = (schema.properties as Record<string, { description: string }>).placement!;
    expect(placement.description).toBe(
      "Fields by kind (? = optional): box: boxId; device: deviceId?.",
    );
  });
});

describe("a generic declaration after a switch to native search", () => {
  const WEATHER = "connected__weather_lookup";

  function nativeResponsesModel(bodies: Array<Record<string, unknown>>) {
    const provider: ResolvedModelProvider = {
      id: "openai-fixture",
      label: "Fixture",
      kind: "openai",
      api: "responses",
      wireProfile: "openai",
      builtin: false,
      baseUrl: "https://responses.example.test/v1",
      apiKey: "fixture-key",
    };
    const fetch = (async (_url, init) => {
      const text = await requestBodyText(init?.body);
      bodies.push(JSON.parse(text));
      const reply = {
        id: "resp_fixture",
        object: "response",
        status: "completed",
        output: [
          {
            id: "msg_fixture",
            type: "message",
            role: "assistant",
            status: "completed",
            content: [{ type: "output_text", text: "Done.", annotations: [] }],
          },
        ],
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      };
      const events = [{ type: "response.completed", response: reply }];
      return JSON.parse(text).stream
        ? new Response(
            events
              .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
              .join(""),
            { headers: { "content-type": "text/event-stream" } },
          )
        : Response.json(reply);
    }) as typeof globalThis.fetch;
    const client = new ReplayableJsonOpenAI(
      { apiKey: "fixture-key", baseURL: provider.baseUrl, maxRetries: 0, fetch },
      { modelRequestPolicy: modelRequestPolicyForProvider(provider) },
    );
    return new OpenGeniResponsesModel(client, "fixture", provider);
  }

  /** A weather tool loaded by exact name on a generic route, as that route recorded it. */
  function genericLoad(invokeOnly: boolean): Array<Record<string, unknown>> {
    const runtime = new LazyToolRuntime("generic_dispatch", new Set());
    runtime.refresh([interactionTool(WEATHER, [])]);
    const args = { query: "", names: [WEATHER] };
    const marked = transformGenericDispatchResponse(
      {
        usage: new Usage(),
        output: [
          {
            type: "function_call",
            callId: "load-1",
            name: "tool_search",
            arguments: JSON.stringify(args),
            status: "completed",
          },
        ],
      },
      runtime,
    ).output[0] as unknown as Record<string, unknown> & {
      providerData: Record<string, Record<string, unknown>>;
    };
    const { invokeOnly: _invokeOnly, ...earlier } = marked.providerData["opengeni.lazy_search.v1"]!;
    return [
      { type: "message", role: "user", content: "Look up the weather" },
      invokeOnly ? marked : { ...marked, providerData: { "opengeni.lazy_search.v1": earlier } },
      {
        type: "function_call_result",
        callId: "load-1",
        name: "tool_search",
        status: "completed",
        output: runtime.genericSearchOutput(args),
      },
      { ...done },
      { type: "message", role: "user", content: "And tomorrow?" },
    ];
  }

  async function nativeRequest(history: Array<Record<string, unknown>>) {
    const bodies: Array<Record<string, unknown>> = [];
    const responses = nativeResponsesModel(bodies);
    const agent = new Agent({
      name: "switch-test",
      instructions: "Use tools.",
      model: "fixture",
      tools: [interactionTool(WEATHER, [])],
    });
    const runtime = installLazyToolRuntime(agent, "openai_native", new Set());
    const runner = new Runner({
      tracingDisabled: true,
      modelProvider: new LazyToolModelProvider(
        { getModel: () => responses } satisfies ModelProvider,
        runtime,
      ),
    });
    const result = await runner.run(agent, history as never, {
      stream: true,
      historyOwnership: "external",
      maxTurns: 2,
      toolNotFoundBehavior: "return_error_to_model",
      resolveMissingFunctionTool: createResolveMissingFunctionTool(runtime),
      callModelInputFilter: baseModelInputFilterForSettings(
        testSettings({ sandboxBackend: "none" }),
      ),
    });
    for await (const _event of result.toStream()) void _event;
    await result.completed;
    expect(bodies).toHaveLength(1);
    const body = bodies[0]!;
    const developer = (body.input as Array<Record<string, unknown>>).filter(
      (item) => item.role === "developer",
    );
    return { body, developer: developer.map((item) => JSON.stringify(item.content)) };
  }

  test("the tool_invoke-only text becomes a native tool_search load on the Responses wire", async () => {
    const { body, developer } = await nativeRequest(genericLoad(true));
    // This request searches natively and has no tool_invoke function.
    const tools = body.tools as Array<Record<string, unknown>>;
    expect(tools.some((entry) => entry.type === "tool_search")).toBe(true);
    expect(tools.some((entry) => entry.name === "tool_invoke")).toBe(false);
    expect(developer).toHaveLength(1);
    expect(developer[0]).toContain(
      `These tools are now available: ${WEATHER}. Load them with tool_search using names`,
    );
    expect(developer[0]).not.toContain("tool_invoke");
  });

  test("a declaration recorded under the earlier text is sent as recorded", async () => {
    const { developer } = await nativeRequest(genericLoad(false));
    expect(developer).toHaveLength(1);
    expect(developer[0]).toContain("Call one by its name, or through tool_invoke");
  });

  /**
   * Tool search turned off for a chat that keeps no router: the next Chat
   * Completions request declares the tool itself and has neither control.
   */
  async function routerOffChatRequest(history: Array<Record<string, unknown>>, declared: string[]) {
    const bodies: Array<Record<string, unknown>> = [];
    const provider = {
      id: "organization-compatible-test",
      label: "Compatible",
      kind: "direct-compatible-organization",
      api: "chat",
      builtin: false,
    } as unknown as ResolvedModelProvider;
    const client = new ReplayableJsonOpenAI(
      {
        apiKey: "fixture-key",
        baseURL: "https://compatible.example.test/v1",
        maxRetries: 0,
        fetch: (async (_url, init) => {
          bodies.push(JSON.parse(await requestBodyText(init?.body)));
          const chunk = (delta: unknown, finish: string | null) => ({
            id: "gen_fixture",
            object: "chat.completion.chunk",
            model: "compatible-model",
            created: 1,
            choices: [{ index: 0, delta, finish_reason: finish }],
          });
          const frames = [chunk({ role: "assistant", content: "Done." }, null), chunk({}, "stop")];
          return new Response(
            `${frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("")}data: [DONE]\n\n`,
            { headers: { "content-type": "text/event-stream" } },
          );
        }) as typeof globalThis.fetch,
      },
      { modelRequestPolicy: modelRequestPolicyForProvider(provider) },
    );
    const chat = new OpenGeniChatCompletionsModel(
      client,
      "compatible-model",
      undefined,
      provider.id,
    );
    const agent = new Agent({
      name: "router-off-test",
      instructions: "Use tools.",
      model: "fixture",
      tools: declared.map((name) => interactionTool(name, [])),
    });
    const runner = new Runner({
      tracingDisabled: true,
      modelProvider: { getModel: () => chat } satisfies ModelProvider,
    });
    const result = await runner.run(agent, history as never, {
      stream: true,
      historyOwnership: "external",
      maxTurns: 2,
      callModelInputFilter: baseModelInputFilterForSettings(
        testSettings({ sandboxBackend: "none" }),
      ),
    });
    for await (const _event of result.toStream()) void _event;
    await result.completed;
    expect(bodies).toHaveLength(1);
    const body = bodies[0]!;
    const toolNames = ((body.tools ?? []) as Array<{ function: { name: string } }>).map(
      (entry) => entry.function.name,
    );
    return { toolNames, messages: JSON.stringify(body.messages) };
  }

  test("with the router off, a Chat request that declares the tool says to call it by name", async () => {
    const { toolNames, messages } = await routerOffChatRequest(genericLoad(true), [WEATHER]);
    expect(toolNames).toEqual([WEATHER]);
    expect(messages).toContain(`These tools are now available: ${WEATHER}. Call them by name.`);
    expect(messages).not.toContain("tool_invoke:");
    expect(messages).not.toContain("Do not call one by its own name");
  });

  test("with the router off, a declaration of tools the request does not declare is left out", async () => {
    const { toolNames, messages } = await routerOffChatRequest(genericLoad(true), ["other__tool"]);
    expect(toolNames).toEqual(["other__tool"]);
    expect(messages).not.toContain("These tools are now available");
    expect(messages).not.toContain("Do not call one by its own name");
  });

  test("with the router off, a declaration recorded under the earlier text is sent as recorded", async () => {
    const { messages } = await routerOffChatRequest(genericLoad(false), [WEATHER]);
    expect(messages).toContain("Call one by its name, or through tool_invoke");
  });
});
