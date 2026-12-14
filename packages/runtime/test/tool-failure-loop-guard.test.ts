import { describe, expect, test } from "bun:test";
import { functionCall, assistantMessage, ScriptedModel } from "@opengeni/testing/scripted-model";
import { testSettings } from "@opengeni/testing/settings";
import { buildOpenGeniAgent, prepareAgentTools, runAgentStream } from "../src/index";
import { REPEATED_CALL_LIMIT, REPEATED_CALL_NOTICE } from "../src/repeated-tool-call-guard";
import {
  CONSECUTIVE_TOOL_FAILURE_LIMIT,
  SAME_TOOL_FAILURE_LIMIT,
  createToolFailureLoopGuard,
  installToolFailureLoopGuard,
  isFailedToolResult,
  plainToolName,
  recordToolResult,
  seedToolFailureLoopGuard,
  toolFailureStopMessage,
  type ToolFailureStop,
} from "../src/tool-failure-loop-guard";

function counting() {
  const stops: ToolFailureStop[] = [];
  const guard = createToolFailureLoopGuard((stop) => stops.push(stop));
  return { guard, stops };
}

describe("tool failure loop guard: counting", () => {
  test(`stops after ${SAME_TOOL_FAILURE_LIMIT} failed calls of one tool since the last success`, () => {
    const { guard, stops } = counting();
    for (let index = 1; index < SAME_TOOL_FAILURE_LIMIT; index += 1) {
      recordToolResult(guard, "opengeni__sandbox_file_publish", true);
    }
    expect(stops).toEqual([]);
    recordToolResult(guard, "opengeni__sandbox_file_publish", true);
    expect(stops).toEqual([
      {
        rule: "same_tool",
        toolName: "opengeni__sandbox_file_publish",
        failures: SAME_TOOL_FAILURE_LIMIT,
      },
    ]);
    // Stops once.
    recordToolResult(guard, "opengeni__sandbox_file_publish", true);
    expect(stops).toHaveLength(1);
  });

  test("any successful call resets every count: retries that succeed never stop the turn", () => {
    const { guard, stops } = counting();
    for (let round = 0; round < 50; round += 1) {
      for (let index = 1; index < SAME_TOOL_FAILURE_LIMIT; index += 1) {
        recordToolResult(guard, "flaky", true);
      }
      recordToolResult(guard, round % 2 ? "flaky" : "exec_command", false);
    }
    expect(stops).toEqual([]);
  });

  test("polling that keeps succeeding never stops the turn", () => {
    const { guard, stops } = counting();
    for (let index = 0; index < 1_000; index += 1) {
      recordToolResult(
        guard,
        index % 2 ? "opengeni__command_read" : "opengeni__command_wait",
        false,
      );
    }
    expect(stops).toEqual([]);
  });

  test("a polling tool's failures never count, and do not reset the counts either", () => {
    const { guard, stops } = counting();
    for (let index = 1; index < SAME_TOOL_FAILURE_LIMIT; index += 1) {
      recordToolResult(guard, "opengeni__sandbox_file_publish", true);
    }
    for (let index = 0; index < 1_000; index += 1) {
      for (const name of [
        "opengeni__command_read",
        "opengeni__command_wait",
        "opengeni__session_wait",
        "opengeni__wait_for_input",
        "write_stdin",
      ]) {
        recordToolResult(guard, name, true);
      }
    }
    expect(stops).toEqual([]);
    expect(guard.consecutive).toBe(SAME_TOOL_FAILURE_LIMIT - 1);
    recordToolResult(guard, "opengeni__sandbox_file_publish", true);
    expect(stops.map((stop) => stop.toolName)).toEqual(["opengeni__sandbox_file_publish"]);
  });

  test(`stops after ${CONSECUTIVE_TOOL_FAILURE_LIMIT} failed calls in a row across tools`, () => {
    const { guard, stops } = counting();
    const tools = ["a", "b", "c"];
    for (let index = 0; index < CONSECUTIVE_TOOL_FAILURE_LIMIT; index += 1) {
      recordToolResult(guard, tools[index % tools.length]!, true);
    }
    expect(stops).toEqual([
      { rule: "consecutive", toolName: "b", failures: CONSECUTIVE_TOOL_FAILURE_LIMIT },
    ]);
  });

  test("exploration where each tool fails a few times and something succeeds keeps going", () => {
    const { guard, stops } = counting();
    for (let round = 0; round < 20; round += 1) {
      for (const name of ["github_get_file", "slack_search", "gmail_search"]) {
        recordToolResult(guard, name, true);
        recordToolResult(guard, name, true);
      }
      recordToolResult(guard, "web_fetch", false);
    }
    expect(stops).toEqual([]);
  });
});

describe("tool failure loop guard: what counts as a failure", () => {
  test("structural error results count", () => {
    expect(isFailedToolResult("t", { isError: true, content: [] })).toBe(true);
    expect(
      isFailedToolResult("t", [
        { type: "text", text: "The tool reported an error." },
        { type: "text", text: "path is required" },
      ]),
    ).toBe(true);
    expect(isFailedToolResult("t", { type: "text", text: "The tool reported an error." })).toBe(
      true,
    );
    expect(
      isFailedToolResult(
        "t",
        "An error occurred while running the tool. Please try again. Error: boom",
      ),
    ).toBe(true);
    expect(
      isFailedToolResult(
        "skill_read",
        "The skill_read tool was not called because its arguments do not match its input schema. Correct the arguments and call the tool again.",
      ),
    ).toBe(true);
    expect(isFailedToolResult("t", REPEATED_CALL_NOTICE)).toBe(true);
    expect(
      isFailedToolResult(
        "tool_invoke",
        JSON.stringify({ ok: false, error: { code: "tool_unavailable", message: "x" } }),
      ),
    ).toBe(true);
  });

  test("ordinary results, including failed shell commands and refusals, do not count", () => {
    expect(isFailedToolResult("t", { isError: false, content: [] })).toBe(false);
    expect(
      isFailedToolResult("exec_command", "Process exited with code 1\nOutput:\nerror: x"),
    ).toBe(false);
    expect(isFailedToolResult("t", "Tool execution was not approved.")).toBe(false);
    expect(isFailedToolResult("t", [{ type: "text", text: "ok" }])).toBe(false);
    // `{"ok":false}` is a failure only for tool_invoke, which ran nothing.
    expect(isFailedToolResult("other", JSON.stringify({ ok: false }))).toBe(false);
    expect(isFailedToolResult("tool_invoke", JSON.stringify({ ok: true }))).toBe(false);
  });

  test("durable history outputs are classified like the live results", () => {
    const publish = "opengeni__sandbox_file_publish";
    // Shapes as stored in session history (an object result is its JSON text).
    const schemaError = {
      type: "text",
      text: JSON.stringify({
        isError: true,
        content: [
          {
            type: "text",
            text: "The tool was not called because its arguments do not match the tool's input schema.",
          },
        ],
      }),
    };
    expect(isFailedToolResult(publish, schemaError)).toBe(true);
    expect(isFailedToolResult(publish, { type: "text", text: REPEATED_CALL_NOTICE })).toBe(true);
    expect(isFailedToolResult(publish, `Tool ${publish} not found in agent Opengeni.`)).toBe(true);
    expect(
      isFailedToolResult(publish, [
        { type: "input_text", text: "The tool reported an error." },
        { type: "input_text", text: "File not found" },
      ]),
    ).toBe(true);
    expect(
      isFailedToolResult(publish, {
        type: "text",
        text: JSON.stringify({ isError: false, content: [{ type: "text", text: "ok" }] }),
      }),
    ).toBe(false);
    expect(isFailedToolResult(publish, { type: "text", text: '{"isError":true' })).toBe(false);
    expect(isFailedToolResult(publish, { type: "text", text: "Published." })).toBe(false);
  });
});

describe("tool failure loop guard: the notice", () => {
  test("names the tool in plain words and suggests another model only when asked", () => {
    expect(plainToolName("opengeni__sandbox_file_publish")).toBe("sandbox file publish");
    expect(plainToolName("mcp_github__get-file")).toBe("get file");
    expect(plainToolName("exec_command")).toBe("exec command");
    const sameTool: ToolFailureStop = {
      rule: "same_tool",
      toolName: "opengeni__sandbox_file_publish",
      failures: 10,
    };
    expect(toolFailureStopMessage(sameTool)).toBe(
      "Opengeni stopped this turn because the model kept calling the sandbox file publish tool and all 10 calls failed.",
    );
    expect(toolFailureStopMessage(sameTool, { suggestAnotherModel: true })).toBe(
      "Opengeni stopped this turn because the model kept calling the sandbox file publish tool and all 10 calls failed. Try another model for this chat.",
    );
    expect(
      toolFailureStopMessage({ rule: "consecutive", toolName: "web_fetch", failures: 20 }),
    ).toBe(
      "Opengeni stopped this turn because the model's last 20 tool calls all failed. The last one called the web fetch tool.",
    );
  });
});

const attemptScope = {
  accountId: "11111111-1111-4111-8111-111111111111",
  workspaceId: "22222222-2222-4222-8222-222222222222",
  sessionId: "33333333-3333-4333-8333-333333333333",
  turnId: "44444444-4444-4444-8444-444444444444",
  attemptId: "55555555-5555-4555-8555-555555555555",
  executionGeneration: 1,
};

/**
 * A first-party MCP server with `sandbox_file_publish` (which requires a
 * `path`) and `command_read`. `publish` decides each publish call's result.
 */
async function fixture(
  publish: (args: Record<string, unknown>, call: number) => unknown,
  read: (call: number) => unknown = (call) => ({
    content: [{ type: "text", text: `state: running, read ${call}` }],
  }),
) {
  const calls: string[] = [];
  const settings = testSettings({
    sandboxBackend: "none",
    webSearchEnabled: false,
    lazyToolSearchEnabled: true,
    integrationsAllowPrivateNetworkTargets: true,
    mcpServers: [
      {
        id: "opengeni",
        url: "http://127.0.0.1:8000/v1/workspaces/{workspaceId}/mcp",
        cacheToolsList: false,
      },
    ],
  });
  let publishes = 0;
  let reads = 0;
  const prepared = await prepareAgentTools(settings, [{ kind: "mcp", id: "opengeni" }], {
    ...attemptScope,
    mcpFetchImpl: async (_url, init) => {
      if (init?.method !== "POST") return new Response(null, { status: 405 });
      const request = JSON.parse(String(init.body));
      if (request.id === undefined) return new Response(null, { status: 202 });
      let result: unknown;
      switch (request.method) {
        case "initialize":
          result = {
            protocolVersion: "2025-03-26",
            capabilities: { tools: {} },
            serverInfo: { name: "fixture", version: "1" },
          };
          break;
        case "tools/list":
          result = {
            tools: [
              {
                name: "sandbox_file_publish",
                inputSchema: {
                  type: "object",
                  properties: { path: { type: "string", minLength: 1 } },
                  required: ["path"],
                  additionalProperties: false,
                },
              },
              {
                name: "command_read",
                inputSchema: {
                  type: "object",
                  properties: { commandId: { type: "string" } },
                  additionalProperties: false,
                },
              },
            ],
          };
          break;
        case "tools/call": {
          calls.push(request.params.name);
          if (request.params.name === "command_read") {
            reads += 1;
            const outcome = read(reads);
            if (outcome instanceof Error) {
              return Response.json({
                jsonrpc: "2.0",
                id: request.id,
                error: { code: -32603, message: outcome.message },
              });
            }
            result = outcome;
            break;
          }
          publishes += 1;
          const outcome = publish(request.params.arguments ?? {}, publishes);
          if (outcome instanceof Error) {
            return Response.json({
              jsonrpc: "2.0",
              id: request.id,
              error: { code: -32603, message: outcome.message },
            });
          }
          result = outcome;
          break;
        }
        default:
          throw new Error(`Unexpected MCP method: ${request.method}`);
      }
      return Response.json({ jsonrpc: "2.0", id: request.id, result });
    },
  });
  return { settings, prepared, calls };
}

async function run(
  f: Awaited<ReturnType<typeof fixture>>,
  model: ScriptedModel,
  history: Record<string, unknown>[] = [],
): Promise<Awaited<ReturnType<typeof runAgentStream>>> {
  const agent = buildOpenGeniAgent(f.settings, [], {
    model,
    mcpServers: f.prepared.mcpServers,
    inputWaitYield: f.prepared.inputWaitYield,
  });
  seedToolFailureLoopGuard(agent, history);
  const stream = await runAgentStream(agent, "Publish the report.", f.settings);
  for await (const _event of stream) {
    /* drain the real SDK stream */
  }
  await stream.completed;
  return stream;
}

const publishError = {
  content: [{ type: "text", text: "File not found: ''" }],
  isError: true,
};

function historyCall(name: string, callId: string, args: Record<string, unknown> = {}) {
  return { type: "function_call", name, callId, arguments: JSON.stringify(args) };
}

function historyResult(name: string, callId: string, text: string) {
  return { type: "function_call_result", name, callId, output: { type: "text", text } };
}

/** `count` failed publish calls as a previous attempt of the turn left them in history. */
function failedPublishHistory(count: number, prefix = "h") {
  return Array.from({ length: count }, (_, index) => [
    historyCall("opengeni__sandbox_file_publish", `${prefix}${index}`, { path: "" }),
    historyResult(
      "opengeni__sandbox_file_publish",
      `${prefix}${index}`,
      JSON.stringify({ isError: true, content: [{ type: "text", text: "bad path" }] }),
    ),
  ]).flat();
}

describe("tool failure loop guard: durable history", () => {
  test("replays the turn's results once, with tool_invoke counted for the tool it named", () => {
    const { guard, stops } = counting();
    const history = [
      ...failedPublishHistory(3),
      historyCall("tool_invoke", "i1", { name: "mcp_github__get_file", arguments: {} }),
      historyResult("tool_invoke", "i1", JSON.stringify({ ok: false, error: { code: "x" } })),
      // A polling failure in between changes nothing.
      historyCall("opengeni__command_read", "r1"),
      historyResult(
        "opengeni__command_read",
        "r1",
        JSON.stringify({ isError: true, content: [{ type: "text", text: "timed out" }] }),
      ),
    ];
    const seeded = { getAllTools: async () => [] } as {
      getAllTools: (context: unknown) => Promise<never[]>;
    };
    installToolFailureLoopGuard(seeded, guard);
    seedToolFailureLoopGuard(seeded, history);
    expect(guard.consecutive).toBe(4);
    expect(guard.byTool.get("opengeni__sandbox_file_publish")).toBe(3);
    expect(guard.byTool.get("mcp_github__get_file")).toBe(1);
    // Once per attempt: a later input rebuild does not count them again.
    seedToolFailureLoopGuard(seeded, history);
    expect(guard.consecutive).toBe(4);
    expect(stops).toEqual([]);
    // A success in history resets, like a live one.
    const fresh = counting();
    const other = { getAllTools: async () => [] } as typeof seeded;
    installToolFailureLoopGuard(other, fresh.guard);
    seedToolFailureLoopGuard(other, [
      ...history,
      historyCall("opengeni__sandbox_file_publish", "ok"),
      historyResult("opengeni__sandbox_file_publish", "ok", "Published."),
    ]);
    expect(fresh.guard.consecutive).toBe(0);
  });
});

describe("tool failure loop guard: a real turn", () => {
  test("a tool that keeps failing ends the turn with the notice and no further model request", async () => {
    const f = await fixture(() => publishError);
    try {
      const model = new ScriptedModel([
        ...Array.from({ length: SAME_TOOL_FAILURE_LIMIT }, (_, index) => ({
          output: [
            functionCall("opengeni__sandbox_file_publish", { path: `r${index}.md` }, `c${index}`),
          ],
        })),
        { error: new Error("a stopped turn must never request another model step") },
      ]);
      const stream = await run(f, model);
      expect(stream.error).toBeNull();
      expect(model.calls).toBe(SAME_TOOL_FAILURE_LIMIT);
      expect(f.calls).toHaveLength(SAME_TOOL_FAILURE_LIMIT);
      const gate = f.prepared.inputWaitYield!;
      expect(gate.yielded).toBe(true);
      expect(gate.toolFailureStop).toEqual({
        rule: "same_tool",
        toolName: "opengeni__sandbox_file_publish",
        failures: SAME_TOOL_FAILURE_LIMIT,
      });
      const notice = toolFailureStopMessage(gate.toolFailureStop!);
      expect(gate.finalReply).toBe(notice);
      expect(stream.finalOutput).toBe(notice);
    } finally {
      await f.prepared.close();
    }
  });

  test("arguments that do not match the schema, in parallel batches, stop the turn too", async () => {
    const f = await fixture(() => {
      throw new Error("rejected arguments must not reach the server");
    });
    try {
      // The incident's shape: arguments written for another tool's schema.
      const batch = (round: number) => ({
        output: [0, 1, 2, 3].map((index) =>
          functionCall("opengeni__sandbox_file_publish", { path: "" }, `c${round}-${index}`),
        ),
      });
      const model = new ScriptedModel([
        batch(0),
        batch(1),
        batch(2),
        { error: new Error("a stopped turn must never request another model step") },
      ]);
      const stream = await run(f, model);
      expect(stream.error).toBeNull();
      expect(model.calls).toBe(3);
      expect(f.calls).toEqual([]);
      expect(f.prepared.inputWaitYield!.toolFailureStop?.rule).toBe("same_tool");
    } finally {
      await f.prepared.close();
    }
  });

  test("a thrown tool failure counts", async () => {
    const f = await fixture(() => new Error("upload failed"));
    try {
      const model = new ScriptedModel([
        ...Array.from({ length: SAME_TOOL_FAILURE_LIMIT }, (_, index) => ({
          output: [functionCall("opengeni__sandbox_file_publish", { path: "r.md" }, `c${index}`)],
        })),
        { error: new Error("a stopped turn must never request another model step") },
      ]);
      const stream = await run(f, model);
      expect(stream.error).toBeNull();
      expect(model.calls).toBe(SAME_TOOL_FAILURE_LIMIT);
      expect(f.prepared.inputWaitYield!.toolFailureStop?.toolName).toBe(
        "opengeni__sandbox_file_publish",
      );
    } finally {
      await f.prepared.close();
    }
  });

  test("polling and a retry that succeeds run to the model's own answer", async () => {
    // Fails nine times, then works; the model polls a command before trying.
    const f = await fixture((_args, call) =>
      call < SAME_TOOL_FAILURE_LIMIT
        ? publishError
        : { content: [{ type: "text", text: "Published." }] },
    );
    try {
      const steps = [
        ...Array.from({ length: 20 }, (_, index) => ({
          output: [functionCall("opengeni__command_read", { commandId: "c" }, `poll${index}`)],
        })),
        ...Array.from({ length: SAME_TOOL_FAILURE_LIMIT }, (_, index) => ({
          output: [
            functionCall("opengeni__sandbox_file_publish", { path: `r${index}.md` }, `p${index}`),
          ],
        })),
        { output: [assistantMessage("Published the report.")] },
      ];
      const model = new ScriptedModel(steps);
      const stream = await run(f, model);
      expect(stream.error).toBeNull();
      expect(model.calls).toBe(steps.length);
      expect(f.prepared.inputWaitYield!.toolFailureStop).toBeNull();
      expect(f.prepared.inputWaitYield!.yielded).toBe(false);
      expect(stream.finalOutput).toBe("Published the report.");
    } finally {
      await f.prepared.close();
    }
  });

  test("an identical call repeated past the repeat guard's notice stops the turn", async () => {
    // Runs REPEATED_CALL_LIMIT times with the same result, then the model
    // ignores the notice; each notice is a failed call.
    const f = await fixture(() => ({ content: [{ type: "text", text: "Published." }] }));
    try {
      const model = new ScriptedModel([
        { output: [functionCall("opengeni__sandbox_file_publish", { path: "r.md" }, "c")] },
      ]);
      const stream = await run(f, model);
      expect(stream.error).toBeNull();
      expect(f.calls).toHaveLength(REPEATED_CALL_LIMIT);
      expect(model.calls).toBe(REPEATED_CALL_LIMIT + SAME_TOOL_FAILURE_LIMIT);
      expect(f.prepared.inputWaitYield!.toolFailureStop?.rule).toBe("same_tool");
    } finally {
      await f.prepared.close();
    }
  });

  test("polling results that time out or error never stop the turn", async () => {
    const f = await fixture(
      () => ({ content: [{ type: "text", text: "Published." }] }),
      (call) =>
        call % 2
          ? { isError: true, content: [{ type: "text", text: "Timed out; still running." }] }
          : new Error("read failed"),
    );
    try {
      const steps = [
        ...Array.from(
          { length: CONSECUTIVE_TOOL_FAILURE_LIMIT + SAME_TOOL_FAILURE_LIMIT },
          (_, index) => ({
            output: [
              functionCall("opengeni__command_read", { commandId: `c${index}` }, `r${index}`),
            ],
          }),
        ),
        { output: [assistantMessage("The command is still running.")] },
      ];
      const model = new ScriptedModel(steps);
      const stream = await run(f, model);
      expect(stream.error).toBeNull();
      expect(model.calls).toBe(steps.length);
      expect(f.prepared.inputWaitYield!.toolFailureStop).toBeNull();
      expect(stream.finalOutput).toBe("The command is still running.");
    } finally {
      await f.prepared.close();
    }
  });

  test("a retried attempt keeps the turn's failed calls from durable history", async () => {
    const f = await fixture(() => publishError);
    try {
      const model = new ScriptedModel([
        { output: [functionCall("opengeni__sandbox_file_publish", { path: "r.md" }, "c")] },
        { error: new Error("a stopped turn must never request another model step") },
      ]);
      const stream = await run(f, model, failedPublishHistory(SAME_TOOL_FAILURE_LIMIT - 1));
      expect(stream.error).toBeNull();
      expect(model.calls).toBe(1);
      expect(f.prepared.inputWaitYield!.toolFailureStop).toEqual({
        rule: "same_tool",
        toolName: "opengeni__sandbox_file_publish",
        failures: SAME_TOOL_FAILURE_LIMIT,
      });
    } finally {
      await f.prepared.close();
    }
  });

  test("an attempt whose history already reached the limit ends with no model request", async () => {
    const f = await fixture(() => publishError);
    try {
      const model = new ScriptedModel([
        { error: new Error("a stopped turn must never request another model step") },
      ]);
      const stream = await run(f, model, failedPublishHistory(SAME_TOOL_FAILURE_LIMIT));
      expect(stream.error).toBeNull();
      expect(model.calls).toBe(0);
      const gate = f.prepared.inputWaitYield!;
      expect(stream.finalOutput).toBe(toolFailureStopMessage(gate.toolFailureStop!));
    } finally {
      await f.prepared.close();
    }
  });
});
