import { describe, expect, test } from "bun:test";
import { type MCPServer, type ModelRequest, setTracingDisabled } from "@openai/agents";
import type { ResolvedModelProvider } from "@opengeni/config";
import { testSettings } from "@opengeni/testing/settings";
import { AnthropicMessagesModel } from "../src/anthropic-messages";
import {
  CUT_OFF_ARGUMENTS,
  CUT_OFF_NOTICE,
  isCutOffToolCall,
  withCutOffToolCallRecovery,
} from "../src/cut-off-tool-call";
import {
  buildOpenGeniAgent,
  prefixedMcpToolName,
  prepareAgentTools,
  runAgentStream,
  type UnsuccessfulModelResponse,
} from "../src/index";
import { modelTerminalResponseFromSdkEvent } from "../src/run-events";
import { withModelCallLifecycle } from "../src/model-call-lifecycle";
import { PREEMPTION_GRACE_MS, streamWithPreemption } from "../src/model-preemption";
import {
  CUT_OFF_LIMIT,
  seedToolFailureLoopGuard,
  toolFailureStopMessage,
} from "../src/tool-failure-loop-guard";

// Claude responses that reach `message_stop` before they are whole: a block
// never closed, no final `message_delta`, or an output limit in a response
// with tool calls. None of its calls may run, the turn goes on, and a caller
// that cannot answer them still gets a failure that says what happened.

setTracingDisabled(true);

const PRIVATE = "PRIVATE-PATCH-TEXT";
const provider: ResolvedModelProvider = {
  id: "claude",
  label: "Claude",
  kind: "api-key",
  api: "anthropic-messages",
  wireProfile: "openai",
  builtin: false,
  baseUrl: "https://claude.invalid/v1",
  apiKey: "test-key",
  credentialSource: { kind: "deployment", mechanism: "api_key" },
  billing: { upstreamPayer: "deployment", metering: "external" },
};

type Block = {
  block: Record<string, unknown>;
  deltas?: Record<string, unknown>[];
  open?: true;
};
const text = (value: string, open?: true): Block => ({
  block: { type: "text", text: "" },
  deltas: [{ type: "text_delta", text: value }],
  ...(open ? { open } : {}),
});
const thinking = (value: string, open?: true): Block => ({
  block: { type: "thinking", thinking: "", signature: "" },
  deltas: [
    { type: "thinking_delta", thinking: value },
    ...(open ? [] : [{ type: "signature_delta", signature: "c2lnbmVk" }]),
  ],
  ...(open ? { open } : {}),
});
const call = (id: string, name: string, json: string, open?: true): Block => ({
  block: { type: "tool_use", id, name, input: {} },
  deltas: [{ type: "input_json_delta", partial_json: json }],
  ...(open ? { open } : {}),
});
/** A call of `write` that stops in the middle of its arguments. */
const cutCall = (id: string, name = "write", open = true) =>
  call(id, name, `{"text":"${PRIVATE}`, open || undefined);

/** One streamed Claude response; `stop` null leaves out the final message_delta. */
function sse(id: string, blocks: Block[], stop: string | null) {
  const frames = [
    {
      type: "message_start",
      message: {
        id,
        type: "message",
        role: "assistant",
        content: [],
        stop_reason: null,
        usage: { input_tokens: 40, output_tokens: 1 },
      },
    },
    ...blocks.flatMap(({ block, deltas = [], open }, index) => [
      { type: "content_block_start", index, content_block: block },
      ...deltas.map((delta) => ({ type: "content_block_delta", index, delta })),
      ...(open ? [] : [{ type: "content_block_stop", index }]),
    ]),
    ...(stop
      ? [{ type: "message_delta", delta: { stop_reason: stop }, usage: { output_tokens: 9 } }]
      : []),
    { type: "message_stop" },
  ];
  return new Response(
    frames.map((frame) => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream", "request-id": `req_${id}` } },
  );
}

const request = (tools: string[] = ["write"]): ModelRequest => ({
  input: "Hello",
  modelSettings: {},
  tools: tools.map((name) => ({
    type: "function" as const,
    name,
    description: name,
    parameters: {
      type: "object" as const,
      properties: {},
      required: [],
      additionalProperties: true,
    },
    strict: false,
  })),
  handoffs: [],
  outputType: "text",
  tracing: false,
});

async function respond(blocks: Block[], stop: string | null, recover: boolean) {
  const reports: unknown[] = [];
  const model = new AnthropicMessagesModel(provider, "claude-opus-5-5", (async () =>
    sse("msg", blocks, stop)) as unknown as typeof fetch);
  const sent = recover ? withCutOffToolCallRecovery(request()) : request();
  const events: any[] = [];
  let error: any;
  try {
    await withModelCallLifecycle(
      { onCutOffToolCall: (report) => reports.push(report) },
      async () => {
        for await (const event of model.getStreamedResponse(sent)) events.push(event);
      },
    );
  } catch (caught) {
    error = caught;
  }
  return {
    events,
    error,
    reports,
    done: events.find((event) => event.type === "response_done")?.response,
  };
}

describe("a caller that cannot answer a cut-off call", () => {
  test("an unfinished tool call fails and says what the response held, never its content", async () => {
    const { error, done } = await respond([thinking("Plan"), cutCall("toolu_1")], null, false);
    expect(done).toBeUndefined();
    expect(error).toMatchObject({
      code: "anthropic_protocol_error",
      message: "Claude response ended before its blocks completed",
      detail: "stop_reason none; final message_delta no; blocks thinking closed, tool_use open",
      requestId: "req_msg",
    });
    expect(JSON.stringify({ ...error, message: error.message })).not.toContain(PRIVATE);
  });

  test.each([
    ["an open text block", [text("Half a sen", true)], "end_turn", "yes; blocks text open"],
    ["an open thinking block", [thinking("Hm", true)], null, "no; blocks thinking open"],
    ["no final message_delta", [text("Done.")], null, "no; blocks text closed"],
    [
      "no final message_delta after a whole call",
      [call("t", "write", "{}")],
      null,
      "no; blocks tool_use closed",
    ],
  ] as const)("%s is an interrupted stream, whoever asked", async (_name, blocks, stop, detail) => {
    for (const recover of [false, true]) {
      const { error, done, reports } = await respond([...blocks], stop, recover);
      expect(done).toBeUndefined();
      expect(reports).toEqual([]);
      expect(error).toMatchObject({
        code: "anthropic_stream_interrupted",
        detail: `stop_reason ${stop ?? "none"}; final message_delta ${detail}`,
        requestId: "req_msg",
      });
    }
  });

  test("an output limit inside a tool call still fails", async () => {
    const { error } = await respond([cutCall("t", "write", false)], "max_tokens", false);
    expect(error).toMatchObject({
      code: "anthropic_protocol_error",
      message: "Claude tool call did not finish with tool_use",
      detail: "stop_reason max_tokens; blocks tool_use",
    });
  });
});

describe("a caller that answers a cut-off call", () => {
  test("marks its requests the same way each time, and never on the wire", () => {
    const plain = request();
    expect(withCutOffToolCallRecovery(plain)).toEqual(withCutOffToolCallRecovery(plain));
    expect(JSON.stringify(withCutOffToolCallRecovery(plain))).toBe(JSON.stringify(plain));
  });

  test("gets the whole blocks and the call with a marker for its arguments", async () => {
    const { error, done, events, reports } = await respond(
      [thinking("Plan"), text("Writing it now."), cutCall("toolu_1")],
      null,
      true,
    );
    expect(error).toBeUndefined();
    expect(done.output).toMatchObject([
      {
        type: "reasoning",
        providerData: { anthropic: { block: { thinking: "Plan", signature: "c2lnbmVk" } } },
      },
      { type: "message", id: "msg:1", content: [{ text: "Writing it now." }] },
      { type: "function_call", callId: "toolu_1", name: "write", arguments: CUT_OFF_ARGUMENTS },
    ]);
    expect(JSON.stringify(done)).not.toContain(PRIVATE);
    expect(reports).toEqual([
      {
        detail:
          "stop_reason none; final message_delta no; blocks thinking closed, text closed, tool_use open",
        requestId: "req_msg",
      },
    ]);
    // The usage is reported apart, as an unsuccessful response's.
    expect(
      modelTerminalResponseFromSdkEvent({
        type: "raw_model_stream_event",
        data: events.find((event) => event.type === "response_done"),
      } as never),
    ).toEqual({ responseId: "msg", usage: null, cutOff: true });
  });

  test("leaves out what Claude would not take back, and keeps text already shown", async () => {
    const { done } = await respond(
      [text("Shown, not closed", true), text("  ", true), cutCall("toolu_1")],
      null,
      true,
    );
    expect(done.output).toMatchObject([
      { type: "message", id: "msg:0", content: [{ text: "Shown, not closed" }] },
      { type: "function_call", callId: "toolu_1" },
    ]);
    expect(done.output[0].content).toHaveLength(1);
    const unsigned = await respond([thinking("Hm", true), cutCall("toolu_1")], null, true);
    expect(unsigned.done.output.map((item: any) => item.type)).toEqual(["function_call"]);
  });

  test("searches that finished stay whole, also when they ran side by side", async () => {
    const search = (id: string): Block => ({
      block: { type: "server_tool_use", id, name: "web_search", input: {} },
      deltas: [{ type: "input_json_delta", partial_json: '{"query":"q"}' }],
    });
    const found = (id: string): Block => ({
      block: { type: "web_search_tool_result", tool_use_id: id, content: [] },
    });
    const { done } = await respond(
      [search("s1"), search("s2"), found("s1"), found("s2"), search("s3"), cutCall("toolu_1")],
      null,
      true,
    );
    const kept = JSON.stringify(done.output);
    for (const id of ["s1", "s2"]) expect(kept.split(`"${id}"`).length).toBeGreaterThan(2);
    expect(kept).not.toContain('"s3"');
    // Searches of a response that is not charged are not counted, as before.
    const event = {
      type: "raw_model_stream_event",
      data: { type: "response_done", response: done },
    };
    expect(modelTerminalResponseFromSdkEvent(event as never)).toEqual({
      responseId: "msg",
      usage: null,
      cutOff: true,
    });
  });

  test("ends once when a Steer arrives while its usage is being recorded", async () => {
    const steer = new AbortController();
    const unsuccessful: UnsuccessfulModelResponse[] = [];
    const model = new AnthropicMessagesModel(provider, "claude-opus-5-5", (async () =>
      sse("msg", [text("Shown."), cutCall("t1")], null)) as unknown as typeof fetch);
    const ends: any[] = [];
    await withModelCallLifecycle(
      {
        onUnsuccessfulModelResponse: async (response) => {
          unsuccessful.push(response);
          steer.abort();
          await Bun.sleep(PREEMPTION_GRACE_MS + 50);
        },
      },
      async () => {
        const sent = withCutOffToolCallRecovery(request());
        for await (const event of streamWithPreemption(sent, steer.signal, (inner) =>
          model.getStreamedResponse(inner),
        ))
          if (event.type === "response_done") ends.push(event.response);
      },
    );
    expect(ends.map((response) => response.id)).toEqual(["msg"]);
    expect(ends[0].output).toMatchObject([{ content: [{ text: "Shown." }] }, { callId: "t1" }]);
    expect(unsuccessful).toMatchObject([{ status: "interrupted", responseId: "msg" }]);
  });

  test.each([
    ["still open", [cutCall("t2")], null],
    ["at the output limit", [cutCall("t2", "write", false)], "max_tokens"],
    ["at the output limit, though it parses", [call("t2", "write", '{"text":"a"}')], "max_tokens"],
    ["at the output limit, in later text", [text("And th")], "max_tokens"],
  ] as const)("marks the finished calls too: cut off %s", async (_name, last, stop) => {
    const { done, error, reports } = await respond(
      [call("t1", "write", '{"text":"whole"}'), ...last],
      stop,
      true,
    );
    expect(error).toBeUndefined();
    expect(reports).toHaveLength(1);
    const calls = done.output.filter((item: any) => item.type === "function_call");
    expect(calls.map((item: any) => item.arguments)).toEqual(calls.map(() => CUT_OFF_ARGUMENTS));
    expect(calls[0]).toMatchObject({ callId: "t1", name: "write" });
    expect(JSON.stringify(done)).not.toContain("whole");
  });

  test("an ordinary response is the same with and without recovery", async () => {
    const blocks = [thinking("Plan"), call("t1", "write", '{"text":"whole"}')];
    const [plain, recovering] = [
      await respond(blocks, "tool_use", false),
      await respond(blocks, "tool_use", true),
    ];
    expect(recovering.events).toEqual(plain.events);
    expect(recovering.reports).toEqual([]);
  });
});

const scope = {
  accountId: "11111111-1111-4111-8111-111111111111",
  workspaceId: "22222222-2222-4222-8222-222222222222",
  sessionId: "33333333-3333-4333-8333-333333333333",
  turnId: "44444444-4444-4444-8444-444444444444",
  attemptId: "55555555-5555-4555-8555-555555555555",
  executionGeneration: 1,
};
const WRITE = prefixedMcpToolName("files", "write");
const SHARE = prefixedMcpToolName("files", "share");

/** A real agent run on scripted Claude streams, with a `files` MCP server. */
async function chat(
  answers: { blocks: Block[]; stop: string | null }[],
  options: { toolSearch?: boolean; history?: Record<string, unknown>[] } = {},
) {
  const executed: { name: string; args: unknown }[] = [];
  const server = {
    name: "files",
    cacheToolsList: false,
    connect: async () => {},
    close: async () => {},
    listTools: async () =>
      ["write", "share"].map((name) => ({
        name,
        description: name,
        inputSchema: {
          type: "object",
          properties: { text: { type: "string" } },
          required: ["text"],
          additionalProperties: false,
        },
      })),
    callTool: async (name: string, args: unknown) => {
      executed.push({ name, args });
      return [{ type: "text", text: "ok" }];
    },
  } as unknown as MCPServer;
  const settings = testSettings({
    sandboxBackend: "none",
    webSearchEnabled: false,
    ...(options.toolSearch ? { lazyToolSearchEnabled: true } : {}),
    mcpServers: [
      {
        id: "files",
        name: "Files",
        url: "https://files.invalid/mcp",
        cacheToolsList: false,
        requireApproval: ["share"],
      },
    ],
  });
  const prepared = await prepareAgentTools(settings, [{ kind: "mcp", id: "files" }], {
    ...scope,
    localMcpServers: [{ id: "files", server }],
  });
  const bodies: any[] = [];
  const model = new AnthropicMessagesModel(provider, "claude-opus-5-5", (async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    const answer = answers[bodies.length - 1];
    if (!answer) throw new Error("a stopped turn must never request another model step");
    return sse(`msg_${bodies.length}`, answer.blocks, answer.stop);
  }) as typeof fetch);
  const agent = buildOpenGeniAgent(settings, [], {
    model,
    mcpServers: prepared.mcpServers,
    inputWaitYield: prepared.inputWaitYield,
    humanInputEnabled: true,
    ...(options.toolSearch ? { lazyToolTransport: "generic_dispatch" as const } : {}),
  } as Parameters<typeof buildOpenGeniAgent>[2]);
  if (options.history) seedToolFailureLoopGuard(agent, options.history);
  const unsuccessful: UnsuccessfulModelResponse[] = [];
  const reports: unknown[] = [];
  const stream = await runAgentStream(agent, "Write the file.", settings, {
    onUnsuccessfulModelResponse: async (response) => void unsuccessful.push(response),
    onCutOffToolCall: (report) => reports.push(report),
  } as Parameters<typeof runAgentStream>[3]);
  for await (const _event of stream) {
    /* drain the real SDK stream */
  }
  await stream.completed;
  const results = bodies
    .at(-1)
    .messages.flatMap((message: any) =>
      Array.isArray(message.content)
        ? message.content.filter((block: any) => block.type === "tool_result")
        : [],
    );
  const outcome = {
    executed,
    bodies,
    unsuccessful,
    reports,
    results,
    interruptions: stream.interruptions.length,
    finalOutput: stream.finalOutput,
    stop: prepared.inputWaitYield?.toolFailureStop,
  };
  await prepared.close();
  return outcome;
}

const cut = (id: string, name = WRITE) => ({ blocks: [cutCall(id, name)], stop: null });
const done = { blocks: [text("Done.")], stop: "end_turn" };
const cutOffHistory = (id: string, args = CUT_OFF_ARGUMENTS) => [
  { type: "function_call", name: WRITE, callId: id, arguments: args },
  {
    type: "function_call_result",
    name: WRITE,
    callId: id,
    output: { type: "text", text: CUT_OFF_NOTICE },
  },
];

describe("a turn whose tool call was cut off", () => {
  test("tells the model it did not run and goes on, without running it", async () => {
    const actual = await chat([
      { blocks: [thinking("Plan"), text("Writing."), cutCall("t1", WRITE)], stop: null },
      { blocks: [call("t2", WRITE, '{"text":"part one"}')], stop: "tool_use" },
      done,
    ]);
    expect(actual.executed).toEqual([{ name: "write", args: { text: "part one" } }]);
    expect(actual.finalOutput).toBe("Done.");
    // Claude gets its own signed thinking and text back, then the answered call.
    const [assistant, answer] = actual.bodies[1].messages.slice(-2);
    expect(assistant.content).toMatchObject([
      { type: "thinking", thinking: "Plan", signature: "c2lnbmVk" },
      { type: "text", text: "Writing." },
      { type: "tool_use", id: "t1", name: WRITE, input: JSON.parse(CUT_OFF_ARGUMENTS) },
    ]);
    expect(answer).toMatchObject({ role: "user", content: [{ tool_use_id: "t1" }] });
    expect(JSON.stringify(answer)).toContain(CUT_OFF_NOTICE);
    // The next request only appends to it.
    const prefix = actual.bodies[1].messages.length;
    expect(actual.bodies[2].messages).toHaveLength(prefix + 2);
    expect(JSON.stringify(actual.bodies)).not.toContain(PRIVATE);
    expect(actual.reports).toHaveLength(1);
    // Its tokens are recorded once.
    expect(actual.unsuccessful).toHaveLength(1);
    expect(actual.unsuccessful[0]).toMatchObject({ responseId: "msg_1" });
  });

  test.each([null, "max_tokens"])(
    "runs none of the reply's calls, then each once when made again (stop %p)",
    async (stop) => {
      const actual = await chat([
        {
          blocks: [
            thinking("Plan"),
            call("t1", WRITE, '{"text":"one"}'),
            call("t2", WRITE, '{"text":"two"}'),
            cutCall("t3", WRITE, stop === null),
          ],
          stop,
        },
        {
          blocks: [
            call("t4", WRITE, '{"text":"one"}'),
            call("t5", WRITE, '{"text":"two"}'),
            call("t6", WRITE, '{"text":"three"}'),
          ],
          stop: "tool_use",
        },
        done,
      ]);
      expect(actual.executed.map(({ args }) => args)).toEqual([
        { text: "one" },
        { text: "two" },
        { text: "three" },
      ]);
      // Claude is told of every call that it did not run, right after making them.
      const [assistant, answer] = actual.bodies[1].messages.slice(-2);
      expect(assistant.content.map((block: any) => block.id ?? block.type)).toEqual([
        "thinking",
        "t1",
        "t2",
        "t3",
      ]);
      expect(answer.content.map((block: any) => block.tool_use_id)).toEqual(["t1", "t2", "t3"]);
      for (const block of answer.content) expect(JSON.stringify(block)).toContain(CUT_OFF_NOTICE);
      expect(actual.finalOutput).toBe("Done.");
      expect(actual.unsuccessful).toHaveLength(1);
    },
  );

  test("finished calls before text at the output limit count toward the limit too", async () => {
    const actual = await chat(
      ["t1", "t2", "t3"].map((id) => ({
        blocks: [
          call(id, WRITE, '{"text":"a"}'),
          call(`${id}b`, SHARE, '{"text":"b"}'),
          text("And th"),
        ],
        stop: "max_tokens",
      })),
    );
    expect(actual.executed).toEqual([]);
    expect(actual.interruptions).toBe(0);
    // One per response, however many calls it had.
    expect(actual.stop).toMatchObject({ rule: "cut_off", failures: CUT_OFF_LIMIT });
    expect(actual.unsuccessful).toHaveLength(3);
  });

  test("any spelling of the marker gets one answer, so none skips approval and then runs", async () => {
    for (const spelled of ['{ "_cut_off": true }', '{"\\u005fcut_off":true}']) {
      expect(isCutOffToolCall(spelled)).toBe(true);
      const actual = await chat([{ blocks: [call("t1", SHARE, spelled)], stop: "tool_use" }, done]);
      expect(actual.executed).toEqual([]);
      expect(JSON.stringify(actual.results)).toContain(CUT_OFF_NOTICE);
    }
    for (const other of ['{"_cut_off":false}', '{"_cut_off":true,"text":"a"}', "[]", "{", ""])
      expect(isCutOffToolCall(other)).toBe(false);
  });

  test.each([false, true])("nobody is asked about it (tool search %p)", async (toolSearch) => {
    const names = toolSearch
      ? ["tool_invoke", "tool_search", SHARE, "request_human_input"]
      : [SHARE, "request_human_input"];
    for (const name of names) {
      const actual = await chat([cut("t1", name), done], { toolSearch });
      expect(actual.interruptions).toBe(0);
      expect(actual.executed).toEqual([]);
      expect(actual.finalOutput).toBe("Done.");
      expect(actual.results).toHaveLength(1);
      expect(JSON.stringify(actual.results)).toContain(CUT_OFF_NOTICE);
      if (toolSearch)
        expect(actual.bodies[0].tools.map((tool: any) => tool.name)).toEqual(
          expect.arrayContaining(["tool_invoke", "tool_search"]),
        );
    }
  });

  test("a call to a name that is no tool is answered and counted the same way", async () => {
    const actual = await chat([cut("t1", "no_such_tool"), done]);
    expect(actual.finalOutput).toBe("Done.");
    expect(actual.executed).toEqual([]);
    expect(JSON.stringify(actual.results)).toContain(CUT_OFF_NOTICE);
    const stopped = await chat(["t1", "t2", "t3"].map((id) => cut(id, "no_such_tool")));
    expect(stopped.stop).toMatchObject({ rule: "cut_off", failures: CUT_OFF_LIMIT });
  });

  test(`stops after ${CUT_OFF_LIMIT} cut-off responses, also with calls that ran in between`, async () => {
    const ran = { blocks: [call("ok", WRITE, '{"text":"small"}')], stop: "tool_use" };
    const actual = await chat([cut("t1"), ran, cut("t2"), cut("t3")]);
    expect(actual.bodies).toHaveLength(4);
    expect(actual.executed).toHaveLength(1);
    expect(actual.stop).toMatchObject({ rule: "cut_off", failures: CUT_OFF_LIMIT });
    expect(actual.unsuccessful).toHaveLength(3);
    expect(toolFailureStopMessage(actual.stop!, { suggestAnotherModel: true })).toBe(
      "Opengeni stopped this turn because 3 of the model's replies were cut off, so none of their tool calls ran. Ask for the work in smaller parts.",
    );
  });

  test("a retried attempt keeps the cut-offs already in the turn's history", async () => {
    const history = ["h1", "h2"].flatMap((id) => cutOffHistory(id));
    const actual = await chat([cut("t1")], { history });
    expect(actual.bodies).toHaveLength(1);
    expect(actual.stop).toMatchObject({ rule: "cut_off", failures: CUT_OFF_LIMIT });
  });

  test("a tool that returns the notice's text is no cut-off", async () => {
    const history = ["h1", "h2", "h3"].flatMap((id) => cutOffHistory(id, '{"text":"a"}'));
    const actual = await chat([cut("t1"), done], { history });
    expect(actual.stop ?? null).toBeNull();
    expect(actual.finalOutput).toBe("Done.");
  });
});
