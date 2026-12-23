import { expect, test } from "bun:test";
import type { ModelRequest } from "@openai/agents";
import { AnthropicMessagesModel } from "../src/anthropic-messages";
import { buildAnthropicRequest } from "../src/anthropic-messages/request";
import { FOLDED_SYSTEM_TEXT } from "../src/anthropic-messages/system-messages";
import type { ResolvedModelProvider } from "@opengeni/config";

const project = (input: ModelRequest["input"], stream: boolean, model = "claude-opus-5-5") =>
  buildAnthropicRequest(
    {
      input,
      systemInstructions: "Base instructions",
      modelSettings: {},
      tools: [],
      handoffs: [],
      outputType: "text",
      tracing: false,
    },
    model,
    {},
    stream,
  );

test.each([false, true])(
  "machine-only continuation keeps system authority and prior assistant output (stream=%s)",
  (stream) => {
    const input: ModelRequest["input"] = [
      { role: "user", content: "Task" },
      { role: "assistant", content: "Prior answer" },
      { role: "system", content: "First update" },
      { role: "system", content: "Second update" },
    ];
    const original = JSON.stringify(input);
    const body = project(input, stream);
    expect(body.messages.map((message: any) => message.role)).toEqual([
      "user",
      "assistant",
      "user",
      "system",
    ]);
    expect(body.messages[1].content).toEqual([{ type: "text", text: "Prior answer" }]);
    expect(body.messages[2].content[0].text).toBe(
      "Opengeni continuation (machine-origin input; no new human message).",
    );
    expect(body.messages[3].content.map((block: any) => block.text)).toEqual([
      "First update",
      "Second update",
    ]);
    expect(body.messages.at(-1).role).toBe("system");
    expect(JSON.stringify(input)).toBe(original);
  },
);

test("a real next user input anchors the system phase without a continuation marker", () => {
  const body = project(
    [
      { role: "user", content: "Task" },
      { role: "assistant", content: "Prior answer" },
      { role: "system", content: "Update" },
      { role: "user", content: "Next request" },
    ],
    false,
  );
  expect(body.messages.map((message: any) => message.role)).toEqual([
    "user",
    "assistant",
    "user",
    "system",
  ]);
  expect(body.messages[2].content.map((block: any) => block.text)).toEqual(["Next request"]);
});

test("repeated machine continuations preserve assistant boundaries and exact system order", () => {
  const body = project(
    [
      { role: "user", content: "Task" },
      { role: "assistant", content: "First answer" },
      { role: "system", content: "First update" },
      { role: "assistant", content: "Second answer" },
      { role: "system", content: "Second update" },
    ],
    true,
  );
  expect(body.messages.map((message: any) => message.role)).toEqual([
    "user",
    "assistant",
    "user",
    "system",
    "assistant",
    "user",
    "system",
  ]);
  expect(body.messages[3].content[0].text).toBe("First update");
  expect(body.messages[4].content[0].text).toBe("Second answer");
  expect(body.messages[6].content[0].text).toBe("Second update");
});

test("a missing tool result still fails before a continuation is projected", () => {
  expect(() =>
    project(
      [
        { role: "user", content: "Task" },
        { type: "function_call", name: "lookup", callId: "call_test", arguments: "{}" },
        { role: "system", content: "Update" },
      ],
      true,
    ),
  ).toThrow("tool results are missing");
});

// Models without mid-conversation system messages refuse any `role: "system"`
// message with HTTP 400 ("role 'system' is not supported on this model").
const withoutSystemRole = [
  "claude-sonnet-4-6",
  "claude-opus-4-6",
  "claude-opus-4-7",
  "claude-sonnet-5",
  "claude-haiku-4-5-20251001",
  "eu.anthropic.claude-sonnet-4-6",
  "global.anthropic.claude-haiku-4-5-20251001-v1:0",
  "arn:aws:bedrock:eu-north-1:123456789012:inference-profile/eu.anthropic.claude-sonnet-4-6",
  "arn:aws:bedrock:eu-north-1:123456789012:application-inference-profile/abc123",
  "anthropic.claude-opus-4-5-20251101-v1:0",
  "claude-test",
];

test.each(withoutSystemRole)(
  "%s receives mid-conversation system blocks at the end of the user turn",
  (model) => {
    const thinking = { type: "thinking", thinking: "Thought", signature: "signature" };
    const input: ModelRequest["input"] = [
      { role: "user", content: "Task" },
      { type: "reasoning", content: [], providerData: { anthropic: { block: thinking } } },
      { type: "function_call", name: "lookup", callId: "call_1", arguments: "{}" },
      { role: "system", content: "Tool phase update" },
      { type: "function_call_result", name: "lookup", callId: "call_1", output: "Result" },
      { role: "assistant", content: "Prior answer" },
      { role: "system", content: "Background command finished" },
    ];
    const original = JSON.stringify(input);
    const body = project(input, true, model);
    expect(body.messages.map((message: any) => message.role)).toEqual([
      "user",
      "assistant",
      "user",
      "assistant",
      "user",
    ]);
    expect(body.messages[1].content[0]).toEqual(thinking);
    // Tool results stay first in their user turn; the update follows them.
    expect(body.messages[2].content.map((block: any) => block.type)).toEqual([
      "tool_result",
      "text",
      "text",
    ]);
    expect(body.messages[2].content.slice(1).map((block: any) => block.text)).toEqual([
      FOLDED_SYSTEM_TEXT,
      "Tool phase update",
    ]);
    // After the model's own reply the update is the machine-only user turn.
    expect(body.messages[4].content.map((block: any) => block.text)).toEqual([
      FOLDED_SYSTEM_TEXT,
      "Background command finished",
    ]);
    expect(JSON.stringify(input)).toBe(original);
  },
);

test.each(withoutSystemRole.slice(0, 3))(
  "%s keeps the folded prefix byte-identical on the next turn",
  (model) => {
    const first: ModelRequest["input"] = [
      { role: "user", content: "Task" },
      { role: "assistant", content: "Started a command" },
      { role: "system", content: "Command finished" },
    ];
    const before = project(first, true, model);
    const after = project(
      [
        ...first,
        { role: "assistant", content: "Read the result" },
        { role: "user", content: "Next request" },
        { role: "system", content: "Recovery notice" },
      ],
      true,
      model,
    );
    const strip = (messages: any[]) =>
      JSON.parse(JSON.stringify(messages), (key, value) =>
        key === "cache_control" ? undefined : value,
      );
    expect(strip(after.messages.slice(0, before.messages.length))).toEqual(strip(before.messages));
    expect(after.system).toEqual(before.system);
  },
);

test.each([
  "claude-opus-5-5",
  "claude-sonnet-5-5",
  "claude-haiku-5-5",
  "claude-opus-4-8",
  "global.anthropic.claude-opus-4-8",
])("%s keeps mid-conversation system messages as system", (model) => {
  const body = project(
    [
      { role: "user", content: "Task" },
      { role: "assistant", content: "Prior answer" },
      { role: "system", content: "Update" },
    ],
    false,
    model,
  );
  expect(body.messages.map((message: any) => message.role)).toEqual([
    "user",
    "assistant",
    "user",
    "system",
  ]);
});

test("a session already broken by a system message continues on Sonnet 4.6 without the beta", async () => {
  const provider = {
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
  } as ResolvedModelProvider;
  let sent: { headers: Headers; body: any } | undefined;
  const model = new AnthropicMessagesModel(provider, "claude-sonnet-4-6", (async (
    _url: unknown,
    init?: RequestInit,
  ) => {
    sent = { headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) };
    return new Response(
      JSON.stringify({
        id: "msg_test",
        type: "message",
        role: "assistant",
        content: [{ type: "text", text: "Continued" }],
        stop_reason: "end_turn",
        usage: { input_tokens: 2, output_tokens: 1 },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch);
  // The stored history of a turn that failed: the update after the reply.
  const response = await model.getResponse({
    input: [
      { role: "user", content: "Run the build in the background" },
      { role: "assistant", content: "Started it" },
      { role: "system", content: "Background command finished" },
      { role: "user", content: "Any news?" },
    ],
    systemInstructions: "Base instructions",
    modelSettings: {},
    tools: [],
    handoffs: [],
    outputType: "text",
    tracing: false,
  } as ModelRequest);
  expect((response.output[0] as any).content[0].text).toBe("Continued");
  expect(sent!.body.messages.some((message: any) => message.role === "system")).toBe(false);
  expect(sent!.headers.get("anthropic-beta") ?? "").not.toContain("mid-conversation-system");
  expect(sent!.body.messages.at(-1).content.map((block: any) => block.text)).toEqual([
    FOLDED_SYSTEM_TEXT,
    "Background command finished",
    "Any news?",
  ]);
});
