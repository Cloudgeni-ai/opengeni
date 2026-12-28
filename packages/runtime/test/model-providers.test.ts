import { describe, expect, test } from "bun:test";
import {
  Agent,
  Runner,
  tool as defineTool,
  toolSearchTool,
  webSearchTool,
  OpenAIChatCompletionsModel,
  OpenAIResponsesModel,
  RunContext,
} from "@openai/agents";
import { getOrCreateTrace } from "@openai/agents-core";
import { z } from "zod";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import {
  applyModelCatalogDocument,
  configuredProviders,
  resolveModelProvider,
  type ResolvedModelProvider,
  DEFAULT_OPENROUTER_MODEL_ID,
  OPENGENI_OPENROUTER_MODELS,
  TurnExecutionPolicyModelUnavailableError,
} from "@opengeni/config";
import {
  CODEX_MODEL_ID_PREFIX,
  CODEX_PROVIDER_BASE_URL,
  CODEX_PROVIDER_ID,
  CODEX_TRANSPORT_ERROR_HEADER,
  MODEL_TOOL_OUTPUT_OVERSIZED_IMAGE_CARD_DATA_URL,
  MODEL_TOOL_OUTPUT_OPAQUE_PAYLOAD_MAX_BYTES,
  boundModelToolOutputItem,
  canonicalizePersistedHistoryItem,
  normalizedCodexRequestBody,
  codexRequestStorage,
  codexSubscriptionFetch,
  type CodexRequestContext,
} from "@opengeni/codex";
import {
  XAI_SUBSCRIPTION_MODEL_ID_PREFIX,
  XAI_SUBSCRIPTION_PROVIDER_ID,
  XAI_SUBSCRIPTION_PROXY_BASE_URL,
  xaiSubscriptionRequestStorage,
  xaiSubscriptionFetch,
  type XaiSubscriptionRequestContext,
} from "@opengeni/xai-subscription";
import { testSettings } from "@opengeni/testing/settings";
import { ARTIFACT_ORIGIN_KEY, projectHistoryForProvider } from "../src/provider-history-adapter";
import OpenAI, { APIError } from "openai";
import { classifyModelProviderFailure } from "../src/model-provider-failure";
import {
  buildModelInstance,
  buildOpenGeniAgent,
  buildOpenAIClientFromSettings,
  buildProviderClient,
  CodexSubscriptionUnavailableError,
  HUMAN_INPUT_TOOL_NAME,
  modelRequestPolicyForProvider,
  MultiProviderModelProvider,
  OrganizationOpenRouterUnavailableError,
  OpenGeniResponsesModel,
  resolveTurnModel,
  summarizeForCompaction,
  UNKNOWN_MODEL_FINISH_REASON_CODE,
  vercelGatewayRoutingFetch,
  WorkspaceOpenRouterUnavailableError,
  XaiSubscriptionUnavailableError,
} from "../src/index";
import { ReplayableJsonOpenAI, requestBodyText } from "../src/replayable-json-body";
import { azureModelRequestPolicy } from "../src/model-provider-request-policy";
import { callModelInputFilterForSettings } from "../src/model-input";
import { hostedSearchFixture } from "./fixtures/hosted-search";

describe("Azure hosted-search evidence continuity", () => {
  test("route context budget changes the search wire field without changing evidence or effort", async () => {
    const requests: Array<Record<string, any>> = [];
    const provider = {
      id: "fixture",
      label: "Fixture",
      kind: "api-key",
      api: "responses",
      builtin: false,
      wireProfile: "azure-openai",
    } as const;
    const client = new ReplayableJsonOpenAI(
      {
        apiKey: "fixture",
        baseURL: "https://fixture.example/v1",
        maxRetries: 0,
        fetch: (async (_url, init) => {
          requests.push(JSON.parse(await requestBodyText(init?.body)));
          return Response.json({
            id: "resp_fixture",
            object: "response",
            status: "completed",
            output: [responseMessage("msg_fixture", "Done")],
            usage: { input_tokens: 100, output_tokens: 1, total_tokens: 101 },
          });
        }) as typeof fetch,
      },
      { modelRequestPolicy: modelRequestPolicyForProvider(provider) },
    );
    for (const size of [undefined, "low"] as const) {
      const agent = buildOpenGeniAgent(testSettings({ sandboxBackend: "none" }), [], {
        model: new OpenGeniResponsesModel(client, "reasoning-fixture", provider),
        reasoningEffort: "medium",
        hostedWebSearch: true,
        encryptedReasoning: true,
        ...(size === undefined ? {} : { hostedWebSearchContextSize: size }),
      });
      await new Runner({ tracingDisabled: true }).run(agent, "Find synthetic documentation", {
        maxTurns: 1,
      });
    }
    expect(requests).toHaveLength(2);
    const baseline = requests[0]!;
    const candidate = requests[1]!;
    expect(baseline.tools.find((tool: any) => tool.type === "web_search").search_context_size).toBe(
      "medium",
    );
    expect(candidate.tools).toEqual(
      baseline.tools.map((tool: any) =>
        tool.type === "web_search" ? { ...tool, search_context_size: "low" } : tool,
      ),
    );
    expect(candidate.include).toEqual(baseline.include);
    expect(candidate.include).toContain("web_search_call.results");
    expect(candidate.include).toContain("web_search_call.action.sources");
    expect(candidate.reasoning).toEqual(baseline.reasoning);
    expect(candidate.reasoning.effort).toBe("medium");
    expect(candidate.input).toEqual(baseline.input);
    expect(candidate.tool_choice).toEqual(baseline.tool_choice);
  });

  test("merges supported includes copy-on-write only for attached Azure native search", () => {
    for (const effort of [undefined, "none", "", "medium"]) {
      const include = Object.freeze(["reasoning.encrypted_content"]);
      const body = Object.freeze({
        input: "Find docs",
        tools: Object.freeze([{ type: "web_search" }]),
        reasoning: Object.freeze({ effort }),
        include,
      });
      const projected = azureModelRequestPolicy({ path: "/responses", body })!.body!;
      expect(projected.store).toBe(false);
      expect(projected.include).toEqual([
        "reasoning.encrypted_content",
        "web_search_call.action.sources",
        ...(effort === "medium" ? ["web_search_call.results"] : []),
      ]);
      expect(azureModelRequestPolicy({ path: "/responses", body: projected })).toBeUndefined();
      expect(body.include).toBe(include);
      const provider = {
        id: "fixture",
        label: "Fixture",
        kind: "api-key",
        api: "responses",
        builtin: false,
        wireProfile: "openai",
      } as const;
      expect(modelRequestPolicyForProvider(provider)({ path: "/responses", body })).toBeUndefined();
    }
    for (const tools of [[], [{ type: "function", name: "web_search" }]]) {
      const body = { input: [], tools, reasoning: { effort: "high" }, store: false };
      expect(azureModelRequestPolicy({ path: "/responses", body })).toBeUndefined();
    }
    const computer = Object.freeze({ type: "computer_call", action: { type: "screenshot" } });
    const input = Object.freeze([computer]);
    const projected = azureModelRequestPolicy({
      path: "/responses",
      body: { input, tools: [{ type: "web_search_preview" }] },
    })!.body!;
    expect(projected.include).toEqual(["web_search_call.action.sources"]);
    expect(projected.input).toEqual([{ type: "computer_call", actions: [{ type: "screenshot" }] }]);
    expect(input[0]).toBe(computer);
    expect(computer).toHaveProperty("action");
  });

  test("pinned SDK search -> client tool search -> next request exposes snippets without stored IDs, including persisted replay", async () => {
    for (const form of ["runtime", "assistant"] as const) {
      const requests: Record<string, any>[] = [];
      const source = hostedSearchFixture();
      const provider: ResolvedModelProvider = {
        id: "azure-search-fixture",
        label: "Fixture",
        kind: "api-key",
        api: "responses",
        wireProfile: "azure-openai",
        builtin: false,
        baseUrl: "https://example.test/v1",
        apiKey: "fixture",
      };
      const client = new ReplayableJsonOpenAI(
        {
          apiKey: "fixture",
          baseURL: provider.baseUrl,
          maxRetries: 0,
          fetch: (async (_url, init) => {
            const body = JSON.parse(await requestBodyText(init?.body));
            requests.push(body);
            const first = requests.length === 1;
            const evidence = body.input.find(
              (item: any) =>
                // The SDK sends user messages as typeless Responses input messages.
                (item.type ?? "message") === "message" &&
                JSON.stringify(item.content).includes("exactly seven colors"),
            );
            return Response.json({
              id: `resp_${requests.length}`,
              object: "response",
              status: "completed",
              output: first
                ? [
                    { ...source.providerData, status: "completed" },
                    {
                      id: "ts_fixture",
                      type: "tool_search_call",
                      status: "completed",
                      call_id: "call_fixture",
                      execution: "client",
                      arguments: { query: "checkpoint" },
                    },
                  ]
                : [
                    {
                      id: "msg_fixture",
                      type: "message",
                      role: "assistant",
                      status: "completed",
                      content: [
                        {
                          type: "output_text",
                          text: evidence
                            ? "Seven colors: https://example.test/docs"
                            : "No visible evidence",
                          annotations: [],
                        },
                      ],
                    },
                  ],
              usage: { input_tokens: 100, output_tokens: 30, total_tokens: 130 },
            });
          }) as typeof fetch,
        },
        { modelRequestPolicy: modelRequestPolicyForProvider(provider) },
      );
      let toolExecutions = 0;
      const agent = new Agent({
        name: "Fixture",
        model: new OpenGeniResponsesModel(client, "reasoning-fixture", provider),
        modelSettings: {
          reasoning: { effort: "medium" },
          providerData: { include: ["reasoning.encrypted_content"] },
        },
        tools: [
          webSearchTool(),
          toolSearchTool({
            execution: "client",
            execute: (async () => {
              toolExecutions += 1;
              return [];
            }) as never,
          }),
        ],
      });
      const runner = () =>
        new Runner({
          tracingDisabled: true,
          callModelInputFilter: callModelInputFilterForSettings(testSettings(), {
            searchRecordForm: form,
          }),
        });
      const result = await runner().run(agent, "Find synthetic docs then discover a tool", {
        maxTurns: 3,
      });
      expect(result.finalOutput).toBe("Seven colors: https://example.test/docs");
      expect(toolExecutions).toBe(1);
      expect(requests).toHaveLength(2);
      expect(requests[0]!.include).toEqual([
        "reasoning.encrypted_content",
        "web_search_call.action.sources",
        "web_search_call.results",
      ]);
      const second = requests[1]!.input;
      if (form === "runtime") {
        expect(second[1]).toMatchObject({ role: "user", content: [{ type: "input_text" }] });
        // No request ever shows search evidence as the assistant's own words.
        for (const item of second)
          if (item.role === "assistant")
            expect(JSON.stringify(item.content)).not.toContain("exactly seven colors");
      } else {
        // A session still in the assistant form keeps what its requests sent.
        expect(second[1]).toMatchObject({ type: "message", role: "assistant" });
      }
      expect(JSON.stringify(second[1].content)).toContain("exactly seven colors");
      expect(JSON.stringify(second)).not.toContain("ws_fixture");
      expect(
        second
          .filter((item: any) => item.type?.startsWith("tool_search"))
          .map((item: any) => item.call_id),
      ).toEqual(["call_fixture", "call_fixture"]);
      const persisted = JSON.parse(
        JSON.stringify(result.history.map(canonicalizePersistedHistoryItem)),
      );
      const canonicalSearch = persisted.find((item: any) => item.type === "hosted_tool_call");
      expect(canonicalSearch.providerData.results).toEqual(source.providerData.results);
      const before = JSON.stringify(persisted);
      await runner().run(agent, persisted);
      expect(JSON.stringify(requests[2]!.input)).toContain("exactly seven colors");
      expect(JSON.stringify(requests[2]!.input)).not.toContain("ws_fixture");
      expect(JSON.stringify(persisted)).toBe(before);
      expect(toolExecutions).toBe(1);
    }
  });

  test("every Responses request repeats the previous request's items byte for byte, within a turn and on the next turn", async () => {
    const requests: Array<{ input: unknown[] }> = [];
    const outputs: unknown[][] = [
      [
        {
          id: "ts_cache",
          type: "tool_search_call",
          status: "completed",
          call_id: "call_search",
          execution: "client",
          arguments: { query: "lookup" },
        },
      ],
      [
        {
          id: "fc_cache",
          type: "function_call",
          status: "completed",
          call_id: "call_lookup",
          name: "lookup",
          arguments: "{}",
        },
      ],
      [
        {
          id: "msg_cache_1",
          type: "message",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: "First answer.", annotations: [] }],
        },
      ],
      [
        {
          id: "msg_cache_2",
          type: "message",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: "Second answer.", annotations: [] }],
        },
      ],
    ];
    const provider: ResolvedModelProvider = {
      id: "azure-cache-fixture",
      label: "Fixture",
      kind: "api-key",
      api: "responses",
      wireProfile: "azure-openai",
      builtin: false,
      baseUrl: "https://example.test/v1",
      apiKey: "fixture",
    };
    const client = new ReplayableJsonOpenAI(
      {
        apiKey: "fixture",
        baseURL: provider.baseUrl,
        maxRetries: 0,
        fetch: (async (_url, init) => {
          requests.push(JSON.parse(await requestBodyText(init?.body)));
          return Response.json({
            id: `resp_cache_${requests.length}`,
            object: "response",
            status: "completed",
            output: outputs[requests.length - 1],
            usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 },
          });
        }) as typeof fetch,
      },
      { modelRequestPolicy: modelRequestPolicyForProvider(provider) },
    );
    const agent = new Agent({
      name: "Fixture",
      model: new OpenGeniResponsesModel(client, "cache-fixture", provider),
      tools: [
        toolSearchTool({ execution: "client", execute: (async () => []) as never }),
        defineTool({
          name: "lookup",
          description: "Look something up.",
          parameters: z.object({}),
          execute: async () => "found",
        }),
      ],
    });
    const runner = () =>
      new Runner({
        tracingDisabled: true,
        callModelInputFilter: callModelInputFilterForSettings(testSettings()),
      });
    const first = await runner().run(agent, "First question", { maxTurns: 4 });
    expect(first.finalOutput).toBe("First answer.");
    // The next turn replays stored conversation truth, as the worker does.
    const stored = JSON.parse(JSON.stringify(first.history.map(canonicalizePersistedHistoryItem)));
    await runner().run(agent, [...stored, { role: "user", content: "Second question" }]);
    expect(requests).toHaveLength(4);

    const wireItems = (index: number) => requests[index]!.input.map((item) => JSON.stringify(item));
    for (let index = 1; index < requests.length; index += 1) {
      const previous = wireItems(index - 1);
      expect(wireItems(index).slice(0, previous.length)).toEqual(previous);
    }
    // The search pair and the function call keep one form from their first send on.
    for (const type of [
      "tool_search_call",
      "tool_search_output",
      "function_call",
      "function_call_output",
    ]) {
      const sent = requests.flatMap((request) =>
        request.input.filter((item: any) => item.type === type).map((item) => JSON.stringify(item)),
      );
      expect(sent.length).toBeGreaterThan(0);
      expect(new Set(sent).size).toBe(1);
      expect(sent[0]).not.toContain('"status"');
    }
  });
});

describe("Vercel AI Gateway request fence", () => {
  test("replaces caller routing for both Gateway billing paths", async () => {
    for (const kind of [
      "vercel-gateway-managed",
      "vercel-gateway-workspace",
      "vercel-gateway-organization",
    ] as const) {
      let captured: Record<string, unknown> | null = null;
      const inner = (async (_input: RequestInfo | URL, init?: RequestInit) => {
        captured = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response("{}", {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as typeof fetch;
      const routed = vercelGatewayRoutingFetch(kind, inner);
      await routed("https://ai-gateway.vercel.sh/v1/responses", {
        method: "POST",
        body: JSON.stringify({
          model: "deepseek/deepseek-v4-flash-0731",
          providerOptions: {
            gateway: { only: ["somewhere-else"], models: ["fallback/model"] },
            deepseek: { includeReasoning: true },
          },
        }),
      });
      expect(captured?.providerOptions).toEqual({
        gateway: {
          only: ["baseten", "novita", "deepinfra"],
          order: ["baseten", "novita", "deepinfra"],
          caching: "auto",
        },
        deepseek: { includeReasoning: true },
      });
    }
  });

  test("orders normal Kimi across only the approved Baseten and Fireworks routes", async () => {
    let captured: Record<string, unknown> | null = null;
    const routed = vercelGatewayRoutingFetch("vercel-gateway-managed", (async (
      _input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      captured = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response("{}", { status: 200 });
    }) as typeof fetch);
    await routed("https://ai-gateway.vercel.sh/v1/responses", {
      method: "POST",
      body: JSON.stringify({ model: "moonshotai/kimi-k3" }),
    });
    expect(captured?.providerOptions).toEqual({
      gateway: {
        only: ["baseten", "fireworks"],
        order: ["baseten", "fireworks"],
        caching: "auto",
      },
    });
  });

  test("pairs only complete Kimi parallel call/result batches without changing their fields", async () => {
    let captured: Record<string, unknown> | null = null;
    const routed = vercelGatewayRoutingFetch("vercel-gateway-managed", (async (
      _input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      captured = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response("{}", { status: 200 });
    }) as typeof fetch);
    const callA = {
      type: "function_call",
      call_id: "call-a",
      name: "alpha",
      arguments: "{}",
      status: "completed",
    };
    const callB = {
      type: "function_call",
      call_id: "call-b",
      name: "beta",
      arguments: "{}",
      status: "completed",
    };
    const resultA = {
      type: "function_call_output",
      call_id: "call-a",
      output: "alpha-result",
      status: "completed",
    };
    const resultB = {
      type: "function_call_output",
      call_id: "call-b",
      output: "beta-result",
      status: "completed",
    };
    await routed("https://ai-gateway.vercel.sh/v1/responses", {
      method: "POST",
      body: JSON.stringify({
        model: "moonshotai/kimi-k3",
        parallel_tool_calls: true,
        input: [{ type: "reasoning", summary: [] }, callA, callB, resultA, resultB],
      }),
    });

    expect(captured?.parallel_tool_calls).toBe(true);
    expect(captured?.input).toEqual([
      { type: "reasoning", summary: [] },
      callA,
      resultA,
      callB,
      resultB,
    ]);
  });

  test("does not alter incomplete Kimi or complete DeepSeek call/result batches", async () => {
    for (const value of [
      {
        model: "moonshotai/kimi-k3",
        input: [
          {
            type: "function_call",
            call_id: "a",
            name: "alpha",
            arguments: "{}",
          },
          {
            type: "function_call",
            call_id: "b",
            name: "beta",
            arguments: "{}",
          },
          { type: "function_call_output", call_id: "a", output: "done" },
        ],
      },
      {
        model: "deepseek/deepseek-v4-flash-0731",
        input: [
          {
            type: "function_call",
            call_id: "a",
            name: "alpha",
            arguments: "{}",
          },
          {
            type: "function_call",
            call_id: "b",
            name: "beta",
            arguments: "{}",
          },
          { type: "function_call_output", call_id: "a", output: "one" },
          { type: "function_call_output", call_id: "b", output: "two" },
        ],
      },
    ]) {
      let captured: Record<string, unknown> | null = null;
      const routed = vercelGatewayRoutingFetch("vercel-gateway-managed", (async (
        _input: RequestInfo | URL,
        init?: RequestInit,
      ) => {
        captured = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response("{}", { status: 200 });
      }) as typeof fetch);
      await routed("https://ai-gateway.vercel.sh/v1/responses", {
        method: "POST",
        body: JSON.stringify(value),
      });
      expect(captured?.input).toEqual(value.input);
    }
  });

  test("unknown models fail before network I/O", async () => {
    let calls = 0;
    const routed = vercelGatewayRoutingFetch("vercel-gateway-managed", (async () => {
      calls += 1;
      return new Response("{}");
    }) as typeof fetch);
    await expect(
      routed("https://ai-gateway.vercel.sh/v1/responses", {
        method: "POST",
        body: JSON.stringify({ model: "unreviewed/model" }),
      }),
    ).rejects.toThrow("approved catalogue");
    expect(calls).toBe(0);
  });

  test("configured workspace custom models remain unpinned and strip caller routing", async () => {
    let captured: Record<string, unknown> | null = null;
    const policies = new Map([["anthropic/claude-sonnet-4.6", undefined]]);
    const routed = vercelGatewayRoutingFetch(
      "vercel-gateway-workspace",
      (async (_input: RequestInfo | URL, init?: RequestInit) => {
        captured = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response("{}", { status: 200 });
      }) as typeof fetch,
      policies,
    );

    await routed("https://ai-gateway.vercel.sh/v1/responses", {
      method: "POST",
      body: JSON.stringify({
        model: "anthropic/claude-sonnet-4.6",
        providerOptions: {
          gateway: {
            only: ["caller-chosen-provider"],
            order: ["caller-chosen-provider"],
            models: ["fallback/model"],
          },
          anthropic: { thinking: { type: "enabled", budgetTokens: 1_024 } },
        },
      }),
    });

    expect(captured?.providerOptions).toEqual({
      anthropic: { thinking: { type: "enabled", budgetTokens: 1_024 } },
    });
  });

  test("workspace Gateway rejects an unstored custom slug with the exact configured fence", async () => {
    let calls = 0;
    const routed = vercelGatewayRoutingFetch(
      "vercel-gateway-workspace",
      (async () => {
        calls += 1;
        return new Response("{}");
      }) as typeof fetch,
      new Map([["stored/custom-model", undefined]]),
    );

    await expect(
      routed("https://ai-gateway.vercel.sh/v1/responses", {
        method: "POST",
        body: JSON.stringify({ model: "unstored/custom-model" }),
      }),
    ).rejects.toThrow("approved catalogue");
    expect(calls).toBe(0);
  });

  test("cancels an upstream error body before returning the synthetic error", async () => {
    let cancelled = false;
    const routed = vercelGatewayRoutingFetch(
      "vercel-gateway-managed",
      (async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("upstream detail"));
            },
            cancel() {
              cancelled = true;
            },
          }),
          { status: 503 },
        )) as typeof fetch,
    );
    const response = await routed("https://ai-gateway.vercel.sh/v1/responses", {
      method: "POST",
      body: JSON.stringify({ model: "moonshotai/kimi-k3" }),
    });
    expect(response.status).toBe(503);
    expect(cancelled).toBe(true);
    expect(await response.json()).toEqual({
      error: {
        type: "model_unavailable",
        message: "The selected model is temporarily unavailable.",
      },
    });
  });

  test("passes on that the context window was exceeded and when to retry, never provider text", async () => {
    const refused = async (status: number, body: string, headers: Record<string, string> = {}) =>
      await vercelGatewayRoutingFetch(
        "vercel-gateway-managed",
        (async () => new Response(body, { status, headers })) as unknown as typeof fetch,
      )("https://ai-gateway.vercel.sh/v1/responses", {
        method: "POST",
        body: JSON.stringify({ model: "moonshotai/kimi-k3" }),
      });
    const message = "The selected model is temporarily unavailable.";

    const overflow = await refused(
      400,
      JSON.stringify({ error: { message: "maximum context length is 200 tokens; private words" } }),
    );
    expect(overflow.status).toBe(400);
    const body = (await overflow.json()) as { error: object };
    expect(body).toEqual({
      error: { type: "model_unavailable", code: "context_length_exceeded", message },
    });
    expect(
      classifyModelProviderFailure(APIError.generate(400, body, undefined, new Headers())),
    ).toMatchObject({ failureClass: "context_overflow" });

    const byCode = await refused(
      400,
      JSON.stringify({ error: { code: "input_too_large", message: "Request rejected." } }),
    );
    expect(await byCode.json()).toEqual(body);

    const other = await refused(400, "unsupported parameter");
    expect(await other.json()).toEqual({ error: { type: "model_unavailable", message } });

    const echoed = await refused(
      400,
      JSON.stringify({ error: { message: "Bad tool." }, request: "prompt is too long" }),
    );
    expect(await echoed.json()).toEqual({ error: { type: "model_unavailable", message } });

    const limited = await refused(429, "slow down", { "retry-after": "17", "x-private": "1" });
    expect(limited.headers.get("retry-after")).toBe("17");
    expect(limited.headers.get("x-private")).toBeNull();
    expect(await limited.json()).toEqual({ error: { type: "model_unavailable", message } });
  });
});

// The synthetic codex-subscription provider the worker overlay
// (settingsWithCodexCredential → withCodexProvider) injects into runSettings for
// a workspace with an ACTIVE Codex subscription. Mirrors capabilities.ts.
const CODEX_TURN_MODEL = `${CODEX_MODEL_ID_PREFIX}gpt-5.6-sol`;
const XAI_TURN_MODEL = `${XAI_SUBSCRIPTION_MODEL_ID_PREFIX}grok-4.6`;

type PinnedResponsesModule = {
  getInputItems: (input: unknown[]) => unknown[];
};

async function pinnedResponsesModule(): Promise<PinnedResponsesModule> {
  const request = createRequire(import.meta.url);
  const agentsRequest = createRequire(request.resolve("@openai/agents"));
  const modulePath = join(
    dirname(agentsRequest.resolve("@openai/agents-openai")),
    "openaiResponsesModel.mjs",
  );
  return (await import(modulePath)) as PinnedResponsesModule;
}

function codexTestContext(): CodexRequestContext {
  const token = {
    accessToken: "test-token",
    chatgptAccountId: "test-account",
    isFedramp: false,
  };
  return {
    clientVersion: "largeoutput-test",
    getToken: async () => token,
    refresh: async () => token,
    resolveModel: (model) => model,
  };
}

function codexProviderJson(): string {
  return JSON.stringify([
    {
      kind: "codex-subscription",
      id: CODEX_PROVIDER_ID,
      label: "Codex (ChatGPT subscription)",
      api: "responses",
      baseUrl: CODEX_PROVIDER_BASE_URL,
      models: [{ id: CODEX_TURN_MODEL, label: "gpt-5.6-sol", reasoningEffort: true }],
    },
  ]);
}

function xaiTestContext(): XaiSubscriptionRequestContext {
  const token = { accessToken: "test-token", userId: "xai-user" };
  return {
    clientVersion: "1.0.1",
    sessionId: "session-xai",
    turnId: "turn-xai",
    getToken: async () => token,
    refresh: async () => token,
    resolveModel: (model) => model,
    hostedSearch: { webSearch: true, xSearch: true },
  };
}

function xaiProviderJson(): string {
  return JSON.stringify([
    {
      kind: "xai-subscription",
      id: XAI_SUBSCRIPTION_PROVIDER_ID,
      label: "SuperGrok subscription",
      api: "responses",
      baseUrl: XAI_SUBSCRIPTION_PROXY_BASE_URL,
      models: [{ id: XAI_TURN_MODEL, label: "Grok 4.6", reasoningEffort: true }],
    },
  ]);
}

describe("pinned Responses large-output boundary", () => {
  test("hosted search status survives persisted history, SDK conversion and Codex wire normalization", async () => {
    const { getInputItems } = await pinnedResponsesModule();
    for (const status of ["completed", "in_progress", "failed"] as const) {
      const source = {
        type: "hosted_tool_call" as const,
        id: "ws_synthetic",
        name: "web_search_call",
        status,
        providerData: {
          type: "web_search_call",
          id: "ws_synthetic",
          action: { type: "search", query: "synthetic documentation" },
        },
      };
      const persisted = JSON.parse(JSON.stringify(canonicalizePersistedHistoryItem(source)));
      const wire = normalizedCodexRequestBody({ input: getInputItems([persisted]) }, (s) => s);
      expect(wire.input).toEqual([
        {
          type: "web_search_call",
          status,
          action: source.providerData.action,
        },
      ]);
      expect(source.status).toBe(status);
      expect(persisted.status).toBe(status);
    }
  });

  test("native apply_patch history replays with its required status after a switch to Codex", async () => {
    const { getInputItems } = await pinnedResponsesModule();
    const operation = { type: "update_file", path: "src/a.ts", diff: "@@\n-a\n+b\n" };
    // Rows persisted before the fix, exactly as stored in production: the
    // canonical history had already dropped `status`.
    const legacyRows = [
      {
        providerData: {},
        id: "apc_legacy",
        type: "apply_patch_call",
        callId: "call_legacy",
        operation,
      },
      { type: "apply_patch_call_output", callId: "call_legacy" },
    ];
    // Rows produced by a turn on another billing route after the fix.
    const liveRows = [
      { type: "apply_patch_call", callId: "call_live", status: "completed", operation },
      {
        type: "apply_patch_call_output",
        callId: "call_live",
        status: "failed",
        output: "patch did not apply",
      },
    ].map((item) => JSON.parse(JSON.stringify(canonicalizePersistedHistoryItem(item))));

    const wire = normalizedCodexRequestBody(
      { input: getInputItems([...legacyRows, ...liveRows] as never) },
      (s) => s,
    );
    expect(wire.input).toEqual([
      { type: "apply_patch_call", call_id: "call_legacy", status: "in_progress", operation },
      { type: "apply_patch_call_output", call_id: "call_legacy", status: "completed" },
      { type: "apply_patch_call", call_id: "call_live", status: "completed", operation },
      {
        type: "apply_patch_call_output",
        call_id: "call_live",
        status: "failed",
        output: "patch did not apply",
      },
    ]);
  });

  test("a credits-to-Codex switch replays required status and never prior reasoning as text", async () => {
    // The production shape: GPT-6 Astra on Opengeni credits reasoned (summary
    // plus ciphertext bound to the credits route) and used native apply_patch;
    // the next turn ran on a Codex subscription.
    const { getInputItems } = await pinnedResponsesModule();
    const reasoningSummary = "Plan: patch the Ask Pronta panel before merging.";
    const operation = { type: "update_file", path: "src/panel.tsx", diff: "@@\n-a\n+b\n" };
    const stored = [
      { type: "message", role: "user", content: "Fix the panel" },
      {
        type: "reasoning",
        id: "rs_credits",
        content: [{ type: "input_text", text: reasoningSummary }],
        providerData: {
          id: "rs_credits",
          type: "reasoning",
          encrypted_content: "credits-ciphertext",
          [ARTIFACT_ORIGIN_KEY]: "credits-route",
        },
      },
      { type: "apply_patch_call", id: "apc_1", callId: "call_patch", operation },
      { type: "apply_patch_call_output", callId: "call_patch" },
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "Patched." }] },
      { type: "message", role: "user", content: "Is this where the chat will appear?" },
    ].map((item) => JSON.parse(JSON.stringify(canonicalizePersistedHistoryItem(item))));

    const codexInput = getInputItems(
      projectHistoryForProvider(stored, "responses", { artifactScope: "codex-route" }) as never,
    );
    const wire = normalizedCodexRequestBody({ input: codexInput }, (s) => s);
    const input = wire.input as Array<Record<string, unknown>>;
    expect(input.filter((item) => String(item.type).startsWith("apply_patch"))).toEqual([
      { type: "apply_patch_call", call_id: "call_patch", status: "in_progress", operation },
      { type: "apply_patch_call_output", call_id: "call_patch", status: "completed" },
    ]);
    expect(input.some((item) => item.type === "reasoning")).toBe(false);
    for (const api of ["responses", "chat", "anthropic-messages"] as const) {
      const sent = JSON.stringify(
        api === "responses" ? wire : projectHistoryForProvider(stored, api),
      );
      expect(sent).not.toContain(reasoningSummary);
      expect(sent).not.toContain("credits-ciphertext");
      expect(sent).not.toContain("Historical reasoning");
      expect(sent).toContain("Patched.");
    }
  });

  test("serializes a 10,000-part mixed bounded result entirely inside the pinned wire union", async () => {
    const { getInputItems } = await pinnedResponsesModule();
    const raw = {
      type: "function_call_result",
      callId: "call_mixed_10000",
      status: "completed",
      output: Array.from({ length: 10_000 }, (_, index): Record<string, unknown> => {
        if (index % 3 === 0) return { type: "input_text", text: `text-${index}` };
        if (index % 3 === 1) {
          return {
            type: "input_image",
            image: `data:image/png;base64,a${index}`,
          };
        }
        return {
          type: "input_file",
          file: { id: `file_${index}` },
          filename: `${index}.txt`,
        };
      }),
    };

    const bounded = boundModelToolOutputItem(raw);
    expect(boundModelToolOutputItem(bounded)).toEqual(bounded);
    const [wire] = getInputItems([bounded]) as Array<Record<string, unknown>>;
    expect(wire).toMatchObject({
      type: "function_call_output",
      call_id: "call_mixed_10000",
      status: "completed",
    });
    const output = wire.output as Array<Record<string, unknown>>;
    expect(output.length).toBeGreaterThan(1);
    expect(output.length).toBeLessThanOrEqual(256);
    for (const part of output) {
      expect(["input_text", "input_image", "input_file"]).toContain(part.type);
      if (part.type === "input_text") expect(typeof part.text).toBe("string");
      if (part.type === "input_image") {
        expect(typeof (part.image_url ?? part.file_id)).toBe("string");
      }
      if (part.type === "input_file") {
        expect(typeof (part.file_data ?? part.file_url ?? part.file_id)).toBe("string");
      }
    }
    expect(output.at(-1)).toEqual({
      type: "input_text",
      text: expect.stringMatching(/^\[Opengeni omitted \d+ structured array items\]$/),
    });
  });

  test("serializes oversized file omission as pinned input_text, never a fake file_url", async () => {
    const { getInputItems } = await pinnedResponsesModule();
    const bounded = boundModelToolOutputItem({
      type: "function_call_result",
      callId: "call_oversized_file",
      output: [
        {
          type: "input_file",
          file: `data:application/pdf;base64,${"a".repeat(
            MODEL_TOOL_OUTPUT_OPAQUE_PAYLOAD_MAX_BYTES,
          )}`,
          filename: "oversized.pdf",
        },
      ],
    });
    const [wire] = getInputItems([bounded]) as Array<Record<string, unknown>>;
    expect(wire.output).toEqual([
      {
        type: "input_text",
        text: expect.stringMatching(/^\[Opengeni omitted file payload: \d+ bytes exceeded/),
      },
    ]);
    expect(JSON.stringify(wire.output)).not.toContain("file_url");
  });

  test("serializes exhausted image IDs as omission image_url values, never fake file_id values", async () => {
    const { getInputItems } = await pinnedResponsesModule();
    const prefix = "data:application/octet-stream;base64,";
    const bounded = boundModelToolOutputItem({
      type: "function_call_result",
      callId: "call_exhausted_image_ids",
      output: [
        {
          type: "input_file",
          fileData: `${prefix}${"a".repeat(
            MODEL_TOOL_OUTPUT_OPAQUE_PAYLOAD_MAX_BYTES - Buffer.byteLength(prefix, "utf8"),
          )}`,
          filename: "allowance.bin",
        },
        { type: "input_image", fileId: "file_123" },
        { type: "input_image", image: { id: "file_456" } },
      ],
    });

    const [wire] = getInputItems([bounded]) as Array<Record<string, unknown>>;
    const output = wire.output as Array<Record<string, unknown>>;
    expect(output.slice(1)).toEqual([
      {
        type: "input_image",
        image_url: MODEL_TOOL_OUTPUT_OVERSIZED_IMAGE_CARD_DATA_URL,
      },
      {
        type: "input_image",
        image_url: MODEL_TOOL_OUTPUT_OVERSIZED_IMAGE_CARD_DATA_URL,
      },
    ]);
    expect(output.slice(1).some((part) => "file_id" in part)).toBe(false);
    expect(JSON.stringify(output.slice(1))).not.toContain("file_123");
    expect(JSON.stringify(output.slice(1))).not.toContain("file_456");
    expect(boundModelToolOutputItem(bounded)).toEqual(bounded);
  });
});

describe("pinned Responses streamed terminal failures", () => {
  const terminalCases = [
    {
      name: "response.failed",
      event: {
        type: "response.failed",
        response: {
          id: "resp_failed",
          status: "failed",
          error: {
            type: "server_error",
            code: "server_error",
            message: "SECRET response.failed provider detail",
          },
        },
      },
      expected: {
        status: 502,
        code: "server_error",
        type: "server_error",
        eventType: "response.failed",
        responseId: "resp_failed",
        responseStatus: "failed",
      },
      sentinel: "SECRET response.failed provider detail",
    },
    {
      name: "nested response.error",
      event: {
        type: "response.error",
        response: {
          id: "resp_error",
          status: "failed",
          error: {
            code: "invalid_prompt",
            message: "SECRET nested response.error provider detail",
          },
        },
      },
      expected: {
        status: 400,
        code: "invalid_prompt",
        type: "invalid_prompt",
        eventType: "response.error",
        responseId: "resp_error",
        responseStatus: "failed",
      },
      sentinel: "SECRET nested response.error provider detail",
    },
    {
      name: "top-level error",
      event: {
        type: "error",
        code: "rate_limit_exceeded",
        message: "SECRET top-level error provider detail",
      },
      expected: {
        status: 429,
        code: "rate_limit_exceeded",
        type: "rate_limit_exceeded",
        eventType: "error",
      },
      sentinel: "SECRET top-level error provider detail",
    },
    {
      name: "response.incomplete",
      event: {
        type: "response.incomplete",
        response: {
          id: "resp_incomplete",
          status: "incomplete",
          incomplete_details: { reason: "SECRET provider incomplete reason" },
        },
      },
      expected: {
        status: 502,
        code: "response_incomplete",
        type: "response_incomplete",
        eventType: "response.incomplete",
        responseId: "resp_incomplete",
        responseStatus: "incomplete",
      },
      sentinel: "SECRET provider incomplete reason",
    },
    {
      name: "missing terminal",
      event: { type: "response.created", response: { id: "resp_missing" } },
      expected: {
        status: 502,
        code: "invalid_sse_terminal",
        type: "invalid_sse_terminal",
      },
    },
  ] as const;

  for (const terminalCase of terminalCases) {
    test(`real OpenAIResponsesModel rejects ${terminalCase.name} without response_done or replay`, async () => {
      let calls = 0;
      const client = new OpenAI({
        apiKey: "test-key",
        baseURL: CODEX_PROVIDER_BASE_URL,
        maxRetries: 2,
        fetch: codexSubscriptionFetch(async () => {
          calls += 1;
          return new Response(`data: ${JSON.stringify(terminalCase.event)}\n\n`, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        }),
      });
      const model = new OpenAIResponsesModel(client, "gpt-5.6-sol");
      const events: Array<{ type?: unknown }> = [];
      let observed: unknown;

      await codexRequestStorage.run(codexTestContext(), async () => {
        try {
          for await (const event of model.getStreamedResponse({
            input: "bounded terminal test",
            modelSettings: {},
            tools: [],
            handoffs: [],
            outputType: "text",
            tracing: false,
          } as never)) {
            events.push(event);
          }
        } catch (error) {
          observed = error;
        }
      });

      expect(calls).toBe(1);
      expect(events.some((event) => event.type === "response_done")).toBe(false);
      expect(observed).toMatchObject(terminalCase.expected);
      expect((observed as { headers?: Headers }).headers?.get(CODEX_TRANSPORT_ERROR_HEADER)).toBe(
        "1",
      );
      const serialized = JSON.stringify({
        message: (observed as Error).message,
        error: (observed as { error?: unknown }).error,
      });
      expect(Buffer.byteLength(serialized, "utf8")).toBeLessThan(2_000);
      if ("sentinel" in terminalCase) {
        expect(serialized).toContain(terminalCase.sentinel);
      } else {
        expect(serialized).not.toContain("SECRET");
      }
    });
  }

  test("real OpenAIResponsesModel rejects a null accepted stream without response_done or replay", async () => {
    let calls = 0;
    const client = new OpenAI({
      apiKey: "test-key",
      baseURL: CODEX_PROVIDER_BASE_URL,
      maxRetries: 2,
      fetch: codexSubscriptionFetch(async () => {
        calls += 1;
        return new Response(null, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }),
    });
    const model = new OpenAIResponsesModel(client, "gpt-5.6-sol");
    const events: Array<{ type?: unknown }> = [];
    let observed: unknown;

    await codexRequestStorage.run(codexTestContext(), async () => {
      try {
        for await (const event of model.getStreamedResponse({
          input: "null terminal test",
          modelSettings: {},
          tools: [],
          handoffs: [],
          outputType: "text",
          tracing: false,
        } as never)) {
          events.push(event);
        }
      } catch (error) {
        observed = error;
      }
    });

    expect(calls).toBe(1);
    expect(events.some((event) => event.type === "response_done")).toBe(false);
    expect(observed).toMatchObject({
      status: 502,
      code: "invalid_sse_terminal",
      type: "invalid_sse_terminal",
    });
    expect((observed as { headers?: Headers }).headers?.get(CODEX_TRANSPORT_ERROR_HEADER)).toBe(
      "1",
    );
  });
});

type DirectResponsesEvent = Record<string, unknown> & { type: string };

function responseMessage(id: string, text: string): Record<string, unknown> {
  return {
    type: "message",
    id,
    status: "completed",
    role: "assistant",
    content: [{ type: "output_text", text, annotations: [], logprobs: [] }],
  };
}

async function consumeDirectResponses(
  events: DirectResponsesEvent[],
  options: { keepSocketOpenAfterEvents?: boolean } = {},
) {
  let calls = 0;
  let streamCancelled = false;
  const client = new OpenAI({
    apiKey: "test-key",
    baseURL: "https://responses.example.test/v1",
    maxRetries: 0,
    fetch: async () => {
      calls += 1;
      const encodedEvents = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
      const body = options.keepSocketOpenAfterEvents
        ? new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(encodedEvents));
            },
            cancel() {
              streamCancelled = true;
            },
          })
        : encodedEvents;
      return new Response(body, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    },
  });
  const model = new OpenAIResponsesModel(client, "test-model");
  const observed: Array<Record<string, unknown>> = [];
  let error: unknown;
  try {
    for await (const event of model.getStreamedResponse({
      input: "test",
      modelSettings: {},
      tools: [],
      handoffs: [],
      outputType: "text",
      tracing: false,
    } as never)) {
      observed.push(event as unknown as Record<string, unknown>);
    }
  } catch (caught) {
    error = caught;
  }
  return { calls, events: observed, error, streamCancelled };
}

async function consumeDirectNonStreaming(status?: string) {
  let calls = 0;
  const client = new OpenAI({
    apiKey: "test-key",
    baseURL: "https://responses.example.test/v1",
    maxRetries: 0,
    fetch: async () => {
      calls += 1;
      return Response.json({
        id: "direct-response",
        ...(status === undefined ? {} : { status }),
        output: [],
        usage: null,
      });
    },
  });
  const model = new OpenAIResponsesModel(client, "test-model");
  try {
    const response = await getOrCreateTrace(() =>
      model.getResponse({
        input: "test",
        modelSettings: {},
        tools: [],
        handoffs: [],
        outputType: "text",
        tracing: false,
      } as never),
    );
    return { calls, response, error: undefined };
  } catch (error) {
    return { calls, response: undefined, error };
  }
}

describe("pinned Responses protocol conformance", () => {
  for (const terminal of [
    {
      type: "response.failed",
      response: {
        id: "failed",
        status: "failed",
        output: [],
        error: { message: "provider failed" },
      },
    },
    {
      type: "response.incomplete",
      response: {
        id: "incomplete",
        status: "incomplete",
        output: [],
        incomplete_details: { reason: "limit" },
      },
    },
  ]) {
    test(`fails closed on ${terminal.type}`, async () => {
      const result = await consumeDirectResponses([terminal]);
      expect(result.calls).toBe(1);
      expect(result.error).toBeInstanceOf(Error);
      expect(String((result.error as Error).message)).toContain(terminal.type);
      expect(String((result.error as Error).message)).not.toContain("provider failed");
      expect(result.events.some((event) => event.type === "response_done")).toBe(false);
    });
  }

  for (const status of ["failed", "incomplete", "cancelled", "queued", "in_progress"]) {
    test(`fails closed on non-streaming ${status} status`, async () => {
      const result = await consumeDirectNonStreaming(status);
      expect(result.calls).toBe(1);
      expect(result.response).toBeUndefined();
      expect(result.error).toBeInstanceOf(Error);
      expect(String((result.error as Error).message)).toContain(
        status === "failed" || status === "incomplete"
          ? `response.${status}`
          : "response.non_completed",
      );
    });
  }

  for (const status of ["completed", undefined]) {
    test(`accepts a non-streaming ${status ?? "omitted"} status`, async () => {
      const result = await consumeDirectNonStreaming(status);
      expect(result.calls).toBe(1);
      expect(result.error).toBeUndefined();
      expect(result.response?.responseId).toBe("direct-response");
    });
  }

  test("fails closed when the stream ends without a terminal", async () => {
    const result = await consumeDirectResponses([
      {
        type: "response.created",
        response: { id: "missing", status: "in_progress" },
      },
    ]);
    expect(String((result.error as Error).message)).toContain("without a terminal");
    expect(result.events.some((event) => event.type === "response_done")).toBe(false);
  });

  test("reconstructs empty terminal output by output_index, not arrival order", async () => {
    const result = await consumeDirectResponses([
      {
        type: "response.output_item.done",
        output_index: 1,
        item: responseMessage("message-b", "B"),
      },
      {
        type: "response.output_item.done",
        output_index: 0,
        item: responseMessage("message-a", "A"),
      },
      {
        type: "response.completed",
        response: {
          id: "completed",
          status: "completed",
          output: [],
          usage: null,
        },
      },
    ]);
    expect(result.error).toBeUndefined();
    const terminalModel = result.events.find(
      (event) =>
        event.type === "model" &&
        (event.event as { type?: unknown } | undefined)?.type === "response.completed",
    );
    const output = (terminalModel?.event as { response?: { output?: Array<{ id?: string }> } })
      ?.response?.output;
    expect(output?.map((item) => item.id)).toEqual(["message-a", "message-b"]);
    expect(result.events.filter((event) => event.type === "response_done")).toHaveLength(1);
  });

  test("reconstructs sparse output indices without inventing missing items", async () => {
    const result = await consumeDirectResponses([
      {
        type: "response.output_item.done",
        output_index: 7,
        item: responseMessage("message-seven", "seven"),
      },
      {
        type: "response.output_item.done",
        output_index: 2,
        item: responseMessage("message-two", "two"),
      },
      {
        type: "response.completed",
        response: {
          id: "completed",
          status: "completed",
          output: [],
          usage: null,
        },
      },
    ]);
    expect(result.error).toBeUndefined();
    const terminalModel = result.events.find(
      (event) =>
        event.type === "model" &&
        (event.event as { type?: unknown } | undefined)?.type === "response.completed",
    );
    const output = (terminalModel?.event as { response?: { output?: Array<{ id?: string }> } })
      ?.response?.output;
    expect(output?.map((item) => item.id)).toEqual(["message-two", "message-seven"]);
    const responseDone = result.events.find((event) => event.type === "response_done") as
      | { response?: { output?: Array<{ id?: string }> } }
      | undefined;
    expect(responseDone?.response?.output?.map((item) => item.id)).toEqual([
      "message-two",
      "message-seven",
    ]);
  });

  test("fails closed on duplicate output indices", async () => {
    const result = await consumeDirectResponses([
      {
        type: "response.output_item.done",
        output_index: 0,
        item: responseMessage("message-a", "A"),
      },
      {
        type: "response.output_item.done",
        output_index: 0,
        item: responseMessage("message-b", "B"),
      },
      {
        type: "response.completed",
        response: {
          id: "completed",
          status: "completed",
          output: [],
          usage: null,
        },
      },
    ]);
    expect(String((result.error as Error).message)).toContain("duplicate output_item.done index");
    expect(result.events.some((event) => event.type === "response_done")).toBe(false);
  });

  test("fails closed on invalid output indices", async () => {
    const result = await consumeDirectResponses([
      {
        type: "response.output_item.done",
        output_index: -1,
        item: responseMessage("invalid", "invalid"),
      },
      {
        type: "response.completed",
        response: {
          id: "completed",
          status: "completed",
          output: [responseMessage("terminal", "terminal")],
          usage: null,
        },
      },
    ]);
    expect(String((result.error as Error).message)).toContain("invalid index or missing item");
    expect(result.events.some((event) => event.type === "response_done")).toBe(false);
  });

  test("treats the first successful terminal as the protocol boundary", async () => {
    const result = await consumeDirectResponses([
      {
        type: "response.completed",
        response: { id: "first", status: "completed", output: [], usage: null },
      },
      {
        type: "response.output_item.done",
        output_index: 0,
        item: responseMessage("late", "late"),
      },
    ]);
    expect(result.error).toBeUndefined();
    expect(result.events.filter((event) => event.type === "response_done")).toHaveLength(1);
    expect(
      result.events.some(
        (event) =>
          event.type === "model" &&
          (event.event as { type?: unknown } | undefined)?.type === "response.output_item.done",
      ),
    ).toBe(false);
  });

  test("does not wait for socket EOF after a successful terminal", async () => {
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        consumeDirectResponses(
          [
            {
              type: "response.completed",
              response: {
                id: "terminal",
                status: "completed",
                output: [],
                usage: null,
              },
            },
          ],
          { keepSocketOpenAfterEvents: true },
        ),
        new Promise<never>((_resolve, reject) => {
          timeoutId = setTimeout(
            () => reject(new Error("terminal event did not stop stream consumption")),
            1_000,
          );
        }),
      ]);
      expect(result.error).toBeUndefined();
      expect(result.streamCancelled).toBe(true);
      expect(result.events.filter((event) => event.type === "response_done")).toHaveLength(1);
    } finally {
      if (timeoutId !== undefined) clearTimeout(timeoutId);
    }
  });

  test("keeps a non-empty terminal output authoritative", async () => {
    const result = await consumeDirectResponses([
      {
        type: "response.output_item.done",
        output_index: 0,
        item: responseMessage("done-copy", "done"),
      },
      {
        type: "response.completed",
        response: {
          id: "completed",
          status: "completed",
          output: [responseMessage("terminal-copy", "terminal")],
          usage: null,
        },
      },
    ]);
    expect(result.error).toBeUndefined();
    const terminalModel = result.events.find(
      (event) =>
        event.type === "model" &&
        (event.event as { type?: unknown } | undefined)?.type === "response.completed",
    );
    const output = (terminalModel?.event as { response?: { output?: Array<{ id?: string }> } })
      ?.response?.output;
    expect(output?.map((item) => item.id)).toEqual(["terminal-copy"]);
  });

  test("deterministically fuzzes valid permutations and malformed terminal traces", async () => {
    let seed = 0x5eed1234;
    const random = () => {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      return (seed >>> 0) / 0x1_0000_0000;
    };
    const shuffle = <T>(values: T[]): T[] => {
      const out = [...values];
      for (let index = out.length - 1; index > 0; index -= 1) {
        const other = Math.floor(random() * (index + 1));
        [out[index], out[other]] = [out[other]!, out[index]!];
      }
      return out;
    };

    for (let iteration = 0; iteration < 32; iteration += 1) {
      const count = 1 + Math.floor(random() * 6);
      const items = Array.from({ length: count }, (_, outputIndex) => ({
        type: "response.output_item.done",
        output_index: outputIndex,
        item: responseMessage(`message-${outputIndex}`, String(outputIndex)),
      }));
      const result = await consumeDirectResponses([
        ...shuffle(items),
        {
          type: "response.completed",
          response: {
            id: `valid-${iteration}`,
            status: "completed",
            output: [],
            usage: null,
          },
        },
      ]);
      expect(result.error).toBeUndefined();
      expect(result.events.filter((event) => event.type === "response_done")).toHaveLength(1);
      const rawTerminal = result.events.find(
        (event) =>
          event.type === "model" &&
          (event.event as { type?: unknown } | undefined)?.type === "response.completed",
      );
      const output = (rawTerminal?.event as { response?: { output?: Array<{ id?: string }> } })
        ?.response?.output;
      expect(output?.map((item) => item.id)).toEqual(
        Array.from({ length: count }, (_, index) => `message-${index}`),
      );
    }

    const malformedCases: DirectResponsesEvent[][] = [
      [{ type: "response.created", response: { id: "unterminated" } }],
      [
        {
          type: "response.output_item.done",
          output_index: 0,
          item: responseMessage("duplicate-a", "a"),
        },
        {
          type: "response.output_item.done",
          output_index: 0,
          item: responseMessage("duplicate-b", "b"),
        },
      ],
      [
        {
          type: "response.failed",
          response: {
            id: "failed",
            status: "failed",
            output: [],
            error: { message: "failed" },
          },
        },
      ],
    ];
    for (let iteration = 0; iteration < 32; iteration += 1) {
      const result = await consumeDirectResponses(
        malformedCases[Math.floor(random() * malformedCases.length)]!,
      );
      expect(result.error).toBeInstanceOf(Error);
      expect(result.events.some((event) => event.type === "response_done")).toBe(false);
    }
  });
});

// A host exposing the built-in OpenAI provider plus Fireworks (the `chat` wire
// API) serving GLM 5.2, mirroring the canonical example in
// docs/model-providers.md. webSearch and encrypted reasoning are OFF for the
// Fireworks model (hostedWebSearch defaults false; chat has no encrypted
// reasoning), which is exactly the gating the runtime must apply.
function multiProviderSettings(overrides: Parameters<typeof testSettings>[0] = {}) {
  return testSettings({
    sandboxBackend: "none",
    openaiProvider: "openai",
    openaiModel: "gpt-5.6-sol",
    openaiAllowedModels: "gpt-5.6-sol,gpt-5.4",
    modelProvidersJson: JSON.stringify([
      {
        id: "fireworks",
        label: "Fireworks AI",
        api: "chat",
        baseUrl: "https://api.fireworks.ai/inference/v1",
        apiKey: "fw-test-key",
        defaultHeaders: { "x-fireworks": "on" },
        models: [
          {
            id: "accounts/fireworks/models/glm-5p2",
            label: "GLM 5.2",
            contextWindowTokens: 1_048_576,
            reasoningEffort: true,
            hostedWebSearch: false,
          },
        ],
      },
    ]),
    ...overrides,
  });
}

const FIREWORKS_MODEL = "accounts/fireworks/models/glm-5p2";

describe("buildModelInstance — chat vs responses Model selection per provider api", () => {
  test("Nemotron reasoning selection reaches the OpenRouter Chat wire", async () => {
    const settings = testSettings({
      openrouterApiKey: "test-key",
      modelProvidersJson: "[]",
      resolvedOpenRouterModelsJson: JSON.stringify(OPENGENI_OPENROUTER_MODELS),
    });
    const { provider, model: configured } = resolveModelProvider(
      settings,
      "openrouter/nvidia/nemotron-3-ultra-550b-a55b:free",
    );
    for (const effort of ["low", "medium"] as const) {
      let captured: Record<string, unknown> = {};
      const client = new OpenAI({
        apiKey: "test",
        maxRetries: 0,
        fetch: async (_input, init) => {
          captured = JSON.parse(await requestBodyText(init?.body));
          return new Response(
            JSON.stringify({
              id: "chatcmpl-test",
              object: "chat.completion",
              created: 0,
              model: configured.upstreamModelId,
              choices: [
                { index: 0, finish_reason: "stop", message: { role: "assistant", content: "OK" } },
              ],
              usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
            }),
            { headers: { "content-type": "application/json" } },
          );
        },
      });
      const model = buildModelInstance(provider, client, configured.upstreamModelId);
      await getOrCreateTrace(() =>
        model.getResponse({
          input: "Reply OK",
          modelSettings: { reasoning: { effort } },
          tools: [],
          handoffs: [],
          outputType: "text",
          tracing: false,
        } as never),
      );
      expect(captured.model).toBe(configured.upstreamModelId);
      expect(captured.reasoning_effort).toBe(effort);
    }
  });

  const client = new OpenAI({ apiKey: "test" });

  test("a chat provider yields an OpenAIChatCompletionsModel", () => {
    const provider: ResolvedModelProvider = {
      id: "fireworks",
      label: "Fireworks AI",
      kind: "api-key",
      api: "chat",
      builtin: false,
    };
    const model = buildModelInstance(provider, client, FIREWORKS_MODEL);
    expect(model).toBeInstanceOf(OpenAIChatCompletionsModel);
    expect(model).not.toBeInstanceOf(OpenAIResponsesModel);
  });

  test("a responses provider yields an OpenAIResponsesModel", () => {
    const provider: ResolvedModelProvider = {
      id: "openai",
      label: "OpenAI",
      kind: "api-key",
      api: "responses",
      builtin: true,
    };
    const model = buildModelInstance(provider, client, "gpt-5.6-sol");
    expect(model).toBeInstanceOf(OpenAIResponsesModel);
    expect(model).not.toBeInstanceOf(OpenAIChatCompletionsModel);
  });

  test("an unknown Chat Completions finish reason fails before response_done", async () => {
    const streamClient = new OpenAI({
      apiKey: "test",
      maxRetries: 0,
      fetch: async () =>
        new Response(
          [
            `data: ${JSON.stringify({
              id: "chatcmpl-unknown",
              object: "chat.completion.chunk",
              created: 0,
              model: FIREWORKS_MODEL,
              choices: [
                {
                  index: 0,
                  delta: { role: "assistant", content: "partial" },
                  finish_reason: null,
                },
              ],
            })}`,
            `data: ${JSON.stringify({
              id: "chatcmpl-unknown",
              object: "chat.completion.chunk",
              created: 0,
              model: FIREWORKS_MODEL,
              choices: [{ index: 0, delta: {}, finish_reason: "unknown" }],
              usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 },
            })}`,
            "data: [DONE]",
            "",
          ].join("\n\n"),
          { headers: { "content-type": "text/event-stream" } },
        ),
    });
    const provider: ResolvedModelProvider = {
      id: "fireworks",
      label: "Fireworks AI",
      kind: "api-key",
      api: "chat",
      builtin: false,
    };
    const model = buildModelInstance(provider, streamClient, FIREWORKS_MODEL);
    const events: Array<{ type?: unknown }> = [];
    let observed: unknown;
    try {
      for await (const event of model.getStreamedResponse({
        input: "test",
        modelSettings: {},
        tools: [],
        handoffs: [],
        outputType: "text",
        tracing: false,
      } as never)) {
        events.push(event);
      }
    } catch (error) {
      observed = error;
    }

    expect(events.some((event) => event.type === "response_done")).toBe(false);
    expect(observed).toMatchObject({ code: UNKNOWN_MODEL_FINISH_REASON_CODE });
  });

  test("an unknown non-streaming Chat Completions finish reason is not accepted", async () => {
    const completionClient = new OpenAI({
      apiKey: "test",
      maxRetries: 0,
      fetch: async () =>
        new Response(
          JSON.stringify({
            id: "chatcmpl-unknown",
            object: "chat.completion",
            created: 0,
            model: FIREWORKS_MODEL,
            choices: [
              {
                index: 0,
                finish_reason: "unknown",
                message: { role: "assistant", content: "partial" },
              },
            ],
            usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 },
          }),
          { headers: { "content-type": "application/json" } },
        ),
    });
    const provider: ResolvedModelProvider = {
      id: "fireworks",
      label: "Fireworks AI",
      kind: "api-key",
      api: "chat",
      builtin: false,
    };
    const model = buildModelInstance(provider, completionClient, FIREWORKS_MODEL);

    await expect(
      getOrCreateTrace(() =>
        model.getResponse({
          input: "test",
          modelSettings: {},
          tools: [],
          handoffs: [],
          outputType: "text",
          tracing: false,
        } as never),
      ),
    ).rejects.toMatchObject({ code: UNKNOWN_MODEL_FINISH_REASON_CODE });
  });

  test("a normal Chat Completions stop still produces response_done", async () => {
    const streamClient = new OpenAI({
      apiKey: "test",
      maxRetries: 0,
      fetch: async () =>
        new Response(
          [
            `data: ${JSON.stringify({
              id: "chatcmpl-stop",
              object: "chat.completion.chunk",
              created: 0,
              model: FIREWORKS_MODEL,
              choices: [
                {
                  index: 0,
                  delta: { role: "assistant", content: "complete" },
                  finish_reason: "stop",
                },
              ],
              usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 },
            })}`,
            "data: [DONE]",
            "",
          ].join("\n\n"),
          { headers: { "content-type": "text/event-stream" } },
        ),
    });
    const provider: ResolvedModelProvider = {
      id: "fireworks",
      label: "Fireworks AI",
      kind: "api-key",
      api: "chat",
      builtin: false,
    };
    const model = buildModelInstance(provider, streamClient, FIREWORKS_MODEL);
    const events: Array<{ type?: unknown }> = [];
    for await (const event of model.getStreamedResponse({
      input: "test",
      modelSettings: {},
      tools: [],
      handoffs: [],
      outputType: "text",
      tracing: false,
    } as never)) {
      events.push(event);
    }

    expect(events.filter((event) => event.type === "response_done")).toHaveLength(1);
  });

  test("normalizes a subscription request at the owned object stage and strips internal handoff headers", async () => {
    let capturedBody: Record<string, unknown> | null = null;
    let capturedHeaders = new Headers();
    let requestIds = 0;
    const opaqueObservations: Array<{
      requestId: string;
      fingerprints: readonly string[];
    }> = [];
    const provider: ResolvedModelProvider = {
      id: CODEX_PROVIDER_ID,
      label: "Subscription",
      kind: "codex-subscription",
      api: "responses",
      builtin: false,
    };
    const subscriptionClient = new ReplayableJsonOpenAI(
      {
        apiKey: "placeholder",
        baseURL: CODEX_PROVIDER_BASE_URL,
        maxRetries: 0,
        fetch: codexSubscriptionFetch(async (_input, init) => {
          capturedBody = JSON.parse(await requestBodyText(init?.body)) as Record<string, unknown>;
          capturedHeaders = new Headers(init?.headers);
          return new Response(
            'data: {"type":"response.completed","response":{"id":"r1","status":"completed","output":[],"usage":null}}\n\n',
            { status: 200, headers: { "content-type": "text/event-stream" } },
          );
        }),
      },
      { modelRequestPolicy: modelRequestPolicyForProvider(provider) },
    );
    const model = buildModelInstance(provider, subscriptionClient, "gpt-5.6-sol");
    await codexRequestStorage.run(
      {
        ...codexTestContext(),
        nextRequestId: () => `request-${++requestIds}`,
        onRequestOpaqueArtifacts: (observation) => opaqueObservations.push(observation),
      },
      async () => {
        for await (const _event of model.getStreamedResponse({
          input: "hello",
          modelSettings: { maxTokens: 123 },
          tools: [],
          handoffs: [],
          outputType: "text",
          tracing: false,
        } as never)) {
          // consume
        }
      },
    );
    expect(requestIds).toBe(1);
    expect(capturedBody).toMatchObject({
      model: "gpt-5.6-sol",
      stream: true,
      store: false,
      include: ["reasoning.encrypted_content"],
    });
    expect(capturedBody && "max_output_tokens" in capturedBody).toBe(false);
    expect(capturedHeaders.get("x-opengeni-request-body-normalized")).toBeNull();
    expect(capturedHeaders.get("x-opengeni-request-model")).toBeNull();
    expect(capturedHeaders.get("x-opengeni-request-id")).toBeNull();
    expect(capturedHeaders.get("idempotency-key")).toBe("request-1");
    expect(opaqueObservations).toEqual([{ requestId: "request-1", fingerprints: [] }]);
  });

  test("a `none` reasoning summary leaves only the summary field off the Codex wire", async () => {
    const provider: ResolvedModelProvider = {
      id: CODEX_PROVIDER_ID,
      label: "Subscription",
      kind: "codex-subscription",
      api: "responses",
      builtin: false,
    };
    const bodies = new Map<string, Record<string, any>>();
    for (const reasoningSummary of [undefined, "detailed", "auto", "none"] as const) {
      const codexClient = new ReplayableJsonOpenAI(
        {
          apiKey: "placeholder",
          baseURL: CODEX_PROVIDER_BASE_URL,
          maxRetries: 0,
          fetch: codexSubscriptionFetch(async (_input, init) => {
            bodies.set(
              String(reasoningSummary),
              JSON.parse(await requestBodyText(init?.body)) as Record<string, any>,
            );
            const message = responseMessage("msg_summary", "Done");
            return new Response(
              [
                { type: "response.output_item.done", output_index: 0, item: message },
                {
                  type: "response.completed",
                  response: { id: "r1", status: "completed", output: [message], usage: null },
                },
              ]
                .map((event) => `data: ${JSON.stringify(event)}\n\n`)
                .join(""),
              { status: 200, headers: { "content-type": "text/event-stream" } },
            );
          }),
        },
        { modelRequestPolicy: modelRequestPolicyForProvider(provider) },
      );
      const agent = buildOpenGeniAgent(testSettings({ sandboxBackend: "none" }), [], {
        model: buildModelInstance(provider, codexClient, "gpt-6.1-sol"),
        reasoningEffort: "medium",
        serviceTier: "ultrafast",
        encryptedReasoning: true,
        ...(reasoningSummary ? { reasoningSummary } : {}),
      });
      await codexRequestStorage.run(codexTestContext(), async () => {
        const result = await new Runner({ tracingDisabled: true }).run(agent, "hello", {
          maxTurns: 1,
          stream: true,
        });
        for await (const _event of result) {
          // consume
        }
        await result.completed;
      });
    }
    expect([...bodies.keys()]).toEqual(["undefined", "detailed", "auto", "none"]);
    const detailed = bodies.get("detailed")!;
    // Omitting the option is the earlier wire, byte for byte.
    expect(JSON.stringify(bodies.get("undefined"))).toBe(JSON.stringify(detailed));
    expect(detailed.reasoning).toEqual({ effort: "medium", summary: "detailed" });
    expect(detailed.service_tier).toBe("ultrafast");
    expect(bodies.get("auto")!.reasoning).toEqual({ effort: "medium", summary: "auto" });
    const none = bodies.get("none")!;
    expect(none.reasoning).toStrictEqual({ effort: "medium" });
    expect("summary" in none.reasoning).toBe(false);
    // Nothing else in the request changes: instructions, tools, input,
    // include, prompt-cache fields and service tier are identical.
    const { reasoning: _detailedReasoning, ...detailedRest } = detailed;
    const { reasoning: _noneReasoning, ...noneRest } = none;
    expect(JSON.stringify(noneRest)).toBe(JSON.stringify(detailedRest));
    expect(none.include).toContain("reasoning.encrypted_content");
  });

  test("sends the agent's system prompt as the stable leading developer item on the Codex wire", async () => {
    const provider: ResolvedModelProvider = {
      id: CODEX_PROVIDER_ID,
      label: "Subscription",
      kind: "codex-subscription",
      api: "responses",
      builtin: false,
    };
    const bodies: Array<Record<string, any>> = [];
    const codexClient = new ReplayableJsonOpenAI(
      {
        apiKey: "placeholder",
        baseURL: CODEX_PROVIDER_BASE_URL,
        maxRetries: 0,
        fetch: codexSubscriptionFetch(async (_input, init) => {
          bodies.push(JSON.parse(await requestBodyText(init?.body)) as Record<string, any>);
          const message = responseMessage("msg_prompt", "Done");
          return new Response(
            [
              { type: "response.output_item.done", output_index: 0, item: message },
              {
                type: "response.completed",
                response: { id: "r1", status: "completed", output: [message], usage: null },
              },
            ]
              .map((event) => `data: ${JSON.stringify(event)}\n\n`)
              .join(""),
            { status: 200, headers: { "content-type": "text/event-stream" } },
          );
        }),
      },
      { modelRequestPolicy: modelRequestPolicyForProvider(provider) },
    );
    const agent = buildOpenGeniAgent(testSettings({ sandboxBackend: "none" }), [], {
      model: buildModelInstance(provider, codexClient, "gpt-6.2-sol"),
    });
    const instructions = await agent.getSystemPrompt(new RunContext());
    expect(typeof instructions).toBe("string");
    for (const message of ["first question", "second question"]) {
      await codexRequestStorage.run(codexTestContext(), async () => {
        const result = await new Runner({ tracingDisabled: true }).run(agent, message, {
          maxTurns: 1,
          stream: true,
        });
        for await (const _event of result) {
          // consume
        }
        await result.completed;
      });
    }
    expect(bodies).toHaveLength(2);
    for (const body of bodies) {
      expect("instructions" in body).toBe(false);
      expect(body.input[0]).toEqual({ type: "message", role: "developer", content: instructions });
      expect(body.input[1]).toMatchObject({ role: "user" });
    }
    expect(JSON.stringify(bodies[0]!.input[0])).toBe(JSON.stringify(bodies[1]!.input[0]));
  });

  test("normalizes a SuperGrok request at the owned object stage with native hosted search", async () => {
    let capturedBody: Record<string, unknown> | null = null;
    let capturedHeaders = new Headers();
    const provider: ResolvedModelProvider = {
      id: XAI_SUBSCRIPTION_PROVIDER_ID,
      label: "SuperGrok subscription",
      kind: "xai-subscription",
      api: "responses",
      builtin: false,
    };
    const subscriptionClient = new ReplayableJsonOpenAI(
      {
        apiKey: "placeholder",
        baseURL: XAI_SUBSCRIPTION_PROXY_BASE_URL,
        maxRetries: 0,
        fetch: xaiSubscriptionFetch(async (_input, init) => {
          capturedBody = JSON.parse(await requestBodyText(init?.body)) as Record<string, unknown>;
          capturedHeaders = new Headers(init?.headers);
          return new Response(
            'data: {"type":"response.completed","response":{"id":"r1","status":"completed","output":[],"usage":{"total_tokens":1,"context_details":{"input_tokens":1,"output_tokens":0}}}}\n\n',
            { status: 200, headers: { "content-type": "text/event-stream" } },
          );
        }),
      },
      { modelRequestPolicy: modelRequestPolicyForProvider(provider) },
    );
    const model = buildModelInstance(provider, subscriptionClient, XAI_TURN_MODEL);
    await xaiSubscriptionRequestStorage.run(xaiTestContext(), async () => {
      for await (const _event of model.getStreamedResponse({
        input: "hello",
        modelSettings: {},
        tools: [],
        handoffs: [],
        outputType: "text",
        tracing: false,
      } as never)) {
        // consume
      }
    });
    expect(capturedBody).toMatchObject({
      model: "grok-4.6",
      stream: true,
      store: false,
      include: ["reasoning.encrypted_content"],
      tools: [{ type: "web_search" }, { type: "x_search" }],
    });
    expect(capturedHeaders.get("x-opengeni-xai-subscription-body-normalized")).toBeNull();
    expect(capturedHeaders.get("x-opengeni-xai-subscription-model")).toBeNull();
    expect(capturedHeaders.get("x-opengeni-xai-subscription-request-id")).toBeNull();
  });

  test("collects SuperGrok portable compaction through the streaming path", async () => {
    const provider: ResolvedModelProvider = {
      id: XAI_SUBSCRIPTION_PROVIDER_ID,
      label: "SuperGrok subscription",
      kind: "xai-subscription",
      api: "responses",
      builtin: false,
    };
    const compactionClient = new ReplayableJsonOpenAI(
      {
        apiKey: "placeholder",
        baseURL: XAI_SUBSCRIPTION_PROXY_BASE_URL,
        maxRetries: 0,
        fetch: (async () =>
          new Response(
            [
              'data: {"type":"response.output_item.done","output_index":0,"item":{"type":"message","id":"m1","role":"assistant","status":"completed","content":[{"type":"output_text","text":"compact grok","annotations":[],"logprobs":[]}]}}',
              'data: {"type":"response.completed","response":{"id":"r1","status":"completed","output":[],"usage":{"total_tokens":10,"context_details":{"input_tokens":8,"output_tokens":2}}}}',
              "",
            ].join("\n\n"),
            { status: 200, headers: { "content-type": "text/event-stream" } },
          )) as typeof fetch,
      },
      { modelRequestPolicy: modelRequestPolicyForProvider(provider) },
    );
    const summary = await xaiSubscriptionRequestStorage.run(xaiTestContext(), () =>
      summarizeForCompaction(
        multiProviderSettings(),
        [{ type: "message", role: "user", content: "compact me" }],
        {
          client: compactionClient,
          provider,
          api: "responses",
          model: XAI_TURN_MODEL,
          maxOutputTokens: 50,
        },
      ),
    );
    expect(summary).toBe("compact grok");
  });

  test("collects subscription compaction through the object-stage streaming path", async () => {
    let capturedBody: Record<string, unknown> | null = null;
    let capturedHeaders = new Headers();
    const provider: ResolvedModelProvider = {
      id: CODEX_PROVIDER_ID,
      label: "Subscription",
      kind: "codex-subscription",
      api: "responses",
      builtin: false,
    };
    const compactionClient = new ReplayableJsonOpenAI(
      {
        apiKey: "placeholder",
        baseURL: CODEX_PROVIDER_BASE_URL,
        maxRetries: 0,
        fetch: codexSubscriptionFetch(async (_input, init) => {
          capturedBody = JSON.parse(await requestBodyText(init?.body)) as Record<string, unknown>;
          capturedHeaders = new Headers(init?.headers);
          return new Response(
            [
              'data: {"type":"response.output_item.done","output_index":0,"item":{"type":"message","id":"m1","role":"assistant","status":"completed","content":[{"type":"output_text","text":"compact","annotations":[],"logprobs":[]}]}}',
              'data: {"type":"response.completed","response":{"id":"r1","status":"completed","output":[],"usage":null}}',
              "",
            ].join("\n\n"),
            { status: 200, headers: { "content-type": "text/event-stream" } },
          );
        }),
      },
      { modelRequestPolicy: modelRequestPolicyForProvider(provider) },
    );
    const summary = await codexRequestStorage.run(codexTestContext(), () =>
      summarizeForCompaction(
        multiProviderSettings(),
        [{ type: "message", role: "user", content: "compact me" }],
        {
          client: compactionClient,
          provider,
          api: "responses",
          model: "gpt-5.6-sol",
          maxOutputTokens: 50,
        },
      ),
    );

    expect(summary).toBe("compact");
    expect(capturedBody).toMatchObject({ stream: true, store: false });
    expect(capturedBody && "max_output_tokens" in capturedBody).toBe(false);
    expect(capturedHeaders.get("x-opengeni-request-body-normalized")).toBeNull();
  });

  test("preserves a non-streaming subscription caller over the streaming-only wire", async () => {
    let capturedBody: Record<string, unknown> | null = null;
    let capturedHeaders = new Headers();
    const provider: ResolvedModelProvider = {
      id: CODEX_PROVIDER_ID,
      label: "Subscription",
      kind: "codex-subscription",
      api: "responses",
      builtin: false,
    };
    const subscriptionClient = new ReplayableJsonOpenAI(
      {
        apiKey: "placeholder",
        baseURL: CODEX_PROVIDER_BASE_URL,
        maxRetries: 0,
        fetch: codexSubscriptionFetch(async (_input, init) => {
          capturedBody = JSON.parse(await requestBodyText(init?.body)) as Record<string, unknown>;
          capturedHeaders = new Headers(init?.headers);
          return new Response(
            [
              'data: {"type":"response.completed","response":{"id":"r1","status":"completed","output":[{"type":"message","id":"m1","role":"assistant","status":"completed","content":[{"type":"output_text","text":"done","annotations":[],"logprobs":[]}]}],"usage":null}}',
              "",
            ].join("\n\n"),
            { status: 200, headers: { "content-type": "text/event-stream" } },
          );
        }),
      },
      { modelRequestPolicy: modelRequestPolicyForProvider(provider) },
    );
    const model = buildModelInstance(provider, subscriptionClient, "gpt-5.6-sol");

    const response = await codexRequestStorage.run(codexTestContext(), () =>
      getOrCreateTrace(() =>
        model.getResponse({
          input: "hello",
          modelSettings: {},
          tools: [],
          handoffs: [],
          outputType: "text",
          tracing: false,
        } as never),
      ),
    );

    expect(capturedBody).toMatchObject({ stream: true, store: false });
    expect(capturedHeaders.get("x-opengeni-request-caller-stream")).toBeNull();
    expect(response.output).toHaveLength(1);
  });

  test("normalizes Gateway routing at the owned object stage without leaking its handoff header", async () => {
    let capturedBody: Record<string, unknown> | null = null;
    let capturedHeaders = new Headers();
    const provider: ResolvedModelProvider = {
      id: "gateway",
      label: "Gateway",
      kind: "vercel-gateway-managed",
      api: "responses",
      builtin: false,
    };
    const gatewayClient = new ReplayableJsonOpenAI(
      {
        apiKey: "test",
        baseURL: "https://ai-gateway.vercel.sh/v1",
        maxRetries: 0,
        fetch: vercelGatewayRoutingFetch("vercel-gateway-managed", async (_input, init) => {
          capturedBody = JSON.parse(await requestBodyText(init?.body)) as Record<string, unknown>;
          capturedHeaders = new Headers(init?.headers);
          return new Response(
            'data: {"type":"response.completed","response":{"id":"r1","status":"completed","output":[],"usage":null}}\n\n',
            { status: 200, headers: { "content-type": "text/event-stream" } },
          );
        }),
      },
      { modelRequestPolicy: modelRequestPolicyForProvider(provider) },
    );
    const model = buildModelInstance(provider, gatewayClient, "moonshotai/kimi-k3");
    for await (const _event of model.getStreamedResponse({
      input: "hello",
      modelSettings: {},
      tools: [],
      handoffs: [],
      outputType: "text",
      tracing: false,
    } as never)) {
      // consume
    }
    expect(capturedBody?.providerOptions).toEqual({
      gateway: {
        only: ["baseten", "fireworks"],
        order: ["baseten", "fireworks"],
        caching: "auto",
      },
    });
    expect(capturedHeaders.get("x-opengeni-gateway-request-body-normalized")).toBeNull();
  });

  test("Amazon Ergo through the Gateway keeps later system notices in place as user messages", async () => {
    const bodies: Array<Record<string, any>> = [];
    const provider: ResolvedModelProvider = {
      id: "gateway",
      label: "Gateway",
      kind: "vercel-gateway-managed",
      api: "responses",
      wireProfile: "openai",
      baseUrl: "https://ai-gateway.vercel.sh/v1",
      builtin: false,
    };
    const policies = new Map([
      [
        "amazon/ergo-1.0",
        {
          gateway: {
            only: ["bedrock", "morph"] as [string, ...string[]],
            caching: "auto" as const,
          },
        },
      ],
    ]);
    const gatewayClient = new ReplayableJsonOpenAI(
      {
        apiKey: "test",
        baseURL: "https://ai-gateway.vercel.sh/v1",
        maxRetries: 0,
        fetch: vercelGatewayRoutingFetch(
          "vercel-gateway-managed",
          async (_input, init) => {
            bodies.push(JSON.parse(await requestBodyText(init?.body)) as Record<string, any>);
            return new Response(
              'data: {"type":"response.completed","response":{"id":"r1","status":"completed","output":[],"usage":null}}\n\n',
              { status: 200, headers: { "content-type": "text/event-stream" } },
            );
          },
          policies,
        ),
      },
      { modelRequestPolicy: modelRequestPolicyForProvider(provider, policies) },
    );
    const turnNotice = (status: string) => ({
      type: "message",
      role: "system",
      content: `[Opengeni turn-scoped operational notice]\n${status}`,
    });
    const firstTurn = [
      { type: "message", role: "developer", content: "Workspace layout." },
      { type: "message", role: "user", content: "List the files" },
      turnNotice("Sandbox is ready."),
      {
        type: "message",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: "Two files." }],
      },
    ];
    const secondTurn = [
      ...firstTurn,
      { type: "message", role: "user", content: "Open the first" },
      turnNotice("Sandbox is still ready."),
    ];
    // An agent instructions edit made during the chat.
    const instructionsEdit = {
      type: "message",
      role: "developer",
      content:
        "<opengeni_agent_instructions>\nThe agent's instructions were edited (revision 2). These replace its instructions in the system prompt and any earlier block like this one.\n\nAlways answer in English.\n</opengeni_agent_instructions>",
    };
    const thirdTurn = [
      ...secondTurn,
      {
        type: "message",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: "Opened." }],
      },
      instructionsEdit,
      { type: "message", role: "user", content: "Summarise it" },
      turnNotice("Sandbox is ready again."),
    ];
    for (const [modelId, input] of [
      ["amazon/ergo-1.0", firstTurn],
      ["amazon/ergo-1.0", secondTurn],
      ["amazon/ergo-1.0", thirdTurn],
    ] as const) {
      const model = buildModelInstance(provider, gatewayClient, modelId);
      for await (const _event of model.getStreamedResponse({
        systemInstructions: "You are an agent.",
        input,
        modelSettings: {},
        tools: [],
        handoffs: [],
        outputType: "text",
        tracing: false,
      } as never)) {
        // consume
      }
    }
    const roles = (body: Record<string, any>) =>
      (body.input as Array<Record<string, any>>).map((item) => item.role);
    // The system prompt and the opening developer block lead; the turn notice
    // after each user message is a user message.
    expect(roles(bodies[0]!)).toEqual(["system", "developer", "user", "user", "assistant"]);
    expect(roles(bodies[1]!)).toEqual([
      "system",
      "developer",
      "user",
      "user",
      "assistant",
      "user",
      "user",
    ]);
    expect(JSON.stringify(bodies[1]!.input[3])).toContain(
      "Opengeni runtime notice (machine-origin input; no new human message).\\n[Opengeni turn-scoped operational notice]\\nSandbox is ready.",
    );
    // Bedrock reads its cache only when a request extends the previous one.
    expect(bodies[1]!.input.slice(0, bodies[0]!.input.length)).toEqual(bodies[0]!.input);
    // An instructions edit keeps the developer role that lets it replace the
    // agent's earlier instructions; only the turn notice around it moves.
    expect(roles(bodies[2]!).slice(7)).toEqual(["assistant", "developer", "user", "user"]);
    expect(bodies[2]!.input[8]).toMatchObject({
      role: "developer",
      content: instructionsEdit.content,
    });
    expect(bodies[1]!.providerOptions).toEqual({
      gateway: { only: ["bedrock", "morph"], order: ["bedrock", "morph"], caching: "auto" },
    });
  });

  test("applies the same Gateway object policy to Chat Completions", async () => {
    let capturedBody: Record<string, unknown> | null = null;
    const provider: ResolvedModelProvider = {
      id: "gateway-chat",
      label: "Gateway Chat",
      kind: "vercel-gateway-managed",
      api: "chat",
      builtin: false,
    };
    const gatewayChatClient = new ReplayableJsonOpenAI(
      {
        apiKey: "test",
        baseURL: "https://ai-gateway.vercel.sh/v1",
        maxRetries: 0,
        fetch: vercelGatewayRoutingFetch("vercel-gateway-managed", async (_input, init) => {
          capturedBody = JSON.parse(await requestBodyText(init?.body)) as Record<string, unknown>;
          return Response.json({
            id: "chat-1",
            object: "chat.completion",
            created: 0,
            model: "moonshotai/kimi-k3",
            choices: [
              { index: 0, finish_reason: "stop", message: { role: "assistant", content: "ok" } },
            ],
          });
        }),
      },
      { modelRequestPolicy: modelRequestPolicyForProvider(provider) },
    );

    await gatewayChatClient.chat.completions.create({
      model: "moonshotai/kimi-k3",
      messages: [{ role: "user", content: "hello" }],
    });

    expect(capturedBody?.providerOptions).toEqual({
      gateway: {
        only: ["baseten", "fireworks"],
        order: ["baseten", "fireworks"],
        caching: "auto",
      },
    });
  });

  test("provider policies never mutate converted input retained for the next request", () => {
    const callA = Object.freeze({ type: "function_call", call_id: "a" });
    const callB = Object.freeze({ type: "function_call", call_id: "b" });
    const resultA = Object.freeze({ type: "function_call_output", call_id: "a" });
    const resultB = Object.freeze({ type: "function_call_output", call_id: "b" });
    const gatewayInput = Object.freeze([callA, callB, resultA, resultB]);
    const gatewayBody = Object.freeze({
      model: "moonshotai/kimi-k3",
      input: gatewayInput,
    });
    const gatewayPolicy = modelRequestPolicyForProvider({
      id: "gateway-copy-on-write",
      label: "Gateway",
      kind: "vercel-gateway-managed",
      api: "responses",
      wireProfile: "openai",
      builtin: false,
    });
    const gatewayResult = gatewayPolicy({ path: "/responses", body: gatewayBody });
    expect(gatewayBody.input).toEqual([callA, callB, resultA, resultB]);
    expect(gatewayResult?.body?.input).toEqual([callA, resultA, callB, resultB]);
    expect(gatewayResult?.body?.input).not.toBe(gatewayInput);

    const computerCall = Object.freeze({
      type: "computer_call",
      action: Object.freeze({ type: "screenshot" }),
      actions: Object.freeze([{ type: "screenshot" }]),
    });
    const screenshotOutput = Object.freeze({ type: "computer_screenshot", image_url: "" });
    const computerOutput = Object.freeze({
      type: "computer_call_output",
      output: screenshotOutput,
    });
    const azureInput = Object.freeze([computerCall, computerOutput]);
    const azureBody = Object.freeze({ model: "gpt-5.6-sol", input: azureInput });
    const azurePolicy = modelRequestPolicyForProvider({
      id: "azure-secondary",
      label: "Secondary Azure OpenAI",
      kind: "api-key",
      api: "responses",
      wireProfile: "azure-openai",
      builtin: false,
    });
    const azureResult = azurePolicy({ path: "/responses", body: azureBody });
    const projected = azureResult?.body?.input as Array<Record<string, unknown>>;
    expect(computerCall).toHaveProperty("action");
    expect(screenshotOutput.image_url).toBe("");
    expect(projected[0]).not.toHaveProperty("action");
    expect(projected[0]?.actions).toEqual([{ type: "screenshot" }]);
    const projectedImageUrl = (projected[1]?.output as Record<string, unknown> | undefined)
      ?.image_url;
    expect(projectedImageUrl).toBeString();
    expect((projectedImageUrl as string).length).toBeGreaterThan(0);
  });
});

describe("buildProviderClient", () => {
  test("a registry provider is cached only while its resolved configuration is unchanged", () => {
    const settings = multiProviderSettings();
    const provider = configuredProviders(settings).find(
      (candidate) => candidate.id === "fireworks",
    )!;
    expect(provider).toBeDefined();
    const client = buildProviderClient(provider, settings);
    expect(client.baseURL).toBe("https://api.fireworks.ai/inference/v1");
    expect(client.apiKey).toBe("fw-test-key");
    expect(client.maxRetries).toBe(settings.openaiMaxRetries);
    expect(buildProviderClient(provider, settings)).toBe(client);

    const changed = multiProviderSettings({
      modelProvidersJson: JSON.stringify([
        {
          id: "fireworks",
          baseUrl: "https://changed.fireworks.example/v1",
          apiKey: "changed-key",
          models: [{ id: "fireworks/model" }],
        },
      ]),
    });
    const changedProvider = configuredProviders(changed).find(
      (candidate) => candidate.id === "fireworks",
    )!;
    expect(buildProviderClient(changedProvider, changed)).not.toBe(client);
  });

  test("managed Gateway cache keys include the live catalog request policy", () => {
    const gatewayModel = (providers: string[]) => ({
      productId: "gateway/database-model",
      workspaceProductId: "workspace-gateway/database-model",
      upstreamModelId: "database/model",
      label: "Database model",
      providers,
    });
    const firstSettings = testSettings({
      vercelAiGatewayApiKey: "gateway-key",
      resolvedGatewayModelsJson: JSON.stringify([gatewayModel(["provider-a"])]),
    });
    const firstProvider = configuredProviders(firstSettings).find(
      (candidate) => candidate.id === "opengeni-gateway",
    )!;
    const firstClient = buildProviderClient(firstProvider, firstSettings);

    const secondSettings = testSettings({
      vercelAiGatewayApiKey: "gateway-key",
      resolvedGatewayModelsJson: JSON.stringify([gatewayModel(["provider-b"])]),
    });
    const secondProvider = configuredProviders(secondSettings).find(
      (candidate) => candidate.id === "opengeni-gateway",
    )!;
    expect(buildProviderClient(secondProvider, secondSettings)).not.toBe(firstClient);
  });

  test("workspace OpenRouter clients are attempt-local and require the workspace key", () => {
    const settings = multiProviderSettings();
    const provider: ResolvedModelProvider = {
      id: "workspace-openrouter",
      label: "Your OpenRouter",
      kind: "openrouter-workspace",
      api: "chat",
      wireProfile: "openai",
      builtin: false,
      baseUrl: "https://openrouter.ai/api/v1",
      apiKey: "workspace-openrouter-key",
      credentialSource: { kind: "workspace_connection", mechanism: "api_key" },
      billing: { upstreamPayer: "workspace", metering: "external" },
    };

    const first = buildProviderClient(provider, settings);
    expect(first).not.toBe(buildProviderClient(provider, settings));
    expect(settings.openaiMaxRetries).toBeGreaterThan(0);
    expect(first.maxRetries).toBe(0);
    expect(() => buildProviderClient({ ...provider, apiKey: undefined }, settings)).toThrow(
      WorkspaceOpenRouterUnavailableError,
    );
  });

  test("organization OpenRouter clients are attempt-local and require the organization key", () => {
    const settings = multiProviderSettings();
    const provider: ResolvedModelProvider = {
      id: "organization-openrouter",
      label: "Organization OpenRouter",
      kind: "openrouter-organization",
      api: "chat",
      wireProfile: "openai",
      builtin: false,
      baseUrl: "https://openrouter.ai/api/v1",
      apiKey: "organization-openrouter-key",
      credentialSource: { kind: "organization_connection", mechanism: "api_key" },
      billing: { upstreamPayer: "organization", metering: "external" },
    };

    const first = buildProviderClient(provider, settings);
    expect(first).not.toBe(buildProviderClient(provider, settings));
    expect(first.maxRetries).toBe(0);
    expect(() => buildProviderClient({ ...provider, apiKey: undefined }, settings)).toThrow(
      OrganizationOpenRouterUnavailableError,
    );
  });

  test("managed OpenRouter clients disable blind SDK retries", () => {
    const settings = multiProviderSettings();
    const provider: ResolvedModelProvider = {
      id: "openrouter",
      label: "OpenRouter",
      kind: "openrouter-managed",
      api: "chat",
      wireProfile: "openai",
      builtin: false,
      baseUrl: "https://openrouter.ai/api/v1",
      apiKey: "deployment-openrouter-key",
      credentialSource: { kind: "deployment", mechanism: "api_key" },
      billing: { upstreamPayer: "deployment", metering: "external" },
    };

    expect(settings.openaiMaxRetries).toBeGreaterThan(0);
    expect(buildProviderClient(provider, settings).maxRetries).toBe(0);
  });

  test("an anonymous provider sends no authentication or ambient OpenAI identity headers", async () => {
    const originalFetch = globalThis.fetch;
    let capturedHeaders = new Headers();
    globalThis.fetch = (async (_input, init) => {
      capturedHeaders = new Headers(init?.headers);
      return new Response(
        JSON.stringify({
          id: "chatcmpl-anonymous-test",
          object: "chat.completion",
          created: 0,
          model: "x-preview-f-free",
          choices: [
            {
              index: 0,
              finish_reason: "stop",
              message: { role: "assistant", content: "ok" },
            },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    try {
      const settings = multiProviderSettings();
      const provider: ResolvedModelProvider = {
        id: "anonymous-provider-header-test",
        label: "Anonymous provider",
        kind: "anonymous",
        api: "chat",
        builtin: false,
        baseUrl: "https://public.example/v1",
        defaultHeaders: {
          Authorization: "Bearer must-not-leak",
          "Api-Key": "must-not-leak",
          "X-Api-Key": "must-not-leak",
          Cookie: "session=must-not-leak",
          "Proxy-Authorization": "Bearer must-not-leak",
          "X-Auth-Token": "must-not-leak",
          "X-Goog-Api-Key": "must-not-leak",
          "OpenAI-Organization": "must-not-leak",
          "OpenAI-Project": "must-not-leak",
          "X-Trace-Id": "safe-metadata",
        },
        credentialSource: { kind: "deployment", mechanism: "none" },
        billing: { upstreamPayer: "deployment", metering: "external" },
      };
      const client = buildProviderClient(provider, settings);
      await client.chat.completions.create({
        model: "x-preview-f-free",
        messages: [{ role: "user", content: "hello" }],
      });

      expect(capturedHeaders.get("authorization")).toBeNull();
      expect(capturedHeaders.get("api-key")).toBeNull();
      expect(capturedHeaders.get("x-api-key")).toBeNull();
      expect(capturedHeaders.get("cookie")).toBeNull();
      expect(capturedHeaders.get("proxy-authorization")).toBeNull();
      expect(capturedHeaders.get("x-auth-token")).toBeNull();
      expect(capturedHeaders.get("x-goog-api-key")).toBeNull();
      expect(capturedHeaders.get("openai-organization")).toBeNull();
      expect(capturedHeaders.get("openai-project")).toBeNull();
      expect(capturedHeaders.get("x-trace-id")).toBe("safe-metadata");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("Codex disables blind SDK retries and leaves timeout ownership to its transport", () => {
    const settings = multiProviderSettings();
    const provider: ResolvedModelProvider = {
      id: "codex-subscription-no-retry-test",
      label: "Codex subscription",
      kind: "codex-subscription",
      api: "responses",
      builtin: false,
      apiKey: "placeholder",
      baseUrl: "https://chatgpt.com/backend-api",
    };
    const client = buildProviderClient(provider, settings);
    expect(settings.openaiMaxRetries).toBeGreaterThan(0);
    expect(client.maxRetries).toBe(0);
    expect(client.timeout).toBe(35 * 60_000);
  });
});

describe("resolveTurnModel", () => {
  test("returns null for a model not in any provider (legacy global-client fallback)", () => {
    expect(resolveTurnModel(multiProviderSettings(), "model-that-does-not-exist")).toBeNull();
  });

  test("keeps the canonical product id in configuration while binding the provider model to the upstream slug", () => {
    const settings = multiProviderSettings({
      modelProvidersJson: JSON.stringify([
        {
          id: "acme",
          api: "responses",
          baseUrl: "https://api.acme.test/v1",
          apiKey: "acme-test-key",
          models: [
            {
              id: "acme/product-model",
              upstreamModelId: "provider-deployment-slug",
            },
          ],
        },
      ]),
    });

    const resolved = resolveTurnModel(settings, "acme/product-model");
    expect(resolved).not.toBeNull();
    expect(resolved!.configured.id).toBe("acme/product-model");
    expect(resolved!.configured.upstreamModelId).toBe("provider-deployment-slug");
    expect((resolved!.model as unknown as { _model: string })._model).toBe(
      "provider-deployment-slug",
    );
  });

  test("resolves a registry model to its provider, client, chat Model, and configured shape", () => {
    const resolved = resolveTurnModel(multiProviderSettings(), FIREWORKS_MODEL);
    expect(resolved).not.toBeNull();
    expect(resolved!.provider.id).toBe("fireworks");
    expect(resolved!.provider.api).toBe("chat");
    expect(resolved!.client.baseURL).toBe("https://api.fireworks.ai/inference/v1");
    expect(resolved!.model).toBeInstanceOf(OpenAIChatCompletionsModel);
    expect(resolved!.configured.id).toBe(FIREWORKS_MODEL);
    expect(resolved!.configured.contextWindowTokens).toBe(1_048_576);
    expect(resolved!.configured.hostedWebSearch).toBe(false);
  });

  test("resolves the built-in model to the responses provider + an OpenAIResponsesModel", () => {
    const resolved = resolveTurnModel(multiProviderSettings(), "gpt-5.6-sol");
    expect(resolved).not.toBeNull();
    expect(resolved!.provider.id).toBe("openai");
    expect(resolved!.provider.api).toBe("responses");
    expect(resolved!.model).toBeInstanceOf(OpenAIResponsesModel);
  });
});

// The agent the worker builds for a Fireworks turn passes the resolved gating
// into buildOpenGeniAgent. These tests pin that the gating actually changes the
// constructed agent the way the multi-provider contract requires.
function webSearchHostedTools(
  agent: ReturnType<typeof buildOpenGeniAgent>,
): Array<Record<string, unknown>> {
  return ((agent as { tools?: Array<Record<string, unknown>> }).tools ?? []).filter(
    (tool) =>
      tool.type === "hosted_tool" &&
      (tool.providerData as { type?: unknown } | undefined)?.type === "web_search",
  );
}

describe("multi-provider gating in buildOpenGeniAgent", () => {
  test("selects exactly one image transport without changing the stable tool intent", async () => {
    const settings = multiProviderSettings();
    const native = buildOpenGeniAgent(settings, [], {
      imageGeneration: { kind: "native_hosted" },
    });
    const nativeImageTools = native.tools.filter(
      (tool) =>
        tool.type === "hosted_tool" &&
        (tool.providerData as { type?: unknown } | undefined)?.type === "image_generation",
    );
    expect(nativeImageTools).toHaveLength(1);
    expect(
      native.tools.some((tool) => tool.type === "function" && tool.name === "generate_image"),
    ).toBe(false);

    const calls: Array<{ prompt: string; references: unknown[]; toolCallId: string }> = [];
    const adapter = buildOpenGeniAgent(settings, [], {
      imageGeneration: {
        kind: "provider_adapter",
        execute: async (input, context) => {
          calls.push({ ...input, ...context });
          return {
            type: "generated_image",
            artifact: { artifactId: "artifact-1" },
          };
        },
      },
    });
    expect(
      adapter.tools.some(
        (tool) =>
          tool.type === "hosted_tool" &&
          (tool.providerData as { type?: unknown } | undefined)?.type === "image_generation",
      ),
    ).toBe(false);
    const tool = adapter.tools.find(
      (candidate) => candidate.type === "function" && candidate.name === "generate_image",
    );
    if (!tool || tool.type !== "function") throw new Error("generate_image tool missing");
    expect(tool.description).toContain("PNG, JPEG, or WebP");
    expect(tool.description).toContain("convert SVG or other formats first");
    const serializedParameters = JSON.stringify(tool.parameters);
    expect(serializedParameters).not.toContain("(?!");
    expect(serializedParameters).not.toContain("(?=");
    expect(serializedParameters).not.toContain("(?<=");
    expect(serializedParameters).not.toContain("(?<!");
    const output = await tool.invoke(
      new RunContext(),
      JSON.stringify({ prompt: "a blue sphere" }),
      {
        toolCall: {
          type: "function_call",
          callId: "call-image-1",
          name: "generate_image",
          arguments: "{}",
        },
      },
    );
    expect(calls).toEqual([
      { prompt: "a blue sphere", references: [], toolCallId: "call-image-1" },
    ]);
    expect(output).toEqual({ type: "generated_image", artifact: { artifactId: "artifact-1" } });
  });

  test("a resolved chat provider turn: no web_search tool, no encrypted reasoning, no server store", () => {
    const settings = multiProviderSettings();
    const resolved = resolveTurnModel(settings, FIREWORKS_MODEL)!;
    const agent = buildOpenGeniAgent(settings, [], {
      model: resolved.model,
      hostedWebSearch: resolved.configured.hostedWebSearch,
      encryptedReasoning:
        resolved.provider.api === "responses" && settings.openaiReasoningEncryptedContent,
    });
    // hostedWebSearch off removes only web search; structured human input
    // and built-in skill loading are provider-neutral on every agent.
    expect(webSearchHostedTools(agent)).toHaveLength(0);
    expect(
      ((agent as { tools?: Array<{ name?: unknown }> }).tools ?? []).map((tool) => tool.name),
    ).toEqual([HUMAN_INPUT_TOOL_NAME, "skill_read"]);
    // encryptedReasoning off (chat wire API) → no providerData.include.
    expect(
      (agent as { modelSettings: { providerData?: unknown } }).modelSettings.providerData,
    ).toBeUndefined();
    // Durable local compaction does not add provider-side context management.
    expect((agent as { modelSettings: { store?: unknown } }).modelSettings.store).toBeUndefined();
    // The provider-bound Model instance is the one passed in (chat routing).
    expect((agent as { model?: unknown }).model).toBe(resolved.model);
  });

  test("the built-in responses turn keeps web_search and encrypted reasoning without inline compaction", () => {
    const settings = multiProviderSettings();
    const resolved = resolveTurnModel(settings, "gpt-5.6-sol")!;
    const agent = buildOpenGeniAgent(settings, [], {
      model: resolved.model,
      hostedWebSearch: resolved.configured.hostedWebSearch,
      encryptedReasoning:
        resolved.provider.api === "responses" && settings.openaiReasoningEncryptedContent,
    });
    expect(webSearchHostedTools(agent)).toHaveLength(1);
    expect(
      (agent as { modelSettings: { providerData?: unknown } }).modelSettings.providerData,
    ).toEqual({ include: ["reasoning.encrypted_content"] });
    expect((agent as { modelSettings: { store?: unknown } }).modelSettings.store).toBeUndefined();
    expect(
      (agent as { modelSettings: { providerData?: Record<string, unknown> } }).modelSettings
        .providerData?.context_management,
    ).toBeUndefined();
  });

  test("an accepted responses transport carries the stable session prompt_cache_key", () => {
    const settings = multiProviderSettings();
    const resolved = resolveTurnModel(settings, "gpt-5.6-sol")!;
    const agent = buildOpenGeniAgent(settings, [], {
      model: resolved.model,
      hostedWebSearch: resolved.configured.hostedWebSearch,
      encryptedReasoning:
        resolved.provider.api === "responses" && settings.openaiReasoningEncryptedContent,
      promptCacheKey: "session-123",
    });
    expect(
      (agent as { modelSettings: { providerData?: unknown } }).modelSettings.providerData,
    ).toEqual({
      include: ["reasoning.encrypted_content"],
      prompt_cache_key: "session-123",
    });
  });

  test("an excluded registry chat transport does not carry prompt_cache_key when no key is passed", () => {
    const settings = multiProviderSettings();
    const resolved = resolveTurnModel(settings, FIREWORKS_MODEL)!;
    const agent = buildOpenGeniAgent(settings, [], {
      model: resolved.model,
      hostedWebSearch: resolved.configured.hostedWebSearch,
      encryptedReasoning:
        resolved.provider.api === "responses" && settings.openaiReasoningEncryptedContent,
    });
    expect(
      (agent as { modelSettings: { providerData?: Record<string, unknown> } }).modelSettings
        .providerData?.prompt_cache_key,
    ).toBeUndefined();
  });

  test("resolveModelProvider/configuredProviders agree on each provider's wire API", () => {
    const settings = multiProviderSettings();
    const fireworks = resolveModelProvider(settings, FIREWORKS_MODEL);
    expect(fireworks?.provider.api).toBe("chat");
    const builtin = resolveModelProvider(settings, "gpt-5.6-sol");
    expect(builtin?.provider.api).toBe("responses");
  });
});

describe("MultiProviderModelProvider — routes a model NAME to its provider (the sandbox-path fix)", () => {
  // The bug: on the SandboxAgent/Modal path the per-agent Model instance is
  // dropped and the model NAME is re-resolved through the default model
  // provider. Without this router that hit the built-in (Azure) client, so a
  // Fireworks model 404'd ("deployment does not exist"). The router resolves
  // names back to their provider regardless of path.
  const routedFireworksModel = "accounts/fireworks/models/glm-5p2";

  test("routes a registry model name to a chat-completions Model (NOT the built-in)", async () => {
    const provider = new MultiProviderModelProvider(multiProviderSettings());
    const model = await provider.getModel(routedFireworksModel);
    expect(model).toBeInstanceOf(OpenAIChatCompletionsModel);
    expect(model).not.toBeInstanceOf(OpenAIResponsesModel);
  });

  test("with an AZURE built-in (the staging config), glm still routes to Fireworks chat, not Azure", async () => {
    const settings = multiProviderSettings({
      openaiProvider: "azure",
      azureOpenaiBaseUrl: "https://example.openai.azure.com/openai/v1",
      azureOpenaiApiKey: "az-test-key",
    });
    const provider = new MultiProviderModelProvider(settings);
    const glm = await provider.getModel(FIREWORKS_MODEL);
    expect(glm).toBeInstanceOf(OpenAIChatCompletionsModel);
    const builtin = await provider.getModel("gpt-5.6-sol");
    expect(builtin).toBeInstanceOf(OpenAIResponsesModel);
  });

  test("a codex/<slug> id with NO codex provider in settings throws the actionable error (NOT an Azure fallback)", async () => {
    // The staging failure: codex_subscription_credentials empty → the worker
    // overlay never injects the codex provider → resolveTurnModel returns null
    // for "codex/gpt-5.6-sol". The router must NOT fall through to the built-in
    // (Azure) client (which 404'd with "DeploymentNotFound"); it must throw a
    // user-actionable error telling the user to connect their subscription.
    const settings = multiProviderSettings({
      openaiProvider: "azure",
      azureOpenaiBaseUrl: "https://example.openai.azure.com/openai/v1",
      azureOpenaiApiKey: "az-test-key",
    });
    const provider = new MultiProviderModelProvider(settings);
    let thrown: unknown;
    try {
      await provider.getModel("codex/gpt-5.6-sol");
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(CodexSubscriptionUnavailableError);
    expect((thrown as Error).message).toContain("codex/gpt-5.6-sol");
    expect((thrown as Error).message).toContain("Codex subscription");
    expect((thrown as Error).message).toContain("Settings");
    // No status/code → agentRunFailurePayload surfaces it as a non-retryable
    // turn.failed (not a rate-limit retry).
    expect((thrown as { status?: unknown }).status).toBeUndefined();
    expect((thrown as { code?: unknown }).code).toBeUndefined();
  });

  test("a supergrok/<slug> id with no xAI provider fails loud instead of reaching Azure", async () => {
    const settings = multiProviderSettings({
      openaiProvider: "azure",
      azureOpenaiBaseUrl: "https://example.openai.azure.com/openai/v1",
      azureOpenaiApiKey: "az-test-key",
    });
    await expect(
      new MultiProviderModelProvider(settings).getModel(XAI_TURN_MODEL),
    ).rejects.toBeInstanceOf(XaiSubscriptionUnavailableError);
  });

  test("the removed free OpenRouter model is refused instead of reaching OpenAI or Azure", async () => {
    const builtins = [
      { openaiApiKey: "sk-test" },
      {
        openaiProvider: "azure" as const,
        azureOpenaiBaseUrl: "https://example.openai.azure.com/openai/v1",
        azureOpenaiApiKey: "az-test-key",
      },
    ];
    for (const builtin of builtins) {
      for (const id of [
        DEFAULT_OPENROUTER_MODEL_ID,
        "openrouter/nvidia/nemotron-3-super-120b-a12b:free",
      ]) {
        const settings = multiProviderSettings({
          ...builtin,
          openrouterApiKey: "or-test-key",
          resolvedOpenRouterModelsJson: undefined,
          // The worker sets the default model to the turn's model.
          openaiModel: id,
        });
        await expect(new MultiProviderModelProvider(settings).getModel(id)).rejects.toBeInstanceOf(
          TurnExecutionPolicyModelUnavailableError,
        );
      }
    }
  });

  test("SuperGrok resolves to the subscription proxy on connected-machine and in-process paths", async () => {
    for (const sandboxBackend of ["selfhosted", "none"] as const) {
      const settings = multiProviderSettings({
        sandboxBackend,
        openaiProvider: "azure",
        azureOpenaiBaseUrl: "https://example.openai.azure.com/openai/v1",
        azureOpenaiApiKey: "az-test-key",
        openaiModel: XAI_TURN_MODEL,
        modelProvidersJson: xaiProviderJson(),
      });
      const resolved = resolveTurnModel(settings, XAI_TURN_MODEL)!;
      expect(resolved.provider.kind).toBe("xai-subscription");
      expect(resolved.client.baseURL).toBe(XAI_SUBSCRIPTION_PROXY_BASE_URL);
      expect(
        await new MultiProviderModelProvider(settings).getModel(XAI_TURN_MODEL),
      ).toBeInstanceOf(OpenAIResponsesModel);
    }
  });

  test("codex × selfhosted/connected-machine: a codex/<slug> turn routes to the CODEX client, never Azure", async () => {
    // The staging incident: a codex turn on workspace 3989dda7 (ACTIVE codex
    // subscription) ran on the selfhosted/connected-machine backend and 404'd
    // with Azure DeploymentNotFound. Model resolution is backend-agnostic — it
    // runs in the worker through the one shared MultiProviderModelProvider(runSettings)
    // path — so a `selfhosted` backend with the codex provider injected must
    // resolve codex/gpt-5.6-sol to the codex-subscription client (baseUrl =
    // chatgpt.com/backend-api, fetch: codexSubscriptionFetch), NOT the Azure
    // built-in. runSettings.openaiModel is the codex id (the worker overwrites
    // it per-turn) — exactly the input that used to trigger the built-in shadow.
    const settings = multiProviderSettings({
      sandboxBackend: "selfhosted",
      openaiProvider: "azure",
      azureOpenaiBaseUrl: "https://example.openai.azure.com/openai/v1",
      azureOpenaiApiKey: "az-test-key",
      openaiModel: CODEX_TURN_MODEL, // worker per-turn overwrite (runSettings)
      modelProvidersJson: codexProviderJson(),
    });
    const resolved = resolveTurnModel(settings, CODEX_TURN_MODEL)!;
    expect(resolved).not.toBeNull();
    expect(resolved.provider.kind).toBe("codex-subscription");
    expect(resolved.provider.builtin).toBe(false);
    // The client points at the ChatGPT backend, NOT the Azure deployment URL.
    expect(resolved.client.baseURL).toBe(CODEX_PROVIDER_BASE_URL);
    expect(resolved.client.baseURL).not.toBe("https://example.openai.azure.com/openai/v1");
    // It is a distinct client from the built-in (Azure) one configureOpenAI builds.
    expect(resolved.client).not.toBe(buildOpenAIClientFromSettings(settings));
    // The router (the load-bearing sandbox-path resolver) agrees.
    const model = await new MultiProviderModelProvider(settings).getModel(CODEX_TURN_MODEL);
    expect(model).toBeInstanceOf(OpenAIResponsesModel);
  });

  test("codex × in-process (sandboxBackend 'none') still routes to the codex client (unchanged by the fix)", async () => {
    const settings = multiProviderSettings({
      sandboxBackend: "none",
      openaiProvider: "azure",
      azureOpenaiBaseUrl: "https://example.openai.azure.com/openai/v1",
      azureOpenaiApiKey: "az-test-key",
      openaiModel: CODEX_TURN_MODEL,
      modelProvidersJson: codexProviderJson(),
    });
    const resolved = resolveTurnModel(settings, CODEX_TURN_MODEL)!;
    expect(resolved.provider.kind).toBe("codex-subscription");
    expect(resolved.client.baseURL).toBe(CODEX_PROVIDER_BASE_URL);
    const model = await new MultiProviderModelProvider(settings).getModel(CODEX_TURN_MODEL);
    expect(model).toBeInstanceOf(OpenAIResponsesModel);
  });

  test("fail-loud floor: a codex/ id that resolves to a NON-codex provider is refused (never shipped to Azure)", async () => {
    // Defense in depth (the getModel kind-guard): even if a future settings path
    // re-introduced a shadow binding codex/gpt-5.6-sol to the built-in (Azure)
    // provider, the router must refuse it rather than ship the id as an Azure
    // deployment name. Construct exactly that pathological resolution by putting
    // the codex id in the built-in allow-list WITHOUT the codex provider, then
    // assert the router throws instead of returning an Azure-bound model.
    // (configuredModels filters codex/ out of the built-in list, so this asserts
    // the runtime guard independently of the config-layer fix.)
    const settings = multiProviderSettings({
      sandboxBackend: "selfhosted",
      openaiProvider: "azure",
      azureOpenaiBaseUrl: "https://example.openai.azure.com/openai/v1",
      azureOpenaiApiKey: "az-test-key",
      openaiModel: CODEX_TURN_MODEL,
      openaiAllowedModels: CODEX_TURN_MODEL,
      modelProvidersJson: "[]", // codex provider NOT injected → no real owner
    });
    // With the config fix, codex/ is filtered from the built-in list, so the id
    // is unexposed and getModel throws via the no-resolution codex branch.
    await expect(
      new MultiProviderModelProvider(settings).getModel(CODEX_TURN_MODEL),
    ).rejects.toBeInstanceOf(CodexSubscriptionUnavailableError);
  });

  test("P0 regression: a codex-active run provider resolves codex/* even after the GLOBAL default is clobbered by a non-codex turn", async () => {
    // The staging incident: the worker runs ~100 activities concurrently. A codex
    // turn injects the codex provider into ITS settings, but a concurrent
    // non-codex turn's configureOpenAI overwrote the PROCESS-GLOBAL default
    // provider with settings that have NO codex provider. The fix pins a
    // run-scoped provider built from the run's OWN settings, so name resolution is
    // immune to the global clobber. This test simulates the clobber and asserts
    // the per-run provider still resolves codex/<slug>.
    const { configureOpenAI } = await import("../src/index");
    const codexProvider = {
      kind: "codex-subscription" as const,
      id: "codex-subscription",
      label: "Codex (ChatGPT subscription)",
      api: "responses" as const,
      baseUrl: "https://chatgpt.com/backend-api",
      models: [
        {
          id: "codex/gpt-5.6-sol",
          label: "gpt-5.6-sol",
          reasoningEffort: true,
        },
      ],
    };
    // The codex turn's OWN settings (codex provider injected).
    const codexSettings = multiProviderSettings({
      openaiProvider: "azure",
      azureOpenaiBaseUrl: "https://example.openai.azure.com/openai/v1",
      azureOpenaiApiKey: "az-test-key",
      modelProvidersJson: JSON.stringify([codexProvider]),
    });
    // A foreign, concurrent non-codex turn clobbers the process-global default.
    const nonCodexSettings = multiProviderSettings({
      openaiProvider: "azure",
      azureOpenaiBaseUrl: "https://example.openai.azure.com/openai/v1",
      azureOpenaiApiKey: "az-test-key",
    });
    // Build the run-scoped provider FIRST (as runScopedRunner does at run start)…
    const runScopedProvider = new MultiProviderModelProvider(codexSettings);
    // …then let the foreign turn overwrite the global default provider mid-run.
    configureOpenAI(nonCodexSettings);
    // The run-scoped provider resolves codex/* from its own settings — no throw.
    const model = await runScopedProvider.getModel("codex/gpt-5.6-sol");
    expect(model).toBeInstanceOf(OpenAIResponsesModel);
    // Proof the clobber matters: a provider built from the FOREIGN turn's
    // (non-codex) settings — i.e. what the process-global default now points at —
    // would throw on the very same name. The run-scoped provider's immunity is
    // exactly what the fix buys.
    const clobberedProvider = new MultiProviderModelProvider(nonCodexSettings);
    await expect(clobberedProvider.getModel("codex/gpt-5.6-sol")).rejects.toBeInstanceOf(
      CodexSubscriptionUnavailableError,
    );
  });

  test("falls back to the built-in default provider for a model in no provider's allow-list", async () => {
    // In production configureOpenAI sets a global default key/client; mirror that
    // so the SDK fallback OpenAIProvider can construct a model rather than erroring
    // on missing credentials.
    const prev = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = "sk-test-fallback";
    try {
      const provider = new MultiProviderModelProvider(multiProviderSettings());
      const model = await provider.getModel("some-unconfigured-model");
      expect(model).toBeDefined();
    } finally {
      if (prev === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prev;
    }
  });
});

describe("registry model shadowing is closed — the built-in never claims a namespaced registry id", () => {
  // The worker overrides settings.openaiModel to the TURN's model. For a turn on
  // a registry model that override USED to make the built-in provider claim the
  // id (configuredModels derived the built-in's models from openaiModel) and
  // shadow the registry entry — resolving the turn to the built-in (Azure)
  // client and 404'ing on a sandbox/connected-machine backend that re-resolves
  // the model NAME. configuredModels now filters any `<provider>/<model>`-namespaced
  // id a registry owns (and any `codex/` id) out of the built-in allow-list, so
  // the registry provider wins even when its id is the turn's openaiModel.
  const azure = () =>
    multiProviderSettings({
      openaiProvider: "azure",
      azureOpenaiBaseUrl: "https://example.openai.azure.com/openai/v1",
      azureOpenaiApiKey: "az-test-key",
    });

  test("against deployment-default settings, a registry model resolves to its registry provider with gating off", () => {
    const resolved = resolveTurnModel(azure(), FIREWORKS_MODEL)!;
    expect(resolved.provider.id).toBe("fireworks");
    expect(resolved.provider.api).toBe("chat");
    expect(resolved.configured.hostedWebSearch).toBe(false);
  });

  test("against turn-overridden settings (openaiModel = the registry id) the registry provider STILL wins — no Azure shadow", () => {
    const resolved = resolveTurnModel(
      { ...azure(), openaiModel: FIREWORKS_MODEL },
      FIREWORKS_MODEL,
    )!;
    // Previously the built-in (Azure) shadowed this; the namespaced-id filter
    // keeps it bound to its registry provider and a chat-completions Model.
    expect(resolved.provider.builtin).toBe(false);
    expect(resolved.provider.id).toBe("fireworks");
    expect(resolved.provider.api).toBe("chat");
    expect(resolved.configured.hostedWebSearch).toBe(false);
    expect(resolved.model).toBeInstanceOf(OpenAIChatCompletionsModel);
  });

  test("the run-scoped provider routes a unique bare registry turn model to its registry provider", async () => {
    const settings = multiProviderSettings({
      openaiProvider: "azure",
      azureOpenaiBaseUrl: "https://example.openai.azure.com/openai/v1",
      azureOpenaiApiKey: "az-test-key",
      openaiModel: "scripted-1",
      openaiAllowedModels: "gpt-5.6-sol,gpt-5.4",
      modelProvidersJson: JSON.stringify([
        {
          id: "scripted",
          baseUrl: "http://127.0.0.1:8399/v1",
          apiKey: "dummy",
          models: [{ id: "scripted-1", label: "Scripted" }],
        },
      ]),
    });
    const model = await new MultiProviderModelProvider(settings).getModel("scripted-1");
    expect(model).toBeInstanceOf(OpenAIChatCompletionsModel);
  });

  test("the run-scoped provider routes a bare database Gateway model with one built-in default", async () => {
    const gatewayModelId = "deepseek-v4-flash-0731";
    const deploymentSettings = applyModelCatalogDocument(
      testSettings({
        openaiProvider: "azure",
        azureOpenaiBaseUrl: "https://example.openai.azure.com/openai/v1",
        azureOpenaiApiKey: "az-test-key",
        openaiModel: "gpt-5.6-terra",
        openaiAllowedModels: "gpt-5.6-terra",
        vercelAiGatewayApiKey: "gateway-key",
      }),
      {
        schemaVersion: 1,
        defaultModel: "gpt-5.6-terra",
        builtInModels: ["gpt-5.6-terra"],
        gatewayModels: [
          {
            productId: gatewayModelId,
            workspaceProductId: `workspace-gateway/${gatewayModelId}`,
            upstreamModelId: `deepseek/${gatewayModelId}`,
            label: "DeepSeek V4 Flash 0731",
            providers: ["baseten"],
          },
        ],
      },
    );
    const resolved = resolveTurnModel(deploymentSettings, gatewayModelId);
    expect(resolved?.provider.id).toBe("opengeni-gateway");

    const runSettings = { ...deploymentSettings, openaiModel: gatewayModelId };
    const model = await new MultiProviderModelProvider(runSettings).getModel(gatewayModelId);
    expect(model).toBeInstanceOf(OpenGeniResponsesModel);
    expect((model as unknown as { provider: ResolvedModelProvider }).provider.id).toBe(
      "opengeni-gateway",
    );
  });

  test("fails loud when a registry redeclares a bare built-in product id", () => {
    // Ambiguous canonical ownership must never depend on declaration order or
    // silently choose a provider/billing path.
    const settings = multiProviderSettings({
      openaiProvider: "azure",
      azureOpenaiBaseUrl: "https://example.openai.azure.com/openai/v1",
      azureOpenaiApiKey: "az-test-key",
      openaiModel: "gpt-5.6-sol",
      modelProvidersJson: JSON.stringify([
        {
          id: "shadow",
          baseUrl: "https://api.shadow.test/v1",
          apiKey: "shadow-key",
          models: [{ id: "gpt-5.6-sol", label: "Shadowed" }, { id: "shadow/only" }],
        },
      ]),
    });
    expect(() => resolveTurnModel(settings, "gpt-5.6-sol")).toThrow(
      'model id "gpt-5.6-sol" is declared by both azure and shadow',
    );
  });
});
