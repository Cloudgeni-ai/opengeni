import { afterEach, expect, spyOn, test } from "bun:test";
import type { ResolvedModelProvider } from "@opengeni/config";
import { testSettings } from "@opengeni/testing/settings";
import { summarizeForCompaction } from "../src/index";
import { buildModelInstance } from "../src/model-provider-routing";
import { runSingleModelCall } from "../src/single-model-call";

const claude = (auth: "oauth" | "api-key"): ResolvedModelProvider => ({
  id: "claude",
  label: "Claude",
  kind: "api-key",
  api: "anthropic-messages",
  wireProfile: "openai",
  builtin: false,
  baseUrl: "https://claude.example.test/v1",
  apiKey: "test-token",
  credentialSource: { kind: "deployment", mechanism: "api_key" },
  billing: { upstreamPayer: "deployment", metering: "external" },
  anthropic: {
    auth,
    cacheTtl: "1h",
    maxOutputTokens: 32000,
    streamIdleTimeoutMs: 600000,
    identity: { accountUuid: "", deviceId: "a".repeat(64) },
  },
});

const client = {} as never;
const calls = {
  "an agent turn": async (provider: ResolvedModelProvider) => {
    await buildModelInstance(provider, client, "claude-opus-5-6").getResponse({
      input: "Say OK.",
      modelSettings: {},
      tools: [],
      handoffs: [],
      outputType: "text",
      tracing: false,
    });
  },
  "a single call": async (provider: ResolvedModelProvider) => {
    await runSingleModelCall(
      { client, provider, modelId: "claude-opus-5-6" },
      { messages: [{ role: "user", content: "Say OK." }] },
    );
  },
  "a context compaction": async (provider: ResolvedModelProvider) => {
    await summarizeForCompaction(
      testSettings(),
      [{ type: "message", role: "user", content: "Say OK." }],
      { provider, client, model: "claude-opus-5-6" },
    );
  },
};

const message = {
  id: "msg_test",
  type: "message",
  role: "assistant",
  model: "claude-opus-5-6",
  content: [{ type: "text", text: "OK" }],
  stop_reason: "end_turn",
  stop_sequence: null,
  usage: { input_tokens: 1, output_tokens: 1 },
};
const sse = [
  { type: "message_start", message: { ...message, content: [], stop_reason: null } },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "OK" } },
  { type: "content_block_stop", index: 0 },
  {
    type: "message_delta",
    delta: { stop_reason: "end_turn", stop_sequence: null },
    usage: { output_tokens: 1 },
  },
  { type: "message_stop" },
]
  .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
  .join("");

let restore: (() => void) | undefined;
afterEach(() => restore?.());

/** The connection options of every request that reaches the runtime's fetch. */
function recordConnections() {
  const sent: Array<{ method: string; session: boolean; protocol: unknown }> = [];
  const spy = spyOn(globalThis, "fetch").mockImplementation((async (_url, init) => {
    const options = init as RequestInit & { session?: unknown; protocol?: unknown };
    sent.push({
      method: options.method ?? "GET",
      session: options.session !== undefined,
      protocol: options.protocol,
    });
    return JSON.parse(String(options.body)).stream
      ? new Response(sse, { headers: { "content-type": "text/event-stream" } })
      : Response.json(message);
  }) as typeof fetch);
  restore = () => spy.mockRestore();
  return sent;
}

for (const [name, call] of Object.entries(calls)) {
  test(`${name} on a Claude subscription uses an ordinary connection`, async () => {
    const sent = recordConnections();
    await call(claude("oauth"));
    expect(sent).toEqual([{ method: "POST", session: false, protocol: undefined }]);
  });

  test(`${name} with an Anthropic API key uses the shared HTTP/2 connection`, async () => {
    const sent = recordConnections();
    await call(claude("api-key"));
    expect(sent).toEqual([{ method: "POST", session: true, protocol: "h2" }]);
  });
}
