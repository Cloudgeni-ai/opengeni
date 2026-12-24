import { expect, test } from "bun:test";
import { ActivityFailure, ApplicationFailure } from "@temporalio/workflow";
import type { OrchestratorSessionCounters } from "@opengeni/orchestrator";
import { SESSION_READ_ONLY_FAILURE_TYPE } from "../src/activities/types";
import { runSessionLoop, type SessionLoopHost } from "../src/orchestrator/session-loop";

/**
 * A lease renewal or a hint can show the loop a signal between its peek and its
 * close. The compare-and-set release then succeeds, because the loop has seen
 * the counters it compares, so the loop itself must notice that its answer is
 * from before the signal.
 */
test.each([
  "deleted",
  "read-only",
  "attempt recovery exceeded",
  "read-only at the cancellation receipt",
] as const)(
  "a signal the loop already sees when it is about to close makes it look again: %s",
  async (closing) => {
    let counters: OrchestratorSessionCounters = {
      wake: 1,
      interruption: 0,
      approval: 0,
      capacity: 0,
      proof: 0,
    };
    const calls: string[] = [];
    const signalArrives = () => {
      if (counters.wake === 1) counters = { ...counters, wake: 2 };
    };
    const host: SessionLoopHost = {
      input: { accountId: "acc", workspaceId: "ws", sessionId: "s1" },
      workflowId: "session-s1",
      runId: "pg:claim",
      counters: () => counters,
      pendingProofs: () => [],
      wait: async (predicate) => predicate(),
      control: async <T>(name: string) => {
        signalArrives();
        if (name === "reconcileSettledSessionAttempt") return { action: "exceeded" } as T;
        throw new ActivityFailure(
          "activity failed",
          name,
          undefined,
          "NON_RETRYABLE_FAILURE",
          undefined,
          ApplicationFailure.nonRetryable("archived", SESSION_READ_ONLY_FAILURE_TYPE),
        );
      },
      peek: async () => {
        calls.push("peek");
        if (closing === "attempt recovery exceeded") {
          return {
            kind: "attempt-owned",
            turnId: "t1",
            attemptId: "a1",
            executionGeneration: 1,
            ownerActivityState: "settled",
            activityRef: { workflowId: "session-s1", workflowRunId: "run-1", activityId: "1" },
          } as never;
        }
        if (closing === "read-only at the cancellation receipt") {
          return { kind: "cancellation-wait", attemptId: "a1" } as never;
        }
        signalArrives();
        return { kind: closing } as never;
      },
      maybeContinueGoal: async () => ({ action: "none" }) as never,
      turn: {
        dispatch: async () => "unexpected",
        outcome: async () => new Promise(() => undefined),
        cancel: async () => undefined,
        processed: async () => undefined,
      },
      close: async () => {
        calls.push("close");
        return true;
      },
      fenced: () => false,
      removeProof: async () => undefined,
      holdUntilMs: null,
      now: () => Date.now(),
      random: () => 0,
      warn: () => undefined,
    };
    await runSessionLoop(host);
    expect(calls).toEqual(["peek", "peek", "close"]);
  },
);
