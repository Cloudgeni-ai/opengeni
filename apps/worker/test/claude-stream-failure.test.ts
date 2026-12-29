import { describe, expect, test } from "bun:test";
import type { ResolvedModelProvider } from "@opengeni/config";
import {
  AnthropicStreamInterruptedError,
  CompactionProviderResponseError,
  IncompleteModelResponseError,
} from "@opengeni/runtime";
import { AnthropicMessagesModel } from "../../../packages/runtime/src/anthropic-messages";
import { agentRunFailurePayload } from "../src/activities/agent-turn/errors/failure-payload";

const started = {
  type: "message_start",
  message: { id: "msg_1", content: [], usage: { input_tokens: 10, output_tokens: 1 } },
};
const finished = [
  started,
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello" } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } },
]
  .map((event) => `data: ${JSON.stringify(event)}\n\n`)
  .join("");

/** Stream `body` to an API-key Claude model and return its events and failure. */
async function stream(body: string, open = false) {
  const model = new AnthropicMessagesModel(
    {
      id: "anthropic",
      label: "Fixture",
      api: "anthropic-messages",
      kind: "api-key",
      builtin: false,
      apiKey: "fixture",
      baseUrl: "https://claude.invalid",
      anthropic: { auth: "api-key", streamIdleTimeoutMs: 50 },
    } as unknown as ResolvedModelProvider,
    "claude-opus-4-6",
    (async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(body));
            if (!open) controller.close();
          },
        }),
        { headers: { "request-id": "req_fixture" } },
      )) as unknown as typeof fetch,
  );
  const types: string[] = [];
  try {
    for await (const event of model.getStreamedResponse({
      input: "hello",
      modelSettings: {},
      tools: [],
      handoffs: [],
      outputType: "text",
      tracing: false,
    } as never))
      types.push(event.type);
  } catch (error) {
    return { types, error, payload: agentRunFailurePayload(error) };
  }
  return { types, error: undefined, payload: undefined };
}

describe("Claude stream failures", () => {
  test("a stream that goes silent recovers the same turn", async () => {
    const { payload } = await stream(`data: ${JSON.stringify(started)}\n\n`, true);
    expect(payload).toMatchObject({
      code: "provider_unavailable",
      retryable: true,
      timeoutClass: "idle_stream",
      responseObserved: true,
    });
  });

  test("a stream without message_stop recovers the same turn", async () => {
    const { error, payload } = await stream(finished);
    expect(error).toBeInstanceOf(AnthropicStreamInterruptedError);
    expect(payload).toMatchObject({
      error: "Claude stream ended without message_stop",
      code: "provider_unavailable",
      retryable: true,
      detail: "stop_reason end_turn; final message_delta yes; blocks text closed",
      requestId: "req_fixture",
    });
  });

  const frames = (...events: unknown[]) =>
    events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
  const block = (index: number, content: unknown, delta: unknown) => [
    { type: "content_block_start", index, content_block: content },
    { type: "content_block_delta", index, delta },
  ];
  const words = block(0, { type: "text", text: "" }, { type: "text_delta", text: "private words" });
  const call = block(
    1,
    { type: "tool_use", id: "toolu_1", name: "private_tool", input: {} },
    { type: "input_json_delta", partial_json: '{"patch":"private patch' },
  );
  const stop = { type: "message_stop" };

  test("a finished stream with an unfinished answer recovers the same turn and says what it held", async () => {
    const { error, payload } = await stream(frames(started, ...words, stop));
    expect(error).toBeInstanceOf(AnthropicStreamInterruptedError);
    expect(payload).toEqual({
      ...payload!,
      error: "Claude response ended before it was complete",
      code: "provider_unavailable",
      retryable: true,
      detail: "stop_reason none; final message_delta no; blocks text open",
      requestId: "req_fixture",
    });
    expect(JSON.stringify(payload)).not.toContain("private");
  });

  test("an unfinished tool call that nothing can answer fails with what the answer held", async () => {
    const { types, payload } = await stream(
      frames(started, ...words, { type: "content_block_stop", index: 0 }, ...call, stop),
    );
    expect(types).not.toContain("response_done");
    expect(payload).toMatchObject({
      error: "Claude response ended before its blocks completed",
      detail: "stop_reason none; final message_delta no; blocks text closed, tool_use open",
      requestId: "req_fixture",
    });
    expect(payload?.retryable).not.toBe(true);
    expect(JSON.stringify(payload)).not.toContain("private");
  });

  test("the last event counts without the blank line that should end it", async () => {
    for (const ending of ['data: {"type":"message_stop"}', 'data: {"type":"message_stop"}\n']) {
      const { types, error } = await stream(finished + ending);
      expect(error).toBeUndefined();
      expect(types.at(-1)).toBe("response_done");
    }
    const cut = await stream(`${finished}data: {"type":"message_st`);
    expect(cut.error).toBeInstanceOf(AnthropicStreamInterruptedError);
  });

  test("an event that is not JSON is a protocol error without provider text", async () => {
    const { error } = await stream(`${finished}data: private words\n\n`);
    expect(error).toMatchObject({
      code: "anthropic_protocol_error",
      message: "Claude sent a stream event that was not valid JSON",
    });
  });

  test("a context overflow reported in the stream is recognized", async () => {
    const event = {
      type: "error",
      error: { type: "invalid_request_error", message: "prompt is too long: 9 tokens > 8 maximum" },
    };
    const { error, payload } = await stream(`data: ${JSON.stringify(event)}\n\n`);
    expect(error).toMatchObject({ code: "context_length_exceeded", status: 400 });
    expect(payload?.code).toBe("context_length_exceeded");
  });

  test("a checkpoint whose stream broke is sent again", () => {
    for (const cause of [
      new AnthropicStreamInterruptedError("Claude stream ended without message_stop"),
      new IncompleteModelResponseError(),
    ])
      expect(
        agentRunFailurePayload(new CompactionProviderResponseError({ code: cause.code }, cause)),
      ).toMatchObject({ code: "provider_unavailable", retryable: true });
  });
});
