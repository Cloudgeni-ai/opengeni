// The run's tool hooks report each tool call's start and end, the end with
// that call's own routed sandbox time. Runs through the SDK runner with the
// production tool wrapper, so the run context the hooks key by is the one
// the wrapper scoped the call under.

import { expect, test } from "bun:test";
import { Agent, applyPatchTool, tool, type Tool } from "@openai/agents";
import { Runner } from "../../../packages/runtime/test/support/agent-loop";
import { ScriptedModel, assistantMessage, functionCall } from "@opengeni/testing/scripted-model";
import {
  RoutingSandboxSession,
  createTurnToolCancellationController,
  observeAgentToolCallTiming,
  type AgentToolCallTimingEvent,
  type RoutableBackendSession,
} from "@opengeni/runtime";

function sandbox(providerMs: number) {
  const home: RoutableBackendSession = {
    state: { manifest: { root: "/workspace" } },
    exec: async () => {
      await Bun.sleep(providerMs);
      return { stdout: "ran", exitCode: 0 };
    },
  };
  return new RoutingSandboxSession({
    readPointer: async () => ({ activeSandboxId: null, activeEpoch: 0 }),
    resolveActiveBackend: async () => ({ session: home, sandboxId: null, kind: "modal" }),
  });
}

const parameters = {
  type: "object" as const,
  properties: {},
  required: [],
  additionalProperties: false as const,
};

/** One run: `sandboxed` runs `operations` routed execs, `local` none, and
 * a hosted apply_patch call runs two. Every run reuses the same call ids. */
async function runOnce(operations: number) {
  const proxy = sandbox(10);
  const tools = createTurnToolCancellationController().wrapTools([
    tool({
      name: "sandboxed",
      description: "Offline fixture",
      parameters,
      strict: false,
      execute: async () => {
        for (let i = 0; i < operations; i += 1) await proxy.exec({ cmd: `op-${i}` });
        return "ok";
      },
    }),
    tool({
      name: "local",
      description: "Offline fixture",
      parameters,
      strict: false,
      execute: async () => "ok",
    }),
    applyPatchTool({
      editor: {
        createFile: async () => ({ status: "completed" as const }),
        updateFile: async () => {
          await proxy.exec({ cmd: "read" });
          await proxy.exec({ cmd: "write" });
          return { status: "completed" as const };
        },
        deleteFile: async () => ({ status: "completed" as const }),
      },
    }),
  ] as Tool<unknown>[]);
  const agent = new Agent({
    name: "tool-timing",
    model: new ScriptedModel([
      {
        output: [
          functionCall("sandboxed", {}, "call_0"),
          functionCall("local", {}, "call_1"),
          {
            type: "apply_patch_call",
            callId: "call_2",
            status: "completed",
            operation: { type: "update_file", path: "a.txt", diff: "@@\n-a\n+b\n" },
          } as never,
        ],
      },
      { output: [assistantMessage("done")] },
    ]),
    tools: tools as Tool<unknown>[],
  });
  const events: AgentToolCallTimingEvent[] = [];
  const runner = new Runner();
  observeAgentToolCallTiming(runner, (event) => {
    events.push(event);
    // A failing observer never reaches the run.
    throw new Error("observer failure");
  });
  const stream = await runner.run(agent, "test", { stream: true });
  for await (const _ of stream.toStream()) {
    // drain
  }
  await stream.completed;
  expect(stream.finalOutput).toBe("done");
  const endOf = (callId: string) =>
    events.find(
      (event): event is Extract<AgentToolCallTimingEvent, { kind: "end" }> =>
        event.kind === "end" && event.callId === callId,
    );
  return { events, endOf };
}

test("each tool call's end carries its own routed sandbox time, also across concurrent runs", async () => {
  const [one, three] = await Promise.all([runOnce(1), runOnce(3)]);

  for (const run of [one, three]) {
    expect(
      run.events
        .filter((event) => event.kind === "start" || event.kind === "end")
        .map((event) => [event.kind, (event as { callId: string }).callId]),
    ).toContainEqual(["start", "call_0"]);
    expect(run.endOf("call_1")).toMatchObject({ toolName: "local" });
    expect(run.endOf("call_1")!.sandbox).toBeUndefined();
    // Hosted apply_patch: its editor's operations, by the run's scope.
    expect(run.endOf("call_2")).toMatchObject({ toolName: "apply_patch" });
    expect(run.endOf("call_2")!.sandbox?.operations).toBe(2);
  }
  // Both runs used call_0; each got only its own operations.
  expect(one.endOf("call_0")!.sandbox?.operations).toBe(1);
  expect(three.endOf("call_0")!.sandbox?.operations).toBe(3);
  expect(three.endOf("call_0")!.sandbox!.phasesMs.provider).toBeGreaterThanOrEqual(27);
});
