import { describe, expect, test } from "bun:test";
import type { ResponseStreamEvent } from "@openai/agents";
import { getOrCreateTrace } from "@openai/agents-core";
import type { ResolvedModelProvider } from "@opengeni/config";
import OpenAI from "openai";
import { AnthropicMessagesModel } from "../src/anthropic-messages";
import { ModelPreemption } from "../src/model-preemption";
import { OpenGeniChatCompletionsModel } from "../src/model-provider-routing";
import {
  type UnsuccessfulModelResponse,
  withModelCallLifecycle,
} from "../src/model-request-capture";
import { modelResponseUsageFromResponse } from "../src/run-events";

// Claude and Chat Completions bill a response that never reaches the run's
// response_done, like Responses does (see unsuccessful-response-usage.test.ts).

type Fetch = (url: string | URL | Request, init?: RequestInit) => Promise<Response>;

const request = {
  input: "hello",
  modelSettings: {},
  tools: [],
  handoffs: [],
  outputType: "text" as const,
  tracing: false as const,
};

function claude(fetch: Fetch) {
  return new AnthropicMessagesModel(
    {
      id: "anthropic",
      label: "Fixture",
      api: "anthropic-messages",
      kind: "api-key",
      builtin: false,
      apiKey: "fixture",
      baseUrl: "https://claude.invalid",
    } as unknown as ResolvedModelProvider,
    "claude-opus-4-6",
    fetch as typeof globalThis.fetch,
  );
}

function chat(fetch: Fetch) {
  return new OpenGeniChatCompletionsModel(
    new OpenAI({ apiKey: "fixture", fetch: fetch as typeof globalThis.fetch, maxRetries: 0 }),
    "fixture",
  );
}

/** Sends `events`, then ends, breaks, or stays open until the request is aborted. */
function stream(events: unknown[], end: "close" | "fail" | "open" = "close"): Fetch {
  return async (_url, init) => {
    const encoder = new TextEncoder();
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          for (const event of events)
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
          if (end === "close") controller.close();
          else if (end === "fail")
            setTimeout(() => controller.error(new Error("connection reset")), 5);
          else
            init?.signal?.addEventListener("abort", () => controller.error(init.signal!.reason), {
              once: true,
            });
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
  };
}

async function run(
  model: { getStreamedResponse: (request: never) => AsyncIterable<ResponseStreamEvent> },
  options: { abortOnText?: unknown; stopOnText?: boolean } = {},
) {
  const reports: UnsuccessfulModelResponse[] = [];
  const types: string[] = [];
  const controller = new AbortController();
  let error: unknown;
  await withModelCallLifecycle(
    { onUnsuccessfulModelResponse: async (report) => void reports.push(report) },
    async () => {
      try {
        for await (const event of model.getStreamedResponse({
          ...request,
          signal: controller.signal,
        } as never)) {
          types.push(event.type);
          if (event.type !== "output_text_delta") continue;
          if (options.stopOnText) break;
          if (options.abortOnText) controller.abort(options.abortOnText);
        }
      } catch (caught) {
        error = caught;
      }
    },
  );
  return { reports, types, error };
}

function usageOf(report: UnsuccessfulModelResponse | undefined) {
  const usage = modelResponseUsageFromResponse(report?.response);
  return (
    usage && {
      id: usage.responseId,
      input: usage.usage.inputTokens,
      output: usage.usage.outputTokens,
      cached: [usage.usage.inputTokensDetails].flat()[0]?.cached_tokens,
    }
  );
}

const started = (id = "msg_1") => ({
  type: "message_start",
  message: {
    id,
    type: "message",
    role: "assistant",
    content: [],
    usage: { input_tokens: 100, cache_read_input_tokens: 5_000, output_tokens: 1 },
  },
});
const block = (index: number, content_block: object, delta?: object, stop = true) => [
  { type: "content_block_start", index, content_block },
  ...(delta ? [{ type: "content_block_delta", index, delta }] : []),
  ...(stop ? [{ type: "content_block_stop", index }] : []),
];
const text = (value: string, stop = true) =>
  block(0, { type: "text", text: "" }, { type: "text_delta", text: value }, stop);
const ended = (stop_reason: string, output_tokens = 40) => ({
  type: "message_delta",
  delta: { stop_reason },
  usage: { output_tokens },
});
const stop = { type: "message_stop" };

describe("usage of unsuccessful Claude responses", () => {
  test("a refusal reports the final usage", async () => {
    const { reports, error } = await run(claude(stream([started(), ended("refusal"), stop])));
    expect(error).toMatchObject({ code: "content_policy_violation" });
    expect(reports.map((report) => report.status)).toEqual(["failed"]);
    expect(usageOf(reports[0])).toEqual({ id: "msg_1", cached: 5_000, input: 5_100, output: 40 });
  });

  test("tool input cut off by the output limit reports usage and names the cause", async () => {
    const { reports, error } = await run(
      claude(
        stream([
          started(),
          ...block(
            0,
            { type: "tool_use", id: "tool_1", name: "write", input: {} },
            { type: "input_json_delta", partial_json: '{"path":"a' },
          ),
          ended("max_tokens", 900),
          stop,
        ]),
      ),
    );
    expect(error).toMatchObject({
      code: "anthropic_protocol_error",
      message: "Claude tool call did not finish with tool_use",
      detail: "stop_reason max_tokens; blocks tool_use",
    });
    expect(reports.map((report) => report.status)).toEqual(["incomplete"]);
    expect(usageOf(reports[0])).toEqual({ id: "msg_1", cached: 5_000, input: 5_100, output: 900 });
  });

  test.each([
    ["a lost connection", stream([started(), ...text("Hello", false)], "fail"), {}],
    ["a stream without message_stop", stream([started(), ...text("Hello", false)]), {}],
    [
      "an error event",
      stream([
        started(),
        ...text("Hello", false),
        { type: "error", error: { type: "overloaded_error", message: "busy" } },
      ]),
      {},
    ],
    [
      "a cancellation",
      stream([started(), ...text("Hello", false)], "open"),
      { abortOnText: new Error("turn cancelled") },
    ],
    [
      "a consumer that stops reading",
      stream([started(), ...text("Hello", false)], "open"),
      { stopOnText: true },
    ],
  ])(
    "%s reports the input Claude counted and the streamed output",
    async (_name, fetch, options) => {
      const { reports } = await run(claude(fetch), options);
      expect(reports).toHaveLength(1);
      expect(reports[0]).toMatchObject({
        status: "interrupted",
        responseId: "msg_1",
        streamedText: "Hello",
      });
      expect(usageOf(reports[0])).toEqual({ id: "msg_1", cached: 5_000, input: 5_100, output: 1 });
    },
  );

  test("a failed continuation of a paused turn counts every request once", async () => {
    const responses = [
      stream([started(), ...text("Looking"), ended("pause_turn"), stop]),
      stream([started("msg_2"), ...text("More", false)], "fail"),
    ];
    const { reports } = await run(claude((url, init) => responses.shift()!(url, init)));
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({
      status: "interrupted",
      responseId: "msg_1",
      streamedText: "More",
    });
    expect(usageOf(reports[0])).toEqual({ id: "msg_1", cached: 10_000, input: 10_200, output: 41 });
  });

  test("a continuation refused before it starts reports the finished request alone", async () => {
    const responses = [
      stream([started(), ...text("Looking"), ended("pause_turn"), stop]),
      async () => new Response("{}", { status: 529 }),
    ];
    const { reports } = await run(claude((url, init) => responses.shift()!(url, init)));
    expect(reports.map((report) => report.status)).toEqual(["failed"]);
    expect(usageOf(reports[0])).toEqual({ id: "msg_1", cached: 5_000, input: 5_100, output: 40 });
  });

  test("a non-streamed refusal reports its usage", async () => {
    const reports: UnsuccessfulModelResponse[] = [];
    await withModelCallLifecycle(
      { onUnsuccessfulModelResponse: async (report) => void reports.push(report) },
      async () => {
        await expect(
          claude(async () =>
            Response.json({
              ...started().message,
              stop_reason: "refusal",
              usage: { input_tokens: 10, output_tokens: 2 },
            }),
          ).getResponse(request as never),
        ).rejects.toMatchObject({ code: "content_policy_violation" });
      },
    );
    expect(reports.map((report) => report.status)).toEqual(["failed"]);
    expect(usageOf(reports[0])).toEqual({ id: "msg_1", cached: 0, input: 10, output: 2 });
  });

  test("a finished, a preempted and a never started response report nothing", async () => {
    const finished = await run(
      claude(stream([started(), ...text("Hello"), ended("end_turn"), stop])),
    );
    expect(finished.error).toBeUndefined();
    expect(finished.reports).toEqual([]);
    const preempted = await run(claude(stream([started(), ...text("Hello")], "open")), {
      abortOnText: new ModelPreemption(),
    });
    expect(preempted.types.at(-1)).toBe("response_done");
    expect(preempted.reports).toEqual([]);
    const refused = await run(claude(async () => new Response("{}", { status: 529 })));
    expect(refused.error).toBeDefined();
    expect(refused.reports).toEqual([]);
  });
});

const chunk = (delta: object, finish_reason: string | null = null, extra: object = {}) => ({
  id: "chat_1",
  object: "chat.completion.chunk",
  created: 1,
  model: "fixture",
  choices: [{ index: 0, delta, finish_reason }],
  ...extra,
});
const chatUsage = {
  prompt_tokens: 1_200,
  completion_tokens: 40,
  total_tokens: 1_240,
  prompt_tokens_details: { cached_tokens: 1_000 },
};

describe("usage of unsuccessful Chat responses", () => {
  test("an ambiguous finish reports the usage the provider sent", async () => {
    const { reports, error } = await run(
      chat(stream([chunk({ content: "Hello" }), chunk({}, "unknown", { usage: chatUsage })])),
    );
    expect(error).toMatchObject({ code: "provider_unknown_finish_reason" });
    expect(reports.map((report) => report.status)).toEqual(["failed"]);
    expect(usageOf(reports[0])).toEqual({ id: "chat_1", cached: 1_000, input: 1_200, output: 40 });
  });

  test("an ambiguous non-streamed finish reports its usage", async () => {
    const reports: UnsuccessfulModelResponse[] = [];
    await withModelCallLifecycle(
      { onUnsuccessfulModelResponse: async (report) => void reports.push(report) },
      async () => {
        await expect(
          getOrCreateTrace(() =>
            chat(async () =>
              Response.json({
                id: "chat_1",
                object: "chat.completion",
                created: 1,
                model: "fixture",
                choices: [
                  {
                    index: 0,
                    finish_reason: "unknown",
                    message: { role: "assistant", content: "Hello" },
                  },
                ],
                usage: chatUsage,
              }),
            ).getResponse(request as never),
          ),
        ).rejects.toMatchObject({ code: "provider_unknown_finish_reason" });
      },
    );
    expect(reports.map((report) => report.status)).toEqual(["failed"]);
    expect(usageOf(reports[0])).toEqual({ id: "chat_1", cached: 1_000, input: 1_200, output: 40 });
  });

  test.each([
    ["cancelled", "open", { abortOnText: new Error("turn cancelled") }],
    ["unfinished", "close", {}],
    ["broken", "fail", {}],
  ] as const)("a stream that is %s reports its streamed output", async (_name, end, options) => {
    const { reports, error } = await run(
      chat(stream([chunk({ reasoning_content: "Hm. " }), chunk({ content: "Hello" })], end)),
      options,
    );
    expect(error).toBeDefined();
    expect(reports).toEqual([
      { status: "interrupted", responseId: "chat_1", streamedText: "Hm. Hello" },
    ]);
  });

  test("only output after the last reported usage is left to estimate", async () => {
    const { reports } = await run(
      chat(
        stream(
          [chunk({ content: "Hello" }, null, { usage: chatUsage }), chunk({ content: " again" })],
          "fail",
        ),
      ),
    );
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({ status: "interrupted", streamedText: " again" });
    expect(usageOf(reports[0])).toEqual({ id: "chat_1", cached: 1_000, input: 1_200, output: 40 });
  });

  test("a finished response and one without an id report nothing", async () => {
    const finished = await run(
      chat(stream([chunk({ content: "Hello" }), chunk({}, "stop", { usage: chatUsage })])),
    );
    expect(finished.error).toBeUndefined();
    expect(finished.reports).toEqual([]);
    const anonymous = await run(chat(stream([{ ...chunk({ content: "Hello" }), id: "" }], "fail")));
    expect(anonymous.reports).toEqual([]);
  });
});
