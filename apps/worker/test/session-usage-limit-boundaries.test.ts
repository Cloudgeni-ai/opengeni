import { expect, spyOn, test } from "bun:test";
import * as db from "@opengeni/db";
import { SESSION_USAGE_LIMIT_BASIS } from "@opengeni/contracts";
import { testSettings } from "@opengeni/testing/settings";
import * as runInput from "../src/activities/run-input";
import * as openSuffix from "../src/activities/open-suffix-resume";
import {
  BudgetExhaustedError,
  ensureRunAllowedBetweenModelCalls,
  ensureSessionUsageLimitAllowsBetweenModelCalls,
} from "../src/activities/agent-turn/admission";
import { runTurnStreamAttempt } from "../src/activities/agent-turn/stream-attempt";

// Per-task usage limit admission at the paid-request boundaries that a
// session-level test cannot isolate: the first request with the parallel
// title request, every between-request call (including the portable
// compaction summarizer), and the Codex remote compaction request.

const scope = () => ({
  accountId: crypto.randomUUID(),
  workspaceId: crypto.randomUUID(),
  sessionId: crypto.randomUUID(),
});

// Another test file in the same worker process may leave one of these module
// exports spied; spyOn then returns that spy with its earlier calls. Clear the
// counts so each assertion only sees calls made by this test.
function fresh<T extends { mockClear(): unknown }>(spy: T): T {
  spy.mockClear();
  return spy;
}

function reachedRefusal(rootSessionId: string) {
  return {
    code: "session_usage_limit_reached" as const,
    basis: SESSION_USAGE_LIMIT_BASIS,
    rootSessionId,
    limitMicros: 1_000_000,
    usedMicros: 1_250_000,
    message: "This task reached its usage limit.",
  };
}

test("the remote compaction boundary turns a reached limit into the typed between-request stop", async () => {
  const input = scope();
  const refusal = reachedRefusal(input.sessionId);
  const check = fresh(
    spyOn(db, "checkSessionUsageLimitAdmission").mockResolvedValue({
      allowed: false,
      refusal,
      state: null,
    } as never),
  );
  try {
    let error: unknown;
    try {
      await ensureSessionUsageLimitAllowsBetweenModelCalls({} as db.Database, input);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(BudgetExhaustedError);
    expect(error).toMatchObject({ sessionUsageLimit: refusal, allowance: null });
    expect(check).toHaveBeenCalledTimes(1);
    expect(check.mock.calls[0]![1]).toEqual({ ...input, runtime: true });
  } finally {
    check.mockRestore();
  }
});

test("the remote compaction boundary admits an unreached limit and never hides an unreadable one", async () => {
  const input = scope();
  const allowed = spyOn(db, "checkSessionUsageLimitAdmission").mockResolvedValue({
    allowed: true,
    state: null,
  } as never);
  try {
    await ensureSessionUsageLimitAllowsBetweenModelCalls({} as db.Database, input);
  } finally {
    allowed.mockRestore();
  }
  const unavailable = new db.SessionUsageLimitUnavailableError("unreadable");
  const failing = spyOn(db, "checkSessionUsageLimitAdmission").mockRejectedValue(unavailable);
  try {
    await expect(
      ensureSessionUsageLimitAllowsBetweenModelCalls({} as db.Database, input),
    ).rejects.toBe(unavailable);
  } finally {
    failing.mockRestore();
  }
});

function exhaustedAllowance() {
  return {
    code: "allowance_exhausted",
    scope: "workspace",
    resetsAt: "2026-12-01T00:00:00.000Z",
    message: "The workspace usage allowance is exhausted.",
  };
}

test("a between-request call (and the compaction summarizer) reports the task limit ahead of any allowance", async () => {
  const input = scope();
  const refusal = reachedRefusal(input.sessionId);
  const check = spyOn(db, "checkSessionUsageLimitAdmission").mockResolvedValue({
    allowed: false,
    refusal,
    state: null,
  } as never);
  // The allowance is read alongside the task limit and also refuses; the task
  // limit is still the refusal reported.
  const allowance = fresh(
    spyOn(db, "checkWorkspaceAllowance").mockResolvedValue(exhaustedAllowance() as never),
  );
  try {
    let error: unknown;
    try {
      await ensureRunAllowedBetweenModelCalls({
        settings: testSettings({ billingMode: "disabled", usageLimitsMode: "none" }),
        db: {} as db.Database,
        ...input,
        isExternallyBilledTurn: true,
        chargesOpenGeniCredits: false,
        countsTowardTokenCap: false,
        initiatingHumanSubjectId: null,
        serializedRunState: () => "serialized-run-state",
      });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(BudgetExhaustedError);
    expect(error).toMatchObject({
      sessionUsageLimit: refusal,
      allowance: null,
      serializedRunState: "serialized-run-state",
    });
    expect(allowance).toHaveBeenCalled();
  } finally {
    check.mockRestore();
    allowance.mockRestore();
  }
});

test("a reached limit refuses the first request and the parallel title request before any dispatch", async () => {
  const checkpoint = [{ type: "message", role: "user", content: "Synthetic request" }];
  const settings = testSettings({ billingMode: "disabled", usageLimitsMode: "none" });
  const input = { ...scope(), attemptId: crypto.randomUUID() };
  const refusal = reachedRefusal(input.sessionId);
  let paidDispatches = 0;
  const prepared = spyOn(runInput, "turnInput").mockResolvedValue({
    input: { input: checkpoint },
    persistedHistoryCount: checkpoint.length,
    providerArtifactCandidates: { knownHistoryItemIds: [], historyItemIds: [] },
  } as Awaited<ReturnType<typeof runInput.turnInput>>);
  const suffix = spyOn(openSuffix, "settleOpenSuffixResumeIfNeeded").mockResolvedValue({
    action: "continue",
  } as Awaited<ReturnType<typeof openSuffix.settleOpenSuffixResumeIfNeeded>>);
  const position = spyOn(db, "nextSessionHistoryPosition").mockResolvedValue(2);
  // No explicit workspace recovery adds a discontinuity notice here.
  const recoveryNotice = spyOn(db, "getSandboxRecoveryDiscontinuity").mockResolvedValue(null);
  const operations = spyOn(db, "listTurnCodemodeApprovals").mockResolvedValue([]);
  const gatewayRequests = spyOn(db, "listTurnGitHubGatewayApprovals").mockResolvedValue([]);
  const check = fresh(
    spyOn(db, "checkSessionUsageLimitAdmission").mockResolvedValue({
      allowed: false,
      refusal,
      state: null,
    } as never),
  );
  // The allowance is read alongside the task limit and also refuses; the task
  // limit is still the refusal reported.
  const allowance = fresh(
    spyOn(db, "checkWorkspaceAllowance").mockResolvedValue(exhaustedAllowance() as never),
  );
  const metrics = {
    histogram: () => ({ record() {}, observe() {} }),
    counter: () => ({ add() {}, inc() {} }),
  };
  const runtime = {
    generateSessionTitle: async () => {
      paidDispatches++;
      throw new Error("paid title dispatched");
    },
    runStream: async () => {
      paidDispatches++;
      throw new Error("paid inference dispatched");
    },
  };
  try {
    let error: unknown;
    try {
      await runTurnStreamAttempt({
        input,
        settings,
        runSettings: settings,
        db: {} as db.Database,
        runtime,
        observability: {
          metrics,
          observeHistogram() {},
          incrementCounter() {},
          info() {},
          warn() {},
        },
        attempt: { turnId: crypto.randomUUID(), executionGeneration: 1 },
        turn: {
          id: crypto.randomUUID(),
          executionGeneration: 1,
          model: "scripted-model",
          initiatingHumanSubjectId: "user:frozen-initiator",
          resources: [],
        },
        turnExecutionPolicy: { providerId: "openai" },
        providerTurn: {},
        trigger: { type: "user.message" },
        eventing: { modelRunSettings: settings },
        historySink: {
          seedHistory: () => undefined,
          seedHistoryFootprint: () => undefined,
          historyFootprintCompactionSignal: () => null,
          reconcileConversationTruth: async () => undefined,
        },
        billingState: {
          isExternallyBilledTurn: false,
          chargesOpenGeniCredits: true,
          countsTowardTokenCap: true,
        },
        media: {},
        generatedImageHistoryProjector: async (items: unknown) => items,
        claimedModelUsageSourceKeys: new Set(),
        runtimeCancellationSignal: new AbortController().signal,
        generateSessionTitleInParallel: true,
        groupBoxBackend: "none",
        agent: {},
        compactionModeOptions: {},
      } as unknown as Parameters<typeof runTurnStreamAttempt>[0]);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(BudgetExhaustedError);
    expect(error).toMatchObject({ sessionUsageLimit: refusal, allowance: null });
    expect(check).toHaveBeenCalled();
    expect(check.mock.calls[0]![1]).toMatchObject({ sessionId: input.sessionId });
    expect(allowance).toHaveBeenCalled();
    expect(paidDispatches).toBe(0);
  } finally {
    prepared.mockRestore();
    suffix.mockRestore();
    position.mockRestore();
    recoveryNotice.mockRestore();
    operations.mockRestore();
    gatewayRequests.mockRestore();
    check.mockRestore();
    allowance.mockRestore();
  }
});
