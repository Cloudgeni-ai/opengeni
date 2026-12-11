import { describe, expect, test } from "bun:test";
import type { ResolvedModelProvider } from "@opengeni/config";
import type { ModelRequest } from "@openai/agents";
import { getOrCreateTrace } from "@openai/agents-core";
import {
  compatibleCacheControlFallbackFetch,
  modelRequestPolicyForProvider,
  resetCacheControlRefusingEndpoints,
} from "../src/model-provider-request-policy";
import { OpenGeniChatCompletionsModel } from "../src/model-provider-routing";
import { ReplayableJsonOpenAI, requestBodyText } from "../src/replayable-json-body";
import { modelResponseUsageFromResponse } from "../src/run-events";
import { normalizeModelCallUsage } from "../src/usage-telemetry";

const claude = "bedrock-claude-fable-51";
const provider: ResolvedModelProvider = {
  id: "organization-compatible-fixture",
  label: "Fixture",
  kind: "direct-compatible-organization",
  api: "chat",
  builtin: false,
};

function project(body: Record<string, unknown>, selected = provider, path = "/chat/completions") {
  return modelRequestPolicyForProvider(selected)({ path, body })?.body ?? body;
}

/** A request with cache markers removed and every content as parts. */
function unmarked(messages: readonly any[]) {
  return messages.map((message) => ({
    ...message,
    content:
      typeof message.content === "string"
        ? [{ type: "text", text: message.content }]
        : (message.content ?? null)?.map(({ cache_control: _cache, ...part }: any) => part),
  }));
}

const marked = (message: any) =>
  Array.isArray(message.content) && message.content.at(-1)?.cache_control?.type === "ephemeral";

describe("Claude behind an OpenAI-compatible endpoint", () => {
  test("marks the system prompt, the previous request's end and the newest message", () => {
    const first = [
      { role: "system", content: "Stable instructions" },
      { role: "user", content: "Check the build." },
    ];
    const second = [
      ...first,
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "c1", type: "function", function: { name: "run", arguments: "{}" } }],
      },
      { role: "tool", tool_call_id: "c1", content: "ok" },
    ];
    const third = [
      ...second,
      { role: "assistant", content: "It passed." },
      { role: "user", content: [{ type: "text", text: "Thanks." }] },
    ];
    for (const kind of ["direct-compatible-organization", "direct-compatible-workspace"] as const) {
      const requests = [first, second, third].map(
        (messages) => project({ model: claude, messages }, { ...provider, kind }).messages as any[],
      );
      expect(requests[0]!.map(marked)).toEqual([true, true]);
      expect(requests[1]!.map(marked)).toEqual([true, true, false, true]);
      expect(requests[2]!.map(marked)).toEqual([true, false, false, true, false, true]);
      // Markers aside, each request repeats the previous one and only appends.
      for (let index = 1; index < requests.length; index++) {
        const previous = unmarked(requests[index - 1]!);
        expect(unmarked(requests[index]!).slice(0, previous.length)).toEqual(previous);
      }
      expect(requests.every((messages) => messages.filter(marked).length <= 4)).toBe(true);
    }
  });

  test("leaves other models, other routes and caller-owned markers alone", () => {
    const messages = [{ role: "user", content: "Hello" }];
    for (const model of ["openai-gpt-6-astra", "bedrock-deepseek-v3-2", "vertex-gemini-3.1-pro"])
      expect(project({ model, messages }).messages).toBe(messages);
    expect(project({ model: claude, messages }, { ...provider, kind: "api-key" }).messages).toBe(
      messages,
    );
    expect(project({ model: claude, input: messages }, provider, "/responses")).not.toHaveProperty(
      "messages",
    );
    const owned = [
      {
        role: "user",
        content: [{ type: "text", text: "Hi", cache_control: { type: "ephemeral", ttl: "1h" } }],
      },
    ];
    expect(project({ model: claude, messages: owned }).messages).toBe(owned);
  });
});

function fixtureModel(usage: Record<string, unknown>, stream: boolean) {
  const common = { id: "chatcmpl-cache", model: claude, created: 1 };
  const client = new ReplayableJsonOpenAI(
    {
      apiKey: "fixture",
      baseURL: "https://llm.example.test/v1",
      maxRetries: 0,
      fetch: async (_input, init) => {
        JSON.parse((await requestBodyText(init?.body))!);
        if (!stream)
          return Response.json({
            ...common,
            object: "chat.completion",
            usage,
            choices: [
              { index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" },
            ],
          });
        const chunks = [
          {
            ...common,
            choices: [
              { index: 0, delta: { role: "assistant", content: "OK" }, finish_reason: "stop" },
            ],
          },
          { ...common, choices: [], usage },
        ];
        return new Response(
          chunks
            .map(
              (chunk) =>
                `data: ${JSON.stringify({ ...chunk, object: "chat.completion.chunk" })}\n\n`,
            )
            .join("") + "data: [DONE]\n\n",
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    },
    { modelRequestPolicy: modelRequestPolicyForProvider(provider) },
  );
  return new OpenGeniChatCompletionsModel(client, claude);
}

const request: ModelRequest = {
  input: "Hello",
  tools: [],
  handoffs: [],
  modelSettings: {},
  outputType: "text",
  tracing: false,
};

describe("a compatible server that refuses cache markers", () => {
  function strictServer(rejection: { status: number; message: string }) {
    const bodies: any[] = [];
    const fetch = (async (_input: unknown, init?: RequestInit) => {
      const body = JSON.parse(await requestBodyText(init?.body));
      bodies.push(body);
      if (JSON.stringify(body).includes("cache_control"))
        return Response.json(
          { error: { message: rejection.message } },
          { status: rejection.status },
        );
      return Response.json({
        id: "chatcmpl-strict",
        model: claude,
        created: 1,
        object: "chat.completion",
        usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 },
        choices: [
          { index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" },
        ],
      });
    }) as typeof globalThis.fetch;
    const selected = { ...provider, id: `strict-${rejection.status}` };
    const client = new ReplayableJsonOpenAI(
      {
        apiKey: "fixture",
        baseURL: "https://llm.example.test/v1",
        maxRetries: 0,
        fetch: compatibleCacheControlFallbackFetch(selected.id, fetch),
      },
      { modelRequestPolicy: modelRequestPolicyForProvider(selected) },
    );
    return { bodies, model: new OpenGeniChatCompletionsModel(client, claude) };
  }

  for (const rejection of [
    { status: 400, message: "Unknown parameter: 'messages[0].content[0].cache_control'." },
    {
      status: 422,
      message: "body.messages.0.content.0.cache_control: Extra inputs are not permitted",
    },
  ])
    test(`${rejection.status}: the request is sent again without markers, and later ones skip them`, async () => {
      resetCacheControlRefusingEndpoints();
      const { bodies, model } = strictServer(rejection);
      const first = await getOrCreateTrace(() => model.getResponse(request));
      expect(first.output.length).toBeGreaterThan(0);
      expect(bodies).toHaveLength(2);
      expect(JSON.stringify(bodies[0])).toContain("cache_control");
      expect(JSON.stringify(bodies[1])).not.toContain("cache_control");
      expect(bodies[1].messages.map((m: any) => m.role)).toEqual(
        bodies[0].messages.map((m: any) => m.role),
      );
      // The retry is the request as it was before the markers.
      expect(bodies[1].messages.at(-1).content).toBe("Hello");
      await getOrCreateTrace(() => model.getResponse(request));
      expect(bodies).toHaveLength(3);
      expect(JSON.stringify(bodies[2])).not.toContain("cache_control");
    });

  for (const rejection of [
    { status: 400, message: "Context window exceeded" },
    { status: 400, message: "Invalid temperature: this model only supports temperature=1" },
    { status: 422, message: "Unknown field 'foo': extra inputs are not permitted" },
    { status: 400, message: "Unsupported parameter: 'reasoning_effort'" },
  ])
    test(`an unrelated ${rejection.status} is not retried: ${rejection.message}`, async () => {
      resetCacheControlRefusingEndpoints();
      const { bodies, model } = strictServer(rejection);
      await expect(getOrCreateTrace(() => model.getResponse(request))).rejects.toThrow();
      expect(bodies).toHaveLength(1);
      // The endpoint keeps its markers.
      await expect(getOrCreateTrace(() => model.getResponse(request))).rejects.toThrow();
      expect(JSON.stringify(bodies[1])).toContain("cache_control");
    });
});

describe("cache usage a compatible server reports in its native fields", () => {
  const base = { prompt_tokens: 5200, completion_tokens: 4, total_tokens: 5204 };
  const cases: [string, Record<string, unknown>, number, number | null][] = [
    [
      "Anthropic-style reads and writes",
      { cache_read_input_tokens: 5000, cache_creation_input_tokens: 150 },
      5000,
      150,
    ],
    ["DeepSeek-style hits", { prompt_cache_hit_tokens: 4800 }, 4800, null],
    [
      "a zero-filled OpenAI field next to the native count",
      { prompt_tokens_details: { cached_tokens: 0 }, cache_read_input_tokens: 5000 },
      5000,
      null,
    ],
    ["the OpenAI field alone", { prompt_tokens_details: { cached_tokens: 4096 } }, 4096, null],
  ];
  for (const stream of [false, true])
    for (const [name, fields, cached, written] of cases)
      test(`${stream ? "streamed" : "non-streamed"}: ${name}`, async () => {
        const model = fixtureModel({ ...base, ...fields }, stream);
        let response: any;
        if (stream) {
          for await (const event of model.getStreamedResponse(request))
            if (event.type === "response_done") response = event.response;
        } else response = await getOrCreateTrace(() => model.getResponse(request));
        const telemetry = normalizeModelCallUsage(
          modelResponseUsageFromResponse(response)!.usage,
        ).telemetry;
        expect(telemetry.cachedTokens).toBe(cached);
        expect(telemetry.cacheWriteTokens).toBe(written);
      });
});

describe("output tokens from a server that counts reasoning outside completion_tokens", () => {
  const cases: [string, Record<string, unknown>, number, number][] = [
    [
      "Google's form adds reasoning to the output",
      {
        prompt_tokens: 15,
        completion_tokens: 3,
        total_tokens: 194,
        completion_tokens_details: { reasoning_tokens: 176 },
      },
      179,
      176,
    ],
    [
      "Google's form with the zero completion count left out",
      { prompt_tokens: 3, total_tokens: 64, completion_tokens_details: { reasoning_tokens: 61 } },
      61,
      61,
    ],
    [
      "OpenAI's form, reasoning already inside, is left alone",
      {
        prompt_tokens: 15,
        completion_tokens: 179,
        total_tokens: 194,
        completion_tokens_details: { reasoning_tokens: 176 },
      },
      179,
      176,
    ],
    [
      "a total that settles nothing is left alone",
      {
        prompt_tokens: 15,
        completion_tokens: 3,
        total_tokens: 500,
        completion_tokens_details: { reasoning_tokens: 176 },
      },
      3,
      176,
    ],
    ["no reasoning", { prompt_tokens: 15, completion_tokens: 3, total_tokens: 18 }, 3, 0],
  ];
  for (const stream of [false, true])
    for (const [name, usage, output, reasoning] of cases)
      test(`${stream ? "streamed" : "non-streamed"}: ${name}`, async () => {
        const model = fixtureModel(usage, stream);
        let response: any;
        if (stream) {
          for await (const event of model.getStreamedResponse(request))
            if (event.type === "response_done") response = event.response;
        } else response = await getOrCreateTrace(() => model.getResponse(request));
        const telemetry = normalizeModelCallUsage(
          modelResponseUsageFromResponse(response)!.usage,
        ).telemetry;
        expect(telemetry.outputTokens).toBe(output);
        expect(telemetry.reasoningTokens).toBe(reasoning);
        expect(telemetry.inputTokens).toBe(usage.prompt_tokens as number);
      });
});
