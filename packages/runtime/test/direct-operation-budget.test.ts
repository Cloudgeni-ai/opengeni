import { describe, expect, test } from "bun:test";
import { DirectSandboxOperationBudget, SandboxDirectOperationAbandonedError } from "../src/sandbox";

const fast = {
  backoffBaseMs: 1,
  backoffMaxMs: 4,
  refusalDelayMs: 4,
  failureWindowMs: 0,
  settleGraceMs: 50,
} as const;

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
      refusalDelayMs: 60,
      failureWindowMs: 0,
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
    // None of its refused calls reached the provider, so nothing holds it.
    expect(budget.unsettledOperation).toBeNull();
    budget.dispose();
  });

  test("a provider call still in flight after the grace stays tracked until it settles", async () => {
    const budget = new DirectSandboxOperationBudget({ deadlineMs: 30, ...fast });
    let finishCall!: () => void;
    const inFlightCall = new Promise<void>((resolve) => {
      finishCall = resolve;
    });
    const error = await budget
      .run(async () => {
        const settle = await budget.admitProviderCall("writeFile");
        await inFlightCall;
        settle("ok");
        // The operation itself goes on (an error-ignoring caller); only the
        // admitted call matters for releasing the hold.
        await new Promise<never>(() => {});
      })
      .catch((e: unknown) => e);
    expect(error).toMatchObject({ reason: "deadline" });
    // The request answers, but the admitted call is still running.
    const unsettled = budget.unsettledOperation;
    expect(unsettled).not.toBeNull();
    let settled = false;
    void unsettled!.then(() => {
      settled = true;
    });
    await Bun.sleep(20);
    expect(settled).toBe(false);
    finishCall();
    await unsettled;
    expect(settled).toBe(true);
    budget.dispose();
  });

  test("a workspace write still in flight after the grace stays tracked until it finishes", async () => {
    const budget = new DirectSandboxOperationBudget({ deadlineMs: 30, ...fast });
    let finishWrite!: () => void;
    const write = new Promise<void>((resolve) => {
      finishWrite = resolve;
    });
    const error = await budget
      .run(async () => await budget.trackWorkspaceMutation(async () => await write))
      .catch((e: unknown) => e);
    expect(error).toMatchObject({ reason: "deadline" });
    const unsettled = budget.unsettledOperation;
    expect(unsettled).not.toBeNull();
    finishWrite();
    await unsettled;
    budget.dispose();
  });

  test("a write the operation started without waiting stays tracked after it unwinds", async () => {
    // Terminal cleanup starts a helper command and stops waiting for it when
    // the operation is abandoned; that write is still the sandbox's writer.
    for (const abandon of [true, false]) {
      const budget = new DirectSandboxOperationBudget({
        deadlineMs: abandon ? 20 : 60_000,
        ...fast,
      });
      let finishWrite!: () => void;
      const write = new Promise<void>((resolve) => {
        finishWrite = resolve;
      });
      const outcome = await budget
        .run(async () => {
          void budget.trackWorkspaceMutation(async () => await write);
          // Abandoned: the operation unwinds at once, its write still running.
          if (abandon) await abortable(budget.signal);
          return "answered";
        })
        .catch((e: unknown) => e);
      if (abandon) expect(outcome).toMatchObject({ reason: "deadline" });
      else expect(outcome).toBe("answered");
      const unsettled = budget.unsettledOperation;
      expect(unsettled).not.toBeNull();
      let settled = false;
      void unsettled!.then(() => {
        settled = true;
      });
      await Bun.sleep(10);
      expect(settled).toBe(false);
      finishWrite();
      await unsettled;
      budget.dispose();
    }
  });

  test("an early-admitted call counts against the failures from when it started", async () => {
    const budget = new DirectSandboxOperationBudget({
      deadlineMs: 60_000,
      maxConsecutiveFailures: 2,
      backoffBaseMs: 1,
      backoffMaxMs: 1,
      failureWindowMs: 0,
    });
    // Admitted before its durable admission; a supervision check fails in
    // between, then the call itself starts and fails.
    const early = await budget.admitProviderCall("exec");
    (await budget.admitProviderCall("verifyCommandSupervisionCapability"))("failed");
    early.start?.();
    early("failed");
    expect(budget.abandoned).toMatchObject({ reason: "provider_failures" });
    budget.dispose();
  });

  test("a controller request in flight keeps the hold; a new one is refused once stopped", async () => {
    const budget = new DirectSandboxOperationBudget({ deadlineMs: 20, ...fast });
    let finishAction!: () => void;
    const action = new Promise<void>((resolve) => {
      finishAction = resolve;
    });
    let controllerRequests = 0;
    const error = await budget
      .run(async () => {
        void budget.trackControllerRequest(async () => {
          controllerRequests += 1;
          await action;
        });
        await abortable(budget.signal);
      })
      .catch((e: unknown) => e);
    expect(error).toMatchObject({ reason: "deadline" });
    // A browser action is still running on the controller.
    const unsettled = budget.unsettledOperation;
    expect(unsettled).not.toBeNull();
    // A callback resuming after the stop cannot start another request.
    await expect(
      budget.trackControllerRequest(async () => {
        controllerRequests += 1;
      }),
    ).rejects.toBe(budget.abandoned!);
    expect(controllerRequests).toBe(1);
    finishAction();
    await unsettled;
    budget.dispose();
  });

  test("an operation with nothing in flight leaves nothing unsettled, even if it never unwinds", async () => {
    const budget = new DirectSandboxOperationBudget({ deadlineMs: 20, ...fast });
    const error = await budget
      .run(async () => await new Promise<never>(() => {}))
      .catch((e: unknown) => e);
    expect(error).toMatchObject({ reason: "deadline" });
    expect(budget.unsettledOperation).toBeNull();
    budget.dispose();
  });

  test("an operation that unwinds within the grace leaves nothing unsettled", async () => {
    const budget = new DirectSandboxOperationBudget({ deadlineMs: 20, ...fast });
    const error = await budget
      .run(async () => await abortable(budget.signal))
      .catch((e: unknown) => e);
    expect(error).toMatchObject({ reason: "deadline" });
    expect(budget.unsettledOperation).toBeNull();
    budget.dispose();
  });

  test("a deferred deadline counts from its start; until then a provisional one adds the allowance", async () => {
    const deferred = new DirectSandboxOperationBudget({
      deadlineMs: 60,
      establishmentAllowanceMs: 120,
      ...fast,
    });
    // Establishing takes longer than the deadline itself without abandoning.
    await Bun.sleep(100);
    expect(deferred.abandoned).toBeNull();
    deferred.startDeadline();
    await Bun.sleep(30);
    expect(deferred.abandoned).toBeNull();
    await Bun.sleep(80);
    expect(deferred.abandoned).toMatchObject({ reason: "deadline", deadlineMs: 60 });
    expect(deferred.abandoned!.elapsedMs).toBeLessThan(150);
    deferred.dispose();

    // An operation that never starts still ends at the provisional deadline.
    const neverStarted = new DirectSandboxOperationBudget({
      deadlineMs: 20,
      establishmentAllowanceMs: 20,
      ...fast,
    });
    await Bun.sleep(25);
    expect(neverStarted.abandoned).toBeNull();
    await Bun.sleep(40);
    expect(neverStarted.abandoned).toMatchObject({ reason: "deadline", deadlineMs: 40 });
    neverStarted.dispose();
  });
});

async function abortable(signal: AbortSignal): Promise<never> {
  return await new Promise<never>((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

describe("the failure window", () => {
  test("a call admitted inside an open mutation admission skips the backoff but not a refusal", async () => {
    const budget = new DirectSandboxOperationBudget({
      deadlineMs: 60_000,
      maxConsecutiveFailures: 2,
      backoffBaseMs: 2_000,
      backoffMaxMs: 2_000,
      refusalDelayMs: 1,
      failureWindowMs: 0,
    });
    (await budget.admitProviderCall("writeFile"))("failed");
    const startedAt = performance.now();
    const settle = await budget.admitProviderCall("exec", { backoff: false });
    expect(performance.now() - startedAt).toBeLessThan(500);
    settle("failed");
    expect(budget.abandoned).toMatchObject({ reason: "provider_failures" });
    await expect(budget.admitProviderCall("exec", { backoff: false })).rejects.toBe(
      budget.abandoned!,
    );
    budget.dispose();
  });

  test("consecutive failures stop the operation only once they span the window", async () => {
    const budget = new DirectSandboxOperationBudget({
      deadlineMs: 60_000,
      maxConsecutiveFailures: 3,
      backoffBaseMs: 1,
      backoffMaxMs: 4,
      failureWindowMs: 150,
    });
    // A burst of failures shorter than the window (a transient outage).
    for (let attempt = 0; attempt < 6; attempt += 1) await call(budget, "failed");
    expect(budget.abandoned).toBeNull();
    // Recovery resets the run.
    await call(budget, "ok");
    for (let attempt = 0; attempt < 3; attempt += 1) await call(budget, "failed");
    expect(budget.abandoned).toBeNull();
    await Bun.sleep(160);
    await call(budget, "failed");
    expect(budget.abandoned).toMatchObject({ reason: "provider_failures" });
    budget.dispose();
  });

  test("a call stopped before it reached the provider neither counts nor resets", async () => {
    const budget = new DirectSandboxOperationBudget({
      deadlineMs: 60_000,
      maxConsecutiveFailures: 2,
      ...fast,
    });
    await call(budget, "failed");
    await call(budget, "not_dispatched");
    expect(budget.abandoned).toBeNull();
    await call(budget, "failed");
    expect(budget.abandoned).toMatchObject({ reason: "provider_failures", consecutiveFailures: 2 });
    budget.dispose();
  });

  test("a deadline beyond the timer limit is clamped instead of firing at once", async () => {
    const budget = new DirectSandboxOperationBudget({ deadlineMs: 3_000_000_000, ...fast });
    await Bun.sleep(30);
    expect(budget.abandoned).toBeNull();
    budget.extendDeadline(4_000_000_000);
    await Bun.sleep(30);
    expect(budget.abandoned).toBeNull();
    budget.dispose();
  });
});

describe("establishing the sandbox", () => {
  test("an establishment still running at the stop keeps the hold; none starts after it", async () => {
    const budget = new DirectSandboxOperationBudget({ deadlineMs: 20, settleGraceMs: 10 });
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const caught = await budget
      .run(async () => await budget.trackEstablishment(async () => await finished))
      .catch((error: unknown) => error);
    expect(caught).toBeInstanceOf(SandboxDirectOperationAbandonedError);
    // A resume or create may still be acting on the sandbox: keep the hold.
    const unsettled = budget.unsettledOperation;
    expect(unsettled).not.toBeNull();
    finish();
    await unsettled;

    let started = false;
    await expect(
      budget.trackEstablishment(async () => {
        started = true;
      }),
    ).rejects.toBeInstanceOf(SandboxDirectOperationAbandonedError);
    expect(started).toBe(false);
    budget.dispose();
  });
});
