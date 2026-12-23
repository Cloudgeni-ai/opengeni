import { DEFAULT_MODEL_TOOL_OUTPUT_TRUNCATION_TOKENS } from "@opengeni/codex";
import { describe, expect, test } from "bun:test";
import type { ModelRequest, ModelResponse, ResponseStreamEvent } from "@openai/agents";
import { Agent, Runner } from "@openai/agents";
import { getOrCreateTrace } from "@openai/agents-core";
import type { ResolvedModelProvider } from "@opengeni/config";
import { canonicalizePersistedHistoryItem } from "@opengeni/codex";
import {
  OpenGeniChatCompletionsModel,
  OpenGeniResponsesModel,
} from "../src/model-provider-routing";
import { AnthropicMessagesModel } from "../src/anthropic-messages";
import { sanitizeHistoryItemsForModel } from "../src/history-sanitizer";
import { stripProviderItemIdsFilter } from "../src/model-input";
import {
  chatModelRequestPolicy,
  modelRequestPolicyForProvider,
} from "../src/model-provider-request-policy";
import { ReplayableJsonOpenAI, requestBodyText } from "../src/replayable-json-body";
import { normalizeSdkEvent } from "../src/run-events";
import { chatReasoning, joinChatReasoningMessages, withChatReasoning } from "../src/chat-reasoning";

const base: Omit<ModelRequest, "input"> = {
  modelSettings: {},
  tools: [],
  handoffs: [],
  outputType: "text",
  tracing: false,
};

function wireReply(body: Record<string, any>, field: string, toolCall: boolean): Response {
  const tool = {
    id: "call-fixture",
    type: "function",
    function: { name: "lookup", arguments: "{}" },
  };
  const text = toolCall ? "Checking." : "Synthetic answer";
  const reason = "Compare the fixtures.";
  const common = { id: "reply-fixture", model: "fixture-model", created: 1 };
  const usage = {
    prompt_tokens: 12,
    completion_tokens: 5,
    total_tokens: 17,
    prompt_tokens_details: { cached_tokens: 8 },
    completion_tokens_details: { reasoning_tokens: 3 },
  };
  if (!body.stream)
    return Response.json({
      ...common,
      object: "chat.completion",
      usage,
      choices: [
        {
          index: 0,
          finish_reason: toolCall ? "tool_calls" : "stop",
          message: {
            role: "assistant",
            content: text,
            [field]: reason,
            tools: [],
            annotations: [],
            ...(toolCall ? { tool_calls: [tool] } : {}),
          },
        },
      ],
    });
  const deltas = [
    { role: "assistant", [field]: "Compare " },
    { [field]: "the fixtures." },
    { content: text },
    ...(toolCall ? [{ tool_calls: [{ ...tool, index: 0 }] }] : []),
  ];
  return new Response(
    [
      ...deltas.map((delta) => ({
        ...common,
        object: "chat.completion.chunk",
        choices: [{ index: 0, delta, finish_reason: null }],
      })),
      {
        ...common,
        object: "chat.completion.chunk",
        choices: [
          {
            index: 0,
            delta: {},
            finish_reason: toolCall ? "tool_calls" : "stop",
          },
        ],
        usage,
      },
      { ...common, object: "chat.completion.chunk", choices: [] },
    ]
      .map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`)
      .join("") + "data: [DONE]\n\n",
    {
      headers: { "content-type": "text/event-stream" },
    },
  );
}

async function response(
  model: OpenGeniChatCompletionsModel,
  input: ModelRequest["input"],
  stream: boolean,
) {
  if (!stream) {
    const result = await getOrCreateTrace(() => model.getResponse({ ...base, input }));
    return {
      output: result.output,
      events: [] as ReturnType<typeof normalizeSdkEvent>,
      usage: result.usage,
    };
  }
  let output: ModelResponse["output"] = [];
  let usage: unknown;
  const events: ReturnType<typeof normalizeSdkEvent> = [];
  for await (const event of model.getStreamedResponse({ ...base, input })) {
    events.push(
      ...normalizeSdkEvent({
        type: "raw_model_stream_event",
        data: event,
        source: event.providerData?.rawModelEventSource,
      } as never),
    );
    if (event.type === "response_done") {
      output = event.response.output;
      usage = event.response.usage;
    }
  }
  return { output, events, usage };
}

describe("shared Chat reasoning round trip", () => {
  for (const kind of [
    "api-key",
    "openrouter-workspace",
    "openrouter-organization",
    "direct-compatible-workspace",
    "direct-compatible-organization",
  ] as const) {
    for (const field of ["reasoning", "reasoning_content"] as const) {
      for (const stream of [true, false]) {
        test(`${kind}: ${field}, stream=${stream}, tool continuation and later user turn`, async () => {
          const requests: Record<string, any>[] = [];
          const provider: ResolvedModelProvider = {
            id: "fixture",
            label: "Fixture",
            kind,
            api: "chat",
            builtin: false,
          };
          const client = new ReplayableJsonOpenAI(
            {
              apiKey: "fixture-key",
              baseURL: "https://example.test/v1",
              maxRetries: 0,
              fetch: async (_url, init) => {
                const body = JSON.parse(await requestBodyText(init?.body));
                requests.push(body);
                for (const message of body.messages) {
                  if (message.role !== "assistant") continue;
                  expect(message[field]).toBe("Compare the fixtures.");
                  expect(
                    message[field === "reasoning" ? "reasoning_content" : "reasoning"],
                  ).toBeUndefined();
                  expect(message.content).not.toBeNull();
                  for (const part of message.content)
                    expect(Object.keys(part).sort()).toEqual(["text", "type"]);
                  for (const call of message.tool_calls ?? [])
                    expect(Object.keys(call).sort()).toEqual(["function", "id", "type"]);
                }
                return wireReply(body, field, requests.length === 1);
              },
            },
            { modelRequestPolicy: modelRequestPolicyForProvider(provider) },
          );
          const model = new OpenGeniChatCompletionsModel(client, "fixture-model");
          const first = await response(model, "Start", stream);
          expect(first.output.map((item) => item.type)).toEqual([
            "reasoning",
            "message",
            "function_call",
          ]);
          expect(first.output[0]).toMatchObject({
            rawContent: [{ text: "Compare the fixtures." }],
          });
          expect(first.usage).toMatchObject({
            inputTokens: 12,
            outputTokens: 5,
            totalTokens: 17,
          });
          if (stream)
            expect(first.events.filter((event) => event.type === "agent.reasoning.delta")).toEqual([
              { type: "agent.reasoning.delta", payload: { text: "Compare " } },
              {
                type: "agent.reasoning.delta",
                payload: { text: "the fixtures." },
              },
            ]);
          // JSON round-trip models persistence/resume, with a new model instance.
          const input = JSON.parse(
            JSON.stringify([
              { role: "user", content: "Start" },
              ...first.output,
              {
                type: "function_call_result",
                callId: "call-fixture",
                name: "lookup",
                output: "Found",
                status: "completed",
              },
            ]),
          );
          const before = structuredClone(input);
          const second = await response(
            new OpenGeniChatCompletionsModel(client, "fixture-model"),
            input,
            !stream,
          );
          expect(requests[1]!.messages.map((message: any) => message.role)).toEqual([
            "user",
            "assistant",
            "tool",
          ]);
          expect(requests[1]!.messages[1]).toMatchObject({
            content: [{ type: "text", text: "Checking." }],
            tool_calls: [
              {
                id: "call-fixture",
                function: { name: "lookup", arguments: "{}" },
              },
            ],
          });
          expect(second.output.map((item) => item.type)).toEqual(["reasoning", "message"]);
          const thirdInput = [...input, ...second.output, { role: "user", content: "Continue" }];
          const thirdBefore = structuredClone(thirdInput);
          await response(model, thirdInput, stream);
          expect(requests[2]!.messages.map((message: any) => message.role)).toEqual([
            "user",
            "assistant",
            "tool",
            "assistant",
            "user",
          ]);
          expect(input).toEqual(before);
          expect(thirdInput).toEqual(thirdBefore);
        });
      }
    }
  }
});

describe("a compatible endpoint's declared reasoning levels", () => {
  const declared = {
    runnable: true,
    efforts: ["none", "low", "high", "max"] as const,
    defaultEffort: "high" as const,
  };
  for (const stream of [false, true]) {
    test(`sends only a declared reasoning_effort and reads reasoning and cached tokens back, stream=${stream}`, async () => {
      const requests: Record<string, any>[] = [];
      const provider: ResolvedModelProvider = {
        id: "fixture",
        label: "Fixture",
        kind: "direct-compatible-organization",
        api: "chat",
        builtin: false,
      };
      const client = new ReplayableJsonOpenAI(
        {
          apiKey: "fixture-key",
          baseURL: "https://example.test/v1",
          maxRetries: 0,
          fetch: async (_url, init) => {
            const body = JSON.parse(await requestBodyText(init?.body));
            requests.push(body);
            return wireReply(body, "reasoning_content", false);
          },
        },
        { modelRequestPolicy: modelRequestPolicyForProvider(provider) },
      );
      const run = async (
        model: OpenGeniChatCompletionsModel,
        effort: "none" | "low" | "medium" | "high" | "xhigh" | "max",
      ) => {
        const request = { ...base, modelSettings: { reasoning: { effort } }, input: "Start" };
        if (!stream) return await getOrCreateTrace(() => model.getResponse(request));
        let done: ModelResponse | undefined;
        for await (const event of model.getStreamedResponse(request))
          if (event.type === "response_done") done = event.response as unknown as ModelResponse;
        return done!;
      };
      const model = new OpenGeniChatCompletionsModel(client, "fixture-model", {
        ...declared,
        efforts: [...declared.efforts],
      });
      const result = await run(model, "max");
      expect(requests.at(-1)!.reasoning_effort).toBe("max");
      // Reasoning text and cached input tokens come back from the endpoint's reply.
      expect(result.output[0]).toMatchObject({
        type: "reasoning",
        rawContent: [{ text: "Compare the fixtures." }],
      });
      expect(JSON.stringify(result.usage)).toContain('"cached_tokens":8');
      // An undeclared level is clamped to the nearest declared one below it.
      await run(model, "medium");
      expect(requests.at(-1)!.reasoning_effort).toBe("low");
      await run(model, "xhigh");
      expect(requests.at(-1)!.reasoning_effort).toBe("high");
      await run(model, "none");
      expect(requests.at(-1)!.reasoning_effort).toBe("none");
      // A model that declares no levels never receives reasoning_effort.
      const plain = new OpenGeniChatCompletionsModel(client, "fixture-model", {
        runnable: false,
        efforts: [],
        defaultEffort: null,
      });
      await run(plain, "high");
      expect(requests.at(-1)!).not.toHaveProperty("reasoning_effort");
    });
  }
});

test("recovers legacy nested reasoning while removing misplaced tools without mutation", () => {
  const body = {
    messages: [
      {
        role: "assistant",
        content: [
          {
            type: "text",
            text: "Answer",
            reasoning_content: "Legacy summary",
            tools: [],
            annotations: [],
            role: "assistant",
            cache_control: { type: "ephemeral" },
          },
        ],
      },
    ],
  };
  const before = structuredClone(body);
  const projected = chatModelRequestPolicy({
    path: "/chat/completions",
    body,
  })!;
  expect(projected.body?.messages).toEqual([
    {
      role: "assistant",
      reasoning_content: "Legacy summary",
      content: [{ type: "text", text: "Answer", cache_control: { type: "ephemeral" } }],
    },
  ]);
  expect(body).toEqual(before);
  expect(
    chatModelRequestPolicy({
      path: "/chat/completions",
      body: projected.body!,
    }),
  ).toBeUndefined();
  expect(chatModelRequestPolicy({ path: "/responses", body })).toBeUndefined();
});

test("only emits primary-choice Chat reasoning, once when aliases coexist", () => {
  const raw = (choices: unknown[]): ResponseStreamEvent => ({
    type: "model",
    event: { choices },
    providerData: { rawModelEventSource: "openai-chat-completions" },
  });
  const normalized = (event: ResponseStreamEvent) =>
    normalizeSdkEvent({
      type: "raw_model_stream_event",
      data: event,
      source: event.providerData?.rawModelEventSource,
    } as never);
  expect(normalized(raw([{ index: 1, delta: { reasoning_content: "Other choice" } }]))).toEqual([]);
  expect(
    normalized(raw([{ index: 0, delta: { reasoning_content: "Once", reasoning: "Once" } }])),
  ).toEqual([{ type: "agent.reasoning.delta", payload: { text: "Once" } }]);
  expect(
    normalized(raw([{ index: 0, delta: { reasoning_content: null, reasoning: "" } }])),
  ).toEqual([]);
  expect(chatReasoning({ reasoning_content: null, reasoning: "Fallback" })?.text).toBe("Fallback");
  // Arbitrary model events with similarly shaped payloads are not Chat events.
  expect(
    normalized({
      type: "model",
      event: {
        choices: [{ index: 0, delta: { reasoning: "Wrong protocol" } }],
      },
    }),
  ).toEqual([]);
});

test("never joins reasoning across tool/user boundaries or conflicting extensions", () => {
  const carrier = {
    role: "assistant",
    content: null,
    reasoning_content: "Summary",
    custom: "a",
  };
  for (const next of [
    { role: "tool", content: "Result" },
    { role: "user", content: "Continue" },
    { role: "assistant", content: "Other", reasoning_content: "New summary" },
    { role: "assistant", content: "Other", custom: "b" },
    { role: "assistant", content: null, audio: { id: "audio-fixture" } },
  ]) {
    const messages = [carrier, next];
    expect(joinChatReasoningMessages(messages)).toBe(messages);
  }
});

for (const field of ["reasoning", "reasoning_content"]) {
  test(`actual streamed Runner forwards ${field} to timeline events and history`, async () => {
    const client = new ReplayableJsonOpenAI(
      {
        apiKey: "fixture-key",
        baseURL: "https://example.test/v1",
        maxRetries: 0,
        fetch: async (_url, init) =>
          wireReply(JSON.parse(await requestBodyText(init?.body)), field, false),
      },
      { modelRequestPolicy: chatModelRequestPolicy },
    );
    const runner = new Runner({ tracingDisabled: true });
    const result = await runner.run(
      new Agent({
        name: "Fixture",
        model: new OpenGeniChatCompletionsModel(client, "fixture-model"),
      }),
      "Answer",
      { stream: true },
    );
    const events: ReturnType<typeof normalizeSdkEvent> = [];
    for await (const event of result) events.push(...normalizeSdkEvent(event));
    await result.completed;
    expect(events.filter((event) => event.type === "agent.reasoning.delta")).toEqual([
      { type: "agent.reasoning.delta", payload: { text: "Compare " } },
      { type: "agent.reasoning.delta", payload: { text: "the fixtures." } },
    ]);
    expect(result.history.filter((item) => item.type === "reasoning")).toMatchObject([
      {
        rawContent: [{ type: "reasoning_text", text: "Compare the fixtures." }],
      },
    ]);
    expect(result.finalOutput).toBe("Synthetic answer");
  });
}

test("legacy nonstreamed answer metadata stays with its following tool calls", async () => {
  const input = [
    { role: "user", content: "Start" },
    {
      type: "message",
      role: "assistant",
      status: "completed",
      content: [
        {
          type: "output_text",
          text: "Checking.",
          providerData: {
            role: "assistant",
            reasoning_content: "Legacy summary",
            tools: [],
            annotations: [],
          },
        },
      ],
    },
    { type: "function_call", name: "lookup", callId: "call-fixture", arguments: "{}" },
    { type: "function_call_result", name: "lookup", callId: "call-fixture", output: "Found" },
  ];
  const before = structuredClone(input);
  const client = new ReplayableJsonOpenAI(
    {
      apiKey: "fixture-key",
      baseURL: "https://example.test/v1",
      maxRetries: 0,
      fetch: async (_url, init) => {
        const body = JSON.parse(await requestBodyText(init?.body));
        expect(body.messages.map((message: any) => message.role)).toEqual([
          "user",
          "assistant",
          "tool",
        ]);
        expect(body.messages[1]).toEqual({
          role: "assistant",
          reasoning_content: "Legacy summary",
          content: [{ type: "text", text: "Checking." }],
          tool_calls: [
            { id: "call-fixture", type: "function", function: { name: "lookup", arguments: "{}" } },
          ],
        });
        return wireReply(body, "reasoning_content", false);
      },
    },
    { modelRequestPolicy: chatModelRequestPolicy },
  );
  await response(new OpenGeniChatCompletionsModel(client, "fixture-model"), input as never, false);
  expect(input).toEqual(before);
});

for (const field of ["reasoning", "reasoning_content"] as const) {
  for (const { stream, legacy } of [
    { stream: false, legacy: false },
    { stream: true, legacy: false },
    { stream: false, legacy: true },
  ]) {
    test(`persisted Chat ${field}, stream=${stream}, legacy=${legacy}: Responses/Claude switch and return`, async () => {
      const chatRequests: Record<string, any>[] = [];
      const chat = new OpenGeniChatCompletionsModel(
        new ReplayableJsonOpenAI(
          {
            apiKey: "fixture-key",
            baseURL: "https://example.test/v1",
            maxRetries: 0,
            fetch: async (_url, init) => {
              const body = JSON.parse(await requestBodyText(init?.body));
              chatRequests.push(body);
              return wireReply(body, field, chatRequests.length === 1);
            },
          },
          { modelRequestPolicy: chatModelRequestPolicy },
        ),
        "fixture-chat",
      );
      const first = await response(chat, "Start", stream);
      const history = sanitizeHistoryItemsForModel(
        JSON.parse(
          JSON.stringify([
            { type: "message", role: "user", content: "Start" },
            // Older nonstream reasoning_content replies retained reasoning only
            // in output_text metadata, without a separate reasoning record.
            ...first.output.filter((item) => !legacy || item.type !== "reasoning"),
            {
              type: "function_call_result",
              callId: "call-fixture",
              name: "lookup",
              output: "Found",
            },
            { type: "message", role: "user", content: "Continue" },
          ]),
        ).map(canonicalizePersistedHistoryItem),
        DEFAULT_MODEL_TOOL_OUTPUT_TRUNCATION_TOKENS,
      );
      const before = JSON.stringify(history);
      const provider: ResolvedModelProvider = {
        id: "fixture",
        label: "Fixture",
        kind: "api-key",
        api: "responses",
        builtin: false,
        baseUrl: "https://example.test/v1",
        apiKey: "fixture-key",
      };
      const responsesRequests: Record<string, any>[] = [];
      const responses = new OpenGeniResponsesModel(
        new ReplayableJsonOpenAI(
          {
            apiKey: "fixture-key",
            baseURL: provider.baseUrl,
            maxRetries: 0,
            fetch: async (_url, init) => {
              const body = JSON.parse(await requestBodyText(init?.body));
              responsesRequests.push(body);
              expect(body.input.some((item: any) => item.type === "reasoning")).toBe(false);
              const texts = body.input
                .filter((item: any) => item.role === "assistant")
                .flatMap((item: any) => item.content);
              // Chat reasoning is left out, never resent as text.
              expect(texts).toEqual([{ type: "output_text", text: "Checking.", annotations: [] }]);
              expect(JSON.stringify(body)).not.toContain("Compare the fixtures.");
              expect(
                body.input.filter((item: any) => item.type?.startsWith("function_call")),
              ).toEqual([
                { type: "function_call", call_id: "call-fixture", name: "lookup", arguments: "{}" },
                { type: "function_call_output", call_id: "call-fixture", output: "Found" },
              ]);
              return Response.json({
                id: "response-fixture",
                object: "response",
                status: "completed",
                output: [
                  {
                    id: "message-fixture",
                    type: "message",
                    role: "assistant",
                    status: "completed",
                    content: [{ type: "output_text", text: "Complete.", annotations: [] }],
                  },
                ],
              });
            },
          },
          { modelRequestPolicy: modelRequestPolicyForProvider(provider) },
        ),
        "fixture-responses",
        provider,
      );
      const runner = new Runner({
        tracingDisabled: true,
        callModelInputFilter: stripProviderItemIdsFilter,
      });
      await runner.run(new Agent({ name: "Fixture", model: responses }), history as never);
      expect(responsesRequests).toHaveLength(1);

      const claudeRequests: Record<string, any>[] = [];
      const claude = new AnthropicMessagesModel(
        { ...provider, api: "anthropic-messages" },
        "claude-fixture",
        (async (_url, init) => {
          const body = JSON.parse(await requestBodyText(init?.body));
          claudeRequests.push(body);
          expect(body.messages.map((message: any) => message.role)).toEqual([
            "user",
            "assistant",
            "user",
          ]);
          expect(JSON.stringify(body)).not.toContain("Compare the fixtures.");
          expect(body.messages[1].content).toEqual([
            { type: "text", text: "Checking." },
            { type: "tool_use", id: "call-fixture", name: "lookup", input: {} },
          ]);
          expect(body.messages[2].content[0]).toMatchObject({
            type: "tool_result",
            tool_use_id: "call-fixture",
            content: [{ type: "text", text: "Found" }],
          });
          return Response.json({
            id: "message-fixture",
            type: "message",
            role: "assistant",
            content: [{ type: "text", text: "Complete." }],
            stop_reason: "end_turn",
            usage: { input_tokens: 1, output_tokens: 1 },
          });
        }) as typeof fetch,
      );
      await runner.run(new Agent({ name: "Fixture", model: claude }), history as never);
      expect(claudeRequests).toHaveLength(1);
      expect(JSON.stringify(history)).toBe(before);

      // Switching back reads the original canonical reasoning/native field.
      await response(chat, history as never, false);
      expect(chatRequests[1]!.messages[1]).toMatchObject({
        role: "assistant",
        [field]: "Compare the fixtures.",
        content: [{ type: "text", text: "Checking." }],
        tool_calls: [
          { id: "call-fixture", type: "function", function: { name: "lookup", arguments: "{}" } },
        ],
      });
      expect(JSON.stringify(history)).toBe(before);
    });
  }
}

test("identical reasoning in separate responses keeps both assistant boundaries", async () => {
  const input = ["First answer", "Second answer"].flatMap((text) =>
    withChatReasoning(
      [
        {
          type: "message" as const,
          role: "assistant" as const,
          status: "completed" as const,
          content: [{ type: "output_text" as const, text }],
        },
      ],
      { field: "reasoning_content", text: "Same summary" },
    ),
  );
  const client = new ReplayableJsonOpenAI(
    {
      apiKey: "fixture-key",
      baseURL: "https://example.test/v1",
      maxRetries: 0,
      fetch: async (_url, init) => {
        const body = JSON.parse(await requestBodyText(init?.body));
        expect(body.messages).toEqual(
          ["First answer", "Second answer"].map((text) => ({
            role: "assistant",
            reasoning_content: "Same summary",
            content: [{ type: "text", text }],
          })),
        );
        return wireReply(body, "reasoning_content", false);
      },
    },
    { modelRequestPolicy: chatModelRequestPolicy },
  );
  await response(new OpenGeniChatCompletionsModel(client, "fixture-model"), input, false);
});

test("reasoning and tool-only parallel calls form one assistant message", () => {
  const body = {
    messages: [
      { role: "assistant", content: [], reasoning_content: "Compare" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "call-a", type: "function", function: { name: "lookup", arguments: "{}" } },
          { id: "call-b", type: "function", function: { name: "lookup", arguments: "{}" } },
        ],
      },
      { role: "tool", content: "One", tool_call_id: "call-a" },
      { role: "tool", content: "Two", tool_call_id: "call-b" },
    ],
  };
  const before = structuredClone(body);
  const projected = chatModelRequestPolicy({ path: "/chat/completions", body })!;
  expect(projected.body?.messages).toEqual([
    { ...body.messages[1], reasoning_content: "Compare" },
    ...body.messages.slice(2),
  ]);
  expect(body).toEqual(before);
  expect(
    chatModelRequestPolicy({ path: "/chat/completions", body: projected.body! }),
  ).toBeUndefined();
});
