import { describe, expect, test } from "bun:test";
import { AgentStepTiming } from "../src/activities/agent-turn/agent-step-timing";

type Observed = { name: string; labels: Record<string, string>; value: number };

function harness() {
  let clock = 0;
  const observed: Observed[] = [];
  const timing = new AgentStepTiming(
    {
      observeHistogram: (input) =>
        observed.push({
          name: input.name,
          labels: (input.labels ?? {}) as Record<string, string>,
          value: input.value,
        }),
    },
    { now: () => clock },
  );
  const at = (ms: number) => {
    clock = ms;
  };
  const step = (phase: string) =>
    observed
      .filter((entry) => entry.name === "opengeni_agent_step_phase_seconds")
      .filter((entry) => entry.labels.phase === phase)
      .map((entry) => ({ tools: entry.labels.tools, seconds: entry.value }));
  const call = (family: string, phase: string) =>
    observed
      .filter((entry) => entry.name === "opengeni_agent_tool_call_phase_seconds")
      .filter((entry) => entry.labels.family === family && entry.labels.phase === phase)
      .map((entry) => entry.value);
  return { timing, at, step, call, observed };
}

describe("AgentStepTiming", () => {
  test("splits a shell step into exclusive phases that add up to the whole step", () => {
    const { timing, at, step, call } = harness();
    at(1_000);
    timing.onModelResponse();
    at(1_020);
    timing.onToolGateEnter();
    at(1_130);
    timing.onToolGateRelease();
    at(1_140);
    timing.onToolCall({ kind: "start", callId: "a", toolName: "exec_command" });
    at(1_150);
    timing.onToolCall({ kind: "start", callId: "b", toolName: "exec_command" });
    at(1_450);
    timing.onToolCall({
      kind: "end",
      callId: "b",
      toolName: "exec_command",
      sandbox: {
        operations: 1,
        routedMs: 200,
        phasesMs: { route: 10, admission: 40, provider: 120, settlement: 30 },
      },
    });
    at(2_140);
    timing.onToolCall({ kind: "end", callId: "a", toolName: "exec_command" });
    at(2_300);
    timing.onModelEntry("model_entry");
    // A transport recheck never moves the entry.
    at(2_350);
    timing.onModelEntry("transport");
    at(2_500);
    timing.onDispatch();

    const seconds = (phase: string) => step(phase).map((entry) => entry.seconds);
    expect(step("total")).toEqual([{ tools: "shell", seconds: 1.5 }]);
    expect(seconds("response_processing")).toEqual([0.02]);
    expect(seconds("call_durability")).toEqual([0.11]);
    expect(seconds("tool_wait")).toEqual([0.01]);
    expect(seconds("tool_execution")).toEqual([1]);
    expect(seconds("after_tools")).toEqual([0.16]);
    expect(seconds("pre_dispatch")).toEqual([0.2]);
    const parts = [
      "response_processing",
      "call_durability",
      "tool_wait",
      "tool_execution",
      "after_tools",
      "pre_dispatch",
    ].reduce((total, phase) => total + seconds(phase)[0]!, 0);
    expect(parts).toBeCloseTo(1.5, 9);

    expect(call("shell", "wait")).toEqual([0.01, 0.02]);
    expect(call("shell", "run").sort()).toEqual([0.3, 1]);
    // Only the call that used the sandbox gets sandbox phases and a wrapper.
    expect(call("shell", "sandbox_provider")).toEqual([0.12]);
    expect(call("shell", "sandbox_admission")).toEqual([0.04]);
    expect(call("shell", "wrapper")).toEqual([0.1]);
    expect(call("shell", "sibling_wait").sort()).toEqual([0, 0.69]);
  });

  test("tool resolution while the response is processed is its own catalog_wait phase", () => {
    const { timing, at, step } = harness();
    at(0);
    timing.onModelResponse();
    at(10);
    timing.onToolCall({ kind: "resolve_start" });
    // Overlapping resolutions count once.
    at(20);
    timing.onToolCall({ kind: "resolve_start" });
    at(3_010);
    timing.onToolCall({ kind: "resolve_end" });
    at(3_020);
    timing.onToolCall({ kind: "resolve_end" });
    at(3_030);
    timing.onToolGateEnter();
    timing.onToolGateRelease();
    timing.onToolCall({ kind: "start", callId: "a", toolName: "opengeni__knowledge_search" });
    at(3_100);
    timing.onToolCall({ kind: "end", callId: "a", toolName: "opengeni__knowledge_search" });
    // A resolution after the gate is not catalog wait of this response.
    timing.onToolCall({ kind: "resolve_start" });
    at(3_200);
    timing.onToolCall({ kind: "resolve_end" });
    timing.onModelEntry();
    at(3_250);
    timing.onDispatch();
    expect(step("catalog_wait")).toEqual([{ tools: "other", seconds: 3.01 }]);
    expect(step("response_processing")).toEqual([{ tools: "other", seconds: 0.02 }]);
    expect(step("total")).toEqual([{ tools: "other", seconds: 3.25 }]);
  });

  test("a step without tools and a mixed step are labelled apart", () => {
    const { timing, at, step } = harness();
    at(0);
    timing.onModelResponse();
    at(5);
    timing.onToolGateEnter();
    at(10);
    timing.onToolGateRelease();
    at(40);
    timing.onModelEntry();
    at(50);
    timing.onDispatch();
    expect(step("total")).toEqual([{ tools: "none", seconds: 0.05 }]);
    // Without tools, the gate's release to the next entry is after_tools.
    expect(step("after_tools")).toEqual([{ tools: "none", seconds: 0.03 }]);
    expect(step("tool_wait")).toEqual([]);

    at(100);
    timing.onModelResponse();
    at(110);
    timing.onToolCall({ kind: "start", callId: "s", toolName: "exec_command" });
    timing.onToolCall({ kind: "start", callId: "k", toolName: "opengeni__knowledge_search" });
    at(120);
    timing.onToolCall({ kind: "end", callId: "s", toolName: "exec_command" });
    timing.onToolCall({ kind: "end", callId: "k", toolName: "opengeni__knowledge_search" });
    at(130);
    timing.onModelEntry();
    timing.onDispatch();
    expect(step("total").at(-1)).toEqual({ tools: "mixed", seconds: 0.03 });
  });

  test("a dispatch without a response, or a response that ends the run, records no step", () => {
    const { timing, at, observed } = harness();
    at(10);
    timing.onModelEntry();
    timing.onDispatch();
    timing.onModelResponse();
    at(20);
    // The next response replaces an unfinished step; nothing is emitted for it.
    timing.onModelResponse();
    timing.onDispatch();
    expect(observed).toEqual([]);
  });

  test("telemetry failures never reach the caller", () => {
    const timing = new AgentStepTiming({
      observeHistogram: () => {
        throw new Error("registry down");
      },
    });
    timing.onModelResponse();
    timing.onToolCall({ kind: "start", callId: "a", toolName: "exec_command" });
    timing.onToolCall({ kind: "end", callId: "a", toolName: "exec_command" });
    timing.onModelEntry();
    expect(() => timing.onDispatch()).not.toThrow();
    expect(() => timing.onOutputPersisted("shell", 3)).not.toThrow();
  });
});
