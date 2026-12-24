import { describe, expect, test } from "bun:test";
import {
  Agent,
  ToolCallError,
  ToolGuardrailFunctionOutputFactory,
  addTraceProcessor,
  defineToolInputGuardrail,
  handoff,
  setTracingDisabled,
  type AgentOutputItem,
  type StreamEvent,
  type Trace,
  type TracingProcessor,
} from "@openai/agents";
import { ScriptedModel, assistantMessage, functionCall } from "@opengeni/testing/scripted-model";
import { TOOL_CALL_COMPLETED_PEERS } from "../src/agent-loop/tool-call-marks";
import { Runner, agentThatCalls, modelThatStreams, readRun, testTool } from "./support/agent-loop";

describe("agent loop", () => {
  test("returns the results in the order of the calls, whichever finishes first", async () => {
    const first = Promise.withResolvers<void>();
    const { agent, model } = agentThatCalls(
      [functionCall("slow", {}, "c1"), functionCall("quick", {}, "c2")],
      [
        testTool("slow", async () => {
          await first.promise;
          return "slow result";
        }),
        testTool("quick", () => {
          first.resolve();
          return "quick result";
        }),
      ],
    );

    const result = await new Runner().run(agent, "go");

    expect(result.finalOutput).toBe("done");
    const sent = model.requests[1]!.input as { type?: string; callId?: string }[];
    expect(sent.map((item) => [item.type, item.callId])).toEqual([
      ["message", undefined],
      ["function_call", "c1"],
      ["function_call", "c2"],
      ["function_call_result", "c1"],
      ["function_call_result", "c2"],
    ]);
  });

  test("starts a call that needs the place for itself only between the others", async () => {
    const log: string[] = [];
    const logs = (name: string, more: Record<string, unknown> = {}) =>
      testTool(
        name,
        async () => {
          log.push(`${name} starts`);
          await Bun.sleep(2);
          log.push(`${name} ends`);
        },
        more,
      );
    const alone = logs("alone", {});
    alone.exclusiveExecution = true;
    const { agent } = agentThatCalls(
      ["one", "two", "alone", "one"].map((name) => functionCall(name, {})),
      [logs("one"), logs("two"), alone],
    );

    await new Runner().run(agent, "go");

    expect(log).toEqual([
      "one starts",
      "two starts",
      "one ends",
      "two ends",
      "alone starts",
      "alone ends",
      "one starts",
      "one ends",
    ]);
  });

  test("runs calls that share a resource one after another, and others beside them", async () => {
    const log: string[] = [];
    const uses = (name: string, key: string) => {
      const used = testTool(name, async () => {
        log.push(`${name} starts`);
        await Bun.sleep(2);
        log.push(`${name} ends`);
      });
      used.executionOrderKeys = () => [key];
      return used;
    };
    const { agent } = agentThatCalls(
      ["screen", "window", "other"].map((name) => functionCall(name, {})),
      [uses("screen", "computer"), uses("window", "computer:a"), uses("other", "browser")],
    );

    await new Runner().run(agent, "go");

    expect(log.slice(0, 2)).toEqual(["screen starts", "other starts"]);
    expect(log.indexOf("window starts")).toBeGreaterThan(log.indexOf("screen ends"));
  });

  test("runs no tool before the host has taken in the response", async () => {
    const log: string[] = [];
    const { agent } = agentThatCalls(
      [functionCall("step", {})],
      [testTool("step", () => log.push("tool"))],
    );

    await new Runner().run(agent, "go", {
      beforeToolExecution: async ({ items }) => {
        await Bun.sleep(2);
        if (items.some((item) => item.type === "tool_call_item")) log.push("taken in");
      },
    });

    expect(log).toEqual(["taken in", "tool"]);
  });

  test("doesn't ask a person about a call the tool's own check refuses", async () => {
    const refuses = defineToolInputGuardrail({
      name: "refuses",
      run: async () => ToolGuardrailFunctionOutputFactory.rejectContent("not like this"),
    });
    const { agent, model } = agentThatCalls(
      [functionCall("step", {})],
      [testTool("step", () => "ran", { needsApproval: true, inputGuardrails: [refuses] })],
    );

    const result = await new Runner().run(agent, "go");

    expect(result.interruptions).toEqual([]);
    expect(JSON.stringify(model.requests[1]!.input)).toContain("not like this");
  });

  test("streams each result when its call ends, and the last one with the finished step", async () => {
    const quickRead = Promise.withResolvers<void>();
    const { agent } = agentThatCalls(
      [functionCall("slow", {}, "c1"), functionCall("quick", {}, "c2")],
      [
        testTool("slow", async () => {
          await quickRead.promise;
          return "slow result";
        }),
        testTool("quick", () => "quick result"),
      ],
    );

    const result = await new Runner().run(agent, "go", { stream: true });
    const outputs: { callId: string; inHistory: number }[] = [];
    for await (const event of result) {
      if (event.type !== "run_item_stream_event" || event.name !== "tool_output") continue;
      const { rawItem } = event.item as { rawItem: { callId: string } };
      outputs.push({
        callId: rawItem.callId,
        inHistory: result.history.filter((item) => item.type === "function_call_result").length,
      });
      if (rawItem.callId === "c2") quickRead.resolve();
    }

    // A host settles the response's calls when it reads the last result, so
    // the history must have them all by then.
    expect(outputs).toEqual([
      { callId: "c2", inHistory: 0 },
      { callId: "c1", inHistory: 2 },
    ]);
  });

  test("a result that came before the run was stopped can still be read", async () => {
    const stop = new AbortController();
    const { agent } = agentThatCalls(
      [functionCall("slow", {}, "c1"), functionCall("quick", {}, "c2")],
      [
        testTool("slow", () => new Promise(() => {})),
        testTool("quick", () => {
          setTimeout(() => stop.abort(new Error("stopped")), 20);
          return "quick result";
        }),
      ],
    );

    const result = await new Runner().run(agent, "go", { stream: true, signal: stop.signal });
    const outputs: string[] = [];
    for await (const event of result) {
      if (event.type === "run_item_stream_event" && event.name === "tool_output") {
        outputs.push((event.item as { rawItem: { callId: string } }).rawItem.callId);
      }
    }

    expect(outputs).toEqual(["c2"]);
  });

  test("a failing call ends the run and hands over what its finished neighbours returned", async () => {
    const finished = Promise.withResolvers<void>();
    const { agent, model } = agentThatCalls(
      [functionCall("works", {}, "c1"), functionCall("breaks", {}, "c2")],
      [
        testTool("works", () => {
          setTimeout(finished.resolve, 20);
          return "kept";
        }),
        testTool("breaks", async () => {
          await finished.promise;
          throw new Error("no way back");
        }),
      ],
    );

    const result = await new Runner().run(agent, "go", { stream: true });
    const error = await result.completed.catch((failure: unknown) => failure);

    expect(error).toBeInstanceOf(ToolCallError);
    expect((error as ToolCallError).message).toContain("no way back");
    // A caller trusts the finished results only when the error belongs to its own run.
    expect((error as ToolCallError).state as unknown).toBe(result.state);
    const peers = (error as unknown as Record<symbol, { runItem: { rawItem: unknown } }[]>)[
      TOOL_CALL_COMPLETED_PEERS
    ]!;
    expect(peers).toHaveLength(1);
    expect(JSON.stringify(peers)).toContain("kept");
    expect(model.calls).toBe(1);
  });

  test("a failing call beside unreadable arguments carries neither state nor neighbours", async () => {
    const finished = Promise.withResolvers<void>();
    const { agent } = agentThatCalls(
      [
        functionCall("works", {}, "c1"),
        { ...functionCall("works", {}, "c2"), arguments: '{"secret": ' } as AgentOutputItem,
        functionCall("breaks", {}, "c3"),
      ],
      [
        testTool("works", () => {
          setTimeout(finished.resolve, 20);
          return "kept";
        }),
        testTool("breaks", async () => {
          await finished.promise;
          throw new Error("no way back");
        }),
      ],
    );

    const result = await new Runner().run(agent, "go", { stream: true });
    const error = await result.completed.catch((failure: unknown) => failure);

    expect(error).toBeInstanceOf(ToolCallError);
    expect((error as ToolCallError).state).toBeUndefined();
    expect(TOOL_CALL_COMPLETED_PEERS in (error as object)).toBe(false);
  });

  test("a host can end a run at its limit with an output that isn't part of the history", async () => {
    const { agent, model } = agentThatCalls(
      [functionCall("step", {}, "c1")],
      [testTool("step", () => "ok")],
    );

    const result = await new Runner().run(agent, "go", {
      maxTurns: 1,
      errorHandlers: { maxTurns: () => ({ finalOutput: "stopped by the host" }) },
    });

    expect(result.finalOutput).toBe("stopped by the host");
    // The host's words didn't come from the model's last response.
    expect(result.state._lastTurnResponse).toBeUndefined();
    expect(model.calls).toBe(1);
    expect(result.history.map((item) => item.type)).toEqual([
      "message",
      "function_call",
      "function_call_result",
    ]);
  });

  test("counts what all model calls of the run used", async () => {
    const { agent } = agentThatCalls(
      [functionCall("step", {}, "c1")],
      [testTool("step", () => "ok")],
    );

    const result = await new Runner().run(agent, "go");

    expect(result.state.usage.requests).toBe(2);
    expect(result.state.usage.totalTokens).toBeGreaterThan(0);
  });

  test("ends its trace after the last tool call and model call", async () => {
    const order: string[] = [];
    const none = async () => {};
    const processor: TracingProcessor = {
      onTraceStart: none,
      onTraceEnd: async (_trace: Trace) => void order.push("trace ended"),
      onSpanStart: none,
      onSpanEnd: none,
      shutdown: none,
      forceFlush: none,
    };
    addTraceProcessor(processor);
    setTracingDisabled(false);
    try {
      const { agent } = agentThatCalls(
        [functionCall("step", {}, "c1")],
        [
          testTool("step", async () => {
            await Bun.sleep(20);
            order.push("tool ran");
            return "ok";
          }),
        ],
      );
      await new Runner().run(agent, "go");
      await Bun.sleep(0);
    } finally {
      setTracingDisabled(true);
    }
    expect(order).toEqual(["tool ran", "trace ended"]);
  });

  test("counts cached tokens in its trace", async () => {
    const used: unknown[] = [];
    const none = async () => {};
    addTraceProcessor({
      onTraceStart: none,
      onTraceEnd: none,
      onSpanStart: none,
      onSpanEnd: async ({ spanData }) => {
        if (spanData.type === "task" || spanData.type === "turn") used.push(spanData.usage);
      },
      shutdown: none,
      forceFlush: none,
    });
    setTracingDisabled(false);
    try {
      const model = modelThatStreams(async function* () {
        yield {
          type: "response_done",
          response: {
            id: "cached",
            usage: {
              inputTokens: 9,
              outputTokens: 1,
              totalTokens: 10,
              inputTokensDetails: { cached_tokens: 7 },
            },
            output: [assistantMessage("done")],
          },
        } as StreamEvent;
      });
      await new Runner().run(new Agent({ name: "loop", model }), "go");
    } finally {
      setTracingDisabled(true);
    }
    expect(used).toMatchObject([{ cached_input_tokens: 7 }, { cached_input_tokens: 7 }]);
  });

  test("tells its listeners the answer once, and not when it pauses", async () => {
    const answers: string[] = [];
    const runner = new Runner();
    runner.on("agent_end", (_context, _agent, output) => answers.push(output));

    await runner.run(agentThatCalls([], []).agent, "go");
    await runner.run(new Agent({ name: "loop", model: new ScriptedModel("answer") }), "go");
    const asks = testTool("asks", () => "ran", { needsApproval: true });
    await runner.run(agentThatCalls([functionCall("asks", {})], [asks]).agent, "go");

    expect(answers).toEqual(["done", "answer"]);
  });

  test("shows one approval for a call the model sent twice", async () => {
    const call = functionCall("asks", {}, "c1");
    const { agent, model } = agentThatCalls(
      [call, call],
      [testTool("asks", () => "ran", { needsApproval: true })],
    );

    const { names, error } = await readRun(await new Runner().run(agent, "go", { stream: true }));

    expect(error).toBeUndefined();
    expect(names).toEqual(["tool_called", "tool_called", "tool_approval_requested"]);
    expect(model.calls).toBe(1);
  });

  test("refuses an agent with parts it doesn't run, before any model call", async () => {
    const model = new ScriptedModel("never");
    const other = new Agent({ name: "other", model });
    const agent = (parts: Partial<ConstructorParameters<typeof Agent>[0]>) =>
      new Agent({ name: "loop", model, ...parts } as ConstructorParameters<typeof Agent>[0]);
    const tools = (more: Record<string, unknown>) => ({
      tools: [testTool("step", () => "", more)],
    });
    const outputSchema = {
      type: "object",
      properties: {},
      required: [],
      additionalProperties: false,
    };

    for (const [parts, message] of [
      [{ handoffs: [handoff(other)] }, "Agent loop uses handoffs, which isn't supported."],
      [{ modelSettings: { retry: { maxRetries: 1 } } }, "retries of a model call"],
      [{ modelSettings: { toolChoice: "required" } }, "a tool choice that ends after the first"],
      [tools({ outputSchema }), "Tool step has an output schema, which isn't supported."],
      [tools({ allowedCallers: ["direct"] }), "Tool step has allowed callers"],
    ] as const) {
      await expect(new Runner().run(agent(parts as never), "go")).rejects.toThrow(message);
    }
    expect(model.calls).toBe(0);
  });
});
