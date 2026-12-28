import { expect, spyOn, test } from "bun:test";
import * as coreSettlement from "../src/activities/agent-turn/codex-core-settlement";
import type { Settings } from "@opengeni/config";
import {
  finalizeTurnAttempt,
  type TurnFinalizationDeps,
} from "../src/activities/agent-turn/finalization";
import { createTurnContext } from "../src/activities/agent-turn/turn-context";

test("finalization flushes scraped usage with its exact cleanup authority before releasing the lease", async () => {
  const order: string[] = [];
  const write = spyOn(coreSettlement, "finalizeCoreCodexUsage").mockImplementation(async () => {
    order.push("usage");
    return { capacityRecovered: false } as never;
  });
  const settings = { workspaceCaptureEnabled: false } as Settings;
  const context = createTurnContext({ settings, cancellationRequestedAt: null });
  context.control.activityStatus = "idle";
  context.control.turnMetricOutcome = "completed";
  context.attempt.turnId = "turn-1";
  context.attempt.executionGeneration = 7;
  context.providerTurn.effectiveCodexCredentialId = "credential-1";
  context.providerTurn.effectiveCodexCredentialVersion = 3;
  context.providerTurn.codexSubscriptionCore = { connectionId: "credential-1" } as never;
  context.providerTurn.latestCodexUsage = {
    checkedAt: new Date(),
    primaryUsedPercent: 21,
    primaryResetAt: null,
    secondaryUsedPercent: 34,
    secondaryResetAt: null,
  };
  const deps = {
    ...context,
    db: {},
    input: {
      accountId: "account-1",
      workspaceId: "workspace-1",
      sessionId: "session-1",
      attemptId: "attempt-1",
    },
    settings,
    activityStarted: performance.now(),
    activitySpan: { end() {} },
    sandboxResumeController: new AbortController(),
    activityContext: { heartbeat() {} },
    observability: {
      incrementCounter() {},
      incrementGauge() {},
      setGauge() {},
      observeHistogram() {},
      error() {},
      info() {},
      recordWorkerActivity() {},
    },
    leases: {
      codex: {
        held: true,
        holderId: "holder-1",
        generation: 2,
        releaseCurrent: async () => {
          order.push("release");
          return true;
        },
        stopHeartbeat() {},
      },
      xai: { held: false, stopHeartbeat() {} },
      antigravity: { held: false, stopHeartbeat() {} },
      claude: { held: false, stopHeartbeat() {} },
    },
    machineOpObserver: { drainEvents: () => [] },
    stopLeaseHeartbeat() {},
    turnCompletionMemoryCollector: { schedule() {} },
    noteCancellationRequested() {},
  } as unknown as TurnFinalizationDeps;
  try {
    await finalizeTurnAttempt(deps);
    expect(write).toHaveBeenCalledWith({
      db: deps.db,
      core: context.providerTurn.codexSubscriptionCore,
      lease: deps.leases.codex,
      usage: context.providerTurn.latestCodexUsage,
      credentialVersion: 3,
      modelCallCompletedAt: null,
    });
    expect(order).toEqual(["usage", "release"]);
  } finally {
    write.mockRestore();
  }
});
