import { expect, test } from "bun:test";
import {
  DirectSandboxOperationBudget,
  RoutingSandboxSession,
  type RoutableBackendSession,
} from "../src/sandbox";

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
