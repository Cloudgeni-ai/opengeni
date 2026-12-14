// Each tool call's routed sandbox time is attributed to that call alone, even
// when calls of one response run at the same time, so the run's tool-end hook
// can split a call's time into sandbox phases and wrapper time.

import { describe, expect, test } from "bun:test";
import {
  RoutingSandboxSession,
  createTurnToolCancellationController,
  type RoutableBackendSession,
} from "../src/sandbox";
import {
  runToolCallWithSandboxTiming,
  takeToolCallSandboxTiming,
} from "../src/sandbox/routing/tool-call-sandbox-timing";

function functionTool(name: string, invoke: () => Promise<unknown>) {
  return {
    type: "function" as const,
    name,
    description: name,
    parameters: { type: "object", properties: {} },
    strict: false,
    invoke: async () => await invoke(),
  };
}

const call = (callId: string) => ({ toolCall: { callId } });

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
    beforeMutation: async () => ({ admission: "exact" }),
    afterMutation: async () => undefined,
  });
}

describe("tool call sandbox timing", () => {
  test("concurrent calls of one response each keep their own routed operations", async () => {
    const proxy = sandbox(15);
    const controller = createTurnToolCancellationController();
    const [one, two] = controller.wrapTools([
      functionTool("view_image", async () => {
        await proxy.exec({ cmd: "a" });
        await proxy.exec({ cmd: "b" });
        return "ok";
      }),
      functionTool("command_read", async () => {
        await Bun.sleep(5);
        return "no sandbox";
      }),
    ]);
    const [third] = controller.wrapTools([
      functionTool("view_image", async () => await proxy.exec({ cmd: "c" })),
    ]);
    await Promise.all([
      one!.invoke({}, "{}", call("call-two-ops") as never),
      two!.invoke({}, "{}", call("call-no-ops") as never),
      third!.invoke({}, "{}", call("call-one-op") as never),
    ]);

    const twoOps = takeToolCallSandboxTiming("call-two-ops");
    const oneOp = takeToolCallSandboxTiming("call-one-op");
    const noOps = takeToolCallSandboxTiming("call-no-ops");
    expect(twoOps?.operations).toBe(2);
    expect(oneOp?.operations).toBe(1);
    expect(noOps?.operations ?? 0).toBe(0);
    expect(twoOps!.phasesMs.provider).toBeGreaterThanOrEqual(28);
    expect(oneOp!.phasesMs.provider).toBeGreaterThanOrEqual(14);
    expect(oneOp!.phasesMs.provider).toBeLessThan(twoOps!.phasesMs.provider!);
  });

  test("a nested invocation adds to the enclosing call", async () => {
    const proxy = sandbox(1);
    await runToolCallWithSandboxTiming("outer", async () => {
      await proxy.exec({ cmd: "outer" });
      await runToolCallWithSandboxTiming("inner", async () => await proxy.exec({ cmd: "inner" }));
    });
    expect(takeToolCallSandboxTiming("outer")?.operations).toBe(2);
    expect(takeToolCallSandboxTiming("inner")).toBeUndefined();
  });
});
