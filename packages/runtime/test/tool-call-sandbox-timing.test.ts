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
  resetApplyPatchSandboxTiming,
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
    const run = {};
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
      one!.invoke(run, "{}", call("call-two-ops") as never),
      two!.invoke(run, "{}", call("call-no-ops") as never),
      third!.invoke(run, "{}", call("call-one-op") as never),
    ]);

    const twoOps = takeToolCallSandboxTiming(run, "call-two-ops");
    const oneOp = takeToolCallSandboxTiming(run, "call-one-op");
    const noOps = takeToolCallSandboxTiming(run, "call-no-ops");
    expect(twoOps?.operations).toBe(2);
    expect(oneOp?.operations).toBe(1);
    expect(noOps?.operations ?? 0).toBe(0);
    expect(twoOps!.phasesMs.provider).toBeGreaterThanOrEqual(28);
    expect(oneOp!.phasesMs.provider).toBeGreaterThanOrEqual(14);
    expect(oneOp!.phasesMs.provider).toBeLessThan(twoOps!.phasesMs.provider!);
  });

  test("a nested invocation adds to the enclosing call", async () => {
    const proxy = sandbox(1);
    const run = {};
    await runToolCallWithSandboxTiming(run, "outer", async () => {
      await proxy.exec({ cmd: "outer" });
      await runToolCallWithSandboxTiming(
        run,
        "inner",
        async () => await proxy.exec({ cmd: "inner" }),
      );
    });
    expect(takeToolCallSandboxTiming(run, "outer")?.operations).toBe(2);
    expect(takeToolCallSandboxTiming(run, "inner")).toBeUndefined();
  });

  test("two runs reusing one call id keep their own operations", async () => {
    const proxy = sandbox(5);
    const runA = {};
    const runB = {};
    const controller = createTurnToolCancellationController();
    const [a, b] = controller.wrapTools([
      functionTool("view_image", async () => await proxy.exec({ cmd: "a" })),
      functionTool("view_image", async () => {
        await proxy.exec({ cmd: "b1" });
        await proxy.exec({ cmd: "b2" });
        return "ok";
      }),
    ]);
    await Promise.all([
      a!.invoke(runA, "{}", call("call_0") as never),
      b!.invoke(runB, "{}", call("call_0") as never),
    ]);
    expect(takeToolCallSandboxTiming(runA, "call_0")?.operations).toBe(1);
    expect(takeToolCallSandboxTiming(runB, "call_0")?.operations).toBe(2);
    // No run context: nothing is kept.
    expect(takeToolCallSandboxTiming(undefined, "call_0")).toBeUndefined();
  });

  test("a hosted apply_patch call's editor operations go to its run's current scope", async () => {
    const proxy = sandbox(5);
    const controller = createTurnToolCancellationController();
    const applyPatch = {
      type: "apply_patch" as const,
      name: "apply_patch",
      editor: {
        createFile: async () => await proxy.exec({ cmd: "create" }),
        updateFile: async () => {
          await proxy.exec({ cmd: "read" });
          await proxy.exec({ cmd: "write" });
        },
        deleteFile: async () => undefined,
      },
    };
    const [wrapped] = controller.wrapTools([applyPatch as never]) as unknown as Array<
      typeof applyPatch
    >;
    const run = {};
    const other = {};
    // A stale scope from an earlier call is reset when the next call starts.
    await wrapped!.editor.createFile({ type: "create_file" }, { runContext: run });
    resetApplyPatchSandboxTiming(run);
    await Promise.all([
      wrapped!.editor.updateFile({ type: "update_file" }, { runContext: run }),
      wrapped!.editor.createFile({ type: "create_file" }, { runContext: other }),
    ]);
    expect(takeToolCallSandboxTiming(run, "patch-call", { applyPatch: true })?.operations).toBe(2);
    expect(takeToolCallSandboxTiming(other, "patch-call", { applyPatch: true })?.operations).toBe(
      1,
    );
    // Taken once.
    expect(takeToolCallSandboxTiming(run, "patch-call", { applyPatch: true })).toBeUndefined();
  });
});
