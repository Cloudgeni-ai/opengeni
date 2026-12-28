import { afterEach, expect, test } from "bun:test";
import type { ModelRequest } from "@openai/agents";
import type { ResolvedModelProvider } from "@opengeni/config";
import { testSettings } from "@opengeni/testing/settings";
import { AnthropicMessagesModel } from "../src/anthropic-messages";
import { anthropicCompactionRequest } from "../src/anthropic-compaction";
import { CompactionProviderResponseError } from "../src/compaction/errors";
import { buildCompactionPromptInput } from "../src/compaction/prompt-input";
import { summarizeForCompaction } from "../src/index";
import { claudeMessageEvents, claudeSseFrame } from "./support/claude-message-stream";

// A Claude checkpoint is streamed, so only silence ends it, never its length.

const MODEL = "claude-opus-5-5";
const SESSION = "11111111-2222-4333-8444-555555555555";
/** Stands in for the five minutes the runtime's fetch waits for a first byte. */
const FETCH_LIMIT_MS = 400;

const provider = (
  auth: "api-key" | "oauth",
  baseUrl = "https://claude.example.test/v1",
  streamIdleTimeoutMs = 600_000,
): ResolvedModelProvider => ({
  id: "claude",
  label: "Claude",
  kind: "api-key",
  api: "anthropic-messages",
  wireProfile: "openai",
  builtin: false,
  baseUrl,
  apiKey: "test-key",
  credentialSource: { kind: "deployment", mechanism: "api_key" },
  billing: { upstreamPayer: "deployment", metering: "external" },
  anthropic: {
    auth,
    cacheTtl: "1h",
    maxOutputTokens: 32_000,
    streamIdleTimeoutMs,
    identity: { accountUuid: "", deviceId: "a".repeat(64) },
  },
});

const prepared: Omit<ModelRequest, "input"> = {
  systemInstructions: "Agent instructions",
  modelSettings: {
    reasoning: { effort: "high" },
    providerData: { prompt_cache_key: SESSION },
  },
  tools: [
    {
      type: "function",
      name: "read_file",
      description: "Read a workspace file",
      parameters: { type: "object", properties: {}, required: [], additionalProperties: false },
      strict: true,
    },
  ],
  handoffs: [],
  outputType: "text",
  tracing: false,
};
const input = buildCompactionPromptInput([
  { type: "message", role: "user", content: [{ type: "input_text", text: "Fix the build" }] },
  {
    type: "message",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text: "Reading the config." }],
  },
  { type: "message", role: "user", content: [{ type: "input_text", text: "Keep going" }] },
]);

const message = {
  id: "msg_checkpoint",
  type: "message",
  role: "assistant",
  content: [{ type: "text", text: "" }],
  stop_reason: "end_turn",
  usage: { input_tokens: 10, cache_read_input_tokens: 900, output_tokens: 6 },
};
const [start, open, close, ...end] = claudeMessageEvents(message).map(claudeSseFrame) as [
  string,
  string,
  string,
  ...string[],
];
const piece = (text: string) =>
  claudeSseFrame({
    type: "content_block_delta",
    index: 0,
    delta: { type: "text_delta", text },
  });

const originalFetch = globalThis.fetch;
let server: ReturnType<typeof Bun.serve> | undefined;
afterEach(() => {
  globalThis.fetch = originalFetch;
  void server?.stop(true);
  server = undefined;
});

/**
 * A Claude server that streams what `write` sends when asked for a stream, and
 * otherwise answers in one piece only when all of it is written.
 */
function claudeServer(
  write: (send: (frame: string) => void, closed: AbortSignal) => Promise<void>,
): { baseUrl: string; closed: Promise<void> } {
  const closed = Promise.withResolvers<void>();
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      request.signal.addEventListener("abort", () => closed.resolve());
      if (!((await request.json()) as { stream: boolean }).stream) {
        await write(() => undefined, request.signal);
        return Response.json({ ...message, content: [{ type: "text", text: "whole" }] });
      }
      const encoder = new TextEncoder();
      return new Response(
        new ReadableStream({
          async start(controller) {
            await write((frame) => controller.enqueue(encoder.encode(frame)), request.signal);
            if (!request.signal.aborted) controller.close();
          },
        }),
        { headers: { "content-type": "text/event-stream", "request-id": "req_stream" } },
      );
    },
  });
  return { baseUrl: `http://127.0.0.1:${server.port}/v1`, closed: closed.promise };
}

/** A fetch that gives up when no response has begun within its limit. */
function limitFetch() {
  globalThis.fetch = (async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const limit = new AbortController();
    const timer = setTimeout(
      () => limit.abort(new DOMException("The operation timed out.", "TimeoutError")),
      FETCH_LIMIT_MS,
    );
    try {
      return await originalFetch(url, {
        ...init,
        signal: AbortSignal.any([limit.signal, ...(init?.signal ? [init.signal] : [])]),
      });
    } finally {
      clearTimeout(timer);
    }
  }) as typeof fetch;
}

const summarize = (
  target: ResolvedModelProvider,
  options: { signal?: AbortSignal; onUsage?: (usage: any) => void } = {},
) =>
  summarizeForCompaction(testSettings(), input, {
    provider: target,
    api: "anthropic-messages",
    model: MODEL,
    maxOutputTokens: 4_000,
    preparedRequest: prepared,
    ...options,
  });

const failureOf = (checkpoint: Promise<string>) =>
  checkpoint.then(
    () => undefined,
    (error: unknown) => error,
  );

for (const auth of ["api-key", "oauth"] as const) {
  test(`streaming changes only the stream flag of a checkpoint request (${auth})`, async () => {
    const sent: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
    const capture = (async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
      sent.push({
        url: String(url),
        headers: Object.fromEntries(new Headers(init?.headers)),
        body: String(init?.body),
      });
      return JSON.parse(String(init?.body)).stream
        ? new Response([start, open, piece("Summary"), close, ...end].join(""))
        : Response.json({ ...message, content: [{ type: "text", text: "Summary" }] });
    }) as typeof fetch;

    // The checkpoint as it was sent before: the same request in one piece.
    await new AnthropicMessagesModel(provider(auth), MODEL, capture).getResponse(
      anthropicCompactionRequest(input, { maxOutputTokens: 4_000, preparedRequest: prepared }),
    );
    globalThis.fetch = capture;
    expect(await summarize(provider(auth))).toBe("Summary");

    expect(sent).toHaveLength(2);
    const [whole, streamed] = sent.map(({ url, headers, body }) => {
      // Random per model instance or request, with or without a stream.
      const promptId = headers["x-claude-code-prompt-id"];
      const { accept: _accept, "x-client-request-id": _requestId, ...rest } = headers;
      const text = JSON.stringify({ url, headers: rest, body });
      return JSON.parse(promptId ? text.replaceAll(promptId, "prompt") : text);
    });
    expect(whole.body.match(/"stream":false/g)).toHaveLength(1);
    expect(streamed).toEqual({
      ...whole,
      body: whole.body.replace('"stream":false', '"stream":true'),
    });
  });
}

test("a checkpoint that takes longer than the fetch limit in total is finished", async () => {
  limitFetch();
  const pieces = ["one ", "two ", "three ", "four ", "five ", "six"];
  const { baseUrl } = claudeServer(async (send) => {
    send(start + open);
    for (const text of pieces) {
      await Bun.sleep(FETCH_LIMIT_MS / 3);
      send(piece(text));
    }
    send([close, ...end].join(""));
  });
  const usages: any[] = [];
  const started = performance.now();

  expect(
    await summarize(provider("api-key", baseUrl), { onUsage: (usage) => void usages.push(usage) }),
  ).toBe(pieces.join(""));
  expect(performance.now() - started).toBeGreaterThan(FETCH_LIMIT_MS);
  expect(usages).toHaveLength(1);
  expect(usages[0]).toMatchObject({
    responseId: "msg_checkpoint",
    usage: { inputTokens: 910, outputTokens: 6 },
  });
});

test("a checkpoint whose server goes silent fails after the ordinary silence limit", async () => {
  const { baseUrl, closed } = claudeServer(async (send, signal) => {
    send(start + open + piece("Half a summary"));
    await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()));
  });

  const failure = await failureOf(summarize(provider("api-key", baseUrl, 200)));
  expect(failure).toBeInstanceOf(CompactionProviderResponseError);
  expect((failure as CompactionProviderResponseError).code).toBe("anthropic_stream_interrupted");
  expect((failure as { cause?: { idleTimeoutMs?: number } }).cause?.idleTimeoutMs).toBe(200);
  // The dead request is closed too, not left open beside its retry.
  await closed;
});

test("a checkpoint that breaks off halfway is a failure, never a summary", async () => {
  const { baseUrl } = claudeServer(async (send) => send(start + open + piece("Half a summary")));

  const failure = await failureOf(summarize(provider("api-key", baseUrl)));
  expect(failure).toBeInstanceOf(CompactionProviderResponseError);
  expect((failure as CompactionProviderResponseError).code).toBe("anthropic_stream_interrupted");
});

test("stopping the chat ends a checkpoint that is being written at once", async () => {
  const stop = new AbortController();
  const { baseUrl, closed } = claudeServer(async (send, signal) => {
    send(start + open + piece("Half a summary"));
    setTimeout(() => stop.abort(new Error("stopped")), 50);
    await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()));
  });

  const failure = await failureOf(summarize(provider("api-key", baseUrl), { signal: stop.signal }));
  expect(stop.signal.aborted).toBe(true);
  expect((failure as { cause?: unknown }).cause).toBe(stop.signal.reason);
  await closed;
}, 5_000);
