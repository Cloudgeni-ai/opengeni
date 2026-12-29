import { describe, expect, test } from "bun:test";
import {
  defaultTurnRenewEveryMs,
  fixedTurnAdmission,
  PostgresTurnRunner,
} from "../src/sessions/turn-runner";

// Found by the fault-injection harness (test/fault-injection): a turn worker
// with OPENGENI_ORCHESTRATOR_TURN_LEASE_MS between 15 s (the settings'
// minimum) and 20 s refused to start ("turn lease must outlive at least two
// renewals"), because its renewal cadence was a fixed 10 s.
describe("turn runner lease cadence", () => {
  test("a stalled pickup cannot extend shutdown or start a late activity", async () => {
    const entered = Promise.withResolvers<void>();
    const pickup = Promise.withResolvers<unknown[]>();
    const admission = fixedTurnAdmission(1);
    let started = 0;
    const runner = new PostgresTurnRunner({
      turn: { workflowType: "sessionWorkflow", activityType: "runAgentTurn" },
      db: {
        execute() {
          entered.resolve();
          return pickup.promise;
        },
      } as never,
      taskQueue: "late-pickup",
      activities: {
        runAgentTurn: async () => {
          started++;
        },
      },
      admission,
      shutdownGraceMs: 5,
      shutdownForceMs: 10,
    });
    runner.start();
    await entered.promise;
    try {
      await runner.shutdown();
      expect(runner.pendingPickup).toBe(true);
    } finally {
      pickup.resolve([{ id: crypto.randomUUID(), input: { turn: {} }, state: "running" }]);
    }
    await Bun.sleep(5);
    expect(started).toBe(0);
    expect(runner.pendingPickup).toBe(false);
    expect(admission.tryReserveSlot({})).toBeTruthy();
  }, 1000);

  test("exposes a zero baseline before the first lost dispatch", () => {
    const lost: number[] = [];
    const runner = new PostgresTurnRunner({
      turn: { workflowType: "sessionWorkflow", activityType: "runAgentTurn" },
      db: {} as never,
      taskQueue: "metric-baseline",
      activities: {},
      admission: fixedTurnAdmission(1),
      observability: {
        incrementCounter: ({ labels, amount }) => {
          if (labels?.event === "lost_dispatch") lost.push(amount ?? 1);
        },
      },
    });
    expect(runner.runningTurns).toBe(0);
    expect(lost).toEqual([0]);
  });

  test("every lease the settings accept starts a runner with at least three renewals per lease", () => {
    // 15 s to 600 s: the range packages/config accepts.
    for (const leaseMs of [15_000, 20_000, 29_999, 60_000, 600_000]) {
      const renewEveryMs = defaultTurnRenewEveryMs(leaseMs);
      expect(renewEveryMs * 3).toBeLessThanOrEqual(leaseMs);
      expect(renewEveryMs).toBeLessThanOrEqual(10_000);
      expect(
        () =>
          new PostgresTurnRunner({
            turn: { workflowType: "sessionWorkflow", activityType: "runAgentTurn" },
            db: {} as never,
            taskQueue: "lease-cadence",
            activities: { runAgentTurn: async () => undefined },
            admission: fixedTurnAdmission(1),
            leaseMs,
          }),
      ).not.toThrow();
    }
    expect(defaultTurnRenewEveryMs(60_000)).toBe(10_000);
  });
});
