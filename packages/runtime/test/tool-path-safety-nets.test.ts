import { describe, expect, test } from "bun:test";
import { z } from "zod";
import {
  Agent,
  RunContext,
  Runner,
  tool,
  type Model,
  type ModelRequest,
  type ModelResponse,
  type StreamEvent,
  type Tool,
} from "@openai/agents";
import { ToolGatewayInputValidationError } from "@opengeni/tool-gateway";
import { LOADED_TOOL_CALL_HINT } from "../src/lazy-tool-transport/constants";
import { LazyToolModelProvider } from "../src/lazy-tool-transport/model";
import {
  createResolveMissingFunctionTool,
  installLazyToolRuntime,
} from "../src/lazy-tool-transport";
import { restoreGenericDispatchHistory } from "../src/lazy-tool-transport/dispatch-history";
import { isArgumentSchemaFailure, showsMisroutedCall } from "../src/argument-schema-failure";
import { parseArgumentMarkup, parseArgumentText } from "../src/tool-call-markup";
import { buildOpenGeniAgent, mcpToolErrorOutput } from "../src/index";
import { testSettings } from "@opengeni/testing/settings";

const SERVER_ID = "connected_tools";
const ISSUE_TOOL = `${SERVER_ID}__create_issue`;

class ScriptedModel implements Model {
  readonly requests: ModelRequest[] = [];
  constructor(private readonly outputs: ModelResponse["output"][]) {}
  async getResponse(): Promise<ModelResponse> {
    throw new Error("streaming only");
  }
  async *getStreamedResponse(request: ModelRequest): AsyncIterable<StreamEvent> {
    const { signal: _signal, ...rest } = request;
    this.requests.push(structuredClone(rest) as ModelRequest);
    const output = this.outputs[this.requests.length - 1];
    if (!output) throw new Error("script exhausted");
    yield {
      type: "response_done",
      response: {
        id: `r${this.requests.length}`,
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        output,
      },
    } as StreamEvent;
  }
}

const done: ModelResponse["output"][number] = {
  type: "message",
  role: "assistant",
  status: "completed",
  content: [{ type: "output_text", text: "done" }],
};

function call(callId: string, name: string, args: string): ModelResponse["output"][number] {
  return { type: "function_call", callId, name, arguments: args } as never;
}

function issueTool(runs: unknown[]): Tool {
  return tool({
    name: ISSUE_TOOL,
    description: "Create an issue",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string" },
        priority: { type: "number" },
        labels: { type: "array", items: { type: "string" } },
      },
      required: ["title"],
      additionalProperties: false,
    },
    strict: false,
    execute: (input) => {
      runs.push(input);
      return "created";
    },
  }) as unknown as Tool;
}

/** A listed tool whose own parser rejects arguments that do not match its schema. */
function listedTool(runs: unknown[]): Tool {
  return tool({
    name: "request_human_input",
    description: "Ask a person",
    parameters: z.object({ question: z.string() }),
    execute: (input) => {
      runs.push(input);
      return "asked";
    },
  }) as unknown as Tool;
}

async function run(tools: Tool[], outputs: ModelResponse["output"][]) {
  const agent = new Agent({ name: "t", instructions: "Use tools.", model: "m", tools });
  const runtime = installLazyToolRuntime(agent, "generic_dispatch", new Set([SERVER_ID]));
  const model = new ScriptedModel(outputs);
  const runner = new Runner({
    modelProvider: new LazyToolModelProvider({ getModel: () => model }, runtime),
  });
  const result = await runner.run(agent, "File an issue.", {
    stream: true,
    historyOwnership: "external",
    maxTurns: 8,
    // As turns run it, so request_human_input's guardrail answers before any pause.
    toolExecution: { preApprovalInputGuardrails: true },
    toolNotFoundBehavior: "return_error_to_model",
    resolveMissingFunctionTool: createResolveMissingFunctionTool(runtime),
  });
  for await (const _event of result.toStream()) void _event;
  await result.completed;
  return { model, result };
}

function items(request: ModelRequest): Array<Record<string, unknown>> {
  return request.input as Array<Record<string, unknown>>;
}

function resultOf(request: ModelRequest, callId: string): string {
  const found = items(request).find(
    (item) => item.type === "function_call_result" && item.callId === callId,
  );
  return JSON.stringify(found?.output);
}

describe("tool_invoke markup recovery", () => {
  const recovered: Array<[string, string, unknown]> = [
    [
      "GLM markup for the rest of the call in name",
      JSON.stringify({
        name: `${ISSUE_TOOL}<arg_key>arguments</arg_key><arg_value>{"title":"Bug","priority":2}</arg_value>`,
      }),
      { title: "Bug", priority: 2 },
    ],
    [
      "GLM markup for the tool's own arguments in name, with a missing last close tag",
      JSON.stringify({
        name: `${ISSUE_TOOL}<arg_key>title</arg_key><arg_value>Bug</arg_value><arg_key>priority</arg_key><arg_value>2`,
        arguments: {},
      }),
      { title: "Bug", priority: 2 },
    ],
    [
      "Qwen parameters in name",
      JSON.stringify({
        name: `${ISSUE_TOOL}</arg_value><parameter=title>\nBug\n</parameter><parameter=labels>["a"]</parameter>`,
      }),
      { title: "Bug", labels: ["a"] },
    ],
    [
      "a JSON object in name",
      JSON.stringify({ name: `${ISSUE_TOOL} {"arguments": {"title": "Bug"}}` }),
      { title: "Bug" },
    ],
    [
      "arguments as JSON text",
      JSON.stringify({ name: ISSUE_TOOL, arguments: '{"title":"Bug","priority":"3"}' }),
      { title: "Bug", priority: 3 },
    ],
    [
      "the whole call as GLM markup",
      `<arg_key>name</arg_key><arg_value>${ISSUE_TOOL}</arg_value><arg_key>arguments</arg_key><arg_value>{"title":"Bug"}</arg_value></tool_call>`,
      { title: "Bug" },
    ],
  ];

  test.each(recovered)("runs the intended call: %s", async (_label, args, expected) => {
    const runs: unknown[] = [];
    const { model } = await run([issueTool(runs)], [[call("c1", "tool_invoke", args)], [done]]);

    expect(runs).toEqual([expected]);
    expect(resultOf(model.requests[1]!, "c1")).toContain("created");
    // The provider keeps seeing the model's own call, byte for byte.
    const replayed = items(model.requests[1]!).find(
      (item) => item.type === "function_call" && item.callId === "c1",
    );
    expect(replayed).toMatchObject({ name: "tool_invoke", arguments: args });
    expect(JSON.stringify(replayed)).not.toContain("lazy_dispatch");
  });

  const refused: Array<[string, string, string]> = [
    [
      "markup in name and other arguments",
      JSON.stringify({
        name: `${ISSUE_TOOL}<arg_key>title</arg_key><arg_value>A</arg_value>`,
        arguments: { title: "B" },
      }),
      "invalid_tool_invoke",
    ],
    [
      "a repeated key",
      JSON.stringify({
        name: `${ISSUE_TOOL}<arg_key>title</arg_key><arg_value>A</arg_value><arg_key>title</arg_key><arg_value>B</arg_value>`,
      }),
      "invalid_tool_invoke",
    ],
    [
      "an unclosed value followed by another key",
      JSON.stringify({
        name: `${ISSUE_TOOL}<arg_key>title</arg_key><arg_value>A<arg_key>priority</arg_key><arg_value>1</arg_value>`,
      }),
      "invalid_tool_invoke",
    ],
    [
      "whole-call markup that may be cut off: no closing tag after its last value",
      `<arg_key>name</arg_key><arg_value>${ISSUE_TOOL}</arg_value><arg_key>arguments</arg_key><arg_value>{"title":"Bug"}`,
      "parsing tool arguments",
    ],
    [
      "a tool that is not available",
      JSON.stringify({
        name: `${SERVER_ID}__missing<arg_key>arguments</arg_key><arg_value>{}</arg_value>`,
      }),
      `Tool \\\\\\"${SERVER_ID}__missing\\\\\\" is not currently authorized`,
    ],
  ];

  test.each(refused)("runs nothing and says why: %s", async (_label, args, expected) => {
    const runs: unknown[] = [];
    const { model } = await run([issueTool(runs)], [[call("c1", "tool_invoke", args)], [done]]);

    expect(runs).toEqual([]);
    expect(resultOf(model.requests[1]!, "c1")).toContain(expected);
  });

  test("a recovered call replays as written after history restoration", () => {
    const original = JSON.stringify({
      name: `${ISSUE_TOOL}<arg_key>arguments</arg_key><arg_value>{"title":"Bug"}</arg_value>`,
    });
    const stored = [
      {
        type: "function_call",
        callId: "c1",
        name: ISSUE_TOOL,
        arguments: '{"title":"Bug"}',
        providerData: { "opengeni.lazy_dispatch.v1": { version: 1, arguments: original } },
      },
    ];
    expect(restoreGenericDispatchHistory(stored as never)).toEqual([
      { type: "function_call", callId: "c1", name: "tool_invoke", arguments: original },
    ] as never);
  });

  test("parses only complete markup", () => {
    expect(parseArgumentMarkup("<arg_key>a</arg_key><arg_value>1</arg_value> trailing")).toBeNull();
    expect(parseArgumentMarkup("<arg_key></arg_key><arg_value>1</arg_value>")).toBeNull();
    expect(parseArgumentMarkup("plain text")).toBeNull();
    // A last value without its closing tag needs a known end.
    expect(parseArgumentMarkup("<arg_key>a</arg_key><arg_value>1")).toBeNull();
    expect(parseArgumentMarkup("<arg_key>a</arg_key><arg_value>1</tool_call>")).toEqual({ a: "1" });
    expect(parseArgumentMarkup("<arg_key>a</arg_key><arg_value>1", { bounded: true })).toEqual({
      a: "1",
    });
    expect(parseArgumentText('{"a":1}')).toEqual({ a: 1 });
    expect(parseArgumentText("[1]")).toBeNull();
  });
});

describe("misrouted call hint on a tool_invoke route", () => {
  test("a listed tool's schema failure from another tool's arguments points to tool_invoke", async () => {
    const listedRuns: unknown[] = [];
    const { model } = await run(
      [listedTool(listedRuns), issueTool([])],
      [
        [call("s1", "tool_search", JSON.stringify({ query: "create issue" }))],
        // A provider that accepts only declared names turned create_issue into this.
        [call("c1", "request_human_input", JSON.stringify({ title: "Bug" }))],
        [
          call(
            "c2",
            "tool_invoke",
            JSON.stringify({ name: ISSUE_TOOL, arguments: { title: "Bug" } }),
          ),
        ],
        [done],
      ],
    );

    expect(listedRuns).toEqual([]);
    expect(resultOf(model.requests[2]!, "c1")).toContain(LOADED_TOOL_CALL_HINT);
    expect(resultOf(model.requests[3]!, "c2")).not.toContain(LOADED_TOOL_CALL_HINT);

    // Cache-neutral: one tool block for the whole session, and every request
    // extends the previous one without changing what was already sent.
    const tools = JSON.stringify(model.requests[0]!.tools);
    for (const request of model.requests) expect(JSON.stringify(request.tools)).toBe(tools);
    expect(tools).not.toContain(ISSUE_TOOL);
    for (let index = 1; index < model.requests.length; index += 1) {
      const previous = items(model.requests[index - 1]!);
      expect(items(model.requests[index]!).slice(0, previous.length)).toEqual(previous);
      expect(model.requests[index]!.systemInstructions).toBe(model.requests[0]!.systemInstructions);
    }
  });

  test("a schema failure with no sign of another tool is unchanged", async () => {
    const { model } = await run(
      [listedTool([]), issueTool([])],
      [[call("c1", "request_human_input", JSON.stringify({ question: 5 }))], [done]],
    );
    const output = resultOf(model.requests[1]!, "c1");
    expect(output).toContain("InvalidToolInputError");
    expect(output).not.toContain(LOADED_TOOL_CALL_HINT);
  });

  test("the real request_human_input's guardrail rejection gets the hint too", async () => {
    const real = (
      await buildOpenGeniAgent(testSettings({ sandboxBackend: "none" }), [], {
        skillCatalog: [],
      }).getAllTools(new RunContext())
    ).find((candidate) => candidate.name === "request_human_input");
    if (!real) throw new Error("request_human_input is not attached");
    const { model } = await run(
      [real, issueTool([])],
      [
        [call("s1", "tool_search", JSON.stringify({ query: "create issue" }))],
        [call("c1", "request_human_input", JSON.stringify({ title: "Bug" }))],
        // Not another tool's arguments: the rejection is left as it is.
        [call("c2", "request_human_input", JSON.stringify({ questions: "Which repo?" }))],
        [done],
      ],
    );
    const misrouted = resultOf(model.requests[2]!, "c1");
    expect(misrouted).toContain("Nothing was asked: the request_human_input arguments");
    expect(misrouted).toContain(LOADED_TOOL_CALL_HINT);
    const ordinary = resultOf(model.requests[3]!, "c2");
    expect(ordinary).toContain("Nothing was asked: the request_human_input arguments");
    expect(ordinary).not.toContain(LOADED_TOOL_CALL_HINT);
  });

  test("other routes and sessions without searchable tools are unchanged", async () => {
    const { model } = await run(
      [listedTool([])],
      [[call("c1", "request_human_input", JSON.stringify({ title: "Bug" }))], [done]],
    );
    expect(resultOf(model.requests[1]!, "c1")).not.toContain(LOADED_TOOL_CALL_HINT);
  });

  test("recognizes each rendered schema failure", () => {
    expect(
      isArgumentSchemaFailure(
        mcpToolErrorOutput(new ToolGatewayInputValidationError([], 0)) as unknown,
      ),
    ).toBe(true);
    expect(
      isArgumentSchemaFailure(
        "The skill_read tool was not called because its arguments do not match its input schema. Correct the arguments and call the tool again.",
      ),
    ).toBe(true);
    expect(
      isArgumentSchemaFailure(
        "Nothing was asked: the request_human_input arguments do not match its schema. Fix this and call request_human_input again: questions: Required.",
      ),
    ).toBe(true);
    expect(isArgumentSchemaFailure(mcpToolErrorOutput(new Error("boom")) as unknown)).toBe(false);
    expect(isArgumentSchemaFailure("ok")).toBe(false);
  });

  test("evidence is arguments that fail this tool and exactly fit a loaded tool", () => {
    const called = {
      type: "object",
      properties: { question: { type: "string" }, note: { type: "string" } },
      required: ["question"],
      additionalProperties: false,
    };
    const loaded = [
      { type: "object", properties: { title: { type: "string" } }, required: ["title"] },
    ];
    expect(showsMisroutedCall('{"title":"x"}', called, loaded)).toBe(true);
    // A missing required property alone is an ordinary mistake, not a remap.
    expect(showsMisroutedCall('{"note":"n"}', called, loaded)).toBe(false);
    expect(showsMisroutedCall("{}", called, loaded)).toBe(false);
    expect(showsMisroutedCall('{"title":"x"}', called, [])).toBe(false);
    expect(showsMisroutedCall('{"question":5}', called, loaded)).toBe(false);
    expect(showsMisroutedCall('{"question":"q","title":"x"}', called, loaded)).toBe(false);
    expect(
      showsMisroutedCall(
        '{"question":"q","extra":1}',
        { ...called, additionalProperties: true },
        loaded,
      ),
    ).toBe(false);
    expect(showsMisroutedCall("not json", called, loaded)).toBe(false);
  });
});
