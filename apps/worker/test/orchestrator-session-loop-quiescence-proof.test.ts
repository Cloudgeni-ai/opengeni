import { expect, test } from "bun:test";
import type {
  OrchestratorQuiescenceProof,
  OrchestratorSessionCounters,
} from "@opengeni/orchestrator";
import { runSessionLoop, type SessionLoopHost } from "../src/orchestrator/session-loop";

/**
 * Review finding (four-way review, P2 #9): a quiescence proof delivered again
 * after the loop persisted and removed it lands in the row once more. The
 * Temporal handler drops such a duplicate; the loop must remove it too, or a
 * deleted session's close (which requires no pending proof) fails forever.
 */
test("a quiescence proof delivered again after it was persisted is removed, so a deleted session closes", async () => {
  const proof = {
    accountId: "acc",
    workspaceId: "ws",
    sessionId: "s1",
    workflowId: "session-s1",
    attemptId: "a1",
    workflowRunId: "run-1",
    activityId: "act-1",
  } as unknown as OrchestratorQuiescenceProof;
  const row: { proofs: OrchestratorQuiescenceProof[]; counters: OrchestratorSessionCounters } = {
    proofs: [proof],
    counters: { wake: 0, interruption: 0, approval: 0, capacity: 0, proof: 1 },
  };
  const calls: string[] = [];
  let redelivered = false;
  const host: SessionLoopHost = {
    input: { accountId: "acc", workspaceId: "ws", sessionId: "s1" },
    workflowId: "session-s1",
    runId: "pg:claim",
    counters: () => row.counters,
    pendingProofs: () => row.proofs,
    wait: async (predicate) => predicate(),
    control: async <T>(name: string) => {
      calls.push(name);
      return {} as T;
    },
    peek: async () => {
      calls.push("peek");
      if (!redelivered) {
        // The same proof arrives again (a retried signal) after it was removed.
        redelivered = true;
        row.proofs = [proof];
        row.counters = { ...row.counters, proof: row.counters.proof + 1 };
      }
      return { kind: "deleted" } as never;
    },
    maybeContinueGoal: async () => ({ action: "none" }) as never,
    turn: {
      dispatch: async () => "unexpected",
      outcome: async () => new Promise(() => undefined),
      cancel: async () => undefined,
      processed: async () => undefined,
    },
    // As the SQL close of a deleted session: only once no proof is pending.
    close: async () => {
      calls.push("close");
      if (calls.filter((call) => call === "close").length > 5) throw new Error("loop spins");
      return row.proofs.length === 0;
    },
    fenced: () => false,
    removeProof: async (removed) => {
      row.proofs = row.proofs.filter(
        (each) => `${each.attemptId}:${each.workflowRunId}:${each.activityId}` !== removed,
      );
    },
    holdUntilMs: null,
    now: () => Date.now(),
    random: () => 0,
    warn: () => undefined,
  };
  await runSessionLoop(host);
  // Persisted once; the duplicate is dropped, then the session closes.
  expect(calls.filter((call) => call === "persistSessionAttemptQuiescence")).toHaveLength(1);
  expect(row.proofs).toEqual([]);
  expect(calls.at(-1)).toBe("close");
});
