import { describe, expect, test } from "bun:test";
import { DirectSandboxOperationBudget, SandboxDirectOperationAbandonedError } from "../src/sandbox";

const fast = { backoffBaseMs: 1, backoffMaxMs: 4, settleGraceMs: 50 } as const;

async function call(
  budget: DirectSandboxOperationBudget,
  outcome: "ok" | "failed" | "not_found" | "rejected",
): Promise<void> {
  const settle = await budget.admitProviderCall("writeStdin");
  settle(outcome);
}

describe("DirectSandboxOperationBudget", () => {
  test("stops after the consecutive provider-failure limit and refuses further calls", async () => {
    const abandoned: SandboxDirectOperationAbandonedError[] = [];
    const budget = new DirectSandboxOperationBudget({
      deadlineMs: 60_000,
      maxConsecutiveFailures: 3,
      ...fast,
      onAbandon: (error) => abandoned.push(error),
    });
    await call(budget, "failed");
    await call(budget, "failed");
    expect(budget.abandoned).toBeNull();
    await call(budget, "failed");

    expect(budget.signal.aborted).toBe(true);
    expect(abandoned).toHaveLength(1);
    expect(abandoned[0]).toMatchObject({
      reason: "provider_failures",
      lastFailedOperation: "writeStdin",
      consecutiveFailures: 3,
    });
    expect(budget.signal.reason).toBe(abandoned[0]);
    await expect(budget.admitProviderCall("writeStdin")).rejects.toBe(abandoned[0]!);
    budget.dispose();
  });

  test("a successful or definite provider answer resets the failure count", async () => {
    const budget = new DirectSandboxOperationBudget({
      deadlineMs: 60_000,
      maxConsecutiveFailures: 3,
      ...fast,
    });
    for (let round = 0; round < 5; round += 1) {
      await call(budget, "failed");
      await call(budget, "failed");
      await call(budget, round % 2 === 0 ? "ok" : "not_found");
    }
    expect(budget.abandoned).toBeNull();
    budget.dispose();
  });

  test("backs off exponentially between consecutive failures", async () => {
    const budget = new DirectSandboxOperationBudget({
      deadlineMs: 60_000,
      maxConsecutiveFailures: 10,
      backoffBaseMs: 40,
      backoffMaxMs: 80,
    });
    await call(budget, "failed");
    let startedAt = performance.now();
    await call(budget, "failed");
    expect(performance.now() - startedAt).toBeGreaterThanOrEqual(35);
    startedAt = performance.now();
    await budget.admitProviderCall("writeStdin");
    const waited = performance.now() - startedAt;
    expect(waited).toBeGreaterThanOrEqual(75);
    expect(waited).toBeLessThan(400);
    budget.dispose();
  });

  test("one parallel fan-out counts as one failure; a sequential retry counts every attempt", async () => {
    const budget = new DirectSandboxOperationBudget({
      deadlineMs: 60_000,
      maxConsecutiveFailures: 3,
      ...fast,
    });
    // Sixteen reads started together all fail: one failure, not sixteen.
    const settles = await Promise.all(
      Array.from({ length: 16 }, () => budget.admitProviderCall("readFile")),
    );
    for (const settle of settles) settle("failed");
    expect(budget.abandoned).toBeNull();
    await call(budget, "failed");
    expect(budget.abandoned).toBeNull();
    await call(budget, "failed");
    expect(budget.abandoned?.reason).toBe("provider_failures");
    budget.dispose();
  });

  test("the hard deadline abandons an operation that never settles", async () => {
    const abandoned: SandboxDirectOperationAbandonedError[] = [];
    const budget = new DirectSandboxOperationBudget({
      deadlineMs: 100,
      ...fast,
      onAbandon: (error) => abandoned.push(error),
    });
    const startedAt = performance.now();
    const error = await budget.run(() => new Promise<never>(() => {})).catch((e: unknown) => e);
    const elapsed = performance.now() - startedAt;

    expect(error).toBeInstanceOf(SandboxDirectOperationAbandonedError);
    expect(error).toMatchObject({ reason: "deadline", lastFailedOperation: null });
    expect(abandoned).toEqual([error as SandboxDirectOperationAbandonedError]);
    expect(elapsed).toBeGreaterThanOrEqual(95);
    expect(elapsed).toBeLessThan(1_000);
  });

  test("an invalid deadline falls back to the default instead of failing the request", () => {
    for (const deadlineMs of [Number.NaN, 0, -1, undefined as unknown as number]) {
      const budget = new DirectSandboxOperationBudget({ deadlineMs });
      expect(budget.abandoned).toBeNull();
      budget.dispose();
    }
  });

  test("a long bounded step extends the deadline to cover it; a shorter one never shortens it", async () => {
    const abandoned: SandboxDirectOperationAbandonedError[] = [];
    const budget = new DirectSandboxOperationBudget({
      deadlineMs: 100,
      ...fast,
      onAbandon: (error) => abandoned.push(error),
    });
    budget.extendDeadline(300);
    budget.extendDeadline(10);
    await Bun.sleep(200);
    expect(budget.abandoned).toBeNull();
    await Bun.sleep(250);
    expect(abandoned).toHaveLength(1);
    expect(abandoned[0]!.reason).toBe("deadline");
    // The reported limit is the extended one.
    expect(abandoned[0]!.deadlineMs).toBeGreaterThanOrEqual(295);
    budget.extendDeadline(60_000);
    expect(budget.abandoned).toBe(abandoned[0]!);
  });

  test("run returns the result and waits for an abandoned operation to unwind within the grace", async () => {
    const ok = new DirectSandboxOperationBudget({ deadlineMs: 60_000, ...fast });
    expect(await ok.run(async () => "done")).toBe("done");
    await expect(
      ok.run(async () => {
        throw new Error("operation failed");
      }),
    ).rejects.toThrow("operation failed");
    ok.dispose();

    // The operation stops on its own once its provider calls are refused;
    // the caller sees the abandonment rather than that refusal.
    const budget = new DirectSandboxOperationBudget({
      deadlineMs: 60_000,
      maxConsecutiveFailures: 2,
      ...fast,
      settleGraceMs: 5_000,
    });
    let unwound = false;
    const startedAt = performance.now();
    const error = await budget
      .run(async () => {
        try {
          for (;;) await call(budget, "failed");
        } finally {
          unwound = true;
        }
      })
      .catch((e: unknown) => e);
    expect(error).toMatchObject({ reason: "provider_failures", consecutiveFailures: 2 });
    expect(unwound).toBe(true);
    expect(performance.now() - startedAt).toBeLessThan(1_000);
    budget.dispose();
  });

  test("a refusal arrives only after the longest backoff, so an error-ignoring loop cannot spin", async () => {
    const budget = new DirectSandboxOperationBudget({
      deadlineMs: 60_000,
      maxConsecutiveFailures: 1,
      backoffBaseMs: 1,
      backoffMaxMs: 60,
      settleGraceMs: 200,
    });
    let attempts = 0;
    const error = await budget
      .run(async () => {
        for (;;) {
          attempts += 1;
          await call(budget, "failed").catch(() => undefined);
        }
      })
      .catch((e: unknown) => e);
    expect(error).toMatchObject({ reason: "provider_failures" });
    // One failure, then refusals paced at 60 ms through a 200 ms grace.
    expect(attempts).toBeLessThanOrEqual(6);
    budget.dispose();
  });
});
