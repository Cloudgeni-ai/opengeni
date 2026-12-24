import { describe, expect, test } from "bun:test";
import {
  Agent,
  ToolCallError,
  addTraceProcessor,
  handoff,
  setTracingDisabled,
  tool,
  type AgentInputItem,
  type AgentOutputItem,
  type Trace,
  type TracingProcessor,
} from "@openai/agents";
import { ScriptedModel, functionCall } from "@opengeni/testing/scripted-model";
import { Runner } from "./support/agent-loop";

const COMPLETED_PEERS = Symbol.for("opengeni.toolCall.completedPeers");
const noParameters = {
  type: "object" as const,
  properties: {},
  required: [],
  additionalProperties: false as const,
};

/** A tool the model can call without arguments. A failure ends the run instead of becoming a result. */
function testTool(name: string, execute: () => unknown, more: Record<string, unknown> = {}) {
  return tool({
    name,
    description: name,
    parameters: noParameters,
    strict: false,
    errorFunction: null,
    execute: async () => execute(),
    ...more,
  });
}

function agentThatCalls(calls: AgentOutputItem[], tools: ReturnType<typeof testTool>[]) {
  const model = new ScriptedModel([{ output: calls }, { outputText: "done" }]);
  return { model, agent: new Agent({ name: "loop", model, tools }) };
}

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
      COMPLETED_PEERS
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
    expect(COMPLETED_PEERS in (error as object)).toBe(false);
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
    expect(model.calls).toBe(1);
    expect(result.history.map((item) => item.type)).toEqual([
      "message",
      "function_call",
      "function_call_result",
    ]);
  });

  test("an answer is part of the history before its items are announced", async () => {
    const { agent } = agentThatCalls(
      [functionCall("step", {}, "c1")],
      [testTool("step", () => "ok")],
    );

    const result = await new Runner().run(agent, "go", { stream: true });
    const announced: [string, boolean][] = [];
    for await (const event of result) {
      if (event.type !== "run_item_stream_event") continue;
      const item = event.item.rawItem as AgentInputItem;
      announced.push([item.type!, result.state.history.includes(item)]);
    }

    expect(announced).toEqual([
      // A call joins the history with its result, so it isn't there while it runs.
      ["function_call", false],
      ["function_call_result", true],
      ["message", true],
    ]);
    expect(result.history.map((item) => item.type)).toEqual([
      "message",
      "function_call",
      "function_call_result",
      "message",
    ]);
  });

  test("a call that waits for approval stays out of the history, with its reasoning", async () => {
    const { agent } = agentThatCalls(
      [
        functionCall("step", {}, "c1"),
        { type: "reasoning", id: "rs_1", content: [] },
        functionCall("send", {}, "c2"),
      ],
      [testTool("step", () => "ok"), testTool("send", () => "sent", { needsApproval: true })],
    );

    const result = await new Runner().run(agent, "go");

    expect(result.interruptions).toHaveLength(1);
    expect(result.history.map((item) => [item.type, (item as { callId?: string }).callId])).toEqual(
      [
        ["message", undefined],
        ["function_call", "c1"],
        ["function_call_result", "c1"],
      ],
    );
  });

  test("nothing can change an item of the history while tests run", async () => {
    const { agent } = agentThatCalls(
      [functionCall("step", {}, "c1")],
      [testTool("step", () => ({ nested: ["ok"] }))],
    );

    const { history } = await new Runner().run(agent, [
      { type: "message", role: "user", content: [{ type: "input_text", text: "go" }] },
    ]);

    const [question, call] = history as unknown as Record<string, any>[];
    expect(() => (question!.content[0].text = "stop")).toThrow(TypeError);
    expect(() => (call!.arguments = '{"changed":true}')).toThrow(TypeError);
    expect(() => delete call!.name).toThrow(TypeError);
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

  test("refuses an agent with parts it doesn't run, before any model call", async () => {
    const model = new ScriptedModel("never");
    const other = new Agent({ name: "other", model });
    const agent = new Agent({ name: "loop", model, handoffs: [handoff(other)] });

    await expect(new Runner().run(agent, "go")).rejects.toThrow(
      "Agent loop uses handoffs, which isn't supported.",
    );
    expect(model.calls).toBe(0);
  });
});
