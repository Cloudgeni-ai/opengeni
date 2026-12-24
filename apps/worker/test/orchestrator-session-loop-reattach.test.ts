import { describe, expect, test } from "bun:test";
import type { OrchestratorSessionCounters } from "@opengeni/orchestrator";
import {
  runSessionLoop,
  type AttachedTurn,
  type SessionLoopHost,
  type TurnOutcome,
} from "../src/orchestrator/session-loop";

/**
 * Review proof (pgorch/review-concurrency): a coordinator that re-attaches to
 * a turn another coordinator dispatched (graceful shutdown during a deploy,
 * lease loss) must judge the signals that landed while the turn ran against
 * the counters as they stood at dispatch, exactly as a Temporal run replays
 * them from history. Re-baselining at re-attach swallows them.
 */

type Calls = Array<{ name: string; input?: unknown }>;

function counters(partial: Partial<OrchestratorSessionCounters>): OrchestratorSessionCounters {
  return { wake: 0, interruption: 0, approval: 0, capacity: 0, proof: 0, ...partial };
}

function fakeHost(input: {
  /** The row's counters when the new coordinator claimed it. */
  claimCounters: OrchestratorSessionCounters;
  attached: AttachedTurn;
  outcome: Promise<TurnOutcome>;
  control?: Record<string, unknown>;
}): { host: SessionLoopHost; calls: Calls } {
  const calls: Calls = [];
  const row = { counters: input.claimCounters };
  const host: SessionLoopHost = {
    input: { accountId: "acc", workspaceId: "ws", sessionId: "s1" },
    workflowId: "session-s1",
    runId: "pg:new-claim",
    counters: () => row.counters,
    pendingProofs: () => [],
    wait: async (predicate, timeoutMs, options) => {
      if (predicate()) return true;
      if (options?.signal?.aborted) return false;
      // Nothing changes in this fake: a wait without a timeout never ends
      // unless aborted; a timed wait ends at once with its predicate.
      if (timeoutMs === undefined) {
        return await new Promise<boolean>((resolve) =>
          options?.signal?.addEventListener("abort", () => resolve(false), { once: true }),
        );
      }
      return predicate();
    },
    control: async <T>(name: string, value: unknown) => {
      calls.push({ name, input: value });
      return (input.control?.[name] ?? { action: "stale" }) as T;
    },
    peek: async (value) => {
      calls.push({ name: "peek", input: value });
      return { kind: "deleted" } as never;
    },
    maybeContinueGoal: async () => ({ action: "none" }) as never,
    turn: {
      dispatch: async () => {
        calls.push({ name: "dispatch" });
        return "unexpected-dispatch";
      },
      outcome: async () => await input.outcome,
      cancel: async (dispatchId) => {
        calls.push({ name: "turn.cancel", input: dispatchId });
      },
      processed: async (dispatchId) => {
        calls.push({ name: "turn.processed", input: dispatchId });
      },
    },
    close: async () => {
      calls.push({ name: "close" });
      return true;
    },
    fenced: () => true,
    removeProof: async () => undefined,
    attached: input.attached,
    holdUntilMs: null,
    now: () => Date.now(),
    random: () => 0,
    warn: () => undefined,
  };
  return { host, calls };
}

function attachedTurn(dispatchCounters: OrchestratorSessionCounters): AttachedTurn {
  // The dispatch row's input as the first coordinator wrote it. With the fix
  // it records the counters the loop saw before it dispatched.
  return {
    dispatchId: "d1",
    attemptId: "a1",
    turn: {
      accountId: "acc",
      workspaceId: "ws",
      sessionId: "s1",
      workflowId: "session-s1",
      workflowRunId: "pg:first-claim",
      attemptId: "a1",
      trigger: { kind: "next" },
    },
    baseline: {
      wakeups: dispatchCounters.wake,
      interruptionWakeups: dispatchCounters.interruption,
      approvalWakeups: dispatchCounters.approval,
      capacityWakeups: dispatchCounters.capacity,
    },
  };
}

async function settleWithin<T>(promise: Promise<T>, ms: number): Promise<"settled" | "timed out"> {
  return await Promise.race([
    promise.then(() => "settled" as const),
    new Promise<"timed out">((resolve) => setTimeout(() => resolve("timed out"), ms)),
  ]);
}

describe("session loop re-attach (review proof)", () => {
  test("a Pause accepted while no coordinator held the session still interrupts the re-attached turn", async () => {
    // Coordinator A dispatched at interruption 0 and shut down; the person
    // pressed Pause (interruption 1) before coordinator B claimed the row.
    const { host, calls } = fakeHost({
      claimCounters: counters({ wake: 1, interruption: 1 }),
      attached: attachedTurn(counters({ wake: 1, interruption: 0 })),
      // The turn is still running on its turn worker.
      outcome: new Promise<TurnOutcome>(() => undefined),
      control: { settleSessionInterruptions: { action: "paused" } },
    });
    const loop = runSessionLoop(host);
    // Temporal replays the signal after the dispatch and takes the control
    // branch: settle the interruption and TRY_CANCEL the turn.
    expect(await settleWithin(loop, 500)).toBe("settled");
    expect(calls.slice(0, 2).map((call) => call.name)).toEqual([
      "settleSessionInterruptions",
      "turn.cancel",
    ]);
  });

  test("after a Pause at re-attach the loop peeks again before closing, as the Temporal run does", async () => {
    // The Pause landed while the loop was parked on its running turn. The
    // Temporal run captured its close version before the peek that started
    // the turn, so the Pause makes `signalVersion !== closeSignalVersion` and
    // it peeks again (cancellation wait) instead of returning.
    const { host, calls } = fakeHost({
      claimCounters: counters({ wake: 1, interruption: 1 }),
      attached: attachedTurn(counters({ wake: 1, interruption: 0 })),
      outcome: new Promise<TurnOutcome>(() => undefined),
      control: { settleSessionInterruptions: { action: "paused" } },
    });
    expect(await settleWithin(runSessionLoop(host), 500)).toBe("settled");
    // (The fake peek reports the session deleted, which ends the loop.)
    expect(calls.map((call) => call.name)).toEqual([
      "settleSessionInterruptions",
      "turn.cancel",
      "peek",
    ]);
  });

  test("a message that arrived while a parked turn ran is not stranded when the turn fails", async () => {
    // Since a loop parks while its turn runs (parkTurnAfterMs, 2 s), every
    // longer turn's outcome is processed by a re-attaching claim. A message
    // sent during the turn (wake 1 -> 2) made the session due; the turn then
    // failed. Temporal: runTurn returns false, signalVersion differs from
    // the close version captured before the turn, so it peeks and runs the
    // queued message. Closing here leaves the message queued with its wake
    // already delivered.
    const { host, calls } = fakeHost({
      claimCounters: counters({ wake: 2 }),
      attached: attachedTurn(counters({ wake: 1 })),
      outcome: Promise.resolve({
        kind: "result",
        result: { status: "failed", attemptId: "a1" },
      } as never),
    });
    await runSessionLoop(host);
    expect(calls.map((call) => call.name)).toEqual(["turn.processed", "peek"]);
  });

  test.each([
    ["capacity_wait_lease_lost", "capacity_wait_lease_lost"],
    // A turn worker of the previous release names no exit.
    [undefined, "unspecified"],
  ])(
    "a cancelled result (exit %s) is recovered as a returned attempt",
    async (exitReason, sent) => {
      const { host, calls } = fakeHost({
        claimCounters: counters({ wake: 1 }),
        attached: attachedTurn(counters({ wake: 1 })),
        outcome: Promise.resolve({
          kind: "result",
          result: { status: "cancelled", attemptId: "a1", ...(exitReason ? { exitReason } : {}) },
        } as never),
        control: { recoverDispatch: { action: "recovering" } },
      });
      await runSessionLoop(host);
      expect(calls[0]).toEqual({
        name: "recoverDispatch",
        input: {
          accountId: "acc",
          workspaceId: "ws",
          sessionId: "s1",
          attemptId: "a1",
          timeoutType: "HEARTBEAT",
          returned: { exitReason: sent },
        },
      });
      expect(calls.slice(1, 3).map((call) => call.name)).toEqual(["turn.processed", "peek"]);
    },
  );

  test("a message that arrived during a deferred turn is not baselined away at re-attach", async () => {
    // A wake landed while the turn ran (wake 1 -> 2) and coordinator B
    // re-attached; the turn then deferred until the next wake.
    const { host, calls } = fakeHost({
      claimCounters: counters({ wake: 2 }),
      attached: attachedTurn(counters({ wake: 1 })),
      outcome: Promise.resolve({
        kind: "result",
        result: { status: "idle", attemptId: "a1", deferredUntilWake: true },
      } as never),
    });
    await runSessionLoop(host);
    // deferredResultMayContinue(1, 2) is true for the Temporal run: it peeks
    // again and runs the queued message. Closing here strands it (its wake
    // was already delivered).
    // (The fake peek reports the session deleted, which ends the loop.)
    expect(calls.slice(0, 2).map((call) => call.name)).toEqual(["turn.processed", "peek"]);
  });

  test("a settlement the previous loop applied before it could cancel still cancels the re-attached turn", async () => {
    // Coordinator A settled the Pause for this attempt (committed) and lost
    // its lease before turn.cancel persisted. The interruption rows are
    // settled now, so this settlement answers `stale`; the applied decision
    // (appliedSessionAttemptInterruptionDecision, tested in
    // packages/db/test/session-control-plane.test.ts) answers as A's did.
    const { host, calls } = fakeHost({
      claimCounters: counters({ wake: 1, interruption: 1 }),
      attached: attachedTurn(counters({ wake: 1, interruption: 0 })),
      outcome: new Promise<TurnOutcome>(() => undefined),
    });
    host.appliedSettlement = async (attemptId) => {
      calls.push({ name: "appliedSettlement", input: attemptId });
      return "paused";
    };
    expect(await settleWithin(runSessionLoop(host), 500)).toBe("settled");
    expect(calls.slice(0, 3)).toEqual([
      expect.objectContaining({ name: "settleSessionInterruptions" }),
      { name: "appliedSettlement", input: "a1" },
      { name: "turn.cancel", input: "d1" },
    ]);
  });

  test("a stale settlement without an applied decision keeps waiting for the turn", async () => {
    const { host, calls } = fakeHost({
      claimCounters: counters({ wake: 1, interruption: 1 }),
      attached: attachedTurn(counters({ wake: 1, interruption: 0 })),
      outcome: new Promise<TurnOutcome>(() => undefined),
    });
    host.appliedSettlement = async () => null;
    expect(await settleWithin(runSessionLoop(host), 300)).toBe("timed out");
    expect(calls.map((call) => call.name)).toEqual(["settleSessionInterruptions"]);
  });
});
