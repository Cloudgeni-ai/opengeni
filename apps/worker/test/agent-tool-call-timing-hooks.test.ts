import { expect, test } from "bun:test";
import { Agent, Runner, tool } from "@openai/agents";
import { ScriptedModel, assistantMessage, functionCall } from "@opengeni/testing/scripted-model";
import {
  RoutingSandboxSession,
  observeAgentToolCallTiming,
  runToolCallWithSandboxTiming,
  type AgentToolCallTimingEvent,
  type RoutableBackendSession,
} from "@opengeni/runtime";

test("the run reports each tool call's start and end with its own routed sandbox time", async () => {
  const home: RoutableBackendSession = {
    state: { manifest: { root: "/workspace" } },
    exec: async () => {
      await Bun.sleep(10);
      return { stdout: "ran", exitCode: 0 };
    },
  };
  const proxy = new RoutingSandboxSession({
    readPointer: async () => ({ activeSandboxId: null, activeEpoch: 0 }),
    resolveActiveBackend: async () => ({ session: home, sandboxId: null, kind: "modal" }),
  });
  const parameters = {
    type: "object" as const,
    properties: {},
    required: [],
    additionalProperties: false as const,
  };
  const agent = new Agent({
    name: "tool-timing",
    model: new ScriptedModel([
      { output: [functionCall("sandboxed", {}, "call-a"), functionCall("local", {}, "call-b")] },
      { output: [assistantMessage("done")] },
    ]),
    tools: [
      tool({
        name: "sandboxed",
        description: "Offline fixture",
        parameters,
        strict: false,
        // As the turn's sandbox tool wrapper scopes each call.
        execute: async (_input: unknown, _context: unknown, details: unknown) =>
          await runToolCallWithSandboxTiming(
            (details as { toolCall: { callId: string } }).toolCall.callId,
            async () => {
              await proxy.exec({ cmd: "one" });
              await proxy.exec({ cmd: "two" });
              return "ok";
            },
          ),
      }),
      tool({
        name: "local",
        description: "Offline fixture",
        parameters,
        strict: false,
        execute: async () => "ok",
      }),
    ],
  });
  const events: AgentToolCallTimingEvent[] = [];
  const runner = new Runner({ tracingDisabled: true });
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

  const byCall = (callId: string) => events.filter((event) => event.callId === callId);
  expect(byCall("call-a").map((event) => [event.kind, event.toolName])).toEqual([
    ["start", "sandboxed"],
    ["end", "sandboxed"],
  ]);
  const end = byCall("call-a")[1] as Extract<AgentToolCallTimingEvent, { kind: "end" }>;
  expect(end.sandbox?.operations).toBe(2);
  expect(end.sandbox!.phasesMs.provider).toBeGreaterThanOrEqual(18);
  const local = byCall("call-b");
  expect(local.map((event) => event.kind)).toEqual(["start", "end"]);
  expect((local[1] as Extract<AgentToolCallTimingEvent, { kind: "end" }>).sandbox).toBeUndefined();
});
