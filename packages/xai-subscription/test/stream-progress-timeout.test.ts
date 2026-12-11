import { describe, expect, test } from "bun:test";

import {
  XAI_RESPONSE_SDK_OUTER_TIMEOUT_MS,
  XAI_RESPONSE_STREAM_IDLE_TIMEOUT_MS,
  XAI_RESPONSE_STREAM_PROGRESS_TIMEOUT_MS,
  type XaiModelRequestEvent,
  type XaiSubscriptionRequestContext,
  xaiSubscriptionFetch,
  xaiSubscriptionRequestStorage,
} from "../src";

const encoder = new TextEncoder();
const sse = (value: unknown) => encoder.encode(`data: ${JSON.stringify(value)}\n\n`);
const delta = (text: string) => sse({ type: "response.output_text.delta", delta: text });
const completed = () => sse({ type: "response.completed", response: { output: [], usage: {} } });

/**
 * A scripted SSE body: `schedule` enqueues frames, and every timer it starts
 * is cleared when the transport cancels the stream.
 */
function scriptedStream(
  schedule: (send: (bytes: Uint8Array) => void, every: typeof setInterval) => void,
): { stream: ReadableStream<Uint8Array>; cancelled: () => boolean } {
  const timers: ReturnType<typeof setInterval>[] = [];
  let wasCancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (bytes: Uint8Array) => {
        if (!wasCancelled) controller.enqueue(bytes);
      };
      const every = ((handler: () => void, ms: number) => {
        const timer = setInterval(handler, ms);
        timers.push(timer);
        return timer;
      }) as typeof setInterval;
      schedule(send, every);
    },
    cancel() {
      wasCancelled = true;
      for (const timer of timers) clearInterval(timer);
    },
  });
  return { stream, cancelled: () => wasCancelled };
}

async function run(
  body: ReadableStream<Uint8Array>,
  options: Partial<XaiSubscriptionRequestContext>,
): Promise<{ response: Response; durable: XaiModelRequestEvent[]; calls: () => number }> {
  const durable: XaiModelRequestEvent[] = [];
  let calls = 0;
  const wrapped = xaiSubscriptionFetch(async () => {
    calls += 1;
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
  });
  const response = await xaiSubscriptionRequestStorage.run(
    {
      clientVersion: "1.0.1",
      sessionId: "session-1",
      turnId: "turn-1",
      getToken: async () => ({ accessToken: "access", userId: "user-1" }),
      refresh: async () => ({ accessToken: "fresh", userId: "user-1" }),
      resolveModel: (slug) => slug,
      nextRequestId: () => "request-progress",
      onModelRequestEvent: (event) => {
        durable.push(event);
      },
      ...options,
    },
    async () =>
      await wrapped("https://cli-chat-proxy.grok.com/v1/responses", {
        method: "POST",
        body: JSON.stringify({ model: "supergrok/grok-4.7", input: "hello" }),
      }),
  );
  return { response, durable, calls: () => calls };
}

/** Read the body to its end, or fail the test if it outlives `withinMs`. */
async function settle(response: Response, withinMs: number): Promise<string | unknown> {
  let guard: ReturnType<typeof setTimeout> | undefined;
  const hung = new Promise<never>((_, reject) => {
    guard = setTimeout(() => reject(new Error(`stream still open after ${withinMs} ms`)), withinMs);
  });
  try {
    return await Promise.race([response.text(), hung]);
  } finally {
    clearTimeout(guard);
  }
}

describe("SuperGrok response progress deadline", () => {
  test("fails a response that keeps sending only status events after real deltas", async () => {
    // Real deltas, then the generation wedges while the stream keeps sending
    // status frames well inside the silence bound. Before the progress bound,
    // every frame re-armed the silence timer and this stream never ended.
    const { stream, cancelled } = scriptedStream((send, every) => {
      send(sse({ type: "response.created", response: { status: "in_progress" } }));
      send(delta("Hel"));
      send(delta("lo"));
      every(() => send(sse({ type: "response.in_progress" })), 5);
      every(() => send(sse({ type: "ping" })), 7);
    });
    const { response, durable, calls } = await run(stream, {
      streamIdleTimeoutMs: 40,
      streamProgressTimeoutMs: 150,
    });
    const startedAt = performance.now();
    const outcome = await settle(response, 2_000).catch((error: unknown) => error);
    const elapsed = performance.now() - startedAt;

    expect(outcome).toMatchObject({
      code: "xai_response_stream_idle_timeout",
      timeoutClass: "progress_stream",
      requestId: "request-progress",
      responseObserved: true,
    });
    expect((outcome as { lastEventType: string }).lastEventType).toMatch(
      /^(?:response\.in_progress|ping)$/,
    );
    expect((outcome as { silenceDurationMs: number }).silenceDurationMs).toBeGreaterThanOrEqual(
      140,
    );
    expect(elapsed).toBeLessThan(1_000);
    expect(durable.map((event) => event.phase)).toEqual([
      "started",
      "headers",
      "first_event",
      "timed_out",
    ]);
    expect(durable.at(-1)).toMatchObject({
      timeoutClass: "progress_stream",
      streamProgressTimeoutMs: 150,
      streamIdleTimeoutMs: 40,
    });
    expect(cancelled()).toBe(true);
    // The partial response is never replayed.
    expect(calls()).toBe(1);
  });

  test("true silence still fails as idle_stream", async () => {
    const { stream } = scriptedStream((send) => {
      send(delta("a"));
    });
    const { response, durable } = await run(stream, {
      streamIdleTimeoutMs: 30,
      streamProgressTimeoutMs: 500,
    });
    const outcome = await settle(response, 2_000).catch((error: unknown) => error);
    expect(outcome).toMatchObject({
      code: "xai_response_stream_idle_timeout",
      timeoutClass: "idle_stream",
    });
    expect(durable.at(-1)).toMatchObject({ phase: "timed_out", timeoutClass: "idle_stream" });
  });

  test("status-only stretches shorter than the progress window survive", async () => {
    // Each gap between deltas (about 100 ms of status frames only) is longer
    // than the silence bound but inside the progress window.
    const { stream } = scriptedStream((send, every) => {
      every(() => send(sse({ type: "response.in_progress" })), 5);
      send(delta("0"));
      setTimeout(() => send(delta("1")), 100);
      setTimeout(() => send(delta("2")), 200);
      setTimeout(() => send(delta("3")), 300);
      setTimeout(() => send(completed()), 320);
    });
    const { response, durable } = await run(stream, {
      streamIdleTimeoutMs: 30,
      streamProgressTimeoutMs: 180,
    });
    const text = await settle(response, 2_000);
    expect(text).toContain("response.completed");
    expect(durable.at(-1)).toMatchObject({ phase: "completed" });
  });

  test("steady model progress never times out", async () => {
    const { stream } = scriptedStream((send, every) => {
      let index = 0;
      const timer = every(() => {
        index += 1;
        if (index > 30) {
          clearInterval(timer);
          send(completed());
          return;
        }
        send(sse({ type: "response.reasoning_summary_text.delta", delta: String(index) }));
      }, 5);
    });
    const { response } = await run(stream, {
      streamIdleTimeoutMs: 30,
      streamProgressTimeoutMs: 60,
    });
    expect(await settle(response, 2_000)).toContain("response.completed");
  });

  test("the progress bound is never shorter than the silence bound", async () => {
    const { stream } = scriptedStream((send, every) => {
      send(delta("a"));
      every(() => send(sse({ type: "response.in_progress" })), 5);
    });
    const { response, durable } = await run(stream, {
      streamIdleTimeoutMs: 80,
      streamProgressTimeoutMs: 1,
    });
    const outcome = await settle(response, 2_000).catch((error: unknown) => error);
    expect(outcome).toMatchObject({ timeoutClass: "progress_stream" });
    expect((outcome as { silenceDurationMs: number }).silenceDurationMs).toBeGreaterThanOrEqual(70);
    expect(durable.at(-1)).toMatchObject({ streamProgressTimeoutMs: 80 });
  });

  test("the default window sits above measured progress gaps and below the outer deadline", async () => {
    // Longest measured gap between model-progress events in completed
    // SuperGrok requests: 97 s; longest whole response: 134 s.
    expect(XAI_RESPONSE_STREAM_PROGRESS_TIMEOUT_MS).toBeGreaterThan(134_000 * 2);
    expect(XAI_RESPONSE_STREAM_PROGRESS_TIMEOUT_MS).toBeGreaterThanOrEqual(
      XAI_RESPONSE_STREAM_IDLE_TIMEOUT_MS,
    );
    expect(XAI_RESPONSE_STREAM_PROGRESS_TIMEOUT_MS).toBeLessThan(XAI_RESPONSE_SDK_OUTER_TIMEOUT_MS);

    const { stream } = scriptedStream((send) => {
      send(delta("a"));
      send(completed());
    });
    const { response, durable } = await run(stream, {});
    await settle(response, 2_000);
    expect(durable.at(-1)).toMatchObject({
      phase: "completed",
      streamIdleTimeoutMs: XAI_RESPONSE_STREAM_IDLE_TIMEOUT_MS,
      streamProgressTimeoutMs: XAI_RESPONSE_STREAM_PROGRESS_TIMEOUT_MS,
    });
  });
});
