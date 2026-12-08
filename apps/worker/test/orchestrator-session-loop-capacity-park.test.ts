import { describe, expect, test } from "bun:test";
import type { OrchestratorSessionCounters } from "@opengeni/orchestrator";
import { runSessionLoop, type SessionLoopHost } from "../src/orchestrator/session-loop";
import {
  CAPACITY_TIMER_WAKE_JITTER_MAX_MS,
  CAPACITY_WAKE_JITTER_MAX_MS,
} from "../src/workflows/session";

/**
 * A capacity wait longer than the park threshold releases the loop's lease
 * with the waiter's deadline as the durable timer. When that timer makes the
 * row due, the next claim must spread the wake as a timer wake (the Temporal
 * timer branch), not as a signal.
 */

type Calls = Array<{ name: string; input?: unknown }>;

function fakeHost(input: {
  deadlineMs: number;
  resumedByTimerAtMs?: number;
  counters?: Partial<OrchestratorSessionCounters>;
}): { host: SessionLoopHost; calls: Calls; waits: Array<number | undefined> } {
  const calls: Calls = [];
  const waits: Array<number | undefined> = [];
  const counters: OrchestratorSessionCounters = {
    wake: 0,
    interruption: 0,
    approval: 0,
    capacity: 0,
    proof: 0,
    ...input.counters,
  };
  let peeks = 0;
  const host: SessionLoopHost = {
    input: { accountId: "acc", workspaceId: "ws", sessionId: "s1" },
    workflowId: "session-s1",
    runId: "pg:claim",
    counters: () => counters,
    pendingProofs: () => [],
    wait: async (predicate, timeoutMs) => {
      waits.push(timeoutMs);
      return predicate();
    },
    control: async <T>(name: string, value: unknown) => {
      calls.push({ name, input: value });
      return { action: "stale" } as T;
    },
    peek: async () => {
      peeks += 1;
      calls.push({ name: "peek" });
      if (peeks === 1) {
        return {
          kind: "capacity-wait",
          ref: {
            waiterId: "w1",
            generation: 1,
            nextCheckAt: new Date(input.deadlineMs).toISOString(),
          },
        } as never;
      }
      return { kind: "deleted" } as never;
    },
    maybeContinueGoal: async () => ({ action: "none" }) as never,
    turn: {
      dispatch: async () => "unexpected",
      outcome: async () => ({ kind: "failure", error: new Error("unexpected") }),
      cancel: async () => undefined,
      processed: async () => undefined,
    },
    close: async () => true,
    fenced: () => true,
    removeProof: async () => undefined,
    holdUntilMs: null,
    ...(input.resumedByTimerAtMs !== undefined
      ? { resumedByTimerAtMs: input.resumedByTimerAtMs }
      : {}),
    now: () => Date.now(),
    random: () => 0.5,
    warn: () => undefined,
  };
  return { host, calls, waits };
}

const reconcileCause = (calls: Calls) =>
  (calls.find((call) => call.name === "reconcileCodexCapacityWait")?.input as { cause?: string })
    ?.cause;

describe("session loop capacity wait across a park", () => {
  test("a claim made due by the parked deadline spreads with timer jitter", async () => {
    const deadlineMs = Date.now() - 50;
    const { host, calls, waits } = fakeHost({ deadlineMs, resumedByTimerAtMs: deadlineMs });
    await runSessionLoop(host);
    expect(reconcileCause(calls)).toBe("timer");
    expect(waits).toContain(Math.floor(0.5 * CAPACITY_TIMER_WAKE_JITTER_MAX_MS));
    expect(waits).not.toContain(Math.floor(0.5 * CAPACITY_WAKE_JITTER_MAX_MS));
  });

  test("a claim made due by a signal keeps the wake jitter", async () => {
    const deadlineMs = Date.now() - 50;
    const { host, calls, waits } = fakeHost({ deadlineMs });
    await runSessionLoop(host);
    expect(reconcileCause(calls)).toBe("timer");
    expect(waits).toContain(Math.floor(0.5 * CAPACITY_WAKE_JITTER_MAX_MS));
    expect(waits).not.toContain(Math.floor(0.5 * CAPACITY_TIMER_WAKE_JITTER_MAX_MS));
  });

  test("a timer resume for an earlier deadline does not apply to a later waiter", async () => {
    const deadlineMs = Date.now() - 50;
    const { host, waits } = fakeHost({ deadlineMs, resumedByTimerAtMs: deadlineMs - 60_000 });
    await runSessionLoop(host);
    expect(waits).toContain(Math.floor(0.5 * CAPACITY_WAKE_JITTER_MAX_MS));
  });
});
