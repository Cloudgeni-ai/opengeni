import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import * as db from "@opengeni/db";
import { turnFailureRecoveryHint } from "@opengeni/contracts";
import * as coreApi from "@opengeni/core";
import * as events from "@opengeni/events";
import {
  CODEX_TRANSPORT_ERROR_HEADER,
  CodexReloginRequired,
  CodexResponseTimeoutError,
  CodexStreamingTerminalError,
  codexRequestStorage,
  codexSubscriptionFetch,
} from "@opengeni/codex";
import * as parentWake from "../src/activities/parent-wake";
import * as turnErrors from "../src/activities/agent-turn/errors";
import {
  selectCodexTurnCapacity,
  type CapacityPhaseDeps,
} from "../src/activities/agent-turn/codex-capacity";
import {
  assertTurnModelConnection,
  buildCoreCodexRequestTokenResolver,
  CODEX_CORE_TURN_PROVIDER,
  prepareCoreCodexTurnEntitlements,
} from "../src/activities/agent-turn/codex-core-capacity";
import { readSubscriptionLeaseBusyChain } from "../src/activities/agent-turn/codex-core-claim";
import {
  subscriptionCoreAccountRefusedFailure,
  subscriptionCoreCapacityFailure,
  subscriptionCoreFailoverExhaustedFailure,
  subscriptionCoreLeaseBusyChain,
  subscriptionCoreLeaseBusyDelayMs,
  subscriptionCoreLeaseBusyExhaustedFailure,
  subscriptionCoreLeaseBusyFailure,
  subscriptionCoreUnsupportedFailure,
  SUBSCRIPTION_CORE_LEASE_BUSY_JITTER_MS,
  SUBSCRIPTION_CORE_LEASE_BUSY_MAX_MS,
  SubscriptionCoreCodexTurnError,
} from "../src/activities/agent-turn/codex-core-errors";
import {
  codexRefusalQuotaObservation,
  codexUsageHeadersQuotaObservation,
  coreCodexModelCallCompletedAt,
  finalizeCoreCodexUsage,
  observeCodexResponseCompletion,
  recordCoreCodexRefusal,
  recordCoreCodexUsageReading,
} from "../src/activities/agent-turn/codex-core-settlement";
import {
  CodexCredentialLeaseLostError,
  createTurnCredentialLeases,
  type TurnCredentialLeaseDeps,
} from "../src/activities/agent-turn/credential-leases";
import { settleTurnFailure } from "../src/activities/agent-turn/failure-settlement/settle";
import { CodexIncludedUsageExhaustedError } from "../src/activities/agent-turn/codex-credit-policy";
import { SUBSCRIPTION_CORE_CODEX_TURN_REFUSAL_LIMIT } from "../src/activities/agent-turn/codex-core-failover";
import { coreFailoverDisposition } from "../src/activities/agent-turn/subscription-core-failover";
import type { CodexSubscriptionCoreTurn } from "../src/activities/agent-turn/turn-context";
import { createCoreCodexRequests } from "../src/activities/agent-turn/codex-core-requests";
import { startParallelSessionTitleGeneration } from "../src/activities/agent-turn/session-title";
import {
  ensureRunAllowed,
  turnExecutionPolicyBillingIdentity,
} from "../src/activities/agent-turn/admission";
import { testSettings } from "@opengeni/testing/settings";
import {
  applyQuotaObservation,
  quotaCapacity,
  type SubscriptionQuota,
} from "@opengeni/subscriptions";
import { resolveTurnExecutionPolicyV1, withCodexCatalogProvider } from "@opengeni/config";
import { CODEX_FALLBACK_MODEL_SLUGS } from "@opengeni/codex/constants";
import { SUBSCRIPTION_CORE_CODEX } from "../../../packages/db/src/subscription-core-codex-adapter";
import OpenAI from "openai";
import {
  CompactionProviderResponseError,
  compactionProviderFailureDiagnostics,
} from "@opengeni/runtime";

const restores: Array<{ mockRestore(): void }> = [];
beforeEach(() => {
  spy(coreApi, "refreshCoreCodexModelEntitlements").mockResolvedValue(undefined);
  spy(db, "isSubscriptionCoreCodexSourceDisconnected").mockResolvedValue(false);
});
function spy<T extends object, K extends keyof T>(target: T, key: K) {
  // Several tests prove the retired legacy Codex settlement never runs by
  // spying on its old db exports. Those exports are gone, and since Bun 1.5
  // spyOn refuses a name a module namespace does not export. A retired export
  // cannot be called at all, so check it stays absent and hand back a mock
  // that nothing can reach (its "not called" assertions hold by construction).
  if (target === (db as object) && !(key in target)) {
    expect(String(key) in db).toBe(false);
    return mock();
  }
  // oxlint-disable-next-line typescript/no-explicit-any
  const handle = spyOn(target as any, key as any);
  restores.push(handle);
  return handle;
}
afterEach(() => {
  while (restores.length > 0) restores.pop()!.mockRestore();
});

/**
 * The context checkpoint request refused by the included-usage policy before
 * anything is sent: the Codex transport rejects, the OpenAI client wraps that
 * refusal, and the runtime wraps the result as a compaction provider failure.
 */
async function checkpointRequestCreditPolicyRefusal(
  refusal: () => Error = () => new CodexIncludedUsageExhaustedError(3600),
): Promise<CompactionProviderResponseError> {
  let dispatched = 0;
  const client = new OpenAI({
    apiKey: "fixture",
    baseURL: "https://fixture.invalid",
    maxRetries: 0,
    fetch: codexSubscriptionFetch(async () => {
      dispatched += 1;
      return new Response("{}", { headers: { "content-type": "application/json" } });
    }),
  });
  const error = await codexRequestStorage.run(
    {
      clientVersion: "fixture",
      getToken: async () => {
        throw refusal();
      },
      refresh: async () => {
        throw refusal();
      },
      resolveModel: (model) => model,
    },
    () =>
      client.responses.create({ model: "fixture", input: "checkpoint" }).then(
        () => null,
        (rejection: unknown) => rejection,
      ),
  );
  expect(dispatched).toBe(0);
  return new CompactionProviderResponseError(compactionProviderFailureDiagnostics(error), error);
}

describe("checkpoint request refused by the included-usage policy", () => {
  test.each([["exhausted", () => new CodexIncludedUsageExhaustedError(3600)]] as const)(
    "%s included usage recovers the same turn instead of ending it",
    async (_label, refusal) => {
      const error = await checkpointRequestCreditPolicyRefusal(refusal);
      expect(error.code).toBe(refusal().code);
      expect(turnErrors.shouldRecoverCompactionProviderFailure(error)).toBe(true);
    },
  );
});

const identity: db.SubscriptionCoreTurnIdentity = {
  accountId: "account-1",
  workspaceId: "workspace-1",
  sessionId: "session-1",
  turnId: "turn-1",
  sessionOwnerSubjectId: "user:owner",
  sessionOwnerMembershipId: "00000000-0000-4000-8000-000000000001",
  initiatingHumanSubjectId: "user:owner",
  acceptedAuthorityV2: { version: 2, personal: [] },
};

const quietObservability = new Proxy(
  {},
  { get: () => () => undefined },
) as unknown as CapacityPhaseDeps["observability"];

function leases() {
  const deps: TurnCredentialLeaseDeps = {
    db: {} as TurnCredentialLeaseDeps["db"],
    observability: quietObservability as unknown as TurnCredentialLeaseDeps["observability"],
    accountId: "account-1",
    workspaceId: "workspace-1",
    codexWorkspaceKey: "fixture",
    getTurnId: () => "turn-1",
    getSessionId: () => "session-1",
  };
  const created = createTurnCredentialLeases(deps);
  created.codex.holderId = "codex-turn:holder";
  return created;
}

function capacityDeps(
  overrides: { source?: string } = {},
): CapacityPhaseDeps & { acknowledged: () => number } {
  let acknowledged = 0;
  const deps = {
    input: {
      accountId: "account-1",
      workspaceId: "workspace-1",
      sessionId: "session-1",
      attemptId: "attempt-1",
      workflowId: "session-session-1",
      workflowRunId: "run-1",
    },
    settings: {},
    db: {},
    bus: {},
    observability: quietObservability,
    wakeSessionWorkflow: async () => undefined,
    signalCodexCapacityWorkflow: async () => undefined,
    cancellationSignal: undefined,
    dispatchId: "dispatch-1",
    control: { activityStatus: "running", turnMetricOutcome: null },
    attempt: {
      turnId: "turn-1",
      executionGeneration: 3,
      redispatchesAtDispatch: 0,
      triggerEventId: "trigger-1",
    },
    billingState: { isCodexTurn: true },
    eventing: { publish: async () => [], settle: async () => true },
    providerTurn: {
      effectiveCodexCredentialId: null,
      effectiveCodexCredentialVersion: null,
      codexCredentialFailoverLimit: 1,
      codexPolicySnapshot: null,
      codexSubscriptionCore: null,
    },
    leases: leases(),
    claimedResult: (value: Record<string, unknown>) => ({ ...value, turnId: "turn-1" }),
    acknowledgeLostAttemptOwnership: () => {
      acknowledged += 1;
    },
    acknowledgeRecoveryQuiescence: () => undefined,
    setLastInputTokensFenced: async () => undefined,
    turn: { id: "turn-1", source: overrides.source ?? "user", sandboxBackend: "none" },
    session: {},
    turnExecutionPolicy: {
      productModelId: "codex/gpt-5.5",
      upstreamModelId: "gpt-5.5",
      reasoningEffort: "medium",
      providerId: "codex-subscription",
    },
    trigger: {},
    codexWorkspaceKey: "fixture",
    acknowledged: () => acknowledged,
  };
  return deps as unknown as CapacityPhaseDeps & { acknowledged: () => number };
}

function scopedDb() {
  spy(db, "withRlsContext").mockImplementation(
    async (_db: unknown, _context: unknown, callback: (scoped: never) => Promise<unknown>) =>
      await callback({} as never),
  );
}

describe("accepted-turn entitlement preparation", () => {
  test("starts the same scoped read early and placement joins it", async () => {
    const deps = capacityDeps();
    deps.turn.initiatingHumanSubjectId = identity.initiatingHumanSubjectId;
    const refreshGate = Promise.withResolvers<number>();
    const refresh = spy(coreApi, "refreshCoreCodexModelEntitlements").mockReturnValue(
      refreshGate.promise,
    );
    deps.codexEntitlementPreparation = prepareCoreCodexTurnEntitlements(deps);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(refresh).toHaveBeenCalledWith(
      deps.db,
      deps.settings,
      {
        accountId: deps.input.accountId,
        workspaceId: deps.input.workspaceId,
        subjectId: identity.initiatingHumanSubjectId,
      },
      undefined,
      { refreshCredentials: false },
    );
    let ready = false;
    const placementGate = CODEX_CORE_TURN_PROVIDER.beforePlacement!(deps, identity).then(() => {
      ready = true;
    });
    await Promise.resolve();
    expect(ready).toBe(false);
    refreshGate.resolve(Date.now() + 60_000);
    await placementGate;
    expect(ready).toBe(true);
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  test.each([
    ["expired preparation", -1],
    ["still-fresh preparation", 60_000],
  ] as const)("rechecks %s before placement", async (_label, remainingMs) => {
    const deps = capacityDeps();
    const preparation = Promise.resolve(Date.now() + remainingMs);
    deps.codexEntitlementPreparation = preparation;
    const refresh = spy(coreApi, "refreshCoreCodexModelEntitlements").mockResolvedValue(
      Date.now() + 60_000,
    );
    await CODEX_CORE_TURN_PROVIDER.beforePlacement!(deps, identity);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(refresh).toHaveBeenCalledWith(
      deps.db,
      deps.settings,
      {
        accountId: deps.input.accountId,
        workspaceId: deps.input.workspaceId,
        subjectId: identity.initiatingHumanSubjectId,
      },
      undefined,
      { wanted: ["gpt-5.5"], running: preparation },
    );
  });

  test("without preparation the existing live check still runs", async () => {
    const deps = capacityDeps();
    const refresh = spy(coreApi, "refreshCoreCodexModelEntitlements").mockResolvedValue(
      Date.now() + 60_000,
    );
    await CODEX_CORE_TURN_PROVIDER.beforePlacement!(deps, identity);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  test("a failed hint leaves the live placement check authoritative", async () => {
    const deps = capacityDeps();
    const failure = new Error("catalog scope refused");
    const refresh = spy(coreApi, "refreshCoreCodexModelEntitlements").mockRejectedValue(failure);
    deps.codexEntitlementPreparation = prepareCoreCodexTurnEntitlements(deps);
    void deps.codexEntitlementPreparation.catch(() => undefined);
    await expect(CODEX_CORE_TURN_PROVIDER.beforePlacement!(deps, identity)).rejects.toBe(failure);
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  test("a failed hint does not fail a successful live check", async () => {
    const deps = capacityDeps();
    const refresh = spy(coreApi, "refreshCoreCodexModelEntitlements")
      .mockRejectedValueOnce(new Error("early scope read failed"))
      .mockResolvedValue(Date.now() + 60_000);
    deps.codexEntitlementPreparation = prepareCoreCodexTurnEntitlements(deps);
    void deps.codexEntitlementPreparation.catch(() => undefined);
    await CODEX_CORE_TURN_PROVIDER.beforePlacement!(deps, identity);
    expect(refresh).toHaveBeenCalledTimes(2);
  });
});

describe("Codex capacity on the shared core", () => {
  test("a Codex turn places, leases and records the selection on the core", async () => {
    scopedDb();
    const legacy = spy(db, "acquireCodexCredentialLease");
    spy(db, "readSubscriptionCoreTurnIdentity").mockResolvedValue(identity);
    const place = spy(db, "placeSubscriptionCoreCodexTurn").mockResolvedValue({
      kind: "run",
      connectionId: "connection-core",
      personal: false,
      switch: "initial",
      reusedLease: false,
      explicit: false,
      previousConnectionId: "connection-before",
      rotationMode: "spread",
      refreshGeneration: 4,
      leasedUntil: new Date(Date.now() + 60_000),
      eligibleCount: 2,
      connectedCount: 3,
      reselection: { reason: "unbound", ineligibility: [], points: [] },
    });
    const selected = spy(
      db,
      "recordSubscriptionCoreCodexSelectionForTurnAttempt",
    ).mockResolvedValue({
      events: [],
      diagnostics: { transition: "switched", source: "allocator", reason: "switched" },
    });
    const legacySelection = spy(db, "recordSessionCodexSelectionForTurnAttempt");
    spy(events, "publishDurableSessionEvents").mockResolvedValue(undefined as never);
    const deps = capacityDeps();
    try {
      expect(await selectCodexTurnCapacity(deps)).toEqual({ ok: true });
      expect(place).toHaveBeenCalledWith(deps.db, {
        identity,
        attemptId: "attempt-1",
        executionGeneration: 3,
        holderId: "codex-turn:holder",
        productModelId: "codex/gpt-5.5",
        reasoningLevel: "medium",
        leaseTtlMs: db.CODEX_CREDENTIAL_LEASE_TTL_MS,
      });
      expect(deps.providerTurn.codexSubscriptionCore).toEqual({
        identity,
        connectionId: "connection-core",
        placedRefreshGeneration: 4,
        personal: false,
      });
      expect(deps.providerTurn.effectiveCodexCredentialId).toBe("connection-core");
      expect(deps.leases.codex.subscriptionCoreConnection).toBe("connection-core");
      expect(deps.leases.codex.generation).toBe(3);
      expect(deps.leases.codex.held).toBe(true);
      expect(selected).toHaveBeenCalledWith(deps.db, {
        workspaceId: "workspace-1",
        sessionId: "session-1",
        turnId: "turn-1",
        attemptId: "attempt-1",
        executionGeneration: 3,
        credentialId: "connection-core",
        previousCredentialId: "connection-before",
        strategy: "spread",
        reusedLease: false,
        pinnedCredentialId: null,
        eligibleCount: 2,
        connectedCount: 3,
      });
      expect(legacy).not.toHaveBeenCalled();
      expect(legacySelection).not.toHaveBeenCalled();
    } finally {
      deps.leases.codex.stopHeartbeat();
    }
  });

  function coreWaitMocks(resetAt: Date) {
    spy(db, "readSubscriptionCoreTurnIdentity").mockResolvedValue(identity);
    spy(db, "recoverSubscriptionCoreCodexConnectionHealth").mockResolvedValue(0);
    spy(db, "placeSubscriptionCoreCodexTurn").mockResolvedValue({
      kind: "wait",
      reason: "pinned_account_unavailable",
      earliestResetAt: resetAt,
      healthRetryAt: null,
      explicitConnectionId: "connection-pinned",
    });
    spy(db, "getSessionGoal").mockResolvedValue(null as never);
    spy(events, "publishDurableSessionEvents").mockResolvedValue(undefined as never);
    // No Steer is waiting for this turn's next model step unless a test says so.
    const waitingSteer = spy(db, "resolveWaitingSteer").mockResolvedValue(null);
    const waiter = {
      waiterId: "waiter-1",
      accountId: "account-1",
      workspaceId: "workspace-1",
      sessionId: "session-1",
      blockedTurnId: "turn-1",
      blockedTurnGeneration: 3,
      generation: 1,
      wakeRevision: 1,
      observedWakeRevision: 1,
      waitReason: "pinned_account_unavailable",
      resetKind: "authoritative",
      refreshAttempt: 0,
      earliestResetAt: resetAt,
      nextCheckAt: resetAt,
      goalId: null,
      goalVersion: null,
      lastWakeReason: "capacity_wait_armed",
    };
    const armed = spy(db, "armSubscriptionCoreCodexCapacityWait").mockResolvedValue({
      action: "waiting",
      waiter,
      events: [],
    });
    spy(db, "getSubscriptionCoreCodexCapacityWaitById").mockResolvedValue(waiter);
    spy(db, "withSubscriptionCapacityWakeOutboxScope").mockResolvedValue([] as never);
    spy(db, "readSubscriptionCoreCodexTurnModel").mockResolvedValue({
      productModelId: "codex/gpt-5.5",
      reasoningLevel: "medium",
    });
    const evaluate = spy(db, "evaluateSubscriptionCoreCodexPlacement");
    const reconcile = spy(db, "reconcileSubscriptionCoreCodexCapacityWait");
    return { waiter, armed, evaluate, reconcile, waitingSteer };
  }

  test("a core wait parks the turn on the durable core waiter and hands the workflow its reference", async () => {
    scopedDb();
    const resetAt = new Date(Date.now() + 3_600_000);
    const { waiter, armed, evaluate, reconcile } = coreWaitMocks(resetAt);
    evaluate.mockResolvedValue({
      kind: "wait",
      reason: "pinned_account_unavailable",
      earliestResetAt: resetAt,
      healthRetryAt: null,
      explicitConnectionId: "connection-pinned",
    });
    reconcile.mockResolvedValue({ action: "waiting", waiter, events: [] });
    const deps = capacityDeps();
    const outcome = await selectCodexTurnCapacity(deps);
    expect(outcome).toEqual({
      exit: {
        status: "waiting_capacity",
        capacityWait: {
          waiterId: "waiter-1",
          generation: 1,
          nextCheckAt: resetAt.toISOString(),
          wakeRevision: 1,
        },
        turnId: "turn-1",
      },
    } as never);
    expect(armed).toHaveBeenCalledWith(
      {},
      expect.objectContaining({
        turnId: "turn-1",
        attemptId: "attempt-1",
        goalId: null,
        goalVersion: null,
        waitReason: "pinned_account_unavailable",
        earliestResetAt: resetAt,
        failurePayload: expect.objectContaining({
          code: "subscription_capacity_unavailable",
          waitReason: "pinned_account_unavailable",
          resetsAt: resetAt.toISOString(),
        }),
      }),
    );
    // The arm closes the arm/capacity-change edge by re-evaluating at once.
    expect(reconcile).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ waiterId: "waiter-1", generation: 1, evaluatedWakeRevision: 1 }),
    );
    expect(deps.leases.codex.held).toBe(false);
    expect(deps.providerTurn.codexSubscriptionCore).toBeNull();
  });

  test("a proven plan-only placement refusal fails before arming a capacity waiter", async () => {
    scopedDb();
    spy(db, "readSubscriptionCoreTurnIdentity").mockResolvedValue(identity);
    const arm = spy(db, "armSubscriptionCoreCodexCapacityWait");
    spy(db, "placeSubscriptionCoreCodexTurn").mockResolvedValue({
      kind: "wait",
      reason: "codex_plan_no_capacity",
      earliestResetAt: null,
      healthRetryAt: null,
      explicitConnectionId: null,
      planRefusedModelId: "codex/gpt-5.5",
    });
    const deps = capacityDeps();
    const error = await selectCodexTurnCapacity(deps).catch((failure: unknown) => failure);
    expect(error).toMatchObject({
      payload: {
        code: "subscription_account_refused",
        refusal: "entitlement",
        model: "codex/gpt-5.5",
        retryable: false,
        error:
          "None of the Codex subscriptions available to this turn can run GPT-5.5. Choose another model or connect a subscription whose plan includes it.",
      },
    });
    expect(arm).not.toHaveBeenCalled();
  });

  test.each(["pinned_account_unavailable", "no_eligible_capacity"] as const)(
    "accepted recovery with no live funding reaches %s instead of a credit/access terminal",
    async (reason) => {
      scopedDb();
      const resetAt = new Date(Date.now() + 3_600_000);
      const { waiter, armed, evaluate, reconcile } = coreWaitMocks(resetAt);
      const unavailable = {
        kind: "wait",
        reason,
        earliestResetAt: resetAt,
        healthRetryAt: null,
        explicitConnectionId: reason === "pinned_account_unavailable" ? "connection-pinned" : null,
      };
      spy(db, "placeSubscriptionCoreCodexTurn").mockResolvedValue(unavailable);
      evaluate.mockResolvedValue(unavailable);
      reconcile.mockResolvedValue({
        action: "waiting",
        waiter: { ...waiter, waitReason: reason },
        events: [],
      });
      const liveFunding = spy(db, "subscriptionCoreAcceptedCodexTurnIsFunded").mockResolvedValue(
        false,
      );
      const credits = spy(db, "getSpendableCreditBalance").mockRejectedValue(
        new Error("No credits available"),
      );
      spy(db, "checkWorkspaceAllowance").mockResolvedValue(null);
      const settings = withCodexCatalogProvider(
        testSettings({
          codexSubscriptionEnabled: true,
          billingMode: "stripe",
          usageLimitsMode: "managed",
        }),
      );
      const policy = resolveTurnExecutionPolicyV1(settings, {
        modelId: `codex/${CODEX_FALLBACK_MODEL_SLUGS[0]}`,
        requestedModelId: null,
        modelSource: "continuation",
        reasoningEffort: "low",
        reasoningSource: "continuation",
        latencyMode: "standard",
        latencyModeSource: "continuation",
      });
      const billing = turnExecutionPolicyBillingIdentity(policy);
      await ensureRunAllowed(
        settings,
        {} as db.Database,
        "account-1",
        "workspace-1",
        billing.externallyBilled,
        undefined,
        false,
        billing.countsTowardTokenCap,
        identity.initiatingHumanSubjectId,
        policy.productModelId,
      );
      const outcome = await selectCodexTurnCapacity(capacityDeps());
      expect(outcome).toMatchObject({ exit: { status: "waiting_capacity", turnId: "turn-1" } });
      expect(armed).toHaveBeenCalledWith(
        {},
        expect.objectContaining({ turnId: "turn-1", waitReason: reason }),
      );
      expect(liveFunding).not.toHaveBeenCalled();
      expect(credits).not.toHaveBeenCalled();
    },
  );

  test("a Steer waiting for the next model step replaces a new core wait", async () => {
    scopedDb();
    const { armed, evaluate, reconcile, waitingSteer } = coreWaitMocks(
      new Date(Date.now() + 60_000),
    );
    waitingSteer.mockResolvedValue({ wakeRevision: 2, workflowId: "session-1", eventIds: [] });
    const deps = capacityDeps();
    const outcome = (await selectCodexTurnCapacity(deps)) as { exit?: { status?: string } };
    // A Steer waiting for the next model step replaces the capacity wait at once:
    // the turn ends idle, so the Steer is claimed next, and the wait is never re-evaluated.
    expect(outcome.exit?.status).toBe("idle");
    expect(armed).toHaveBeenCalledTimes(1);
    expect(waitingSteer).toHaveBeenCalledTimes(1);
    expect(waitingSteer.mock.calls[0]![1]).toMatchObject({ sessionId: "session-1" });
    expect(evaluate).not.toHaveBeenCalled();
    expect(reconcile).not.toHaveBeenCalled();
  });

  test("a core wait whose re-evaluation can already run resumes the same turn", async () => {
    scopedDb();
    const { evaluate, reconcile } = coreWaitMocks(new Date(Date.now() + 60_000));
    evaluate.mockResolvedValue({ kind: "run", connectionId: "connection-1", switch: "initial" });
    reconcile.mockResolvedValue({ action: "resumed", events: [] });
    const deps = capacityDeps();
    expect(await selectCodexTurnCapacity(deps)).toEqual({
      exit: { status: "recovering", turnId: "turn-1" },
    } as never);
    expect(reconcile.mock.calls[0]![1]).toMatchObject({ evaluation: { kind: "run" } });
  });

  test("an older attempt's live lease is a retryable typed failure", async () => {
    scopedDb();
    spy(db, "readSubscriptionCoreTurnIdentity").mockResolvedValue(identity);
    spy(db, "placeSubscriptionCoreCodexTurn").mockResolvedValue({
      kind: "lease_busy",
      leasedUntil: null,
    });
    const error = await selectCodexTurnCapacity(capacityDeps()).catch((caught) => caught);
    expect(error.payload).toMatchObject({ code: "subscription_lease_busy", retryable: true });
    expect(error.payload.error).toContain("A previous attempt of this turn");
  });

  test("a binding conflict past its retries is retried like a busy lease, with its own copy", async () => {
    scopedDb();
    spy(db, "readSubscriptionCoreTurnIdentity").mockResolvedValue(identity);
    spy(db, "placeSubscriptionCoreCodexTurn").mockResolvedValue({
      kind: "lease_busy",
      leasedUntil: null,
      cause: "binding_conflict",
    });
    const error = await selectCodexTurnCapacity(capacityDeps()).catch((caught) => caught);
    expect(error.payload).toEqual({
      error:
        "The session's Codex account changed while this turn was starting. The turn will retry.",
      code: "subscription_lease_busy",
      retryable: true,
    });
  });

  test("a fenced attempt exits cancelled and acknowledges lost ownership", async () => {
    scopedDb();
    spy(db, "readSubscriptionCoreTurnIdentity").mockResolvedValue(identity);
    spy(db, "placeSubscriptionCoreCodexTurn").mockResolvedValue({ kind: "attempt_fenced" });
    const deps = capacityDeps();
    expect(await selectCodexTurnCapacity(deps)).toEqual({
      exit: {
        status: "cancelled",
        exitReason: "placement_attempt_fenced",
        turnId: "turn-1",
      },
    });
    expect(deps.acknowledged()).toBe(1);
  });

  test("a compaction turn places on the core like a chat turn and never reads the legacy selector", async () => {
    scopedDb();
    const legacy = spy(db, "acquireCodexCredentialLease");
    const { armed } = coreWaitMocks(new Date(Date.now() + 60_000));
    const settled: unknown[] = [];
    const deps = capacityDeps({ source: "compaction" });
    deps.eventing.settle = async (input: unknown) => {
      settled.push(input);
      return true;
    };
    const outcome = await selectCodexTurnCapacity(deps);
    // A core wait defers maintenance instead of parking on a capacity waiter.
    // The settlement keeps an operator request and drops a proactive one,
    // deciding from the label under the session lock (it rewrites
    // `requestPreserved` to match).
    expect(outcome).toEqual({
      exit: { status: "idle", deferredUntilWake: true, turnId: "turn-1" },
    });
    expect(settled).toEqual([
      {
        events: [
          {
            type: "turn.cancelled",
            payload: {
              maintenance: "context_compaction",
              reason: "subscription_capacity_unavailable",
              waitReason: "pinned_account_unavailable",
              requestPreserved: true,
            },
          },
          { type: "session.status.changed", payload: { status: "idle" } },
        ],
        turnStatus: "cancelled",
        sessionStatus: "idle",
        activeTurnId: null,
        dropProactiveCompactionRequest: true,
      },
    ]);
    expect(db.placeSubscriptionCoreCodexTurn).toHaveBeenCalledTimes(1);
    expect(armed).not.toHaveBeenCalled();
    expect(legacy).not.toHaveBeenCalled();
  });
});

describe("core Codex credential materialization in the worker", () => {
  test("disconnect fences both token loading and forced refresh without touching the secret resolver", async () => {
    const getToken = mock(async () => {
      throw new Error("must not load scrubbed token");
    });
    const refresh = mock(async () => {
      throw new Error("must not refresh");
    });
    spy(db, "buildSubscriptionCoreCodexTokenResolver").mockReturnValue({ getToken, refresh });
    spy(db, "isSubscriptionCoreCodexSourceDisconnected").mockResolvedValue(true);
    const held = leases();
    held.codex.useSubscriptionCoreLease("connection-core");
    held.codex.generation = 3;
    const resolver = buildCoreCodexRequestTokenResolver(
      {} as never,
      {} as never,
      {
        identity,
        connectionId: "connection-core",
        placedRefreshGeneration: 1,
        personal: false,
      },
      held.codex,
    );
    await expect(resolver.getToken()).rejects.toBeInstanceOf(
      db.SubscriptionCoreCodexSourceDisconnectedError,
    );
    await expect(resolver.refresh()).rejects.toBeInstanceOf(
      db.SubscriptionCoreCodexSourceDisconnectedError,
    );
    expect(getToken).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
  });

  const core: CodexSubscriptionCoreTurn = {
    identity,
    connectionId: "connection-core",
    placedRefreshGeneration: 1,
    personal: false,
  };

  function heldLease() {
    const held = leases();
    Object.assign(held.codex, {
      held: true,
      generation: 3,
      confirmedUntilMs: performance.now() + 60_000,
    });
    held.codex.useSubscriptionCoreLease("connection-core", db.subscriptionCoreTurnActor(identity));
    return held;
  }

  test("uses the exact turn and lease, and a lost core lease stops dispatch", async () => {
    const held = heldLease();
    const getToken = mock(async () => {
      throw new db.SubscriptionCoreCodexLeaseLostError();
    });
    const build = spy(db, "buildSubscriptionCoreCodexTokenResolver").mockReturnValue({
      getToken,
      refresh: getToken,
    });
    const resolver = buildCoreCodexRequestTokenResolver(
      {} as db.Database,
      {} as never,
      core,
      held.codex,
    );
    expect(build).toHaveBeenCalledWith(
      {},
      {},
      identity,
      { connectionId: "connection-core", holderId: "codex-turn:holder", generation: 3 },
      { onPlanChanged: expect.any(Function) },
    );
    await expect(resolver.getToken()).rejects.toBeInstanceOf(CodexCredentialLeaseLostError);
    expect(held.codex.lost).toBe(true);
    // Once lost, no further credential read is attempted.
    await expect(resolver.refresh()).rejects.toBeInstanceOf(CodexCredentialLeaseLostError);
    expect(getToken).toHaveBeenCalledTimes(1);
  });

  test("refuses to materialize for a lease that does not hold the placed connection", () => {
    const held = heldLease();
    held.codex.useSubscriptionCoreLease(
      "different-connection",
      db.subscriptionCoreTurnActor(identity),
    );
    expect(() =>
      buildCoreCodexRequestTokenResolver({} as db.Database, {} as never, core, held.codex),
    ).toThrow("Core Codex lease does not hold the placed connection");
  });

  test("routes lease renewal, dispatch fencing and release under the core turn actor", async () => {
    const held = heldLease();
    const actors: Array<unknown> = [];
    spy(db, "withSessionRlsActorContext").mockImplementation(
      async (actor: unknown, callback: () => Promise<unknown>) => {
        actors.push(actor);
        return await callback();
      },
    );
    spy(db, "withRlsContext").mockImplementation(
      async (_db: unknown, _context: unknown, callback: (scoped: never) => Promise<unknown>) =>
        await callback({} as never),
    );
    spy(db, "assertSubscriptionTurnLeaseCurrent").mockResolvedValue(true);
    const release = spy(db, "releaseSubscriptionTurnLease").mockResolvedValue(true);
    const legacyRelease = spy(db, "releaseCodexCredentialLease");
    await held.codex.assertCurrentForDispatch();
    expect(await held.codex.releaseCurrent()).toBe(true);
    expect(release).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ connectionId: "connection-core", generation: 3 }),
    );
    expect(legacyRelease).not.toHaveBeenCalled();
    expect(actors).toEqual([
      { subjectId: "service:subscription-core", initiatingHumanSubjectId: "user:owner" },
      { subjectId: "service:subscription-core", initiatingHumanSubjectId: "user:owner" },
    ]);
  });
});

describe("core Codex usage, quota and refusal bookkeeping", () => {
  // Match the shared operation/turn writers: completeness comes from the
  // provider adapter, not from the observation's source alone.
  const quotaOptions = {
    usageReadingsComplete: SUBSCRIPTION_CORE_CODEX.adapter.usageReadingsComplete === true,
  };
  const core: CodexSubscriptionCoreTurn = {
    identity,
    connectionId: "connection-core",
    placedRefreshGeneration: 5,
    personal: false,
  };
  const lease = { holderId: "codex-turn:holder", generation: 3 };

  test("each response appends under the serving lease without waiting for finalization", async () => {
    const append = spy(db, "recordSubscriptionCoreCodexTurnUsageReading").mockResolvedValue(true);
    const quota = spy(db, "applySubscriptionCoreCodexQuotaObservation");
    for (let index = 0; index < 3; index++) {
      const checkedAt = new Date(1_790_000_000_000 + index * 60_000);
      await recordCoreCodexUsageReading({
        db: {} as db.Database,
        core,
        lease,
        credentialVersion: null,
        usage: {
          primaryUsedPercent: index * 10,
          primaryResetAt: null,
          secondaryUsedPercent: null,
          secondaryResetAt: null,
          checkedAt,
        },
      });
      expect(append).toHaveBeenLastCalledWith(
        {},
        identity,
        { connectionId: core.connectionId, ...lease },
        expect.objectContaining({ observedAt: checkedAt.getTime(), observedRefreshGeneration: 5 }),
      );
    }
    expect(append).toHaveBeenCalledTimes(3);
    expect(quota).not.toHaveBeenCalled();
    await recordCoreCodexUsageReading({
      db: {} as db.Database,
      core,
      lease: { holderId: null, generation: null },
      credentialVersion: 5,
      usage: {
        primaryUsedPercent: 40,
        primaryResetAt: null,
        secondaryUsedPercent: null,
        secondaryResetAt: null,
        checkedAt: new Date(),
      },
    });
    expect(append).toHaveBeenCalledTimes(3);
  });

  test("usage headers become a fenced shared quota observation", () => {
    const checkedAt = new Date("2026-10-08T12:00:00Z");
    const reset = new Date("2026-10-08T15:00:00Z");
    expect(
      codexUsageHeadersQuotaObservation(
        {
          primaryUsedPercent: 100,
          primaryResetAt: reset,
          secondaryUsedPercent: 91,
          secondaryResetAt: null,
          checkedAt,
        },
        6,
      ),
    ).toEqual({
      windows: [
        { id: "primary", usedPercent: 100, resetsAt: reset.getTime(), status: "exhausted" },
        { id: "secondary", usedPercent: 91, resetsAt: null, status: "warning" },
      ],
      modelCooldowns: {},
      exhaustedUntil: null,
      exhaustedKind: null,
      revision: 0,
      observedAt: checkedAt.getTime(),
      observedRefreshGeneration: 6,
      source: "response_headers",
    });
  });

  test("quota and rate-limit refusals carry their reset; auth refusals do not", () => {
    const now = new Date("2026-10-08T12:00:00Z");
    expect(
      codexRefusalQuotaObservation({ kind: "quota", cooldownSeconds: 600 }, 5, now),
    ).toMatchObject({
      exhaustedUntil: now.getTime() + 600_000,
      exhaustedKind: "quota",
      observedRefreshGeneration: 5,
      source: "refusal",
    });
    expect(
      codexRefusalQuotaObservation({ kind: "rate_limit", cooldownSeconds: 30 }, 5, now),
    ).toMatchObject({ exhaustedUntil: now.getTime() + 30_000, exhaustedKind: "rate_limit" });
    expect(
      codexRefusalQuotaObservation({ kind: "auth", cooldownSeconds: null }, 5, now),
    ).toBeNull();
  });

  test("a refusal is recorded against the leased core connection only", async () => {
    const failure = spy(db, "recordSubscriptionCoreCodexTurnFailure").mockResolvedValue(true);
    const quota = spy(db, "recordSubscriptionCoreCodexQuotaObservation").mockResolvedValue(true);
    const legacy = spy(db, "quarantineCodexCredentialForLease");
    await recordCoreCodexRefusal({
      db: {} as db.Database,
      core,
      lease,
      failure: { kind: "quota", cooldownSeconds: 60 },
      credentialVersion: 7,
    });
    const ref = { connectionId: "connection-core", holderId: "codex-turn:holder", generation: 3 };
    expect(failure).toHaveBeenCalledWith({}, identity, ref, {
      kind: "quota",
      evidence: { refreshGeneration: 7, cooldownSeconds: 60 },
    });
    expect(quota).toHaveBeenCalledWith(
      {},
      identity,
      ref,
      expect.objectContaining({ exhaustedKind: "quota", observedRefreshGeneration: 7 }),
    );
    expect(legacy).not.toHaveBeenCalled();
  });

  /** The observation a credit-policy refusal writes, captured from the store call. */
  async function creditPolicyObservation(
    failure: Parameters<typeof recordCoreCodexRefusal>[0]["failure"],
    now: Date,
  ): Promise<SubscriptionQuota> {
    const quota = spy(db, "recordSubscriptionCoreCodexQuotaObservation").mockResolvedValue(true);
    const receipt = spy(db, "recordSubscriptionCoreCodexTurnFailure").mockResolvedValue(true);
    expect(
      await recordCoreCodexRefusal({
        db: {} as db.Database,
        core,
        lease,
        failure,
        credentialVersion: 5,
        now,
      }),
    ).toEqual({ receipt: true, health: true });
    // A credit-policy refusal is a quota write only; it writes no failure receipt.
    expect(receipt).not.toHaveBeenCalled();
    expect(quota).toHaveBeenCalledTimes(1);
    return quota.mock.calls[0]![3] as SubscriptionQuota;
  }

  /** A Codex `/wham/usage` reading of both windows (the store's usage observation shape). */
  function usageReading(observedAt: number, secondary: { usedPercent: number; resetsAt: number }) {
    return {
      ...codexUsageHeadersQuotaObservation(
        {
          primaryUsedPercent: 10,
          primaryResetAt: new Date(observedAt + 3_600_000),
          secondaryUsedPercent: secondary.usedPercent,
          secondaryResetAt: new Date(secondary.resetsAt),
          checkedAt: new Date(observedAt),
        },
        5,
      ),
      source: "usage_endpoint" as const,
    };
  }

  test.each([["included_usage_policy", { kind: "quota", cooldownSeconds: 60 }]] as const)(
    "credit-policy refusal (%s) keeps a stored exhausted weekly window; a usage reading still replaces it",
    async (origin, failure) => {
      const now = new Date("2026-10-08T12:00:00Z");
      const weeklyReset = now.getTime() + 3 * 86_400_000;
      const stored = usageReading(now.getTime() - 60_000, {
        usedPercent: 100,
        resetsAt: weeklyReset,
      });
      const observation = await creditPolicyObservation({ ...failure, origin }, now);
      // The write itself: one exhausted `included_usage` window and no deadline.
      const hold = now.getTime() + 60_000;
      expect(observation).toEqual({
        windows: [{ id: "included_usage", usedPercent: 100, resetsAt: hold, status: "exhausted" }],
        modelCooldowns: {},
        exhaustedUntil: null,
        exhaustedKind: null,
        revision: 0,
        observedAt: now.getTime(),
        observedRefreshGeneration: 5,
        source: "refusal",
      });
      const refused = applyQuotaObservation(
        { refreshGeneration: 5, quota: stored },
        observation,
        quotaOptions,
      )!;
      expect(refused.windows).toContainEqual({
        id: "secondary",
        usedPercent: 100,
        resetsAt: weeklyReset,
        status: "exhausted",
      });
      // After the 60-second policy hold the connection still waits for the weekly reset.
      expect(quotaCapacity(refused, now.getTime() + 120_000)).toEqual({
        kind: "exhausted",
        resetsAt: weeklyReset,
      });
      // A real usage reading replaces every window, the policy's own included.
      const read = usageReading(now.getTime() + 180_000, {
        usedPercent: 40,
        resetsAt: weeklyReset,
      });
      const replaced = applyQuotaObservation(
        { refreshGeneration: 5, quota: refused },
        read,
        quotaOptions,
      )!;
      expect(replaced.windows).toEqual(read.windows);
      expect(quotaCapacity(replaced, now.getTime() + 240_000)).toEqual({ kind: "available" });
    },
  );

  test("a header reading keeps the included_usage hold until its reset; a usage reading ends it", async () => {
    const now = new Date("2026-10-08T12:00:00Z");
    const holdUntil = now.getTime() + 7_200_000;
    const observation = await creditPolicyObservation(
      { kind: "quota", cooldownSeconds: 7_200, origin: "included_usage_policy" },
      now,
    );
    expect(observation.windows).toEqual([
      { id: "included_usage", usedPercent: 100, resetsAt: holdUntil, status: "exhausted" },
    ]);
    const held = applyQuotaObservation(
      { refreshGeneration: 5, quota: null },
      observation,
      quotaOptions,
    )!;
    // A credit-funded or concurrent turn's headers report only primary and secondary.
    const headers = codexUsageHeadersQuotaObservation(
      {
        primaryUsedPercent: 10,
        primaryResetAt: new Date(now.getTime() + 3_600_000),
        secondaryUsedPercent: 5,
        secondaryResetAt: new Date(now.getTime() + 86_400_000),
        checkedAt: new Date(now.getTime() + 60_000),
      },
      5,
    );
    const afterHeaders = applyQuotaObservation(
      { refreshGeneration: 5, quota: held },
      headers,
      quotaOptions,
    )!;
    expect(afterHeaders.windows).toEqual([...headers.windows, observation.windows[0]]);
    expect(quotaCapacity(afterHeaders, now.getTime() + 3_600_000)).toEqual({
      kind: "exhausted",
      resetsAt: holdUntil,
    });
    expect(quotaCapacity(afterHeaders, holdUntil + 1)).toEqual({ kind: "available" });
    // Codex declares its usage readings complete, so one ends the hold early.
    expect(quotaOptions.usageReadingsComplete).toBe(true);
    const read = usageReading(now.getTime() + 120_000, {
      usedPercent: 5,
      resetsAt: now.getTime() + 86_400_000,
    });
    // Without the adapter declaration, the merge remains fail-closed/partial.
    expect(
      applyQuotaObservation({ refreshGeneration: 5, quota: afterHeaders }, read)!.windows,
    ).toEqual([...read.windows, observation.windows[0]]);
    const afterUsage = applyQuotaObservation(
      { refreshGeneration: 5, quota: afterHeaders },
      read,
      quotaOptions,
    )!;
    expect(afterUsage.windows).toEqual(read.windows);
    expect(quotaCapacity(afterUsage, now.getTime() + 180_000)).toEqual({ kind: "available" });
  });

  test("finalization records usage and the model-call clock before release", async () => {
    const quota = spy(db, "applySubscriptionCoreCodexQuotaObservation").mockResolvedValue({
      applied: true,
      recovered: true,
    });
    const touch = spy(db, "touchSubscriptionCoreCodexBinding").mockResolvedValue(true);
    const legacy = spy(db, "recordCodexAccountUsageForFinalization");
    const completed = new Date();
    const finalized = await finalizeCoreCodexUsage({
      db: {} as db.Database,
      core,
      lease,
      usage: {
        primaryUsedPercent: 10,
        primaryResetAt: null,
        secondaryUsedPercent: 5,
        secondaryResetAt: null,
        checkedAt: completed,
      },
      credentialVersion: 5,
      modelCallCompletedAt: completed,
    });
    expect(quota).toHaveBeenCalledTimes(1);
    expect(finalized).toEqual({ capacityRecovered: true });
    expect(touch).toHaveBeenCalledWith(
      {},
      identity,
      { connectionId: "connection-core", holderId: "codex-turn:holder", generation: 3 },
      completed,
    );
    expect(legacy).not.toHaveBeenCalled();
  });

  test("a disconnected binding rejects the cache hint without failing response custody or quota bookkeeping", async () => {
    const quota = spy(db, "applySubscriptionCoreCodexQuotaObservation").mockResolvedValue({
      applied: true,
      recovered: true,
    });
    const touch = spy(db, "touchSubscriptionCoreCodexBinding").mockRejectedValue(
      new db.SubscriptionCoreCodexSourceDisconnectedError(),
    );
    const completed = new Date();
    await expect(
      finalizeCoreCodexUsage({
        db: {} as db.Database,
        core,
        lease,
        usage: {
          primaryUsedPercent: 10,
          primaryResetAt: null,
          secondaryUsedPercent: 5,
          secondaryResetAt: null,
          checkedAt: completed,
        },
        credentialVersion: 5,
        modelCallCompletedAt: completed,
      }),
    ).resolves.toEqual({ capacityRecovered: true });
    expect(quota).toHaveBeenCalledTimes(1);
    expect(touch).toHaveBeenCalledTimes(1);
  });
});

describe("core Codex failure settlement", () => {
  function failureDeps(error: unknown, core: CodexSubscriptionCoreTurn | null) {
    const settle = mock(async (_input: unknown) => true);
    return {
      settle,
      deps: {
        error,
        input: {
          accountId: "account-1",
          workspaceId: "workspace-1",
          sessionId: "session-1",
          attemptId: "attempt-1",
          workflowId: "session-session-1",
        },
        settings: {},
        db: {},
        bus: {},
        observability: {
          incrementCounter: () => undefined,
          observeHistogram: () => undefined,
          warn: () => undefined,
          error: () => undefined,
          info: () => undefined,
        },
        wakeSessionWorkflow: async () => undefined,
        cancellationSignal: undefined,
        sandboxRotationController: new AbortController(),
        noteCancellationRequested: () => undefined,
        codexWorkspaceKey: "workspace-key",
        control: {
          cancellationRequestedAt: null,
          activityStatus: "unknown",
          turnMetricOutcome: null,
          activityError: null,
        },
        attempt: {
          turnId: "turn-1",
          dispatchId: "dispatch-1",
          triggerEventId: "trigger-1",
          executionGeneration: 3,
          providerRecoveryCount: 0,
          modelRequestStarted: true,
          redispatchesAtDispatch: 0,
          triggerType: "user",
        },
        billingState: { isCodexTurn: true },
        eventing: { publish: async () => [], turnStartedPublished: true, settle },
        providerTurn: {
          effectiveCodexCredentialId: core?.connectionId ?? null,
          effectiveCodexCredentialVersion: 5,
          codexCredentialFailoverLimit: 1,
          codexProductModelId: "codex/gpt-5.5",
          codexPolicySnapshot: null,
          codexSubscriptionCore: core,
          latestCodexUsage: null,
        },
        leases: {
          codex: {
            lost: false,
            held: true,
            holderId: "codex-turn:holder",
            generation: 3,
            stopHeartbeat: () => undefined,
            releaseCurrent: mock(async () => true),
          },
          xai: { lost: false },
          claude: { lost: false },
        },
        historySink: { reconcileConversationTruth: async () => undefined },
        claimedResult: (value: Record<string, unknown>) => ({ ...value, turnId: "turn-1" }),
        flushRuntimeBatcher: async () => undefined,
        acknowledgeLostAttemptOwnership: () => undefined,
        acknowledgeRecoveryQuiescence: () => undefined,
      },
    };
  }
  const core: CodexSubscriptionCoreTurn = {
    identity,
    connectionId: "connection-core",
    placedRefreshGeneration: 5,
    personal: false,
  };

  test("plan-only placement failure settles the exact turn without scheduling a retry", async () => {
    scopedDb();
    spy(db, "readSubscriptionCoreTurnIdentity").mockResolvedValue(identity);
    spy(db, "placeSubscriptionCoreCodexTurn").mockResolvedValue({
      kind: "wait",
      reason: "codex_plan_no_capacity",
      earliestResetAt: null,
      healthRetryAt: null,
      explicitConnectionId: null,
      planRefusedModelId: "codex/gpt-5.5",
    });
    spy(parentWake, "deliverFailedChildTurnToParent").mockResolvedValue(undefined);
    const placement = await selectCodexTurnCapacity(capacityDeps()).catch(
      (error: unknown) => error,
    );
    const { settle, deps } = failureDeps(placement, null);
    expect(await settleTurnFailure(deps as never)).toEqual({ status: "idle", turnId: "turn-1" });
    expect(settle).toHaveBeenCalledWith({
      events: [
        {
          type: "turn.failed",
          payload: expect.objectContaining({
            code: "subscription_account_refused",
            model: "codex/gpt-5.5",
            recovery: "user_message",
            retryable: false,
          }),
        },
        { type: "session.status.changed", payload: { status: "idle" } },
      ],
      turnStatus: "failed",
      sessionStatus: "idle",
      activeTurnId: null,
    });
    // It repeats until a person changes the model or accounts: no recovery hint,
    // so a goal continuation failing like this pauses its goal.
    const payload = settle.mock.calls[0]![0].events[0]!.payload;
    expect(payload).not.toHaveProperty("recoveryHint");
    expect(turnFailureRecoveryHint(payload, { sessionFailed: false })).toBe("user");
    expect((placement as SubscriptionCoreCodexTurnError).payload.error).toContain("this turn");
  });

  test.each(["sign_in", "forbidden", "entitlement", "access_lost"] as const)(
    "a mid-turn %s refusal fails the turn without pausing the goal; the next placement decides",
    async (refusal) => {
      spy(parentWake, "deliverFailedChildTurnToParent").mockResolvedValue(undefined as never);
      const error = subscriptionCoreAccountRefusedFailure(refusal, "SuperGrok");
      const { deps, settle } = failureDeps(error, null);
      expect(await settleTurnFailure(deps as never)).toMatchObject({ status: "idle" });
      expect(settle).toHaveBeenCalledTimes(1);
      expect(settle.mock.calls[0]![0]).toMatchObject({
        events: [
          {
            type: "turn.failed",
            payload: { code: "subscription_account_refused", recoveryHint: "automatic" },
          },
          {},
        ],
        turnStatus: "failed",
      });
      const payload = settle.mock.calls[0]![0].events[0]!.payload;
      expect(turnFailureRecoveryHint(payload, { sessionFailed: false })).toBe("automatic");
    },
  );

  test.each([
    [
      "no eligible capacity",
      () => subscriptionCoreCapacityFailure("no_eligible_capacity", null),
      "wait",
    ],
    [
      "no eligible capacity with a known reset",
      () =>
        subscriptionCoreCapacityFailure("no_eligible_capacity", new Date("2026-12-04T15:00:00Z")),
      "wait",
    ],
    [
      "an unavailable pinned account",
      () => subscriptionCoreCapacityFailure("pinned_account_unavailable", null),
      "wait",
    ],
    [
      "a disabled pinned account",
      () => subscriptionCoreCapacityFailure("pinned_account_disabled", null),
      "user",
    ],
    [
      "a model not allowed, even with a known reset",
      () => subscriptionCoreCapacityFailure("model_not_allowed", new Date("2026-12-04T15:00:00Z")),
      "user",
    ],
    ["the failover bound", () => subscriptionCoreFailoverExhaustedFailure(4, 4), "automatic"],
    ["an exhausted lease-busy chain", () => subscriptionCoreLeaseBusyExhaustedFailure(), "wait"],
    [
      "an account refusal that only names its model",
      () =>
        new SubscriptionCoreCodexTurnError({
          error: "refused",
          code: "subscription_account_refused",
          retryable: false,
          refusal: "entitlement",
          model: "codex/gpt-5.5",
        }),
      "user",
    ],
    [
      "an unsupported consumer",
      () => subscriptionCoreUnsupportedFailure("Image generation"),
      "user",
    ],
  ] as const)(
    "%s fails the turn, and its recovery hint decides whether a goal pauses",
    async (_label, makeError, expected) => {
      spy(parentWake, "deliverFailedChildTurnToParent").mockResolvedValue(undefined as never);
      const { deps, settle } = failureDeps(makeError(), null);
      expect(await settleTurnFailure(deps as never)).toMatchObject({ status: "idle" });
      expect(settle).toHaveBeenCalledTimes(1);
      const payload = settle.mock.calls[0]![0].events[0]!.payload;
      expect(payload).toMatchObject({ recovery: "user_message" });
      expect(turnFailureRecoveryHint(payload, { sessionFailed: false })).toBe(expected);
    },
  );

  test.each([
    [false, true],
    [true, true],
    [false, false],
    [true, false],
  ])(
    "streamed overload recovers after delayed request settlement (settlementFails=%s, blankSeparator=%s)",
    async (settlementFails, blankSeparator) => {
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const requests = createCoreCodexRequests({
        reserve: async () => ({ operationId: "overload-request" }),
        settle: async () => {
          entered.resolve();
          await release.promise;
          if (settlementFails) throw new Error("settlement unavailable");
        },
      });
      const response = await codexRequestStorage.run(
        {
          clientVersion: "fixture",
          getToken: async () => ({
            accessToken: "fixture",
            chatgptAccountId: null,
            isFedramp: false,
          }),
          refresh: async () => ({
            accessToken: "fixture",
            chatgptAccountId: null,
            isFedramp: false,
          }),
          resolveModel: (model) => model,
          nextRequestId: () => "overload-request",
          beforeProviderDispatch: (request) => requests.reserve(request!),
          onProviderRequestSettled: requests.observe,
          onModelRequestEvent: (event) => {
            if (event.phase === "failed") throw new Error("terminal audit unavailable");
          },
        },
        () =>
          codexSubscriptionFetch(
            async () =>
              new Response(
                'data: {"type":"response.failed","response":{"status":"failed","error":{"code":"server_is_overloaded","message":"Our servers are currently overloaded. Please try again later."}}}' +
                  (blankSeparator ? "\n\n" : ""),
                { headers: { "content-type": "text/event-stream" } },
              ),
          )("https://fixture.invalid/responses", {
            method: "POST",
            body: JSON.stringify({ model: "fixture", input: [], stream: true }),
          }),
      );
      const recovery = spy(db, "requestSessionTurnRecovery").mockResolvedValue({
        action: "recovering",
        events: [],
      } as never);
      spy(events, "publishDurableSessionEvents").mockResolvedValue(undefined as never);
      spy(parentWake, "deliverFailedChildTurnToParent").mockResolvedValue(undefined as never);
      let failure: ReturnType<typeof failureDeps> | undefined;
      const result = response.text().catch(async (error: unknown) => {
        failure = failureDeps(error, { ...core, requests });
        return settleTurnFailure(failure.deps as never);
      });
      await entered.promise;
      await Bun.sleep(0);
      release.resolve();
      expect(await result).toMatchObject({ status: settlementFails ? "failed" : "recovering" });
      expect(failure).toBeDefined();
      expect(failure!.deps.error).toMatchObject({
        name: "CodexStreamingTerminalError",
        message: "Our servers are currently overloaded. Please try again later.",
      });
      if (settlementFails) {
        expect(recovery).not.toHaveBeenCalled();
        expect(requests.canRecover()).toBe(false);
        expect(failure!.settle).toHaveBeenCalledTimes(1);
      } else {
        expect(recovery).toHaveBeenCalledWith(
          {},
          "workspace-1",
          expect.objectContaining({
            sessionId: "session-1",
            turnId: "turn-1",
            attemptId: "attempt-1",
            providerRecoveryCount: 1,
            detail: expect.objectContaining({ retryable: true, providerCondition: "overloaded" }),
          }),
        );
        expect(failure!.settle).not.toHaveBeenCalled();
      }
    },
  );

  test("a placement outcome fails the turn with typed copy and idles the session", async () => {
    const error = subscriptionCoreCapacityFailure("no_eligible_capacity", null);
    const { deps, settle } = failureDeps(error, null);
    expect(await settleTurnFailure(deps as never)).toMatchObject({ status: "idle" });
    expect(settle).toHaveBeenCalledWith({
      events: [
        {
          type: "turn.failed",
          payload: { ...error.payload, recovery: "user_message" },
        },
        { type: "session.status.changed", payload: { status: "idle" } },
      ],
      turnStatus: "failed",
      sessionStatus: "idle",
      activeTurnId: null,
    });
  });

  test("a lost core lease recovers the same turn without the legacy Codex settlement", async () => {
    const recovery = spy(db, "requestSessionTurnRecovery").mockResolvedValue({
      action: "recovering",
      events: [],
    } as never);
    spy(events, "publishDurableSessionEvents").mockResolvedValue(undefined as never);
    const legacy = spy(db, "settleCodexCredentialLeaseLoss");
    const { deps } = failureDeps(new db.SubscriptionCoreCodexLeaseLostError(), core);
    expect(await settleTurnFailure(deps as never)).toMatchObject({ status: "recovering" });
    expect(recovery).toHaveBeenCalledWith(
      {},
      "workspace-1",
      expect.objectContaining({
        turnId: "turn-1",
        reason: "codex_lease_lost",
        detail: { provider: "codex-subscription" },
      }),
    );
    expect(legacy).not.toHaveBeenCalled();
  });

  test("lease loss checkpoints a completed response before deciding recovery is safe", async () => {
    const order: string[] = [];
    const requests = createCoreCodexRequests({
      reserve: async () => ({ operationId: "completed-request" }),
      settle: async ({ outcome }) => {
        order.push(outcome);
      },
    });
    await requests.reserve({ requestId: "completed", transportAttempt: 1 });
    await requests.observe({
      requestId: "completed",
      transportAttempt: 1,
      outcome: "response_received",
    });
    expect(requests.canRecover()).toBe(false);
    const { deps, settle } = failureDeps(new db.SubscriptionCoreCodexLeaseLostError(), {
      ...core,
      requests,
    });
    deps.flushRuntimeBatcher = async () => {
      order.push("flush");
    };
    deps.historySink.reconcileConversationTruth = async (options?: unknown) => {
      expect(options).toEqual({ requireDurable: true });
      order.push("durable_history");
    };
    const recovery = spy(db, "requestSessionTurnRecovery").mockImplementation(async () => {
      order.push("recover");
      return { action: "recovering", events: [] };
    });
    spy(events, "publishDurableSessionEvents").mockResolvedValue(undefined as never);
    expect(await settleTurnFailure(deps as never)).toMatchObject({
      status: "recovering",
      turnId: "turn-1",
    });
    expect(order).toEqual(["flush", "durable_history", "response_received", "recover"]);
    expect(recovery).toHaveBeenCalledWith(
      {},
      "workspace-1",
      expect.objectContaining({
        turnId: "turn-1",
        attemptId: "attempt-1",
        reason: "codex_lease_lost",
      }),
    );
    expect(requests.canRecover()).toBe(true);
    expect(settle).not.toHaveBeenCalled();
  });

  test.each(["pending_model", "unknown_model"] as const)(
    "lease loss never upgrades %s to replay proof at the history checkpoint",
    async (state) => {
      const outcomes: string[] = [];
      const requests = createCoreCodexRequests({
        reserve: async () => ({ operationId: "pending" }),
        settle: async ({ outcome }) => {
          outcomes.push(outcome);
        },
      });
      await requests.reserve({ requestId: "request", transportAttempt: 1 });
      if (state !== "pending_model") {
        await requests.observe({
          requestId: "request",
          transportAttempt: 1,
          outcome: state === "unknown_model" ? "unknown" : "response_received",
        });
      }
      const { deps } = failureDeps(new db.SubscriptionCoreCodexLeaseLostError(), {
        ...core,
        requests,
      });
      const checkpoint = mock(async (_options?: unknown) => undefined);
      deps.historySink.reconcileConversationTruth = checkpoint;
      const recovery = spy(db, "requestSessionTurnRecovery");
      spy(parentWake, "deliverFailedChildTurnToParent").mockResolvedValue(undefined as never);
      expect(await settleTurnFailure(deps as never)).toMatchObject({ status: "failed" });
      expect(checkpoint).toHaveBeenCalledWith({ requireDurable: true });
      expect(outcomes).toEqual(state === "unknown_model" ? ["unknown"] : []);
      expect(recovery).not.toHaveBeenCalled();
      expect(requests.canRecover()).toBe(false);
    },
  );

  test("an unsettled session-title request does not block lease-loss recovery", async () => {
    const titleRequests = createCoreCodexRequests({
      reserve: async () => ({ operationId: "title" }),
      settle: async () => {},
    });
    // The cancelled title request was reserved but never observed.
    await titleRequests.reserve({ requestId: "title", transportAttempt: 1 });
    expect(titleRequests.canRecover()).toBe(false);
    const { deps, settle } = failureDeps(new db.SubscriptionCoreCodexLeaseLostError(), {
      ...core,
      titleRequests,
    });
    const recovery = spy(db, "requestSessionTurnRecovery").mockResolvedValue({
      action: "recovering",
      events: [],
    } as never);
    spy(events, "publishDurableSessionEvents").mockResolvedValue(undefined as never);
    expect(await settleTurnFailure(deps as never)).toMatchObject({ status: "recovering" });
    expect(recovery).toHaveBeenCalledWith(
      {},
      "workspace-1",
      expect.objectContaining({ turnId: "turn-1", reason: "codex_lease_lost" }),
    );
    expect(settle).not.toHaveBeenCalled();
  });

  test.each(["flush", "history", "request_settlement"] as const)(
    "lease loss cannot recover after the mandatory %s checkpoint fails",
    async (stage) => {
      let settlements = 0;
      const requests = createCoreCodexRequests({
        reserve: async () => ({ operationId: "completed" }),
        settle: async () => {
          settlements++;
          if (stage === "request_settlement") throw new Error("outcome write unavailable");
        },
      });
      await requests.reserve({ requestId: "completed", transportAttempt: 1 });
      await requests.observe({
        requestId: "completed",
        transportAttempt: 1,
        outcome: "response_received",
      });
      const { deps } = failureDeps(new db.SubscriptionCoreCodexLeaseLostError(), {
        ...core,
        requests,
      });
      let flushes = 0;
      deps.flushRuntimeBatcher = async () => {
        if (++flushes === 1 && stage === "flush") throw new Error("flush unavailable");
      };
      deps.historySink.reconcileConversationTruth = async (options?: unknown) => {
        if (options && stage === "history") throw new Error("durable history unavailable");
      };
      const recovery = spy(db, "requestSessionTurnRecovery");
      spy(parentWake, "deliverFailedChildTurnToParent").mockResolvedValue(undefined as never);
      expect(await settleTurnFailure(deps as never)).toMatchObject({ status: "failed" });
      expect(recovery).not.toHaveBeenCalled();
      expect(settlements).toBe(stage === "request_settlement" ? 1 : 0);
      expect(requests.canRecover()).toBe(false);
    },
  );

  test("a failed lease-loss checkpoint cannot fall through to generic retry with empty custody", async () => {
    const requests = createCoreCodexRequests({
      reserve: async () => ({ operationId: "unused" }),
      settle: async () => undefined,
    });
    const error = Object.assign(new Error("503 provider unavailable"), {
      status: 503,
      headers: new Headers({ [CODEX_TRANSPORT_ERROR_HEADER]: "1" }),
    });
    const { deps } = failureDeps(error, { ...core, requests });
    deps.leases.codex.lost = true;
    deps.historySink.reconcileConversationTruth = async (options?: unknown) => {
      if (options) throw new Error("durable history unavailable");
    };
    const recovery = spy(db, "requestSessionTurnRecovery");
    spy(parentWake, "deliverFailedChildTurnToParent").mockResolvedValue(undefined as never);
    expect(requests.canRecover()).toBe(true);
    expect(await settleTurnFailure(deps as never)).toMatchObject({ status: "failed" });
    expect(recovery).not.toHaveBeenCalled();
  });

  test("graceful disappearance checkpoints the same continuation without refusal counts or quarantine", async () => {
    const order: string[] = [];
    const requests = createCoreCodexRequests({
      reserve: async () => ({ operationId: "operation-1" }),
      settle: async () => {
        order.push("response_persisted");
      },
    });
    await requests.reserve({ requestId: "request-1", transportAttempt: 1 });
    await requests.observe({
      requestId: "request-1",
      transportAttempt: 1,
      outcome: "response_received",
    });
    const { deps, settle } = failureDeps(new db.SubscriptionCoreCodexSourceDisconnectedError(), {
      ...core,
      requests,
    });
    deps.historySink.reconcileConversationTruth = async () => {
      order.push("history_checkpoint");
    };
    const count = spy(db, "countSubscriptionCoreCodexTurnRefusals");
    const refusal = spy(db, "recordSubscriptionCoreCodexTurnFailure");
    const recovery = spy(db, "requestSessionTurnRecovery").mockImplementation(async () => {
      order.push("recover");
      return { action: "recovering", events: [] };
    });
    spy(events, "publishDurableSessionEvents").mockResolvedValue(undefined as never);
    expect(await settleTurnFailure(deps as never)).toMatchObject({
      status: "recovering",
      turnId: "turn-1",
    });
    expect(order).toEqual(["history_checkpoint", "response_persisted", "recover"]);
    expect(recovery).toHaveBeenCalledWith(
      {},
      "workspace-1",
      expect.objectContaining({
        turnId: "turn-1",
        attemptId: "attempt-1",
        triggerEventId: "trigger-1",
        detail: {
          provider: "codex-subscription",
          credentialId: "connection-core",
          failureKind: "source_disconnected",
        },
      }),
    );
    expect(count).not.toHaveBeenCalled();
    expect(refusal).not.toHaveBeenCalled();
    expect(settle).not.toHaveBeenCalled();
  });

  test("disconnect with a definite auth refusal recovers without penalizing the removed source", async () => {
    spy(db, "isSubscriptionCoreCodexSourceDisconnected").mockResolvedValue(true);
    const requests = createCoreCodexRequests({
      reserve: async () => ({ operationId: "op" }),
      settle: async () => {},
    });
    await requests.reserve({ requestId: "r", transportAttempt: 1 });
    await requests.observe({ requestId: "r", transportAttempt: 1, outcome: "refused" });
    const { deps } = failureDeps(
      Object.assign(new Error("401 unauthorized"), {
        status: 401,
        headers: new Headers({ [CODEX_TRANSPORT_ERROR_HEADER]: "1" }),
      }),
      { ...core, requests },
    );
    const refusal = spy(db, "recordSubscriptionCoreCodexTurnFailure");
    const recovery = spy(db, "requestSessionTurnRecovery").mockResolvedValue({
      action: "recovering",
      events: [],
    });
    spy(events, "publishDurableSessionEvents").mockResolvedValue(undefined as never);
    expect(await settleTurnFailure(deps as never)).toMatchObject({ status: "recovering" });
    expect(recovery).toHaveBeenCalledTimes(1);
    expect(refusal).not.toHaveBeenCalled();
  });

  test.each([
    () => new db.SubscriptionCoreCodexSourceDisconnectedError(),
    () => new db.SubscriptionCoreCodexLeaseLostError(),
    () => new CodexResponseTimeoutError("headers", "r", false),
  ])("unknown request plus disconnect or lost lease never replays (%#)", async (error) => {
    const requests = createCoreCodexRequests({
      reserve: async () => ({ operationId: "op" }),
      settle: async () => {},
    });
    await requests.reserve({ requestId: "r", transportAttempt: 1 });
    await requests.observe({ requestId: "r", transportAttempt: 1, outcome: "unknown" });
    const thrown = error();
    const { deps } = failureDeps(thrown, { ...core, requests });
    deps.leases.codex.lost = true;
    const recovery = spy(db, "requestSessionTurnRecovery");
    const refusal = spy(db, "recordSubscriptionCoreCodexTurnFailure");
    spy(parentWake, "deliverFailedChildTurnToParent").mockResolvedValue(undefined as never);
    expect(await settleTurnFailure(deps as never)).toMatchObject({
      status: "failed",
    });
    expect(recovery).not.toHaveBeenCalled();
    expect(refusal).not.toHaveBeenCalled();
  });

  const usageCap = () =>
    Object.assign(new Error("429 You have hit your usage limit"), {
      status: 429,
      type: "usage_limit_reached",
      error: { type: "usage_limit_reached", resets_in_seconds: 7200 },
      headers: new Headers({ [CODEX_TRANSPORT_ERROR_HEADER]: "1" }),
    });

  test.each([false, true])(
    "native unresolved outcome is nonretryable even through an SDK wrapper and lost lease (wrapped=%s)",
    async (wrapped) => {
      const unresolved = new db.SubscriptionCoreCodexRequestOutcomeUnknownError();
      const error = wrapped
        ? Object.assign(new Error("503 retryable transport wrapper", { cause: unresolved }), {
            status: 503,
            headers: new Headers({ [CODEX_TRANSPORT_ERROR_HEADER]: "1" }),
          })
        : unresolved;
      const { deps, settle } = failureDeps(error, core);
      deps.leases.codex.lost = wrapped;
      const checkpoint = mock(async (_options?: unknown) => undefined);
      deps.historySink.reconcileConversationTruth = checkpoint;
      const recovery = spy(db, "requestSessionTurnRecovery");
      const refusal = spy(db, "recordSubscriptionCoreCodexTurnFailure");
      spy(parentWake, "deliverFailedChildTurnToParent").mockResolvedValue(undefined as never);
      expect(await settleTurnFailure(deps as never)).toMatchObject({ status: "failed" });
      expect(checkpoint).toHaveBeenCalledWith({ requireDurable: true });
      expect(recovery).not.toHaveBeenCalled();
      expect(refusal).not.toHaveBeenCalled();
      expect(settle).toHaveBeenCalledWith(
        expect.objectContaining({
          events: expect.arrayContaining([
            {
              type: "turn.failed",
              payload: expect.objectContaining({
                code: unresolved.code,
                error: unresolved.message,
                retryable: false,
              }),
            },
          ]),
        }),
      );
    },
  );

  const ownUnknownRequests = async () => {
    const requests = createCoreCodexRequests({
      reserve: async () => ({ operationId: "op" }),
      settle: async () => {},
    });
    await requests.reserve({ requestId: "r", transportAttempt: 1 });
    await requests.observe({ requestId: "r", transportAttempt: 1, outcome: "unknown" });
    return requests;
  };
  const streamTerminal = (code: string, message: string) =>
    new CodexStreamingTerminalError({
      status: 502,
      headers: new Headers({ [CODEX_TRANSPORT_ERROR_HEADER]: "1" }),
      error: { type: "server_error", code, message },
    });
  const httpTransportError = (status: number) =>
    Object.assign(new Error(`${status} upstream unavailable`), {
      status,
      headers: new Headers({ [CODEX_TRANSPORT_ERROR_HEADER]: "1" }),
    });

  test("a 503 after completed title generation recovers after exceptional title cleanup", async () => {
    const order: string[] = [];
    const requestDeps = {
      reserve: async ({ requestId }: { requestId: string }) => ({ operationId: requestId }),
      settle: async ({ operationId, outcome }: { operationId: string; outcome: string }) => {
        order.push(`${operationId}:${outcome}`);
      },
    };
    const requests = createCoreCodexRequests(requestDeps);
    const titleRequests = createCoreCodexRequests(requestDeps);
    const titleRequest = { requestId: "title", transportAttempt: 1 };
    await titleRequests.reserve(titleRequest);
    const titleTask = startParallelSessionTitleGeneration({
      generate: async () => {
        await titleRequests.observe({ ...titleRequest, outcome: "response_received" });
        return { title: "Relevant partner events", usage: null };
      },
      onFinish: async (result) => {
        expect(result?.title).toBe("Relevant partner events");
        order.push("persist_title");
        await titleRequests.checkpoint();
      },
    });
    const mainRequest = { requestId: "main", transportAttempt: 1 };
    await requests.reserve(mainRequest);
    await requests.observe({ ...mainRequest, outcome: "refused" });
    expect(titleRequests.canRecover()).toBe(false);
    await titleTask.cancel();

    const { deps, settle } = failureDeps(httpTransportError(503), {
      ...core,
      requests,
      titleRequests,
    });
    const recovery = spy(db, "requestSessionTurnRecovery").mockImplementation(async () => {
      order.push("recover");
      return { action: "recovering", events: [] };
    });
    spy(events, "publishDurableSessionEvents").mockResolvedValue(undefined as never);

    expect(await settleTurnFailure(deps as never)).toMatchObject({ status: "recovering" });
    expect(order).toEqual(["main:refused", "persist_title", "title:response_received", "recover"]);
    expect(recovery).toHaveBeenCalledWith(
      {},
      "workspace-1",
      expect.objectContaining({
        turnId: "turn-1",
        attemptId: "attempt-1",
        reason: "provider_unavailable",
        providerRecoveryCount: 1,
      }),
    );
    expect(settle).not.toHaveBeenCalled();
  });

  test.each([
    "reserved",
    "unknown_settlement_failed",
    "admission_refused",
    "checkpoint_failed",
  ] as const)(
    "a %s session-title request does not block recovery from a main 503",
    async (state) => {
      const titleRequests = createCoreCodexRequests({
        reserve: async () => {
          if (state === "admission_refused")
            throw new db.SubscriptionCoreCodexRequestOutcomeUnknownError();
          return { operationId: "title" };
        },
        settle: async () => {
          if (state === "checkpoint_failed") throw new Error("title checkpoint failed");
          if (state === "unknown_settlement_failed") throw new Error("unknown receipt failed");
        },
      });
      const request = { requestId: "title", transportAttempt: 1 };
      const titleTask = startParallelSessionTitleGeneration({
        generate: async (signal) => {
          await titleRequests.reserve(request);
          if (state === "reserved") {
            await new Promise<void>((resolve) => {
              if (signal.aborted) resolve();
              else signal.addEventListener("abort", () => resolve(), { once: true });
            });
            return { title: null, usage: null };
          }
          await titleRequests.observe({
            ...request,
            outcome: state === "unknown_settlement_failed" ? "unknown" : "response_received",
          });
          return { title: "Completed title", usage: null };
        },
        onFinish: async () => titleRequests.checkpoint(),
      });
      if (state === "checkpoint_failed") {
        await expect(titleTask.cancel()).rejects.toThrow("title checkpoint failed");
      } else {
        await titleTask.cancel();
      }
      expect(titleRequests.canRecover()).toBe(false);
      const { deps, settle } = failureDeps(httpTransportError(503), {
        ...core,
        titleRequests,
      });
      const recovery = spy(db, "requestSessionTurnRecovery").mockResolvedValue({
        action: "recovering",
        events: [],
      } as never);
      spy(events, "publishDurableSessionEvents").mockResolvedValue(undefined as never);

      // The title request is tool-less and never enters history, so its
      // custody cannot make a replay unsafe. The durable admission fence
      // still decides whether the replacement generation may dispatch.
      expect(await settleTurnFailure(deps as never)).toMatchObject({ status: "recovering" });
      expect(recovery).toHaveBeenCalledWith(
        {},
        "workspace-1",
        expect.objectContaining({ turnId: "turn-1", reason: "provider_unavailable" }),
      );
      expect(settle).not.toHaveBeenCalled();
    },
  );

  test.each([
    ["HTTP 503", "requests", () => httpTransportError(503)],
    ["HTTP 507", "requests", () => httpTransportError(507)],
    ["HTTP 504", "titleRequests", () => httpTransportError(504)],
    [
      "dropped stream",
      "requests",
      () =>
        streamTerminal(
          "invalid_sse_terminal",
          "The Codex response stream ended without a terminal response",
        ),
    ],
    [
      "provider stream failure",
      "requests",
      () => streamTerminal("upstream_failed", "The provider could not finish the response"),
    ],
    [
      "refused SDK retry after the interruption",
      "requests",
      () =>
        Object.assign(new Error("504 retry wrapper"), {
          cause: new db.SubscriptionCoreCodexRequestOutcomeUnknownError(),
        }),
    ],
  ] as const)(
    "%s on this attempt's own %s recovers the same turn from its durable checkpoint",
    async (_name, lane, error) => {
      const requests = await ownUnknownRequests();
      const { deps, settle } = failureDeps(error(), { ...core, [lane]: requests });
      const checkpoint = mock(async (_options?: unknown) => undefined);
      deps.historySink.reconcileConversationTruth = checkpoint;
      const recovery = spy(db, "requestSessionTurnRecovery").mockResolvedValue({
        action: "recovering",
        events: [],
      } as never);
      spy(events, "publishDurableSessionEvents").mockResolvedValue(undefined as never);

      expect(await settleTurnFailure(deps as never)).toMatchObject({ status: "recovering" });
      expect(checkpoint).toHaveBeenCalledWith({ requireDurable: true });
      expect(recovery).toHaveBeenCalledTimes(1);
      const request = recovery.mock.calls[0]![2] as Record<string, unknown>;
      expect(request).toMatchObject({
        turnId: "turn-1",
        attemptId: "attempt-1",
        providerRecoveryCount: 1,
        detail: expect.objectContaining({ retryable: true, providerRecoveryCount: 1 }),
      });
      expect(settle).not.toHaveBeenCalled();
    },
  );

  test("an interrupted request stops recovering once the provider budget is spent", async () => {
    const requests = await ownUnknownRequests();
    const { deps, settle } = failureDeps(
      streamTerminal("invalid_sse_terminal", "The Codex response stream ended"),
      { ...core, requests },
    );
    Object.assign(deps.attempt, { providerRecoveryCount: 5 });
    const recovery = spy(db, "requestSessionTurnRecovery");
    spy(parentWake, "deliverFailedChildTurnToParent").mockResolvedValue(undefined as never);

    expect(await settleTurnFailure(deps as never)).toMatchObject({ status: "failed" });
    expect(recovery).not.toHaveBeenCalled();
    expect(settle).toHaveBeenCalledWith(
      expect.objectContaining({
        events: expect.arrayContaining([
          {
            type: "turn.failed",
            payload: expect.objectContaining({ retryable: false, recoveryExhausted: true }),
          },
        ]),
      }),
    );
  });

  test("an earlier unresolved request refused at admission stays a terminal replay fence", async () => {
    const requests = createCoreCodexRequests({
      reserve: async () => {
        throw new db.SubscriptionCoreCodexRequestOutcomeUnknownError();
      },
      settle: async () => {},
    });
    await expect(requests.reserve({ requestId: "r", transportAttempt: 1 })).rejects.toBeInstanceOf(
      db.SubscriptionCoreCodexRequestOutcomeUnknownError,
    );
    const { deps, settle } = failureDeps(new db.SubscriptionCoreCodexRequestOutcomeUnknownError(), {
      ...core,
      requests,
    });
    const recovery = spy(db, "requestSessionTurnRecovery");
    spy(parentWake, "deliverFailedChildTurnToParent").mockResolvedValue(undefined as never);

    expect(await settleTurnFailure(deps as never)).toMatchObject({ status: "failed" });
    expect(recovery).not.toHaveBeenCalled();
    expect(settle).toHaveBeenCalledWith(
      expect.objectContaining({
        events: expect.arrayContaining([
          {
            type: "turn.failed",
            payload: expect.objectContaining({
              code: "subscription_core_request_outcome_unknown",
              retryable: false,
            }),
          },
        ]),
      }),
    );
  });

  test("an in-flight session-title request does not keep an own interruption terminal", async () => {
    const requests = await ownUnknownRequests();
    const title = createCoreCodexRequests({
      reserve: async () => ({ operationId: "title-op" }),
      settle: async () => {},
    });
    await title.reserve({ requestId: "t", transportAttempt: 1 });
    const { deps, settle } = failureDeps(httpTransportError(503), {
      ...core,
      requests,
      titleRequests: title,
    });
    const recovery = spy(db, "requestSessionTurnRecovery").mockResolvedValue({
      action: "recovering",
      events: [],
    } as never);
    spy(events, "publishDurableSessionEvents").mockResolvedValue(undefined as never);
    expect(await settleTurnFailure(deps as never)).toMatchObject({ status: "recovering" });
    expect(recovery).toHaveBeenCalledWith(
      {},
      "workspace-1",
      expect.objectContaining({ turnId: "turn-1", reason: "provider_unavailable" }),
    );
    expect(settle).not.toHaveBeenCalled();
  });

  test.each([["response_incomplete", "The Codex response was incomplete (max_output_tokens)"]])(
    "unknown stream outcome preserves the %s diagnostic without replay",
    async (code, message) => {
      const requests = createCoreCodexRequests({
        reserve: async () => ({ operationId: "op" }),
        settle: async () => {},
      });
      await requests.reserve({ requestId: "r", transportAttempt: 1 });
      await requests.observe({ requestId: "r", transportAttempt: 1, outcome: "unknown" });
      const error = new CodexStreamingTerminalError({
        status: 502,
        headers: new Headers({ [CODEX_TRANSPORT_ERROR_HEADER]: "1" }),
        error: { type: "server_error", code, message },
      });
      const { deps, settle } = failureDeps(error, { ...core, requests });
      const checkpoint = mock(async (_options?: unknown) => undefined);
      deps.historySink.reconcileConversationTruth = checkpoint;
      const recovery = spy(db, "requestSessionTurnRecovery");
      const refusal = spy(db, "recordSubscriptionCoreCodexTurnFailure");
      spy(parentWake, "deliverFailedChildTurnToParent").mockResolvedValue(undefined as never);

      expect(await settleTurnFailure(deps as never)).toMatchObject({ status: "failed" });
      expect(checkpoint).toHaveBeenCalledWith({ requireDurable: true });
      expect(recovery).not.toHaveBeenCalled();
      expect(refusal).not.toHaveBeenCalled();
      expect(settle).toHaveBeenCalledWith(
        expect.objectContaining({
          events: expect.arrayContaining([
            {
              type: "turn.failed",
              payload: expect.objectContaining({
                code: "subscription_core_request_outcome_unknown",
                retryable: false,
                detail: message,
              }),
            },
          ]),
        }),
      );
    },
  );

  test("unreadable source diagnostics cannot prevent unknown-outcome settlement", async () => {
    const requests = createCoreCodexRequests({
      reserve: async () => ({ operationId: "op" }),
      settle: async () => {},
    });
    await requests.reserve({ requestId: "r", transportAttempt: 1 });
    await requests.observe({ requestId: "r", transportAttempt: 1, outcome: "unknown" });
    const { deps, settle } = failureDeps(new Error("unreadable diagnostic"), { ...core, requests });
    spy(turnErrors, "agentRunFailurePayload").mockImplementation(() => {
      throw new Error("diagnostic extraction failed");
    });
    const recovery = spy(db, "requestSessionTurnRecovery");
    spy(parentWake, "deliverFailedChildTurnToParent").mockResolvedValue(undefined as never);
    expect(await settleTurnFailure(deps as never)).toMatchObject({ status: "failed" });
    expect(recovery).not.toHaveBeenCalled();
    expect(settle).toHaveBeenCalledWith(
      expect.objectContaining({
        events: expect.arrayContaining([
          {
            type: "turn.failed",
            payload: {
              error: new db.SubscriptionCoreCodexRequestOutcomeUnknownError().message,
              code: "subscription_core_request_outcome_unknown",
              retryable: false,
            },
          },
        ]),
      }),
    );
  });

  test.each([
    ["provider quota refusal", () => usageCap()],
    ["local included-usage protection", () => new CodexIncludedUsageExhaustedError(3600)],
  ] as const)(
    "%s records against the core connection and re-places the same turn",
    async (label, makeError) => {
      spy(db, "settleSubscriptionTurnCapacityRefusal").mockResolvedValue({
        heldBack: true,
        repeats: 1,
      });
      const quota = spy(db, "recordSubscriptionCoreCodexQuotaObservation").mockResolvedValue(true);
      const failure = spy(db, "recordSubscriptionCoreCodexTurnFailure").mockResolvedValue(true);
      spy(db, "countSubscriptionCoreCodexTurnRefusals").mockResolvedValue(1);
      const recovery = spy(db, "requestSessionTurnRecovery").mockResolvedValue({
        action: "recovering",
        events: [],
      } as never);
      spy(events, "publishDurableSessionEvents").mockResolvedValue(undefined as never);
      const legacyStatuses = spy(db, "listCodexAccountStatuses");
      const legacyQuarantine = spy(db, "quarantineCodexCredentialForLease");
      const legacyFailover = spy(db, "settleCodexCredentialFailover");
      const { deps, settle } = failureDeps(makeError(), core);
      expect(await settleTurnFailure(deps as never)).toMatchObject({ status: "recovering" });
      expect(quota).toHaveBeenCalledWith(
        {},
        identity,
        { connectionId: "connection-core", holderId: "codex-turn:holder", generation: 3 },
        expect.objectContaining({
          exhaustedKind: label === "provider quota refusal" ? "quota" : null,
          observedRefreshGeneration: 5,
        }),
      );
      expect(failure).toHaveBeenCalledTimes(label === "provider quota refusal" ? 1 : 0);
      // The lease is released first so the next placement need not wait for it.
      expect(deps.leases.codex.releaseCurrent).toHaveBeenCalledTimes(1);
      expect(deps.leases.codex.held).toBe(false);
      expect(recovery).toHaveBeenCalledWith(
        {},
        "workspace-1",
        expect.objectContaining({
          turnId: "turn-1",
          reason: "codex_credential_failover",
          detail: {
            provider: "codex-subscription",
            credentialId: "connection-core",
            failureKind: "quota",
          },
        }),
      );
      expect(settle).not.toHaveBeenCalled();
      expect(legacyStatuses).not.toHaveBeenCalled();
      expect(legacyQuarantine).not.toHaveBeenCalled();
      expect(legacyFailover).not.toHaveBeenCalled();
    },
  );

  test.each([
    ["provider quota refusal", () => usageCap()],
    [
      "exhausted included usage on the checkpoint request",
      () => checkpointRequestCreditPolicyRefusal(),
    ],
  ] as const)(
    "%s re-places the turn while a cancelled session-title request is unsettled",
    async (_label, makeError) => {
      spy(db, "recordSubscriptionCoreCodexQuotaObservation").mockResolvedValue(true);
      spy(db, "recordSubscriptionCoreCodexTurnFailure").mockResolvedValue(true);
      spy(db, "countSubscriptionCoreCodexTurnRefusals").mockResolvedValue(1);
      const recovery = spy(db, "requestSessionTurnRecovery").mockResolvedValue({
        action: "recovering",
        events: [],
      } as never);
      spy(events, "publishDurableSessionEvents").mockResolvedValue(undefined as never);
      // The parallel title request was still running when the turn failed;
      // cancelling it leaves its reservation without an observed outcome.
      const titleRequests = createCoreCodexRequests({
        reserve: async () => ({ operationId: "title" }),
        settle: async () => {},
      });
      await titleRequests.reserve({ requestId: "turn-1:title:1", transportAttempt: 1 });
      const { deps, settle } = failureDeps(await makeError(), { ...core, titleRequests });
      expect(await settleTurnFailure(deps as never)).toMatchObject({ status: "recovering" });
      expect(recovery).toHaveBeenCalledWith(
        {},
        "workspace-1",
        expect.objectContaining({ turnId: "turn-1", reason: "codex_credential_failover" }),
      );
      expect(settle).not.toHaveBeenCalled();
    },
  );

  test("the refusal that reaches the per-turn bound fails the turn with typed copy", async () => {
    spy(db, "recordSubscriptionCoreCodexQuotaObservation").mockResolvedValue(true);
    spy(db, "recordSubscriptionCoreCodexTurnFailure").mockResolvedValue(true);
    spy(db, "countSubscriptionCoreCodexTurnRefusals").mockResolvedValue(
      SUBSCRIPTION_CORE_CODEX_TURN_REFUSAL_LIMIT,
    );
    const recovery = spy(db, "requestSessionTurnRecovery");
    const parent = spy(parentWake, "deliverFailedChildTurnToParent").mockResolvedValue(
      undefined as never,
    );
    const forbidden = Object.assign(new Error("403 forbidden"), {
      status: 403,
      headers: new Headers({ [CODEX_TRANSPORT_ERROR_HEADER]: "1" }),
    });
    spy(db, "quarantineSubscriptionCoreCodexConnection").mockResolvedValue(true);
    // The same count never fails a turn whose account is only out of capacity.
    spy(db, "settleSubscriptionTurnCapacityRefusal").mockResolvedValue({
      heldBack: true,
      repeats: 1,
    });
    recovery.mockResolvedValue({ action: "recovering", events: [] } as never);
    spy(events, "publishDurableSessionEvents").mockResolvedValue(undefined as never);
    const exhausted = failureDeps(usageCap(), core);
    expect(await settleTurnFailure(exhausted.deps as never)).toMatchObject({
      status: "recovering",
    });
    expect(exhausted.settle).not.toHaveBeenCalled();
    recovery.mockClear();
    const { deps, settle } = failureDeps(forbidden, core);
    expect(await settleTurnFailure(deps as never)).toMatchObject({ status: "idle" });
    expect(recovery).not.toHaveBeenCalled();
    expect(settle.mock.calls[0]![0]).toMatchObject({
      events: [
        {
          type: "turn.failed",
          payload: {
            code: "subscription_failover_exhausted",
            refusals: SUBSCRIPTION_CORE_CODEX_TURN_REFUSAL_LIMIT,
            maxRefusals: SUBSCRIPTION_CORE_CODEX_TURN_REFUSAL_LIMIT,
            retryable: false,
            recovery: "user_message",
          },
        },
        { type: "session.status.changed", payload: { status: "idle" } },
      ],
      sessionStatus: "idle",
    });
    expect(
      turnFailureRecoveryHint(settle.mock.calls[0]![0].events[0]!.payload, {
        sessionFailed: false,
      }),
    ).toBe("automatic");
    expect(parent).toHaveBeenCalledWith(expect.anything(), "workspace-1", "session-1", "turn-1");
  });

  test("without a durable checkpoint a refusal is not replayed", async () => {
    spy(db, "recordSubscriptionCoreCodexQuotaObservation").mockResolvedValue(true);
    spy(db, "recordSubscriptionCoreCodexTurnFailure").mockResolvedValue(true);
    const count = spy(db, "countSubscriptionCoreCodexTurnRefusals").mockResolvedValue(1);
    const recovery = spy(db, "requestSessionTurnRecovery");
    const { deps, settle } = failureDeps(usageCap(), core);
    let checkpoints = 0;
    deps.historySink.reconcileConversationTruth = async () => {
      checkpoints += 1;
      if (checkpoints === 1) throw new Error("checkpoint unavailable");
    };
    expect(await settleTurnFailure(deps as never)).toMatchObject({ status: "idle" });
    expect(count).not.toHaveBeenCalled();
    expect(recovery).not.toHaveBeenCalled();
    const settled = settle.mock.calls[0]![0] as { events: Array<{ payload: { code?: string } }> };
    expect(settled.events[0]!.payload.code).toBe("codex_usage_limit_reached");
    // A usage limit resets over time: the goal keeps continuing.
    expect(turnFailureRecoveryHint(settled.events[0]!.payload, { sessionFailed: false })).not.toBe(
      "user",
    );
  });

  test.each([
    [
      "a revoked sign-in",
      () => new Error("wrapped", { cause: new CodexReloginRequired("Codex sign-in was revoked") }),
      "auth",
    ],
    [
      "a 401 that survived refresh",
      () =>
        Object.assign(new Error("401 unauthorized"), {
          status: 401,
          headers: new Headers({ [CODEX_TRANSPORT_ERROR_HEADER]: "1" }),
        }),
      "auth",
    ],
    [
      "a 403 that survived refresh",
      () =>
        Object.assign(new Error("403 forbidden"), {
          status: 403,
          headers: new Headers({ [CODEX_TRANSPORT_ERROR_HEADER]: "1" }),
        }),
      "forbidden",
    ],
    [
      "a plan-entitlement refusal",
      () =>
        Object.assign(new Error("400 model not in plan"), {
          status: 400,
          code: "model_not_in_plan",
          headers: new Headers({ [CODEX_TRANSPORT_ERROR_HEADER]: "1" }),
        }),
      "plan_entitlement",
    ],
  ] as const)(
    "%s on a core turn updates the connection's health and re-places the turn",
    async (_label, makeError, kind) => {
      const receipt = spy(db, "recordSubscriptionCoreCodexTurnFailure").mockResolvedValue(true);
      const quarantine = spy(db, "quarantineSubscriptionCoreCodexConnection").mockResolvedValue(
        true,
      );
      const cooldown = spy(db, "recordSubscriptionCoreCodexModelCooldown").mockResolvedValue(true);
      spy(db, "countSubscriptionCoreCodexTurnRefusals").mockResolvedValue(2);
      const recovery = spy(db, "requestSessionTurnRecovery").mockResolvedValue({
        action: "recovering",
        events: [],
      } as never);
      spy(events, "publishDurableSessionEvents").mockResolvedValue(undefined as never);
      const { deps } = failureDeps(makeError(), core);
      expect(await settleTurnFailure(deps as never)).toMatchObject({ status: "recovering" });
      expect(receipt).toHaveBeenCalledTimes(1);
      const ref = { connectionId: "connection-core", holderId: "codex-turn:holder", generation: 3 };
      if (kind === "plan_entitlement") {
        expect(quarantine).not.toHaveBeenCalled();
        const call = cooldown.mock.calls[0]!;
        expect(call.slice(0, 3)).toEqual([{}, identity, ref]);
        expect(call[3]).toMatchObject({
          modelId: "codex/gpt-5.5",
          refreshGeneration: 5,
          cause: "entitlement",
        });
        expect((call[3] as { until: Date }).until.getTime()).toBeGreaterThan(
          Date.now() + 23 * 3_600_000,
        );
      } else {
        expect(cooldown).not.toHaveBeenCalled();
        expect(quarantine).toHaveBeenCalledWith(
          {},
          identity,
          ref,
          expect.objectContaining({
            kind: kind === "auth" ? "sign_in" : "forbidden",
            refreshGeneration: 5,
          }),
        );
      }
      expect(recovery.mock.calls[0]![2]).toMatchObject({
        reason: "codex_credential_failover",
        detail: { failureKind: kind, failoverCount: 2 },
      });
    },
  );

  test.each([
    ["a revoked sign-in", "sign_in"],
    ["a 403 that survived refresh", "forbidden"],
  ] as const)(
    "%s that could not be recorded keeps the typed terminal copy and wakes a parent",
    async (label, refusal) => {
      spy(db, "recordSubscriptionCoreCodexTurnFailure").mockResolvedValue(false);
      spy(db, "quarantineSubscriptionCoreCodexConnection").mockResolvedValue(false);
      const recovery = spy(db, "requestSessionTurnRecovery");
      const parent = spy(parentWake, "deliverFailedChildTurnToParent").mockResolvedValue(
        undefined as never,
      );
      const error =
        label === "a revoked sign-in"
          ? new Error("wrapped", { cause: new CodexReloginRequired("Codex sign-in was revoked") })
          : Object.assign(new Error("403 forbidden"), {
              status: 403,
              headers: new Headers({ [CODEX_TRANSPORT_ERROR_HEADER]: "1" }),
            });
      const { deps, settle } = failureDeps(error, core);
      expect(await settleTurnFailure(deps as never)).toMatchObject({ status: "idle" });
      expect(recovery).not.toHaveBeenCalled();
      expect(settle.mock.calls[0]![0]).toMatchObject({
        events: [
          {
            type: "turn.failed",
            payload: {
              code: "subscription_account_refused",
              refusal,
              retryable: false,
              recovery: "user_message",
            },
          },
          { type: "session.status.changed", payload: { status: "idle" } },
        ],
        sessionStatus: "idle",
      });
      // Recorded against the leased account; the next placement decides.
      expect(
        turnFailureRecoveryHint(settle.mock.calls[0]![0].events[0]!.payload, {
          sessionFailed: false,
        }),
      ).toBe("automatic");
      expect(parent).toHaveBeenCalledWith(expect.anything(), "workspace-1", "session-1", "turn-1");
    },
  );

  test("an older attempt's lease retries at its expiry without spending the provider budget", async () => {
    const recovery = spy(db, "requestSessionTurnRecovery").mockResolvedValue({
      action: "recovering",
      events: [],
    } as never);
    spy(events, "publishDurableSessionEvents").mockResolvedValue(undefined as never);
    const leasedUntil = new Date(Date.now() + 90_000);
    const { deps } = failureDeps(subscriptionCoreLeaseBusyFailure(leasedUntil), null);
    // Already deep into an unrelated provider recovery budget.
    Object.assign(deps.attempt, { providerRecoveryCount: 4 });
    const result = (await settleTurnFailure(deps as never)) as {
      status: string;
      continueDelayMs: number;
    };
    expect(result.status).toBe("recovering");
    expect(result.continueDelayMs).toBeGreaterThanOrEqual(85_000);
    expect(result.continueDelayMs).toBeLessThanOrEqual(
      90_000 + SUBSCRIPTION_CORE_LEASE_BUSY_JITTER_MS,
    );
    const request = recovery.mock.calls[0]![2] as Record<string, unknown>;
    expect(request).toMatchObject({ turnId: "turn-1", reason: "subscription_lease_busy" });
    expect(request.providerRecoveryCount).toBeUndefined();
    expect(request.detail).toMatchObject({ code: "subscription_lease_busy", retryable: true });
  });

  test("a capacity outcome also wakes a waiting parent", async () => {
    const parent = spy(parentWake, "deliverFailedChildTurnToParent").mockResolvedValue(
      undefined as never,
    );
    const { deps } = failureDeps(
      subscriptionCoreCapacityFailure("no_eligible_capacity", null),
      null,
    );
    expect(await settleTurnFailure(deps as never)).toMatchObject({ status: "idle" });
    expect(parent).toHaveBeenCalledTimes(1);
  });

  test("a lease-busy chain records where it started and continues across generations", async () => {
    const recovery = spy(db, "requestSessionTurnRecovery").mockResolvedValue({
      action: "recovering",
      events: [],
    } as never);
    spy(events, "publishDurableSessionEvents").mockResolvedValue(undefined as never);
    const startedAt = Date.now() - 60_000;
    const { deps } = failureDeps(subscriptionCoreLeaseBusyFailure(null), null);
    // The previous attempt (generation 2) recorded the chain; this is generation 3.
    Object.assign(deps.attempt, { subscriptionLeaseBusy: { startedAt, executionGeneration: 2 } });
    expect(await settleTurnFailure(deps as never)).toMatchObject({ status: "recovering" });
    expect(recovery.mock.calls[0]![2]).toMatchObject({
      subscriptionLeaseBusy: {
        startedAt: new Date(startedAt).toISOString(),
        executionGeneration: 3,
      },
    });
  });

  test("a lease-busy chain past its bound stops with typed copy and an idle session", async () => {
    const recovery = spy(db, "requestSessionTurnRecovery");
    const parent = spy(parentWake, "deliverFailedChildTurnToParent").mockResolvedValue(
      undefined as never,
    );
    const { deps, settle } = failureDeps(subscriptionCoreLeaseBusyFailure(null), null);
    Object.assign(deps.attempt, {
      subscriptionLeaseBusy: {
        startedAt: Date.now() - SUBSCRIPTION_CORE_LEASE_BUSY_MAX_MS - 1_000,
        executionGeneration: 2,
      },
    });
    expect(await settleTurnFailure(deps as never)).toMatchObject({ status: "idle" });
    expect(recovery).not.toHaveBeenCalled();
    const settled = settle.mock.calls[0]![0] as {
      events: Array<{ payload: Record<string, unknown> }>;
    };
    expect(settled.events[0]!.payload).toMatchObject({
      code: "subscription_lease_busy",
      retryable: false,
      recovery: "user_message",
    });
    expect(String(settled.events[0]!.payload.error)).toContain("holding its Codex account");
    expect(turnFailureRecoveryHint(settled.events[0]!.payload, { sessionFailed: false })).toBe(
      "wait",
    );
    expect(parent).toHaveBeenCalledTimes(1);
  });

  test("an exhausted lease-busy chain keeps the provider named by the placement error", async () => {
    spy(parentWake, "deliverFailedChildTurnToParent").mockResolvedValue(undefined as never);
    const { deps, settle } = failureDeps(
      subscriptionCoreLeaseBusyFailure(null, undefined, "SuperGrok"),
      null,
    );
    Object.assign(deps.attempt, {
      subscriptionLeaseBusy: {
        startedAt: Date.now() - SUBSCRIPTION_CORE_LEASE_BUSY_MAX_MS - 1_000,
        executionGeneration: 2,
      },
    });
    expect(await settleTurnFailure(deps as never)).toMatchObject({ status: "idle" });
    const settled = settle.mock.calls[0]![0] as {
      events: Array<{ payload: Record<string, unknown> }>;
    };
    expect(settled.events[0]!.payload).toMatchObject({
      code: "subscription_lease_busy",
      retryable: false,
    });
    expect(String(settled.events[0]!.payload.error)).toBe(
      "A previous attempt of this turn kept holding its SuperGrok account, so the turn stopped. Send a new message to try again.",
    );
  });

  test("every failure-copy builder carries the provider it names; the default stays Codex", () => {
    const named = (displayName?: string) => [
      subscriptionCoreFailoverExhaustedFailure(4, 4, displayName),
      subscriptionCoreCapacityFailure("no_eligible_capacity", null, displayName),
      subscriptionCoreAccountRefusedFailure("forbidden", displayName),
      subscriptionCoreUnsupportedFailure("Image generation", displayName),
      subscriptionCoreLeaseBusyFailure(null, undefined, displayName),
      subscriptionCoreLeaseBusyFailure(null, "binding_conflict", displayName),
    ];
    for (const error of named("SuperGrok")) expect(error.displayName).toBe("SuperGrok");
    for (const error of named()) expect(error.displayName).toBe("Codex");
    expect(
      subscriptionCoreLeaseBusyFailure(null, "binding_conflict", "SuperGrok").payload.error,
    ).toBe(
      "The session's SuperGrok account changed while this turn was starting. The turn will retry.",
    );
  });

  test("a database failure while recovering from lease busy keeps the turn recoverable", async () => {
    spy(db, "requestSessionTurnRecovery").mockRejectedValue(
      Object.assign(new Error("database connection reset"), { code: "ECONNRESET" }),
    );
    const { deps } = failureDeps(subscriptionCoreLeaseBusyFailure(null), null);
    await expect(settleTurnFailure(deps as never)).rejects.toMatchObject({
      type: "OpenGeniPostClaimDatabaseRecovery",
      details: [{ turnId: "turn-1", triggerEventId: "trigger-1", executionGeneration: 3 }],
    });
    expect(deps.control.activityStatus).toBe("recovering");
  });

  test("lost access to the leased account is not reported as a revoked sign-in", async () => {
    spy(db, "recordSubscriptionCoreCodexTurnFailure").mockResolvedValue(true);
    spy(parentWake, "deliverFailedChildTurnToParent").mockResolvedValue(undefined as never);
    const { deps, settle } = failureDeps(
      new Error("request failed", { cause: new db.SubscriptionCoreCodexAccessLostError() }),
      core,
    );
    expect(await settleTurnFailure(deps as never)).toMatchObject({ status: "idle" });
    const settled = settle.mock.calls[0]![0] as {
      events: Array<{ payload: Record<string, unknown> }>;
    };
    expect(settled.events[0]!.payload).toMatchObject({
      code: "subscription_account_refused",
      refusal: "access_lost",
    });
    expect(String(settled.events[0]!.payload.error)).not.toContain("sign-in");
  });

  test("a sibling turn's health quarantine met before dispatch re-places the same turn without a refusal or a count", async () => {
    const count = spy(db, "countSubscriptionCoreCodexTurnRefusals");
    const refusal = spy(db, "recordSubscriptionCoreCodexTurnFailure");
    const recovery = spy(db, "requestSessionTurnRecovery").mockResolvedValue({
      action: "recovering",
      events: [],
    } as never);
    spy(events, "publishDurableSessionEvents").mockResolvedValue(undefined as never);
    const { deps, settle } = failureDeps(
      new Error("request fenced", { cause: new db.SubscriptionCoreCodexSourceUnavailableError() }),
      core,
    );
    expect(await settleTurnFailure(deps as never)).toMatchObject({ status: "recovering" });
    expect(recovery).toHaveBeenCalledWith(
      {},
      "workspace-1",
      expect.objectContaining({
        reason: "codex_credential_failover",
        detail: {
          provider: "codex-subscription",
          credentialId: "connection-core",
          failureKind: "source_unavailable",
        },
      }),
    );
    expect(count).not.toHaveBeenCalled();
    expect(refusal).not.toHaveBeenCalled();
    expect(settle).not.toHaveBeenCalled();
  });
});

describe("core Codex lease-busy chain", () => {
  test("continues only from the immediately previous generation", () => {
    const now = 10_000_000;
    expect(subscriptionCoreLeaseBusyChain(undefined, 4, now)).toEqual({
      startedAt: now,
      executionGeneration: 4,
      exhausted: false,
    });
    expect(
      subscriptionCoreLeaseBusyChain({ startedAt: now - 1_000, executionGeneration: 3 }, 4, now),
    ).toEqual({ startedAt: now - 1_000, executionGeneration: 4, exhausted: false });
    // A successful attempt in between breaks the chain.
    expect(
      subscriptionCoreLeaseBusyChain({ startedAt: now - 1_000, executionGeneration: 2 }, 4, now),
    ).toEqual({ startedAt: now, executionGeneration: 4, exhausted: false });
    expect(
      subscriptionCoreLeaseBusyChain(
        { startedAt: now - SUBSCRIPTION_CORE_LEASE_BUSY_MAX_MS, executionGeneration: 3 },
        4,
        now,
      ).exhausted,
    ).toBe(true);
  });

  test("a stored start in the future is clamped to now", () => {
    const now = 10_000_000;
    const future = {
      startedAt: now + 10 * SUBSCRIPTION_CORE_LEASE_BUSY_MAX_MS,
      executionGeneration: 3,
    };
    expect(subscriptionCoreLeaseBusyChain(future, 4, now)).toEqual({
      startedAt: now,
      executionGeneration: 4,
      exhausted: false,
    });
    // The clamped start is what the next attempt stores, so the bound still
    // fires once real time passes it.
    const next = subscriptionCoreLeaseBusyChain(future, 4, now);
    expect(
      subscriptionCoreLeaseBusyChain(
        { startedAt: next.startedAt, executionGeneration: 4 },
        5,
        now + SUBSCRIPTION_CORE_LEASE_BUSY_MAX_MS,
      ).exhausted,
    ).toBe(true);
  });

  test("the claim reads a stored chain and ignores malformed metadata", () => {
    expect(
      readSubscriptionLeaseBusyChain({
        subscriptionLeaseBusy: { startedAt: "2026-10-08T12:00:00.000Z", executionGeneration: 2 },
      }),
    ).toEqual({ startedAt: Date.parse("2026-10-08T12:00:00.000Z"), executionGeneration: 2 });
    expect(
      readSubscriptionLeaseBusyChain({ subscriptionLeaseBusy: { startedAt: "x" } }),
    ).toBeUndefined();
    expect(readSubscriptionLeaseBusyChain(null)).toBeUndefined();
  });
});

describe("a turn records Codex response completion", () => {
  test("only a completed call is recorded", () => {
    const providerTurn: { lastCodexResponseCompletedAt?: number | null } = {
      lastCodexResponseCompletedAt: null,
    };
    observeCodexResponseCompletion(providerTurn, { phase: "started" }, 1);
    observeCodexResponseCompletion(providerTurn, { phase: "headers" }, 2);
    expect(providerTurn.lastCodexResponseCompletedAt).toBeNull();
    observeCodexResponseCompletion(providerTurn, { phase: "completed" }, 3);
    expect(providerTurn.lastCodexResponseCompletedAt).toBe(3);
  });

  test("the Codex request context's diagnostic handler records it", async () => {
    const source = await Bun.file(
      new URL("../src/activities/agent-turn/provider-requests/codex.ts", import.meta.url),
    ).text();
    // The Codex request context is the first diagnostic handler after it is
    // declared; it must hand every diagnostic event to the recorder.
    const context = source.indexOf("const codexContext: CodexRequestContext | null");
    expect(context).toBeGreaterThan(0);
    const handler = source.indexOf("onModelRequestDiagnostic: (event) => {", context);
    const nextHandler = source.indexOf("onModelRequestDiagnostic", handler + 1);
    const body = source.slice(handler, nextHandler === -1 ? undefined : nextHandler);
    expect(body).toContain("observeCodexResponseCompletion(providerTurn, event)");
  });
});

describe("core Codex in-turn failover bound", () => {
  test("fails over below the bound, stops at it, and never replays an unread count", () => {
    expect(SUBSCRIPTION_CORE_CODEX_TURN_REFUSAL_LIMIT).toBe(4);
    const disposition = (refusals: number | null) =>
      coreFailoverDisposition(refusals, SUBSCRIPTION_CORE_CODEX_TURN_REFUSAL_LIMIT);
    expect(disposition(1)).toBe("failover");
    expect(disposition(3)).toBe("failover");
    expect(disposition(4)).toBe("exhausted");
    expect(disposition(9)).toBe("exhausted");
    expect(disposition(null)).toBe("unrecorded");
    expect(disposition(0)).toBe("unrecorded");
    expect(disposition(Number.NaN)).toBe("unrecorded");
  });
});

describe("core Codex lease-busy pacing", () => {
  test("waits for the older lease, adds bounded jitter and never exceeds one TTL", () => {
    const now = 1_000_000;
    expect(subscriptionCoreLeaseBusyDelayMs(new Date(now + 30_000).toISOString(), now, 0)).toBe(
      30_000,
    );
    expect(subscriptionCoreLeaseBusyDelayMs(new Date(now + 30_000).toISOString(), now, 1)).toBe(
      30_000 + SUBSCRIPTION_CORE_LEASE_BUSY_JITTER_MS,
    );
    expect(
      subscriptionCoreLeaseBusyDelayMs(new Date(now + 3_600_000).toISOString(), now, 0, 300_000),
    ).toBe(300_000);
    expect(subscriptionCoreLeaseBusyDelayMs(undefined, now, 0, 300_000)).toBe(300_000);
    expect(subscriptionCoreLeaseBusyDelayMs(new Date(now - 5_000).toISOString(), now, 0)).toBe(
      1_000,
    );
  });
});

describe("run and finalization wiring for core turns", () => {
  test("early entitlement work belongs to the accepted activity and drains on every exit", async () => {
    const source = await Bun.file(
      new URL("../src/activities/agent-turn/run.ts", import.meta.url),
    ).text();
    const claimSource = await Bun.file(
      new URL("../src/activities/agent-turn/claim.ts", import.meta.url),
    ).text();
    const claimed = claimSource.indexOf('if (claim.action === "unclaimed")');
    const hint = claimSource.indexOf("deps.startCodexEntitlementPreparation?.(turn)");
    expect(hint).toBeGreaterThan(claimed);
    expect(claimSource.slice(claimed, hint)).toContain('claimedPolicy.kind === "valid"');
    expect(claimSource.slice(claimed, hint)).toContain(
      "!settings.subscriptionCrossProviderFailoverEnabled",
    );
    const prepare = source.indexOf(
      "codexEntitlementPreparation ??= prepareCoreCodexTurnEntitlements(",
    );
    const learning = source.indexOf(
      "const [capabilitySettings, learning, attachment] = await settledInOrder([",
    );
    const actor = source.indexOf("return await withSessionRlsActorContext(", learning);
    expect(prepare).toBeGreaterThan(0);
    expect(learning).toBeGreaterThan(prepare);
    expect(actor).toBeGreaterThan(learning);
    expect(source.slice(prepare, learning)).toContain("settings,");
    expect(source.slice(prepare, learning)).toContain(
      "void codexEntitlementPreparation.catch(() => undefined)",
    );
    const drain = source.indexOf("await Promise.allSettled([codexEntitlementPreparation])");
    const cleanup = source.lastIndexOf("} finally {", drain);
    const finalize = source.indexOf("await finalizeTurnAttempt(", cleanup);
    expect(drain).toBeGreaterThan(cleanup);
    expect(finalize).toBeGreaterThan(drain);
  });

  const core: CodexSubscriptionCoreTurn = {
    identity,
    connectionId: "connection-core",
    placedRefreshGeneration: 1,
    personal: false,
  };
  const check = {
    workspaceId: "workspace-1",
    subjectId: "user:owner",
    modelId: "codex/gpt-5.5",
    codexCredentialId: "connection-core",
  };

  test("the legacy model-connection check never sees a core connection id", async () => {
    const legacy = spy(db, "assertModelConnectionAllowsTurn").mockResolvedValue(undefined);
    await assertTurnModelConnection({} as db.Database, { codexSubscriptionCore: core }, check);
    expect(legacy).not.toHaveBeenCalled();
    await assertTurnModelConnection({} as db.Database, { codexSubscriptionCore: null }, check);
    expect(legacy).toHaveBeenCalledWith({}, check);
  });

  test("only a call that produced a response advances the binding clock", () => {
    expect(coreCodexModelCallCompletedAt({ lastCodexResponseCompletedAt: null })).toBeNull();
    expect(coreCodexModelCallCompletedAt({})).toBeNull();
    expect(coreCodexModelCallCompletedAt({ lastCodexResponseCompletedAt: 1_234 })).toEqual(
      new Date(1_234),
    );
  });

  test("finalization without a responded call records usage but leaves the binding clock", async () => {
    const quota = spy(db, "applySubscriptionCoreCodexQuotaObservation").mockResolvedValue({
      applied: true,
      recovered: false,
    });
    const touch = spy(db, "touchSubscriptionCoreCodexBinding").mockResolvedValue(true);
    await finalizeCoreCodexUsage({
      db: {} as db.Database,
      core,
      lease: { holderId: "codex-turn:holder", generation: 3 },
      usage: {
        primaryUsedPercent: 100,
        primaryResetAt: null,
        secondaryUsedPercent: 1,
        secondaryResetAt: null,
        checkedAt: new Date(),
      },
      credentialVersion: 1,
      modelCallCompletedAt: coreCodexModelCallCompletedAt({ lastCodexResponseCompletedAt: null }),
    });
    expect(quota).toHaveBeenCalledTimes(1);
    expect(touch).not.toHaveBeenCalled();
  });
});
