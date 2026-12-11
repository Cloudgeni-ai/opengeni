import { expect, test } from "bun:test";
import {
  DirectSandboxOperationBudget,
  RoutingSandboxSession,
  type RoutableBackendSession,
} from "../src/sandbox";
import { withSandboxProviderCapture } from "../src/sandbox/provider-operation-gate";

function proxyFor(
  backend: RoutableBackendSession,
  budget: DirectSandboxOperationBudget,
  observations: { op: string; outcome: string }[],
): RoutingSandboxSession {
  return new RoutingSandboxSession({
    readPointer: async () => ({ activeSandboxId: null, activeEpoch: 0 }),
    resolveActiveBackend: async () => ({ session: backend, sandboxId: null, kind: "modal" }),
    onOperation: ({ op, outcome }) => observations.push({ op, outcome }),
    admitProviderCall: budget.admitProviderCall,
  });
}

test("routed provider calls pass the request budget, and a refused call never reaches the provider", async () => {
  let providerCalls = 0;
  let failing = true;
  const backend: RoutableBackendSession = {
    async pathExists() {
      providerCalls += 1;
      if (failing) throw new Error("provider transport unavailable");
      return true;
    },
  };
  const budget = new DirectSandboxOperationBudget({
    deadlineMs: 60_000,
    maxConsecutiveFailures: 3,
    backoffBaseMs: 1,
    backoffMaxMs: 5,
    refusalDelayMs: 5,
    failureWindowMs: 0,
  });
  const observations: { op: string; outcome: string }[] = [];
  const proxy = proxyFor(backend, budget, observations);

  // A success between failures resets the count.
  await expect(proxy.pathExists("/workspace/a")).rejects.toThrow("provider transport unavailable");
  failing = false;
  expect(await proxy.pathExists("/workspace/a")).toBe(true);
  failing = true;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await expect(proxy.pathExists("/workspace/a")).rejects.toThrow(
      "provider transport unavailable",
    );
  }
  expect(budget.abandoned).toMatchObject({
    reason: "provider_failures",
    lastFailedOperation: "pathExists",
  });
  expect(providerCalls).toBe(5);

  // Abandoned: the next call fails with the abandonment, without a provider
  // call and without a provider-failure observation.
  await expect(proxy.pathExists("/workspace/a")).rejects.toBe(budget.abandoned!);
  expect(providerCalls).toBe(5);
  expect(observations.map((o) => o.outcome)).toEqual([
    "failed",
    "ok",
    "failed",
    "failed",
    "failed",
  ]);
  budget.dispose();
});

test("a mutating call is admitted before its durable admission, so a refused one writes none", async () => {
  let providerWrites = 0;
  const durableAdmissions: string[] = [];
  const settlements: string[] = [];
  const backend: RoutableBackendSession = {
    async writeFile() {
      providerWrites += 1;
      throw new Error("provider transport unavailable");
    },
  };
  const budget = new DirectSandboxOperationBudget({
    deadlineMs: 60_000,
    maxConsecutiveFailures: 1,
    backoffBaseMs: 1,
    backoffMaxMs: 5,
    refusalDelayMs: 5,
    failureWindowMs: 0,
  });
  let mutationsInFlight = 0;
  let maxMutationsInFlight = 0;
  const proxy = new RoutingSandboxSession({
    readPointer: async () => ({ activeSandboxId: null, activeEpoch: 0 }),
    resolveActiveBackend: async () => ({ session: backend, sandboxId: null, kind: "modal" }),
    admitProviderCall: budget.admitProviderCall,
    trackWorkspaceMutation: async (work) => {
      mutationsInFlight += 1;
      maxMutationsInFlight = Math.max(maxMutationsInFlight, mutationsInFlight);
      try {
        return await budget.trackWorkspaceMutation(work);
      } finally {
        mutationsInFlight -= 1;
      }
    },
    beforeMutation: async ({ op }) => {
      durableAdmissions.push(op);
      return { op };
    },
    afterMutation: async ({ outcome }) => {
      settlements.push(outcome);
      return null;
    },
  });

  await expect(proxy.writeFile({ path: "/workspace/a", content: "x" })).rejects.toThrow(
    "provider transport unavailable",
  );
  expect(budget.abandoned).toMatchObject({ reason: "provider_failures" });
  expect(durableAdmissions).toEqual(["writeFile"]);
  expect(settlements).toEqual(["rejected"]);

  // Refused before its durable admission: no admission row, no provider call.
  await expect(proxy.writeFile({ path: "/workspace/a", content: "x" })).rejects.toBe(
    budget.abandoned!,
  );
  expect(durableAdmissions).toEqual(["writeFile"]);
  expect(settlements).toEqual(["rejected"]);
  expect(providerWrites).toBe(1);
  expect(maxMutationsInFlight).toBe(1);
  expect(mutationsInFlight).toBe(0);
  budget.dispose();
});

test("a call admitted early never reaches the provider if the request is stopped during its durable admission", async () => {
  let providerWrites = 0;
  const settlements: string[] = [];
  const backend: RoutableBackendSession = {
    async writeFile() {
      providerWrites += 1;
    },
  };
  const budget = new DirectSandboxOperationBudget({ deadlineMs: 30, refusalDelayMs: 1 });
  const proxy = new RoutingSandboxSession({
    readPointer: async () => ({ activeSandboxId: null, activeEpoch: 0 }),
    resolveActiveBackend: async () => ({ session: backend, sandboxId: null, kind: "modal" }),
    admitProviderCall: budget.admitProviderCall,
    trackWorkspaceMutation: budget.trackWorkspaceMutation,
    // The deadline passes while the durable admission is being written.
    beforeMutation: async ({ op }) => {
      await new Promise((resolve) => budget.signal.addEventListener("abort", resolve));
      return { op };
    },
    afterMutation: async ({ outcome }) => {
      settlements.push(outcome);
      return null;
    },
  });
  const error = await proxy
    .writeFile({ path: "/workspace/a", content: "x" })
    .catch((caught: unknown) => caught);
  expect(budget.abandoned).toMatchObject({ reason: "deadline" });
  expect(error).toBe(budget.abandoned!);
  expect(providerWrites).toBe(0);
  expect(settlements).toEqual(["rejected"]);
  budget.dispose();
});

test("a write queued behind a capture is counted from when it starts, so its failure is not lost", async () => {
  const backend: RoutableBackendSession = {
    async writeFile() {
      throw new Error("provider transport unavailable");
    },
  };
  const budget = new DirectSandboxOperationBudget({
    deadlineMs: 60_000,
    maxConsecutiveFailures: 2,
    backoffBaseMs: 1,
    backoffMaxMs: 1,
    failureWindowMs: 0,
  });
  const proxy = new RoutingSandboxSession({
    readPointer: async () => ({ activeSandboxId: null, activeEpoch: 0 }),
    resolveActiveBackend: async () => ({ session: backend, sandboxId: null, kind: "modal" }),
    admitProviderCall: budget.admitProviderCall,
    trackWorkspaceMutation: budget.trackWorkspaceMutation,
  });
  let releaseCapture!: () => void;
  const captureHeld = new Promise<void>((resolve) => {
    releaseCapture = resolve;
  });
  let captureEntered!: () => void;
  const entered = new Promise<void>((resolve) => {
    captureEntered = resolve;
  });
  const capture = withSandboxProviderCapture(backend, async () => {
    captureEntered();
    await captureHeld;
  });
  await entered;
  // The write is admitted, then waits behind the capture.
  const write = proxy
    .writeFile({ path: "/workspace/a", content: "x" })
    .catch((error: unknown) => error);
  await Bun.sleep(10);
  // Another call of the same request fails meanwhile.
  (await budget.admitProviderCall("pathExists"))("failed");
  releaseCapture();
  await capture;
  expect(await write).toBeInstanceOf(Error);
  // Both failures count: the write's own failure is not discarded as part of
  // an earlier fan-out.
  expect(budget.abandoned).toMatchObject({ reason: "provider_failures" });
  budget.dispose();
});

test("a read still queued behind a capture when its request stops never runs and holds nothing", async () => {
  let providerCalls = 0;
  const backend: RoutableBackendSession = {
    async pathExists() {
      providerCalls += 1;
      return true;
    },
  };
  const budget = new DirectSandboxOperationBudget({
    deadlineMs: 50,
    settleGraceMs: 20,
    refusalDelayMs: 1,
  });
  const observations: { op: string; outcome: string }[] = [];
  const proxy = proxyFor(backend, budget, observations);
  let releaseCapture!: () => void;
  const captureHeld = new Promise<void>((resolve) => {
    releaseCapture = resolve;
  });
  let captureEntered!: () => void;
  const entered = new Promise<void>((resolve) => {
    captureEntered = resolve;
  });
  const capture = withSandboxProviderCapture(backend, async () => {
    captureEntered();
    await captureHeld;
  });
  await entered;
  // A stalled capture: the read is admitted, then waits for the gate until
  // the deadline stops the request.
  const caught = await budget
    .run(async () => await proxy.pathExists("/workspace/a"))
    .catch((error: unknown) => error);
  expect(caught).toMatchObject({ reason: "deadline" });
  // Before: the read stayed counted as in flight, so the caller kept its
  // holder (and heartbeat) until the capture ended, up to the 10-minute cap.
  expect(budget.unsettledOperation).toBeNull();
  releaseCapture();
  await capture;
  await Bun.sleep(10);
  expect(providerCalls).toBe(0);
  expect(observations).toEqual([]);
  // The gate is free: a later operation on the session runs at once.
  await withSandboxProviderCapture(backend, async () => undefined);
  budget.dispose();
});

test("a provider helper admitted just before its request stops never reaches the provider", async () => {
  let providerCancels = 0;
  const backend = {
    supportsPty: () => true,
    commandCancellationTransport: async () => "shell_session" as const,
    cancelPendingExecCommand: async () => {
      providerCancels += 1;
    },
    execCommand: async () => "Process exited with code 0\n\nOutput:\ndata",
  } as RoutableBackendSession;
  const budget = new DirectSandboxOperationBudget({ deadlineMs: 30, refusalDelayMs: 1 });
  const settlements: string[] = [];
  const proxy = new RoutingSandboxSession({
    readPointer: async () => ({ activeSandboxId: null, activeEpoch: 0 }),
    resolveActiveBackend: async () => ({ session: backend, sandboxId: null, kind: "modal" }),
    admitProviderCall: async (op, options) => {
      const settle = await budget.admitProviderCall(op, options);
      if (op !== "cancelPendingExecCommand") return settle;
      // The deadline passes after the helper was admitted, before it dispatches.
      await new Promise((resolve) => budget.signal.addEventListener("abort", resolve));
      return Object.assign(
        (outcome: Parameters<typeof settle>[0]) => {
          settlements.push(outcome);
          settle(outcome);
        },
        { start: settle.start, signal: settle.signal },
      );
    },
  });
  const error = await proxy
    .execSynchronous({ cmd: "read once" }, async (session) => {
      await session.cancelPendingExecCommand!();
      return { exitCode: 0, stdout: "", stderr: "" } as never;
    })
    .catch((caught: unknown) => caught);
  expect(budget.abandoned).toMatchObject({ reason: "deadline" });
  expect(error).toBe(budget.abandoned!);
  // Before: the helper still cancelled on the provider after the stop.
  expect(providerCancels).toBe(0);
  expect(settlements).toEqual(["not_dispatched"]);
  budget.dispose();
});
