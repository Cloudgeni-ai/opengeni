import { describe, expect, test } from "bun:test";
import { Agent, Runner, tool, setTracingDisabled, type ModelRequest } from "@openai/agents";
import { z } from "zod";
import { configuredProviders, type ResolvedModelProvider } from "@opengeni/config";
import { testSettings } from "@opengeni/testing/settings";
import { AnthropicMessagesModel } from "../src/anthropic-messages";
import {
  AnthropicContextWindowError,
  AnthropicProviderRejection,
  AnthropicSchemaEnforcementError,
} from "../src/anthropic-messages/errors";
import { anthropicMessages } from "../src/anthropic-messages/messages";
import { anthropicResponse } from "../src/anthropic-messages/response";
import { anthropicSse } from "../src/anthropic-messages/sse";
import { buildAnthropicRequest } from "../src/anthropic-messages/request";
import { isModelCallFetch } from "../src/model-provider-transport";
import { classifyModelProviderFailure } from "../src/model-provider-failure";
import { AnthropicRequestError } from "../src/anthropic-request-error";
import {
  isProviderStreamFailure,
  observeProviderStream,
  providerStreamFailureOf,
} from "../src/provider-stream-failure";
import { projectHistoryForProvider } from "../src/provider-history-adapter";
import { MultiProviderModelProvider } from "../src/model-provider-routing";
import { buildCompactionReplacementHistory } from "../src/compaction/replacement";
import { EmptyCompactionSummaryError } from "../src/compaction/errors";
import { skillCatalogContextItem, workspaceGovernanceContextItem } from "@opengeni/contracts";

setTracingDisabled(true);
const provider: ResolvedModelProvider = {
  id: "claude",
  label: "Claude",
  kind: "api-key",
  api: "anthropic-messages",
  wireProfile: "openai",
  builtin: false,
  baseUrl: "https://api.anthropic.com/v1",
  apiKey: "test-key",
  credentialSource: { kind: "deployment", mechanism: "api_key" },
  billing: { upstreamPayer: "deployment", metering: "external" },
};
const request = (input: ModelRequest["input"] = "Hello"): ModelRequest => ({
  input,
  systemInstructions: "Instructions",
  modelSettings: {},
  tools: [],
  handoffs: [],
  outputType: "text",
  tracing: false,
});
const response = (content: unknown[], stop = "end_turn") => ({
  id: "msg_test",
  type: "message",
  role: "assistant",
  content,
  stop_reason: stop,
  usage: {
    input_tokens: 2,
    cache_read_input_tokens: 100,
    cache_creation_input_tokens: 30,
    output_tokens: 7,
  },
});

test.each(["low", "medium", "high", "xhigh", "max"] as const)(
  "native effort %s reaches the wire unchanged for Fable 5.2 and the 5.5 models",
  (effort) => {
    for (const model of [
      "claude-fable-5-2",
      "claude-opus-5-5",
      "claude-sonnet-5-5",
      "claude-haiku-5-5",
    ]) {
      const req = request();
      req.modelSettings = { reasoning: { effort } };
      const body = buildAnthropicRequest(req, model, provider, false);
      // Every model asks for reasoning summaries, so thinking stays readable
      // in the timeline, including models that write progress updates.
      expect(body.thinking).toEqual({ type: "adaptive", display: "summarized" });
      expect(body.output_config.effort).toBe(effort);
      expect(body.max_tokens).toBe(128_000);
    }
  },
);

test.each(["claude-opus-5-6", "claude-sonnet-5-6"])(
  "%s sends adaptive thinking, its efforts, 128K output and the 1M and thinking-binding betas",
  async (id) => {
    const send = async (model: string, kind: "api-key" | "oauth", req: ModelRequest) => {
      let body: any;
      let betas: string[] = [];
      const bound = new AnthropicMessagesModel(
        {
          ...provider,
          anthropic: {
            auth: kind,
            cacheTtl: "5m",
            maxOutputTokens: 128_000,
            streamIdleTimeoutMs: 600_000,
            ...(kind === "oauth"
              ? {
                  identity: {
                    accountUuid: "10000000-0000-4000-8000-000000000001",
                    deviceId: "a".repeat(64),
                  },
                }
              : {}),
          },
        },
        model,
        (async (_url, init) => {
          body = JSON.parse(String(init?.body));
          betas = (new Headers(init?.headers).get("anthropic-beta") ?? "").split(",");
          return Response.json(response([{ type: "text", text: "Done" }]));
        }) as typeof fetch,
      );
      await bound.getResponse(req);
      return { body, betas };
    };
    for (const kind of ["api-key", "oauth"] as const) {
      for (const effort of ["low", "medium", "high", "xhigh", "max"] as const) {
        const req = request([
          { role: "user", content: "Plan" },
          { role: "assistant", content: "Starting" },
          { role: "user", content: "Continue" },
          { role: "system", content: "A background check finished." },
        ] as ModelRequest["input"]);
        req.modelSettings = { reasoning: { effort } };
        const { body, betas } = await send(id, kind, req);
        expect(body.model).toBe(id);
        expect(body.thinking).toEqual({
          type: "adaptive",
          display: "summarized",
          block_binding: { prefix_mismatch_behavior: "drop_block" },
        });
        expect(body.output_config).toEqual({ effort });
        expect(body.max_tokens).toBe(128_000);
        expect(body.messages.some((message: any) => message.role === "system")).toBe(true);
        expect(betas).toContain("context-1m-2025-08-07");
        expect(betas).toContain("thinking-binding-controls-2026-08-01");
        expect(betas).toContain("mid-conversation-system-2026-04-07");
        expect(betas.includes("oauth-2025-04-20")).toBe(kind === "oauth");
        // The 5.5 sibling's request differs only in the model id (a
        // subscription body also carries random request identifiers).
        const sibling = await send(id.replace("5-6", "5-5"), kind, req);
        expect(sibling.betas).toEqual(betas);
        if (kind === "api-key") expect({ ...sibling.body, model: id }).toEqual(body);
      }
    }
  },
);

test("text pasted beside a message reaches Claude as the user's text, verbatim", () => {
  const pasted =
    "[Pasted text: fileId=f1; mountDirectory=.opengeni/files/f1. The person pasted this text into their message; it follows in full.]\n" +
    "line 1\nline 2\n[End of pasted text]";
  const body = buildAnthropicRequest(
    request([
      {
        type: "message",
        role: "user",
        content: [
          { type: "input_text", text: "Why does this fail?" },
          { type: "input_text", text: pasted },
        ],
      },
    ] as ModelRequest["input"]),
    "claude-opus-5-5",
    provider,
    false,
  );
  const user = body.messages.find((message: { role: string }) => message.role === "user");
  const texts = (user.content as Array<{ type: string; text?: string }>).flatMap((block) =>
    block.type === "text" ? [block.text] : [],
  );
  expect(texts).toEqual(["Why does this fail?", pasted]);
});

test("known models reject unsupported effort instead of silently downgrading", () => {
  const req = request();
  req.modelSettings = { reasoning: { effort: "xhigh" } };
  expect(() => buildAnthropicRequest(req, "claude-opus-4-6", provider, false)).toThrow(
    "does not support this reasoning effort",
  );
});

test("nonadaptive managed models never receive adaptive thinking and keep their own output limits", () => {
  const managed = {
    ...provider,
    kind: "anthropic-workspace" as const,
    anthropic: {
      auth: "api-key" as const,
      cacheTtl: "5m" as const,
      maxOutputTokens: 128_000,
      streamIdleTimeoutMs: 600_000,
    },
  };
  const req = request();
  req.modelSettings = { reasoning: { effort: "high" } };
  for (const [id, limit] of [
    ["claude-haiku-4-5-20251001", 64_000],
    ["claude-unknown", 32_000],
  ] as const) {
    const body = buildAnthropicRequest(req, id, managed, false);
    expect(body.thinking).toBeUndefined();
    expect(body.output_config).toBeUndefined();
    expect(body.max_tokens).toBe(limit);
  }
  req.modelSettings.maxTokens = 1_000;
  expect(buildAnthropicRequest(req, "claude-opus-5-5", managed, false).max_tokens).toBe(1_000);
});

test("explicit registry reasoning for an unknown model remains available", () => {
  const req = request();
  req.modelSettings = { reasoning: { effort: "xhigh" } };
  expect(buildAnthropicRequest(req, "claude-custom", provider, false).output_config.effort).toBe(
    "xhigh",
  );
});

test("caller abort interrupts a stalled SSE read without waiting for cleanup", async () => {
  const abort = new AbortController();
  const reason = new Error("synthetic caller interruption");
  let cancelled = false;
  const model = new AnthropicMessagesModel(
    provider,
    "claude-test",
    (async () =>
      new Response(
        new ReadableStream(
          {
            pull() {
              abort.abort(reason);
            },
            cancel() {
              cancelled = true;
              return new Promise<void>(() => {});
            },
          },
          { highWaterMark: 0 },
        ),
      )) as typeof fetch,
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("Abort did not settle")), 1000);
  });
  try {
    const read = async () => {
      for await (const event of model.getStreamedResponse({ ...request(), signal: abort.signal })) {
        void event;
      }
    };
    await expect(Promise.race([read(), deadline])).rejects.toBe(reason);
    expect(cancelled).toBe(true);
  } finally {
    clearTimeout(timer);
  }
});

test.each([false, true])(
  "abort at the response boundary cancels the owned body (stream=%s)",
  async (streamed) => {
    const abort = new AbortController();
    const reason = new Error("synthetic response-boundary interruption");
    let cancelled = false;
    const model = new AnthropicMessagesModel(provider, "claude-test", (async () => {
      const body = new ReadableStream({
        cancel() {
          cancelled = true;
          return new Promise<void>(() => {});
        },
      });
      abort.abort(reason);
      return new Response(body);
    }) as typeof fetch);
    const req = { ...request(), signal: abort.signal };
    const read = async () => {
      if (!streamed) return model.getResponse(req);
      for await (const event of model.getStreamedResponse(req)) {
        void event;
      }
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Abort did not settle")), 1000);
    });
    try {
      await expect(Promise.race([read(), deadline])).rejects.toBe(reason);
      expect(cancelled).toBe(true);
    } finally {
      clearTimeout(timer);
    }
  },
);

test("SSE cancellation listeners end with each read, including consumer pauses", async () => {
  const abort = new AbortController();
  const signal = abort.signal;
  const listeners = new Set<unknown>();
  const add = signal.addEventListener.bind(signal);
  const remove = signal.removeEventListener.bind(signal);
  signal.addEventListener = (type, listener, options) => {
    if (type === "abort") listeners.add(listener);
    add(type, listener, options);
  };
  signal.removeEventListener = (type, listener, options) => {
    if (type === "abort") listeners.delete(listener);
    remove(type, listener, options);
  };
  let count = 0;
  let cancelled = false;
  const reason = new Error("Synthetic paused consumer cancellation");
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        controller.enqueue(
          new TextEncoder().encode(`data: {"type":"ping","index":${count++}}\n\n`),
        );
      },
      cancel() {
        cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  const consume = async () => {
    for await (const event of anthropicSse(body, 1000, signal)) {
      expect(listeners.size).toBe(0);
      if (event.index === 7) abort.abort(reason);
    }
  };
  await expect(consume()).rejects.toBe(reason);
  expect(listeners.size).toBe(0);
  expect(cancelled).toBe(true);
});

test("leading session context channels move to top-level while later policy stays in place", () => {
  const catalog = skillCatalogContextItem("Skill catalog");
  const governance = workspaceGovernanceContextItem("Initial policy");
  const input: ModelRequest["input"] = [
    catalog as never,
    governance as never,
    { role: "user", content: "Draw a chart" },
    { role: "system", content: "Later policy" },
    { role: "user", content: "Continue" },
  ];
  const before = JSON.stringify(input);
  const body = buildAnthropicRequest(request(input), "claude-opus-5-5", provider, true);
  expect(body.system.map((block: any) => block.text)).toEqual([
    "Instructions",
    catalog.content,
    governance.content,
  ]);
  expect(body.system.at(-1).cache_control).toEqual({ type: "ephemeral", ttl: "5m" });
  expect(body.messages.map((message: any) => message.role)).toEqual(["user", "system"]);
  expect(body.messages[0].content.map((block: any) => block.text)).toEqual([
    "Draw a chart",
    "Continue",
  ]);
  expect(body.messages[1].content[0].text).toBe("Later policy");
  expect(JSON.stringify(input)).toBe(before);
  expect(() =>
    buildAnthropicRequest(
      request([{ role: "system", content: "Only instructions" }]),
      "claude-opus-5-5",
      provider,
      true,
    ),
  ).toThrow("conversation message");
});

test("leading system input that is not a session context channel stays in the conversation", () => {
  // A compaction keeps update batches after the channels. They stay in the
  // conversation, as they were before the compaction, so the system field
  // holds the channels alone and a later compaction that keeps other batches
  // sends the same system field.
  const catalog = skillCatalogContextItem("Skill catalog");
  const request1 = (batch: string): ModelRequest["input"] => [
    catalog as never,
    { role: "system", content: batch },
    { role: "user", content: "Summary of the conversation so far." },
  ];
  const first = buildAnthropicRequest(
    request(request1("Batch one")),
    "claude-opus-5-5",
    provider,
    true,
  );
  const second = buildAnthropicRequest(
    request(request1("Batch two")),
    "claude-opus-5-5",
    provider,
    true,
  );
  expect(first.system.map((block: any) => block.text)).toEqual(["Instructions", catalog.content]);
  expect(second.system).toEqual(first.system);
  expect(first.messages.map((message: any) => message.role)).toEqual(["user", "system"]);
  expect(first.messages[1].content[0].text).toBe("Batch one");
  expectValidSystemPlacement(first.messages);
});

function expectValidSystemPlacement(messages: any[]) {
  for (const [index, message] of messages.entries()) {
    if (message.role !== "system") continue;
    expect(messages[index - 1]?.role).toBe("user");
    expect(messages[index + 1]?.role ?? "assistant").toBe("assistant");
  }
}

const syntheticCompactedHistories = [false, true].flatMap((userArray) =>
  [false, true].flatMap((systemArray) =>
    [false, true].map((summaryArray) => {
      const content = (texts: string[], array: boolean) =>
        array ? texts.map((text) => ({ type: "input_text" as const, text })) : texts.join("\n");
      return {
        name: `user ${userArray ? "blocks" : "text"}, system ${systemArray ? "blocks" : "text"}, summary ${summaryArray ? "blocks" : "text"}`,
        input: [
          skillCatalogContextItem("Available test tools"),
          { role: "user", content: content(["Prepare a plan", "Include a timeline"], userArray) },
          { role: "system", content: content(["Tool result", "Execution context"], systemArray) },
          {
            role: "user",
            content: content(
              ["Completed work", "Remaining work", "Continue the task"],
              summaryArray,
            ),
          },
          { role: "system", content: content(["Updated policy", "Current task state"], true) },
        ],
        wireUserBlocks: (userArray ? 2 : 1) + (summaryArray ? 3 : 1),
        wireSystemBlocks: (systemArray ? 2 : 1) + 2,
      };
    }),
  ),
);

for (const fixture of syntheticCompactedHistories) {
  test(`generated compacted history (${fixture.name}) recovers without history writes`, async () => {
    const input = fixture.input as ModelRequest["input"];
    const before = JSON.stringify(input);
    const oldProjection = anthropicMessages(input);
    oldProjection.shift(); // Leading developer catalog goes to top-level system.
    expect(oldProjection.map((message) => message.role)).toEqual([
      "user",
      "system",
      "user",
      "system",
    ]);
    let calls = 0;
    const model = new AnthropicMessagesModel(provider, "claude-opus-5-5", (async (_url, init) => {
      calls += 1;
      const body = JSON.parse(String(init?.body));
      // Strict provider-shape oracle: the pre-fix request fails this assertion.
      expectValidSystemPlacement(body.messages);
      expect(body.messages.map((message: any) => message.role)).toEqual(["user", "system"]);
      expect(body.messages[0].content).toHaveLength(fixture.wireUserBlocks);
      expect(body.messages[1].content).toHaveLength(fixture.wireSystemBlocks);
      const sourceText = fixture.input.flatMap((item) =>
        typeof item.content === "string" ? [item.content] : item.content.map((block) => block.text),
      );
      const wireText = [
        ...body.system,
        ...body.messages.flatMap((message: any) => message.content),
      ].map((block: any) => block.text);
      for (const text of sourceText)
        expect(wireText.filter((value: string) => value === text)).toHaveLength(1);
      return stream(events([{ type: "text", text: "Recovered" }]));
    }) as typeof fetch);
    const result: any = (await collect(model, request(input))).at(-1);
    expect(result.response.output[0].content[0].text).toBe("Recovered");
    expect(calls).toBe(1);
    expect(JSON.stringify(input)).toBe(before);
  });
}

test("portable compaction's retained user/system inputs and user summary remain valid on Claude", () => {
  const history = [
    { type: "message", role: "user", content: [{ type: "input_text", text: "Task" }] },
    { type: "message", role: "assistant", content: [{ type: "output_text", text: "Working" }] },
    { type: "message", role: "system", content: [{ type: "input_text", text: "Child result" }] },
    { type: "message", role: "assistant", content: [{ type: "output_text", text: "Continuing" }] },
    { type: "message", role: "user", content: [{ type: "input_text", text: "Follow up" }] },
    { type: "message", role: "system", content: [{ type: "input_text", text: "Goal context" }] },
  ];
  const compacted = buildCompactionReplacementHistory(history, "Work already completed");
  // The canonical replacement deliberately preserves system-role machine input.
  expect(compacted.map((item) => item.role)).toEqual(["user", "system", "user", "system", "user"]);
  const input = compacted as ModelRequest["input"];
  const before = JSON.stringify(input);
  for (const streamed of [false, true]) {
    const body = buildAnthropicRequest(request(input), "claude-opus-5-5", provider, streamed);
    expect(body.messages.map((message: any) => message.role)).toEqual(["user", "system"]);
    expect(body.messages[1].content.map((block: any) => block.text)).toEqual([
      "Child result",
      "Goal context",
    ]);
    expect(body.messages[0].content.map((block: any) => block.text)).toEqual([
      "Task",
      "Follow up",
      compacted.at(-1)!.content,
    ]);
    expectValidSystemPlacement(body.messages);
  }
  expect(JSON.stringify(input)).toBe(before);
});

test("portable compaction's retained reply of a finished turn remains valid on Claude", () => {
  const [t1, t2, t3] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
  const history = [
    { type: "message", role: "user", content: [{ type: "input_text", text: "Task" }] },
    { type: "message", role: "assistant", content: [{ type: "output_text", text: "Working" }] },
    { type: "message", role: "system", content: [{ type: "input_text", text: "Child result" }] },
    { type: "message", role: "assistant", content: [{ type: "output_text", text: "Continuing" }] },
    { type: "message", role: "user", content: [{ type: "input_text", text: "Follow up" }] },
    { type: "message", role: "system", content: [{ type: "input_text", text: "Goal context" }] },
  ];
  const compacted = buildCompactionReplacementHistory(
    history,
    "Work already completed",
    undefined,
    undefined,
    undefined,
    { itemTurnIds: [t1, t1, t2, t2, t3, t3], activeTurnId: t3 },
  );
  // The finished "Task" turn keeps its last reply; the running turn does not.
  expect(compacted.map((item) => item.role)).toEqual([
    "user",
    "assistant",
    "system",
    "user",
    "system",
    "user",
  ]);
  const input = compacted as ModelRequest["input"];
  const before = JSON.stringify(input);
  for (const streamed of [false, true]) {
    const body = buildAnthropicRequest(request(input), "claude-opus-5-5", provider, streamed);
    expect(body.messages.map((message: any) => message.role)).toEqual([
      "user",
      "assistant",
      "user",
      "system",
    ]);
    expect(body.messages[0].content.map((block: any) => block.text)).toEqual(["Task"]);
    expect(body.messages[1].content.map((block: any) => block.text)).toEqual(["Working"]);
    expect(body.messages[2].content.map((block: any) => block.text)).toEqual([
      "Follow up",
      compacted.at(-1)!.content,
    ]);
    expect(body.messages[3].content.map((block: any) => block.text)).toEqual([
      "Child result",
      "Goal context",
    ]);
    expectValidSystemPlacement(body.messages);
  }
  expect(JSON.stringify(input)).toBe(before);
});

test("system placement preserves assistant phases, tool pairing and exact signed thinking", () => {
  const thinking = { type: "thinking", thinking: "Thought", signature: "signature" };
  const input: ModelRequest["input"] = [
    { role: "user", content: "Task" },
    { role: "system", content: "First system" },
    { role: "user", content: "More input" },
    { type: "reasoning", content: [], providerData: { anthropic: { block: thinking } } },
    { type: "function_call", name: "lookup", callId: "call_1", arguments: "{}" },
    { role: "system", content: "Tool phase system" },
    { type: "function_call_result", name: "lookup", callId: "call_1", output: "Result" },
    { role: "system", content: "Second tool phase system" },
    { role: "assistant", content: "Done" },
    { role: "user", content: "Next turn" },
  ];
  const before = JSON.stringify(input);
  const body = buildAnthropicRequest(request(input), "claude-opus-5-5", provider, true);
  expect(body.messages.map((message: any) => message.role)).toEqual([
    "user",
    "system",
    "assistant",
    "user",
    "system",
    "assistant",
    "user",
  ]);
  expectValidSystemPlacement(body.messages);
  expect(body.messages[2].content[0]).toEqual(thinking);
  expect(body.messages[3].content[0]).toMatchObject({ type: "tool_result", tool_use_id: "call_1" });
  expect(body.messages[4].content.map((block: any) => block.text)).toEqual([
    "Tool phase system",
    "Second tool phase system",
  ]);
  expect(JSON.stringify(input)).toBe(before);
  const continuation = buildAnthropicRequest(
    request([
      { role: "user", content: "Task" },
      { role: "assistant", content: "Done" },
      { role: "system", content: "Continuation system" },
      { role: "assistant", content: "More" },
    ]),
    "claude-opus-5-5",
    provider,
    true,
  );
  expectValidSystemPlacement(continuation.messages);
  expect(continuation.messages.map((message: any) => message.role)).toEqual([
    "user",
    "assistant",
    "user",
    "system",
    "assistant",
  ]);
});

test("successful continuation keeps the compacted request prefix stable on the next turn", () => {
  const compacted: ModelRequest["input"] = [
    { role: "user", content: "Retained task" },
    { role: "system", content: "Retained machine input" },
    { role: "user", content: "Checkpoint summary" },
  ];
  const before = buildAnthropicRequest(request(compacted), "claude-opus-5-5", provider, true);
  const continued: ModelRequest["input"] = [
    ...compacted,
    { role: "assistant", content: "Resumed successfully" },
    { role: "user", content: "Next turn" },
    { role: "system", content: "New machine input" },
  ];
  const after = buildAnthropicRequest(request(continued), "claude-opus-5-5", provider, true);
  expect(after.messages.slice(0, before.messages.length)).toEqual(before.messages);
  expect(after.system).toEqual(before.system);
  expectValidSystemPlacement(after.messages);
});

function stream(frames: unknown[], oneByte = false) {
  const bytes = new TextEncoder().encode(
    frames.map((event) => `data: ${JSON.stringify(event)}\r\n\r\n`).join(""),
  );
  return new Response(
    new ReadableStream({
      start(controller) {
        if (oneByte) for (const byte of bytes) controller.enqueue(new Uint8Array([byte]));
        else controller.enqueue(bytes);
        controller.close();
      },
    }),
    { headers: { "content-type": "text/event-stream", "request-id": "req_test" } },
  );
}
function events(blocks: any[], stop = "end_turn") {
  return [
    { type: "message_start", message: response([], null as any) },
    ...blocks.flatMap((block, index) => [
      { type: "content_block_start", index, content_block: block },
      { type: "content_block_stop", index },
    ]),
    { type: "message_delta", delta: { stop_reason: stop }, usage: { output_tokens: 9 } },
    { type: "message_stop" },
  ];
}
const collect = async (model: AnthropicMessagesModel, req = request()) => {
  const result = [];
  for await (const event of model.getStreamedResponse(req)) result.push(event);
  return result;
};

test("large tool batches retain the previous cache prefix with at most four markers", () => {
  const calls = Array.from({ length: 25 }, (_, index) => ({
    type: "function_call" as const,
    callId: `call_${index}`,
    name: "lookup",
    arguments: "{}",
  }));
  const req = request([
    { role: "user", content: "Initial conversation prefix" },
    ...calls,
    ...calls.map((call) => ({
      type: "function_call_result" as const,
      callId: call.callId,
      name: call.name,
      output: "Result",
    })),
  ]);
  req.tools = [
    {
      type: "function",
      name: "lookup",
      description: "Lookup",
      parameters: { type: "object", properties: {} },
      strict: false,
    },
  ];
  const before = JSON.stringify(req);
  for (const ttl of ["5m", "1h"] as const) {
    const body = buildAnthropicRequest(
      req,
      "claude-opus-5-5",
      {
        anthropic: {
          auth: "api-key",
          cacheTtl: ttl,
          maxOutputTokens: 32000,
          streamIdleTimeoutMs: 600000,
        },
      },
      true,
    );
    const history = body.messages.flatMap((message: any) => message.content);
    expect(history.length).toBeGreaterThan(40);
    expect(history[0].cache_control).toEqual({ type: "ephemeral", ttl });
    expect(history.at(-1).cache_control).toEqual({ type: "ephemeral", ttl });
    const marked = [...body.tools, ...body.system, ...history].filter(
      (block: any) => block.cache_control,
    );
    expect(marked).toHaveLength(4);
    expect(
      marked.every((block: any) => !["thinking", "redacted_thinking"].includes(block.type)),
    ).toBe(true);
  }
  expect(JSON.stringify(req)).toBe(before);
});

test("streamed cache creation TTL details survive SDK usage without double counting", async () => {
  const frames = events([{ type: "text", text: "Done" }]);
  (frames[0] as any).message.usage.cache_creation = {
    ephemeral_5m_input_tokens: 10,
    ephemeral_1h_input_tokens: 20,
  };
  const model = new AnthropicMessagesModel(provider, "claude", (async () =>
    stream(frames)) as typeof fetch);
  const result: any = (await collect(model)).at(-1);
  expect(result.response.usage.inputTokens).toBe(132);
  expect(result.response.usage.inputTokensDetails[0]).toEqual({
    cached_tokens: 100,
    cache_write_tokens: 30,
    cache_write_tokens_5m: 10,
    cache_write_tokens_1h: 20,
  });
  const combined = new (await import("@openai/agents")).Usage();
  combined.add(result.response.usage);
  expect(combined.inputTokensDetails[0]).toEqual(result.response.usage.inputTokensDetails[0]);
});

describe("Claude full-history Messages adapter", () => {
  test("an empty reply recorded by another provider is left out instead of sent as an empty text block", () => {
    const messages = anthropicMessages([
      { type: "message", role: "user", content: "Check the accounts" },
      {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "Checking." }],
      },
      { type: "message", role: "developer", content: "A goal update" },
      // Another provider's final answer with no words in it.
      {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "" }],
        providerData: { phase: "final_answer" },
      },
      { type: "message", role: "developer", content: "Another update" },
      { type: "message", role: "user", content: "Continue" },
    ] as any);
    for (const message of messages)
      for (const block of message.content)
        if (block.type === "text") expect(block.text.length).toBeGreaterThan(0);
    expect(messages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "system",
      "user",
    ]);
    expect(messages[2]!.content.map((block) => block.text)).toEqual([
      "A goal update",
      "Another update",
    ]);
  });

  test("stable tool/system prefixes, three cache breakpoints, no thread references or mutation", () => {
    const req = request();
    req.tools = [
      {
        type: "function",
        name: "lookup",
        description: "Lookup",
        parameters: { type: "object", properties: {} },
        strict: false,
      } as any,
    ];
    const before = structuredClone(req);
    const body = buildAnthropicRequest(req, "claude-opus-4-6", provider, true);
    expect(body.tools[0].input_schema).toEqual(req.tools[0].parameters);
    expect(body.tools[0].cache_control).toEqual({ type: "ephemeral", ttl: "5m" });
    expect(body.system[0].cache_control).toEqual(body.tools[0].cache_control);
    expect(body.messages[0].content[0].cache_control).toEqual(body.tools[0].cache_control);
    expect(body.thread).toBeUndefined();
    expect(body.max_tokens).toBe(128000);
    expect(req).toEqual(before);
    const uncached = buildAnthropicRequest(
      req,
      "claude",
      {
        anthropic: {
          auth: "api-key",
          cacheTtl: "off",
          maxOutputTokens: 9000,
          streamIdleTimeoutMs: 600000,
        },
      },
      false,
    );
    expect(JSON.stringify(uncached)).not.toContain("cache_control");
  });

  test("parallel tool results retain IDs, image content, error information and precede text", () => {
    const input: any[] = [
      { type: "message", role: "user", content: "inspect" },
      { type: "function_call", callId: "a", name: "read", arguments: "{}" },
      { type: "function_call", callId: "b", name: "read", arguments: "{}" },
      { role: "user", content: "continue" },
      {
        type: "function_call_result",
        callId: "b",
        output: [{ type: "image", image: "data:image/png;base64,aGVsbG8=" }],
      },
      {
        type: "function_call_result",
        callId: "a",
        output: "failed",
        providerData: { anthropic: { is_error: true } },
      },
    ];
    const messages = anthropicMessages(input);
    expect(messages).toHaveLength(3);
    expect(messages[2]!.content.map((block) => block.type)).toEqual([
      "tool_result",
      "tool_result",
      "text",
    ]);
    expect(messages[2]!.content[0]!.tool_use_id).toBe("b");
    expect(messages[2]!.content[0]!.content[0].source.type).toBe("base64");
    expect(messages[2]!.content[1]!.is_error).toBe(true);
    expect(() => anthropicMessages(input.slice(0, 3))).toThrow("missing");
  });

  test("a system message inside an unfinished tool step moves after the step's results when more of the reply follows", () => {
    // Another provider ran two tool searches between a call and its result,
    // and a search notice followed the first search.
    const search = (id: string) => [
      { type: "tool_search_call", id: `ts_${id}`, arguments: { query: id }, callId: id },
      { type: "tool_search_output", id: `to_${id}`, tools: [], callId: id },
    ];
    const notice = { type: "message", role: "developer", content: "Search notice" };
    const input: any[] = [
      { type: "message", role: "user", content: "check" },
      { type: "function_call", callId: "a", name: "list", arguments: "{}" },
      ...search("s1"),
      notice,
      ...search("s2"),
      { type: "function_call_result", callId: "a", output: "listed" },
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] },
    ];
    const messages = anthropicMessages(input);
    expect(messages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "user",
      "system",
      "assistant",
    ]);
    // The reply ends with its tool call; the searches' four records move before it.
    expect(messages[1]!.content.map((block) => block.type)).toEqual([
      "text",
      "text",
      "text",
      "text",
      "tool_use",
    ]);
    expect(messages[1]!.content.at(-1)).toMatchObject({ type: "tool_use", id: "a" });
    expect(messages[2]!.content).toEqual([
      { type: "tool_result", tool_use_id: "a", content: [{ type: "text", text: "listed" }] },
    ]);
    expect(JSON.stringify(messages[3]!.content)).toContain("Search notice");

    // Followed directly by the results, it keeps its place, as before.
    const direct = anthropicMessages([input[0], input[1], notice, input[7]]);
    expect(direct.map((message) => message.role)).toEqual(["user", "assistant", "system", "user"]);
  });

  test("signed thinking round trips exactly, including redacted blocks", () => {
    const signed = { type: "thinking", thinking: "A thought", signature: "opaque-signature" };
    const redacted = { type: "redacted_thinking", data: "opaque-data" };
    const result = anthropicResponse(
      response([signed, redacted, { type: "text", text: "answer" }]),
    );
    const messages = anthropicMessages([
      { role: "user", content: "question" },
      ...result.output,
    ] as any);
    expect(messages[1]!.content.slice(0, 2)).toEqual([signed, redacted]);
    expect(result.usage.inputTokens).toBe(132);
    expect(result.usage.totalTokens).toBe(139);
    expect(result.usage.inputTokensDetails[0]).toEqual({
      cached_tokens: 100,
      cache_write_tokens: 30,
    });
  });

  test("assembles fragmented JSON and split UTF-8 before exposing a completed call", async () => {
    const wire = [
      { type: "message_start", message: response([], null as any) },
      {
        type: "content_block_start",
        index: 0,
        content_block: { type: "tool_use", id: "toolu_a", name: "read", input: {} },
      },
      ...["", '{"path":', '"æ.txt"}'].map((partial_json) => ({
        type: "content_block_delta",
        index: 0,
        delta: { type: "input_json_delta", partial_json },
      })),
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 10 } },
      { type: "message_stop" },
    ];
    const model = new AnthropicMessagesModel(provider, "claude", (async () =>
      stream(wire, true)) as typeof fetch);
    const got = await collect(model);
    expect(got.filter((event) => event.type === "response_done")).toHaveLength(1);
    const done: any = got.at(-1);
    expect(done.response.output[0].arguments).toBe('{"path":"æ.txt"}');
    expect(done.response.usage.outputTokens).toBe(10);
    expect(done.response.usage.inputTokens).toBe(132);
    expect(done.response.requestId).toBe("req_test");
    const broken = new AnthropicMessagesModel(provider, "claude", (async () =>
      stream(wire.slice(0, -1))) as typeof fetch);
    await expect(collect(broken)).rejects.toThrow("without message_stop");
  });

  test("SSE errors and truncated tool calls never yield completion", async () => {
    for (const wire of [
      events([{ type: "tool_use", id: "x", name: "run", input: {} }], "max_tokens"),
      [{ type: "error", error: { type: "overloaded_error" } }],
    ]) {
      const model = new AnthropicMessagesModel(provider, "claude", (async () =>
        stream(wire)) as typeof fetch);
      await expect(collect(model)).rejects.toThrow();
    }
  });

  test("Claude's event: error mid-response is the provider's own stream failure", async () => {
    const answeringThenError = [
      { type: "message_start", message: response([], null as any) },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Let me" } },
      { type: "error", error: { type: "overloaded_error", message: "Overloaded" } },
    ];
    const drain = async (model: AnthropicMessagesModel) => {
      try {
        for await (const _event of observeProviderStream(
          model.getStreamedResponse(request()),
          undefined,
        )) {
          // Drained by the consumer.
        }
      } catch (error) {
        return error;
      }
      throw new Error("Expected the Claude stream to fail");
    };
    const failed = await drain(
      new AnthropicMessagesModel(provider, "claude", (async () =>
        stream(answeringThenError)) as typeof fetch),
    );
    expect(isProviderStreamFailure(failed)).toBe(true);
    const own = providerStreamFailureOf(failed);
    expect(own).toBeInstanceOf(AnthropicRequestError);
    expect((own as AnthropicRequestError).errorType).toBe("overloaded_error");
    expect((own as AnthropicRequestError).streamEvent).toBe(true);
  });

  test("a completed tool call is accepted when Claude reports end_turn, in order with its thinking and text", async () => {
    const thinking = { type: "thinking", thinking: "", signature: "" };
    const wire = [
      { type: "message_start", message: response([], null as any) },
      { type: "content_block_start", index: 0, content_block: thinking },
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "thinking_delta", thinking: "Plan" },
      },
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "signature_delta", signature: "sig" },
      },
      { type: "content_block_stop", index: 0 },
      { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Checking." } },
      { type: "content_block_stop", index: 1 },
      {
        type: "content_block_start",
        index: 2,
        content_block: { type: "tool_use", id: "toolu_a", name: "read", input: {} },
      },
      {
        type: "content_block_delta",
        index: 2,
        delta: { type: "input_json_delta", partial_json: '{"path":"a.txt"}' },
      },
      { type: "content_block_stop", index: 2 },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 12 } },
      { type: "message_stop" },
    ];
    const model = new AnthropicMessagesModel(provider, "claude", (async () =>
      stream(wire)) as typeof fetch);
    const done: any = (await collect(model)).at(-1);
    expect(done.type).toBe("response_done");
    expect(done.response.output.map((item: any) => item.type)).toEqual([
      "reasoning",
      "message",
      "function_call",
    ]);
    expect(done.response.output[2]).toMatchObject({
      callId: "toolu_a",
      name: "read",
      arguments: '{"path":"a.txt"}',
      status: "completed",
    });
    expect(done.response.providerData.anthropic).toMatchObject({
      stopReason: "end_turn",
      stopReasonMismatch: true,
    });
    for (const stop of ["end_turn", "stop_sequence"])
      expect(
        anthropicResponse(response([{ type: "tool_use", id: "t", name: "x", input: {} }], stop))
          .output[0],
      ).toMatchObject({ type: "function_call", callId: "t" });
    // An agreeing stop reason carries no marker.
    expect(
      anthropicResponse(response([{ type: "tool_use", id: "t", name: "x", input: {} }], "tool_use"))
        .providerData?.anthropic,
    ).not.toHaveProperty("stopReasonMismatch");
  });

  test("the run executes an end_turn tool call and replays it unchanged with its result", async () => {
    let executions = 0;
    const sent: any[] = [];
    const first = [
      { type: "text", text: "Looking." },
      { type: "tool_use", id: "toolu_1", name: "lookup", input: { key: "hello" } },
    ];
    const model = new AnthropicMessagesModel(provider, "claude", (async (_url, init) => {
      sent.push(JSON.parse(String(init?.body)));
      return new Response(
        JSON.stringify(
          sent.length === 1
            ? response(first, "end_turn")
            : response([{ type: "text", text: "Done" }]),
        ),
      );
    }) as typeof fetch);
    const agent = new Agent({
      name: "Test",
      model,
      tools: [
        tool({
          name: "lookup",
          description: "Lookup",
          parameters: z.object({ key: z.string() }),
          execute: async ({ key }) => {
            executions++;
            return key + " result";
          },
        }),
      ],
    });
    const result = await new Runner({ tracingDisabled: true }).run(agent, "Look it up");
    expect(result.finalOutput).toBe("Done");
    expect(executions).toBe(1);
    expect(sent[1].messages.at(-2)).toEqual({ role: "assistant", content: first });
    expect(sent[1].messages.at(-1).content[0]).toMatchObject({
      type: "tool_result",
      tool_use_id: "toolu_1",
    });
  });

  test("output-limit and paused tool calls are still refused, with the response shape as detail", async () => {
    const { agentRunFailurePayload } =
      await import("../../../apps/worker/src/activities/agent-turn/errors/failure-payload");
    const call = { type: "tool_use", id: "x", name: "run", input: {} };
    for (const stop of ["max_tokens", "pause_turn"]) {
      const model = new AnthropicMessagesModel(provider, "claude", (async () =>
        Response.json(response([{ type: "text", text: "Hi" }, call], stop), {
          headers: { "request-id": "req_stop" },
        })) as typeof fetch);
      let error: any;
      try {
        await model.getResponse(request());
      } catch (caught) {
        error = caught;
      }
      expect(error?.message).toBe("Claude tool call did not finish with tool_use");
      expect(agentRunFailurePayload(error)).toMatchObject({
        error: "Claude tool call did not finish with tool_use",
        detail: `stop_reason ${stop}; blocks text, tool_use`,
        // A pause is refused while building its continuation, which has no request ID.
        ...(stop === "max_tokens" ? { requestId: "req_stop" } : {}),
      });
    }
  });

  test("arguments that are no JSON object reach the model as an error, and replay the same every time", async () => {
    const written = ['{"key": "hel', '["hello"]', '"hello"'];
    const sent: any[] = [];
    let executions = 0;
    const call = (raw: string, index: number) => [
      { type: "message_start", message: response([], null as any) },
      {
        type: "content_block_start",
        index: 0,
        content_block: { type: "tool_use", id: `toolu_${index}`, name: "lookup", input: {} },
      },
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "input_json_delta", partial_json: raw },
      },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 10 } },
      { type: "message_stop" },
    ];
    const model = new AnthropicMessagesModel(provider, "claude", (async (_url, init) => {
      sent.push(JSON.parse(String(init?.body)));
      const raw = written[sent.length - 1];
      return stream(
        raw === undefined
          ? events([{ type: "text", text: "Done" }], "end_turn")
          : call(raw, sent.length),
      );
    }) as typeof fetch);
    const agent = new Agent({
      name: "Test",
      model,
      tools: [
        tool({
          name: "lookup",
          description: "Lookup",
          parameters: z.object({ key: z.string() }),
          execute: async () => {
            executions++;
            return "result";
          },
        }),
      ],
    });
    const result = await new Runner({ tracingDisabled: true }).run(agent, "Look it up", {
      stream: true,
    });
    await result.completed;
    expect(result.finalOutput).toBe("Done");
    expect(executions).toBe(0);
    // The stored call keeps what the model wrote.
    expect(
      result.history.flatMap((item: any) => (item.type === "function_call" ? item.arguments : [])),
    ).toEqual(written);
    const calls = (body: any) =>
      body.messages.flatMap((message: any) =>
        message.content.flatMap((block: any) => (block.type === "tool_use" ? [block.input] : [])),
      );
    const inputs = written.map((raw) => ({ _invalid_arguments: raw }));
    // Only the cache markers move from one request to the next.
    const messages = sent.map((body) =>
      JSON.parse(
        JSON.stringify(body.messages, (key, value) =>
          key === "cache_control" ? undefined : value,
        ),
      ),
    );
    for (const [index, body] of sent.entries()) {
      expect(calls(body)).toEqual(inputs.slice(0, index));
      if (index > 0)
        expect(messages[index].slice(0, messages[index - 1].length)).toEqual(messages[index - 1]);
    }
    expect(JSON.stringify(sent.at(-1).messages.at(-1))).toContain("valid JSON");
  });

  test("arguments cut off by the output limit are refused as before, not run or answered", async () => {
    const wire = events([{ type: "tool_use", id: "x", name: "run", input: {} }], "max_tokens");
    wire.splice(2, 0, {
      type: "content_block_delta",
      index: 0,
      delta: { type: "input_json_delta", partial_json: '{"cmd": "ls' },
    } as never);
    const model = new AnthropicMessagesModel(provider, "claude", (async () =>
      stream(wire)) as typeof fetch);
    await expect(collect(model)).rejects.toThrow("Claude tool call did not finish with tool_use");
  });

  test("uses separate key/bearer headers; abort propagates; HTTP failures never retry", async () => {
    for (const auth of ["api-key", "oauth"] as const) {
      let calls = 0;
      const abort = new AbortController();
      const model = new AnthropicMessagesModel(
        {
          ...provider,
          anthropic: {
            auth,
            cacheTtl: "1h",
            maxOutputTokens: 1000,
            streamIdleTimeoutMs: 600000,
            identity: {
              accountUuid: "10000000-0000-4000-8000-000000000001",
              deviceId: "a".repeat(64),
            },
          },
        },
        "claude",
        (async (url, init) => {
          calls++;
          expect(String(url)).toBe(
            "https://api.anthropic.com/v1/messages" + (auth === "oauth" ? "?beta=true" : ""),
          );
          const headers = new Headers(init?.headers);
          expect(headers.get(auth === "oauth" ? "authorization" : "x-api-key")).toBe(
            auth === "oauth" ? "Bearer test-key" : "test-key",
          );
          expect(headers.has(auth === "oauth" ? "x-api-key" : "authorization")).toBe(false);
          expect(init?.signal).toBe(abort.signal);
          return new Response("secret upstream body", { status: 429 });
        }) as typeof fetch,
      );
      await expect(model.getResponse({ ...request(), signal: abort.signal })).rejects.toThrow(
        "HTTP 429",
      );
      expect(calls).toBe(1);
    }
  });

  test("native catalog routing and history projection never use Chat conversion", async () => {
    const settings = testSettings({
      modelProvidersJson: JSON.stringify([
        {
          id: "claude",
          api: "anthropic-messages",
          baseUrl: provider.baseUrl,
          apiKey: "test",
          anthropic: { cacheTtl: "1h" },
          models: [{ id: "claude/test", upstreamModelId: "claude-test" }],
        },
      ]),
    });
    const model = await new MultiProviderModelProvider(settings).getModel("claude/test");
    expect(model).toBeInstanceOf(AnthropicMessagesModel);
    expect(configuredProviders(settings).find((p) => p.id === "claude")?.anthropic?.cacheTtl).toBe(
      "1h",
    );
    const history = [{ type: "message", role: "developer", content: "policy" }];
    expect(projectHistoryForProvider(history, "anthropic-messages")[0]!.role).toBe("system");
    expect(history[0]!.role).toBe("developer");
    expect(() =>
      projectHistoryForProvider([{ type: "compaction" }], "anthropic-messages"),
    ).toThrow();
    expect(isModelCallFetch("https://api.anthropic.com/v1/messages?beta=true")).toBe(true);
  });

  test("existing Agents SDK executes a tool once and supplies its result on the next call", async () => {
    let executions = 0;
    const sent: any[] = [];
    const model = new AnthropicMessagesModel(provider, "claude", (async (_url, init) => {
      sent.push(JSON.parse(String(init?.body)));
      return new Response(
        JSON.stringify(
          sent.length === 1
            ? response(
                [{ type: "tool_use", id: "toolu_1", name: "lookup", input: { key: "hello" } }],
                "tool_use",
              )
            : response([{ type: "text", text: "Done" }]),
        ),
      );
    }) as typeof fetch);
    const agent = new Agent({
      name: "Test",
      model,
      tools: [
        tool({
          name: "lookup",
          description: "Lookup",
          parameters: z.object({ key: z.string() }),
          execute: async ({ key }) => {
            executions++;
            return key + " result";
          },
        }),
      ],
    });
    const result = await new Runner({ tracingDisabled: true }).run(agent, "Look it up");
    expect(result.finalOutput).toBe("Done");
    expect(executions).toBe(1);
    expect(sent[1].messages.at(-1).content[0]).toMatchObject({
      type: "tool_result",
      tool_use_id: "toolu_1",
    });
  });
});

test("streamed namespaced tool names map back to the SDK's original identity", async () => {
  const req = request();
  req.tools = [
    {
      type: "function",
      name: "read",
      namespace: "workspace.files",
      description: "Read",
      parameters: { type: "object", properties: {} },
      strict: false,
    },
  ];
  const body = buildAnthropicRequest(req, "claude", provider, true);
  const model = new AnthropicMessagesModel(provider, "claude", (async () =>
    stream(
      events(
        [{ type: "tool_use", id: "toolu_1", name: body.tools[0].name, input: {} }],
        "tool_use",
      ),
    )) as typeof fetch);
  const result: any = (await collect(model, req)).at(-1);
  expect(result.response.output[0]).toMatchObject({ name: "read", namespace: "workspace.files" });
});

test("HTTP context overflow exposes a typed recovery signal without echoing input", async () => {
  const model = new AnthropicMessagesModel(
    provider,
    "claude",
    (async () =>
      new Response(
        JSON.stringify({
          error: {
            type: "invalid_request_error",
            message: "prompt is too long: private user text",
          },
        }),
        { status: 400 },
      )) as typeof fetch,
  );
  try {
    await model.getResponse(request());
    throw new Error("expected failure");
  } catch (error: any) {
    expect(error.code).toBe("context_length_exceeded");
    expect(error.message).not.toContain("private user text");
  }
});

test.each([false, true])(
  "model suspension is a permission rejection (stream=%s)",
  async (streamed) => {
    const model = new AnthropicMessagesModel(
      provider,
      "claude-test",
      (async () =>
        new Response(
          JSON.stringify({
            error: {
              type: "permission_error",
              message:
                'model: "claude-test" is suspended for this organization until 2031-04-05T06:07:08Z',
              details: { error_code: "model_access_suspended", private: "synthetic-private-value" },
            },
          }),
          {
            status: 403,
            headers: { "request-id": "req_synthetic_suspended", "retry-after": "3600" },
          },
        )) as typeof fetch,
    );
    const error = await (streamed ? collect(model) : model.getResponse(request())).catch((e) => e);
    expect(error).toBeInstanceOf(AnthropicProviderRejection);
    expect(error).toMatchObject({
      status: 403,
      code: "anthropic_model_access_suspended",
      request_id: "req_synthetic_suspended",
      suspendedUntil: "2031-04-05T06:07:08.000Z",
      headers: { "retry-after": "3600" },
    });
    expect(error.message).toContain("2031-04-05 06:07:08 UTC");
    expect(error.message).not.toContain("expired");
    expect(JSON.stringify(error)).not.toContain("synthetic-private-value");
  },
);

test.each([
  'model: "claude-test" is suspended for this organization until 2031-02-30T06:07:08Z',
  'model: "claude-test" is suspended for this organization until 2031-04-05T06:07:08Z synthetic-private-value',
  "synthetic-private-value",
])("suspension diagnostics do not echo malformed or arbitrary details: %s", async (message) => {
  const model = new AnthropicMessagesModel(
    provider,
    "claude-test",
    (async () =>
      new Response(
        JSON.stringify({
          error: {
            type: "permission_error",
            message,
            details: { error_code: "model_access_suspended" },
          },
        }),
        { status: 403 },
      )) as typeof fetch,
  );
  const error = await model.getResponse(request()).catch((e) => e);
  expect(error).toMatchObject({ status: 403, code: "anthropic_model_access_suspended" });
  expect(error.suspendedUntil).toBeUndefined();
  expect(error.message).not.toContain("2031-");
  expect(error.message).not.toContain("synthetic-private-value");
});

test.each([
  "{truncated",
  JSON.stringify({
    error: {
      type: "permission_error",
      message: "synthetic-private-value",
    },
  }),
])("other HTTP 403 failures remain permission errors without echoed text", async (detail) => {
  const model = new AnthropicMessagesModel(
    provider,
    "claude-test",
    (async () => new Response(detail, { status: 403 })) as typeof fetch,
  );
  const error = await model.getResponse(request()).catch((e) => e);
  expect(error).toMatchObject({
    status: 403,
    code: "anthropic_permission_denied",
    subscriptionHttpPermissionRefusal: false,
  });
  expect(error.message).toContain("permissions");
  expect(error.message).not.toContain("synthetic-private-value");
});

test("subscription stream and non-generic HTTP failures don't prove an account refusal", async () => {
  const subscription = {
    ...provider,
    anthropic: {
      auth: "oauth" as const,
      identity: { accountUuid: "10000000-0000-4000-8000-000000000001", deviceId: "d".repeat(64) },
      cacheTtl: "5m" as const,
      maxOutputTokens: 32_000,
      streamIdleTimeoutMs: 600_000,
    },
  };
  const model = new AnthropicMessagesModel(subscription, "claude-test", (async () =>
    stream([{ type: "error", error: { type: "permission_error" } }])) as typeof fetch);
  await expect(collect(model)).rejects.toMatchObject({
    status: 403,
    code: "anthropic_permission_denied",
    subscriptionHttpPermissionRefusal: false,
  });
  const denied = new AnthropicMessagesModel(
    subscription,
    "claude-test",
    (async () => new Response("Non-Anthropic 403", { status: 403 })) as typeof fetch,
  );
  await expect(denied.getResponse(request())).rejects.toMatchObject({
    code: "anthropic_permission_denied",
    subscriptionHttpPermissionRefusal: false,
  });
});

test("SSE permission errors preserve the model suspension", async () => {
  const model = new AnthropicMessagesModel(provider, "claude-test", (async () =>
    stream([
      {
        type: "error",
        error: {
          type: "permission_error",
          message:
            'model: "claude-test" is suspended for this organization until 2031-04-05T06:07:08Z',
          details: { error_code: "model_access_suspended" },
        },
      },
    ])) as typeof fetch);
  await expect(collect(model)).rejects.toMatchObject({
    status: 403,
    code: "anthropic_model_access_suspended",
    request_id: "req_test",
  });
});

test("an empty refusal is a terminal policy rejection in the JSON response", async () => {
  const model = new AnthropicMessagesModel(provider, "claude-test", (async () =>
    Response.json(
      {
        ...response([], "refusal"),
        stop_details: {
          type: "refusal",
          category: "synthetic_policy",
          explanation: "synthetic-private-value",
        },
      },
      { headers: { "request-id": "req_synthetic_refusal" } },
    )) as typeof fetch);
  const error = await model.getResponse(request()).catch((e) => e);
  expect(error).toBeInstanceOf(AnthropicProviderRejection);
  expect(error).toMatchObject({
    status: 200,
    code: "content_policy_violation",
    request_id: "req_synthetic_refusal",
  });
  expect(error.message).not.toContain("synthetic-private-value");
  // Kept for the person's own chat, never in what logs or events serialize.
  expect(error.refusal).toEqual({
    category: "synthetic_policy",
    explanation: "synthetic-private-value",
  });
  expect(JSON.stringify(error)).not.toContain("synthetic_policy");
  expect(Object.keys(error)).not.toContain("refusal");
});

test("a structured output that never matched its schema fails with its own error", async () => {
  const { agentRunFailurePayload } =
    await import("../../../apps/worker/src/activities/agent-turn/errors/failure-payload");
  const partial = { type: "text", text: '{"name": "private-partial' };
  const stop = "schema_enforcement_failed";
  const bodies: Record<string, () => Response> = {
    json: () => Response.json(response([partial], stop), { headers: { "request-id": "req_test" } }),
    empty: () => Response.json(response([], stop), { headers: { "request-id": "req_test" } }),
    stream: () => stream(events([partial], stop)),
    // The block that failed its schema can stay open on a stream.
    openBlock: () =>
      stream(events([partial], stop).filter((event: any) => event.type !== "content_block_stop")),
  };
  for (const [name, answer] of Object.entries(bodies)) {
    let requests = 0;
    const model = new AnthropicMessagesModel(provider, "claude-opus-5-6", (async () => {
      requests++;
      return answer();
    }) as typeof fetch);
    const req = request();
    req.outputType = {
      type: "json_schema",
      name: "person",
      strict: true,
      schema: {
        type: "object",
        properties: { name: { type: "string" } },
        required: ["name"],
        additionalProperties: false,
      },
    };
    const streamed = name === "stream" || name === "openBlock";
    const error = await (streamed ? collect(model, req) : model.getResponse(req)).catch(
      (caught) => caught,
    );
    expect(error).toBeInstanceOf(AnthropicSchemaEnforcementError);
    expect(error).toMatchObject({
      code: "anthropic_schema_enforcement_failed",
      requestId: "req_test",
      detail: `stop_reason ${stop}; blocks ${name === "empty" ? "none" : "text"}`,
    });
    expect(requests).toBe(1);
    const payload = agentRunFailurePayload(error);
    expect(payload).toMatchObject({
      error: "Claude could not produce output that matches the requested schema",
      code: "anthropic_schema_enforcement_failed",
      retryable: false,
      requestId: "req_test",
    });
    expect(JSON.stringify(payload)).not.toContain("private-partial");
  }
  // Any other unknown stop reason keeps the generic error.
  const other = new AnthropicMessagesModel(provider, "claude-opus-5-6", (async () =>
    Response.json(response([partial], "future_reason"))) as typeof fetch);
  const error = await other.getResponse(request()).catch((caught) => caught);
  expect(error).not.toBeInstanceOf(AnthropicSchemaEnforcementError);
  expect(error.message).toBe("Claude response did not finish: future_reason");
});

test.each([false, true])(
  "an answer that reached the end of the context window is an overflow (stream=%s)",
  async (streamed) => {
    const stop = "model_context_window_exceeded";
    for (const content of [[], [{ type: "text", text: "private-partial" }]]) {
      let requests = 0;
      const model = new AnthropicMessagesModel(provider, "claude-opus-5-6", (async () => {
        requests++;
        return streamed ? stream(events(content, stop)) : Response.json(response(content, stop));
      }) as typeof fetch);
      const error = await (
        streamed ? collect(model, request()) : model.getResponse(request())
      ).catch((caught) => caught);
      expect(error).toBeInstanceOf(AnthropicContextWindowError);
      expect(error.message).not.toContain("private-partial");
      expect(classifyModelProviderFailure(error)).toMatchObject({
        failureClass: "context_overflow",
      });
      expect(requests).toBe(1);
    }
  },
);

test.each([true, false])(
  "a tool call cut off by the context window is an overflow (block closed=%s)",
  async (closed) => {
    const [start, open, close, , stop] = events(
      [{ type: "tool_use", id: "toolu_cut", name: "write", input: {} }],
      "model_context_window_exceeded",
    );
    const model = new AnthropicMessagesModel(provider, "claude-opus-5-6", (async () =>
      stream([
        start,
        open,
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "input_json_delta", partial_json: '{"path":"private-partial' },
        },
        ...(closed ? [close] : []),
        {
          type: "message_delta",
          delta: { stop_reason: "model_context_window_exceeded" },
          usage: { output_tokens: 9 },
        },
        stop,
      ])) as typeof fetch);
    const error = await collect(model, request()).catch((caught) => caught);
    expect(error).toBeInstanceOf(AnthropicContextWindowError);
    expect(JSON.stringify(error)).not.toContain("private-partial");
    expect(classifyModelProviderFailure(error)).toMatchObject({
      failureClass: "context_overflow",
    });
  },
);

test.each([false, true])(
  "the Agents SDK cannot execute a tool from refused output (stream=%s)",
  async (streamed) => {
    let requests = 0;
    let executions = 0;
    const block = { type: "tool_use", id: "toolu_synthetic", name: "act", input: {} };
    const model = new AnthropicMessagesModel(provider, "claude-test", (async () => {
      requests++;
      return streamed
        ? stream(events([block], "refusal"))
        : Response.json(response([block], "refusal"));
    }) as typeof fetch);
    const agent = new Agent({
      name: "Test",
      model,
      tools: [
        tool({
          name: "act",
          description: "Synthetic action",
          parameters: z.object({}),
          execute: async () => {
            executions++;
            return "synthetic result";
          },
        }),
      ],
    });
    const runner = new Runner({ tracingDisabled: true });
    const execute = async () => {
      if (streamed) {
        const run = await runner.run(agent, "Run the synthetic tool", { stream: true });
        for await (const event of run) {
          void event;
        }
      } else await runner.run(agent, "Run the synthetic tool");
    };
    await expect(execute()).rejects.toBeInstanceOf(AnthropicProviderRejection);
    expect(requests).toBe(1);
    expect(executions).toBe(0);
  },
);

test.each([false, true])(
  "a streamed refusal stops even when completion or cleanup stalls (%s)",
  async (stalledCleanup) => {
    const frames = [
      { type: "message_start", message: response([], null as any) },
      {
        type: "message_delta",
        delta: {
          stop_reason: "refusal",
          stop_details: {
            type: "refusal",
            explanation: "synthetic-private-value",
          },
        },
        usage: { output_tokens: 0 },
      },
    ];
    let cancelled = false;
    const model = new AnthropicMessagesModel(
      provider,
      "claude-test",
      (async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode(
                  frames.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""),
                ),
              );
            },
            cancel() {
              cancelled = true;
              if (stalledCleanup) return new Promise<void>(() => {});
            },
          }),
          { headers: { "request-id": "req_synthetic_refusal" } },
        )) as typeof fetch,
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Terminal refusal did not settle")), 1000);
    });
    try {
      await expect(Promise.race([collect(model), deadline])).rejects.toMatchObject({
        status: 200,
        code: "content_policy_violation",
        request_id: "req_synthetic_refusal",
        refusal: { category: null, explanation: "synthetic-private-value" },
      });
    } finally {
      clearTimeout(timer);
    }
    expect(cancelled).toBe(true);
  },
  1000,
);

test("stream idle timeout cancels the body without accepting a partial response", async () => {
  let cancelled = false;
  const model = new AnthropicMessagesModel(
    {
      ...provider,
      anthropic: {
        auth: "api-key",
        cacheTtl: "off",
        maxOutputTokens: 100,
        streamIdleTimeoutMs: 10,
      },
    },
    "claude",
    (async () =>
      new Response(
        new ReadableStream({
          cancel() {
            cancelled = true;
          },
        }),
      )) as typeof fetch,
  );
  await expect(collect(model)).rejects.toThrow("timed out");
  expect(cancelled).toBe(true);
});

test("stalled HTTP error diagnostics and cleanup preserve the known failure", async () => {
  let cancelled = false;
  const model = new AnthropicMessagesModel(
    { ...provider, anthropic: { streamIdleTimeoutMs: 10 } },
    "claude",
    (async () =>
      new Response(
        new ReadableStream({
          cancel() {
            cancelled = true;
            return new Promise<void>(() => {});
          },
        }),
        { status: 429, headers: { "request-id": "req_stalled", "retry-after": "7" } },
      )) as typeof fetch,
  );
  await expect(collect(model)).rejects.toMatchObject({
    status: 429,
    code: "anthropic_http_error",
    request_id: "req_stalled",
    headers: { "retry-after": "7" },
  });
  expect(cancelled).toBe(true);
}, 1000);

test("failed HTTP diagnostic reads do not replace status with a transport error", async () => {
  const model = new AnthropicMessagesModel(
    provider,
    "claude",
    (async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.error(new Error("private transport detail"));
          },
        }),
        { status: 503, headers: { "request-id": "req_failed_body", "retry-after": "2" } },
      )) as typeof fetch,
  );
  await expect(model.getResponse(request())).rejects.toMatchObject({
    status: 503,
    request_id: "req_failed_body",
    headers: { "retry-after": "2" },
    message: "Claude request failed (HTTP 503)",
  });
});

test("caller abort interrupts HTTP diagnostics even when transport cleanup stalls", async () => {
  const abort = new AbortController();
  const reason = new Error("caller stopped request");
  let cancelled = false;
  const model = new AnthropicMessagesModel(
    provider,
    "claude",
    (async () =>
      new Response(
        new ReadableStream(
          {
            pull() {
              abort.abort(reason);
            },
            cancel() {
              cancelled = true;
              return new Promise<void>(() => {});
            },
          },
          { highWaterMark: 0 },
        ),
        { status: 429 },
      )) as typeof fetch,
  );
  await expect(model.getResponse({ ...request(), signal: abort.signal })).rejects.toBe(reason);
  expect(cancelled).toBe(true);
}, 1000);

test("native title and compaction calls handle output limits without accepting incomplete summaries", async () => {
  const { generateSessionTitle, summarizeForCompaction } = await import("../src/index");
  let stop = "end_turn";
  const streamed: unknown[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (req) => {
      expect(new URL(req.url).pathname).toBe("/v1/messages");
      const body = (await req.json()) as Record<string, unknown>;
      const blocks = [{ type: "text", text: "Fix native stream truncat" }];
      // Only the checkpoint is streamed; a title is short.
      streamed.push(body.stream);
      return body.stream ? stream(events(blocks, stop)) : Response.json(response(blocks, stop));
    },
  });
  try {
    const native = { ...provider, baseUrl: `http://127.0.0.1:${server.port}/v1` };
    const history = [{ type: "message", role: "user", content: "Repair streaming" }];
    const client = {} as any;
    expect(
      await summarizeForCompaction(testSettings(), history, {
        provider: native,
        client,
        model: "claude-test",
      }),
    ).toBe("Fix native stream truncat");
    stop = "max_tokens";
    // A summary cut off at the output limit is unusable, like a Chat
    // Completions `length` finish, rather than a provider failure.
    await expect(
      summarizeForCompaction(testSettings(), history, {
        provider: native,
        client,
        model: "claude-test",
      }),
    ).rejects.toBeInstanceOf(EmptyCompactionSummaryError);
    const title = await generateSessionTitle(testSettings(), "Repair streaming", {
      provider: native,
      client,
      modelName: "claude-test",
    });
    expect(title.title).toBe("Fix native stream");
    expect(streamed).toEqual([true, true, false]);
    expect(history).toEqual([{ type: "message", role: "user", content: "Repair streaming" }]);
  } finally {
    server.stop(true);
  }
});

test("forced tool selection suppresses incompatible adaptive thinking", () => {
  const req = request();
  req.tools = [
    {
      type: "function",
      name: "lookup",
      description: "lookup",
      parameters: { type: "object", properties: {} },
      strict: false,
    },
  ];
  req.modelSettings = {
    toolChoice: "required",
    reasoning: { effort: "high" },
    parallelToolCalls: false,
  };
  const body = buildAnthropicRequest(req, "claude-test", provider, false);
  expect(body.tool_choice).toEqual({ type: "any", disable_parallel_tool_use: true });
  expect(body.thinking).toBeUndefined();
});

test("HTTP and SSE rate limits preserve retry timing without leaking response data", async () => {
  const { providerRetryAfterMs } =
    await import("../../../apps/worker/src/activities/agent-turn/errors/provider-errors");
  for (const streamed of [false, true]) {
    const headers = { "retry-after": "120", "set-cookie": "private-cookie" };
    const model = new AnthropicMessagesModel(provider, "claude-test", (async () =>
      streamed
        ? new Response(
            stream([
              {
                type: "error",
                error: { type: "rate_limit_error", message: "private-provider-message" },
              },
            ]).body,
            { headers },
          )
        : new Response(
            JSON.stringify({
              error: { type: "rate_limit_error", message: "private-provider-message" },
            }),
            { status: 429, headers },
          )) as typeof fetch);
    let error: any;
    try {
      if (streamed) {
        for await (const _ of model.getStreamedResponse(request())) {
        }
      } else await model.getResponse(request());
    } catch (e) {
      error = e;
    }
    expect(error.status).toBe(429);
    expect(providerRetryAfterMs(error)).toBe(120000);
    expect(JSON.stringify(error)).not.toContain("private");
  }
});

test("malformed completed responses cannot create duplicate tools or unsigned thinking", () => {
  const call = { type: "tool_use", id: "same", name: "lookup", input: {} };
  expect(() => anthropicResponse(response([call, call], "tool_use"))).toThrow("Duplicate");
  // tool_use with no call is an ordinary (here empty) reply, marked as a mismatch.
  const noCall = anthropicResponse(response([{ type: "text", text: "Done" }], "tool_use"));
  expect(noCall.output).toMatchObject([{ type: "message", status: "completed" }]);
  expect(noCall.providerData?.anthropic).toMatchObject({ stopReasonMismatch: true });
  expect(anthropicResponse(response([], "tool_use")).output).toEqual([]);
  expect(() => anthropicResponse(response([{ type: "thinking", thinking: "hello" }]))).toThrow(
    "signature",
  );
  expect(() => anthropicResponse(response([{ type: "text", text: null }]))).toThrow(
    "response text",
  );
});

test("forced namespaced tools use their wire name and ambiguous identities fail locally", () => {
  const req = request();
  req.tools = [
    {
      type: "function",
      name: "lookup",
      namespace: "catalog",
      description: "lookup",
      parameters: { type: "object", properties: {} },
      strict: false,
    },
  ];
  req.modelSettings = { toolChoice: "lookup" };
  const body = buildAnthropicRequest(req, "claude-test", provider, false);
  expect(body.tool_choice.name).toBe(body.tools[0].name);
  req.tools.push({ ...req.tools[0]!, namespace: "other" } as any);
  expect(() => buildAnthropicRequest(req, "claude-test", provider, false)).toThrow("exactly one");
  req.modelSettings = {};
  req.tools = [req.tools[0]!, req.tools[0]!];
  expect(() => buildAnthropicRequest(req, "claude-test", provider, false)).toThrow("Duplicate");
});

test("stream authentication failures remain permanent rather than becoming retryable server errors", async () => {
  const model = new AnthropicMessagesModel(provider, "claude-test", (async () =>
    stream([
      { type: "error", error: { type: "authentication_error", message: "do not persist" } },
    ])) as typeof fetch);
  let error: any;
  try {
    for await (const _ of model.getStreamedResponse(request())) {
    }
  } catch (e) {
    error = e;
  }
  expect(error.status).toBe(401);
  expect(String(error)).not.toContain("do not persist");
});

test("HTTP and SSE provider type/message reach turn.failed detail without retaining the body or request", async () => {
  const { agentRunFailurePayload } =
    await import("../../../apps/worker/src/activities/agent-turn/errors/failure-payload");
  for (const streamed of [false, true]) {
    const envelope = {
      type: "error",
      error: {
        type: "invalid_request_error",
        message: "messages.2: system must precede assistant",
        request: "private echoed content",
      },
      request: "private body field",
    };
    const model = new AnthropicMessagesModel(provider, "claude", (async () =>
      streamed
        ? new Response(stream([envelope]).body, { headers: { "request-id": "req_invalid" } })
        : Response.json(envelope, {
            status: 400,
            headers: { "request-id": "req_invalid" },
          })) as typeof fetch);
    let error: any;
    try {
      if (streamed) await collect(model, request("private outgoing request"));
      else await model.getResponse(request("private outgoing request"));
    } catch (caught) {
      error = caught;
    }
    expect(error.status).toBe(400);
    const failure = agentRunFailurePayload(error);
    expect(failure).toMatchObject({
      detail: "invalid_request_error: messages.2: system must precede assistant",
      requestId: "req_invalid",
      retryable: false,
    });
    expect(JSON.stringify(failure)).not.toContain("private");
    expect(error.message).not.toContain("system must precede");
    expect(JSON.stringify(error)).not.toContain("system must precede");
  }
});

test("provider diagnostics are UTF-8 bounded and malformed/non-JSON bodies retain status only", async () => {
  const { agentRunFailurePayload } =
    await import("../../../apps/worker/src/activities/agent-turn/errors/failure-payload");
  for (const body of [
    JSON.stringify({ error: { type: "invalid_request_error", message: "💥".repeat(4000) } }),
    "private HTML error",
    '{"error":',
  ]) {
    const model = new AnthropicMessagesModel(
      provider,
      "claude",
      (async () => new Response(body, { status: 400 })) as typeof fetch,
    );
    let error: any;
    try {
      await model.getResponse(request());
    } catch (caught) {
      error = caught;
    }
    const failure = agentRunFailurePayload(error);
    expect(failure.code).toBe("anthropic_http_error");
    expect(failure.retryable).toBe(false);
    if (body.startsWith('{"error":{"')) {
      expect(Buffer.byteLength(failure.detail!)).toBeLessThanOrEqual(4096);
      expect(failure.detail).toEndWith("… [truncated]");
      expect(failure.detail).not.toContain("\ufffd");
    } else expect(failure.detail).toBeUndefined();
  }
});

test.each([
  ["Console API key", "sk-ant-api03-synthetic"],
  ["personal key", "sk-ant-usr-synthetic"],
  ["service-account key", "sk-ant-svc-synthetic"],
  ["future key kind", "sk-ant-new07-synthetic"],
])(
  "an Anthropic API connection sends a %s as x-api-key and reports its rejection cleanly",
  async (_label, apiKey) => {
    let sent: Headers | undefined;
    const model = new AnthropicMessagesModel(
      {
        ...provider,
        apiKey,
        anthropic: {
          auth: "api-key",
          cacheTtl: "5m",
          maxOutputTokens: 1000,
          streamIdleTimeoutMs: 600000,
        },
      },
      "claude",
      (async (_url, init) => {
        sent = new Headers(init?.headers);
        return Response.json(
          { type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } },
          { status: 401 },
        );
      }) as typeof fetch,
    );
    const failure = await model.getResponse(request()).catch((error: unknown) => error);
    expect(sent?.get("x-api-key")).toBe(apiKey);
    expect(sent?.has("authorization")).toBe(false);
    expect(sent?.get("anthropic-beta") ?? "").not.toContain("oauth");
    expect(failure).toMatchObject({
      status: 401,
      subscription: false,
      message:
        "Claude credentials expired or were revoked. Replace the key or setup token in Models.",
    });
  },
);
