import { expect, test } from "bun:test";
import type { ModelRequest } from "@openai/agents";
import OpenAI from "openai";
import type { ResolvedModelProvider } from "@opengeni/config";
import { testSettings } from "@opengeni/testing/settings";
import { antigravityModelFamilies } from "@opengeni/antigravity-subscription";
import { antigravityRequest } from "../../antigravity-subscription/src/request";
import { chatCompactionRequest } from "../src/chat-compaction";
import {
  COMPACTION_PROMPT,
  EmptyCompactionSummaryError,
  buildCompactionPromptInput,
} from "../src/context-compaction";
import { summarizeForCompaction } from "../src/index";
import { OpenGeniChatCompletionsModel } from "../src/model-provider-routing";
import { PREPARED_COMPACTION_TEXT_ONLY_INSTRUCTION } from "../src/prepared-compaction-request";
import { ARTIFACT_ORIGIN_KEY } from "../src/provider-history-adapter";

// Gemini (through Antigravity) and the other Chat Completions providers cache a
// request by its prefix: system instruction, tool declarations, then the
// conversation. A portable checkpoint must repeat the chat's last ordinary
// request and only append to it.

const PROVIDER_ID = "antigravity-subscription";
const FAMILY = "gemini-3-flash";
const families = new Map(
  antigravityModelFamilies([FAMILY]).map((family) => [family.family, family]),
);
const provider = {
  id: PROVIDER_ID,
  label: "Google Antigravity",
  kind: "antigravity-subscription",
  api: "chat",
  wireProfile: "openai",
  builtin: false,
  baseUrl: "https://chat-prefix.example.test/v1",
} as unknown as ResolvedModelProvider;

const prepared: Omit<ModelRequest, "input"> = {
  systemInstructions: "Fixed leading instructions after SDK preparation",
  modelSettings: { providerData: { prompt_cache_key: "11111111-2222-4333-8444-555555555555" } },
  tools: [
    {
      type: "function",
      name: "read_file",
      description: "Read a workspace file",
      parameters: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
        additionalProperties: false,
      },
      strict: false,
    },
  ],
  handoffs: [],
  outputType: "text",
  tracing: false,
};

/** History as the chat stores it: a signed Gemini call, its result, a later update. */
const history: Array<Record<string, unknown>> = [
  { type: "message", role: "user", content: "Check the release notes." },
  {
    type: "function_call",
    callId: "call-read",
    name: "read_file",
    arguments: JSON.stringify({ path: "NOTES.md" }),
    status: "completed",
    providerData: {
      extra_content: { google: { thought_signature: "sig-read" } },
      [ARTIFACT_ORIGIN_KEY]: PROVIDER_ID,
    },
  },
  {
    type: "function_call_result",
    callId: "call-read",
    name: "read_file",
    status: "completed",
    output: { type: "text", text: "Release 4 ships Friday." },
  },
  { type: "message", role: "system", content: "A later update stays in conversation order." },
  {
    type: "message",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text: "Release 4 ships Friday." }],
  },
];

type Reply = { content?: string; toolCall?: boolean; finish: string };

function sse(reply: Reply): Response {
  const delta = reply.toolCall
    ? {
        tool_calls: [
          {
            index: 0,
            id: "call-more",
            type: "function",
            function: { name: "read_file", arguments: '{"path":"MORE.md"}' },
          },
        ],
      }
    : { content: reply.content ?? "" };
  const chunks = [
    {
      id: "c",
      object: "chat.completion.chunk",
      created: 0,
      model: FAMILY,
      choices: [{ index: 0, delta, finish_reason: null }],
    },
    {
      id: "c",
      object: "chat.completion.chunk",
      created: 0,
      model: FAMILY,
      choices: [{ index: 0, delta: {}, finish_reason: reply.finish }],
    },
    {
      id: "c",
      object: "chat.completion.chunk",
      created: 0,
      model: FAMILY,
      choices: [],
      usage: {
        prompt_tokens: 1000,
        completion_tokens: 10,
        total_tokens: 1010,
        prompt_tokens_details: { cached_tokens: 900 },
      },
    },
  ];
  return new Response(
    `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`,
    { headers: { "content-type": "text/event-stream" } },
  );
}

function route(replies: Reply[]) {
  const bodies: Array<Record<string, unknown>> = [];
  const client = new OpenAI({
    apiKey: "fixture",
    baseURL: provider.baseUrl,
    maxRetries: 0,
    fetch: async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return sse(replies.shift() ?? { content: "summary", finish: "stop" });
    },
  });
  const model = new OpenGeniChatCompletionsModel(client, FAMILY, undefined, PROVIDER_ID);
  return { client, model, bodies };
}

/** The ordinary request the chat sent last: the prepared prefix with its history. */
async function sendOrdinary(model: OpenGeniChatCompletionsModel) {
  for await (const _event of model.getStreamedResponse({ ...prepared, input: history as never }))
    void _event;
}

function summarize(
  r: ReturnType<typeof route>,
  extra: Partial<NonNullable<Parameters<typeof summarizeForCompaction>[2]>> = {},
) {
  return summarizeForCompaction(testSettings(), buildCompactionPromptInput(history), {
    api: "chat",
    client: r.client,
    provider,
    model: FAMILY,
    maxOutputTokens: 4_000,
    preparedRequest: prepared,
    routeModel: r.model,
    ...extra,
  });
}

test("a Gemini checkpoint repeats the ordinary request and appends only the summary instruction", async () => {
  const r = route([{ content: "reply", finish: "stop" }]);
  await sendOrdinary(r.model);
  const usage: unknown[] = [];
  const summary = await summarize(r, { onUsage: (value) => void usage.push(value) });
  expect(summary).toBe("summary");
  const [ordinaryBody, checkpointBody] = r.bodies;
  // The chat body differs only in what no prompt contains: the output cap.
  expect(checkpointBody!.max_tokens).toBe(4_000);
  expect(ordinaryBody!.max_tokens).toBeUndefined();
  expect(checkpointBody!.tool_choice).toBeUndefined();
  expect(checkpointBody!.stream).toBe(true);
  expect(checkpointBody!.prompt_cache_key).toBe(ordinaryBody!.prompt_cache_key);

  const ordinary = antigravityRequest(ordinaryBody, families);
  const checkpoint = antigravityRequest(checkpointBody, families);
  expect(checkpoint.model).toBe(ordinary.model);
  // Only the fixed leading instruction is the system instruction.
  expect(checkpoint.systemInstruction).toEqual({
    role: "user",
    parts: [{ text: "Fixed leading instructions after SDK preparation" }],
  });
  expect(JSON.stringify(checkpoint.systemInstruction)).toBe(
    JSON.stringify(ordinary.systemInstruction),
  );
  expect(JSON.stringify(checkpoint.tools)).toBe(JSON.stringify(ordinary.tools));
  expect(ordinary.toolConfig).toBeUndefined();
  expect(checkpoint.toolConfig).toBeUndefined();
  const sent = ordinary.contents.length;
  expect(JSON.stringify(checkpoint.contents.slice(0, sent))).toBe(
    JSON.stringify(ordinary.contents),
  );
  // The signed call, its native function response and the later update are
  // replayed as the ordinary request sent them.
  expect(ordinary.contents).toEqual([
    { role: "user", parts: [{ text: "Check the release notes." }] },
    {
      role: "model",
      parts: [
        {
          functionCall: { id: "call-read", name: "read_file", args: { path: "NOTES.md" } },
          thoughtSignature: "sig-read",
        },
      ],
    },
    {
      role: "model",
      parts: [
        {
          functionResponse: {
            id: "call-read",
            name: "read_file",
            response: { output: "Release 4 ships Friday." },
          },
        },
      ],
    },
    { role: "user", parts: [{ text: "A later update stays in conversation order." }] },
    { role: "model", parts: [{ text: "Release 4 ships Friday." }] },
  ]);
  expect(checkpoint.contents.slice(sent)).toEqual([
    { role: "user", parts: [{ text: COMPACTION_PROMPT }] },
    { role: "user", parts: [{ text: PREPARED_COMPACTION_TEXT_ONLY_INSTRUCTION }] },
  ]);
  // The cache read is reported for the checkpoint's own usage accounting.
  expect(usage).toHaveLength(1);
  expect(JSON.stringify(usage[0])).toContain("900");
});

test("a checkpoint that calls a tool is asked once more with tool selection disabled", async () => {
  const r = route([
    { toolCall: true, finish: "tool_calls" },
    { content: "summary after retry", finish: "stop" },
  ]);
  const usage: unknown[] = [];
  const summary = await summarize(r, { onUsage: (value) => void usage.push(value) });
  expect(summary).toBe("summary after retry");
  expect(r.bodies).toHaveLength(2);
  expect(r.bodies[0]!.tool_choice).toBeUndefined();
  expect(r.bodies[1]!.tool_choice).toBe("none");
  expect(r.bodies[1]!.parallel_tool_calls).toBeUndefined();
  expect(antigravityRequest(r.bodies[1], families).toolConfig).toEqual({
    functionCallingConfig: { mode: "NONE" },
  });
  // Both provider calls are accounted.
  expect(usage).toHaveLength(2);
});

test("a checkpoint that keeps calling tools fails without a partial summary", async () => {
  const r = route([
    { toolCall: true, finish: "tool_calls" },
    { toolCall: true, finish: "tool_calls" },
  ]);
  await expect(summarize(r)).rejects.toBeInstanceOf(EmptyCompactionSummaryError);
  expect(r.bodies).toHaveLength(2);
});

test("a summary cut off at the output limit is unusable and leaves history unchanged", async () => {
  const original = JSON.stringify(history);
  const r = route([{ content: "Plausible but incomplete", finish: "length" }]);
  await expect(summarize(r)).rejects.toBeInstanceOf(EmptyCompactionSummaryError);
  expect(JSON.stringify(history)).toBe(original);
});

test("without tools the checkpoint appends only the checkpoint prompt", () => {
  const request = chatCompactionRequest(buildCompactionPromptInput(history), {
    preparedRequest: { ...prepared, tools: [] },
    maxOutputTokens: 4_000,
  });
  expect((request.input as unknown[]).at(-1)).toEqual({
    type: "message",
    role: "user",
    content: COMPACTION_PROMPT,
  });
  expect(request.modelSettings.toolChoice).toBeUndefined();
  expect(request.modelSettings.maxTokens).toBe(4_000);
});

test("a prepared Chat Completions checkpoint requires the route's model", async () => {
  const r = route([]);
  await expect(summarize(r, { routeModel: undefined })).rejects.toThrow("route's model");
  expect(r.bodies).toHaveLength(0);
});

test("a compatible endpoint that refuses the output cap is asked once more without it", async () => {
  // Ordinary requests to these endpoints carry no cap; the retry sends the
  // ordinary request shape and holds the summary to the cap afterwards.
  const compatible = {
    ...provider,
    id: "workspace-endpoint",
    kind: "direct-compatible-workspace",
  } as unknown as ResolvedModelProvider;
  const longSummary = `Start of the summary. ${"Detail. ".repeat(4_000)}End of the summary.`;
  const bodies: Array<Record<string, unknown>> = [];
  const client = new OpenAI({
    apiKey: "fixture",
    baseURL: provider.baseUrl,
    maxRetries: 0,
    fetch: async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      bodies.push(body);
      if (body.max_tokens !== undefined)
        return Response.json(
          { error: { message: "max_tokens is too large", type: "invalid_request_error" } },
          { status: 400 },
        );
      return sse({ content: longSummary, finish: "stop" });
    },
  });
  const summary = await summarizeForCompaction(
    testSettings(),
    buildCompactionPromptInput(history),
    {
      api: "chat",
      client,
      provider: compatible,
      model: FAMILY,
      maxOutputTokens: 200,
      preparedRequest: prepared,
      routeModel: new OpenGeniChatCompletionsModel(client, FAMILY, undefined, compatible.id),
    },
  );
  expect(bodies).toHaveLength(2);
  expect(bodies[0]!.max_tokens).toBe(200);
  expect(bodies[1]!.max_tokens).toBeUndefined();
  // Apart from the cap, the retry is the same request.
  const { max_tokens: _cap, ...capped } = bodies[0]!;
  expect(JSON.stringify(bodies[1])).toBe(JSON.stringify(capped));
  expect(summary.startsWith("Start of the summary.")).toBe(true);
  expect(summary.endsWith("End of the summary.")).toBe(true);
  expect(summary.length).toBeLessThan(longSummary.length);
});
