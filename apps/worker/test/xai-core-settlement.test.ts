import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { moduleSource } from "@opengeni/testing/module-source";
import * as db from "@opengeni/db";
import * as events from "@opengeni/events";
import {
  XAI_SUBSCRIPTION_TRANSPORT_ERROR_HEADER,
  XaiSubscriptionReloginRequired,
  XaiSubscriptionStreamingTerminalError,
} from "@opengeni/xai-subscription";
import * as parentWake from "../src/activities/parent-wake";
import * as xaiSubscription from "@opengeni/xai-subscription";
import type { Settings } from "@opengeni/config";
import * as coreSettlementSteps from "../src/activities/agent-turn/subscription-core-settlement";
import {
  finalizeTurnAttempt,
  type TurnFinalizationDeps,
} from "../src/activities/agent-turn/finalization";
import { createTurnContext } from "../src/activities/agent-turn/turn-context";
import { agentRunFailurePayload } from "../src/activities/agent-turn/errors/failure-payload";
import { classifyXaiProviderError } from "../src/activities/agent-turn/errors/provider-errors";
import { settleTurnFailure } from "../src/activities/agent-turn/failure-settlement/settle";
import { SUBSCRIPTION_CORE_TURN_REFUSAL_LIMIT } from "../src/activities/agent-turn/subscription-core-failover";
import type { SubscriptionCoreTurn } from "../src/activities/agent-turn/turn-context";
import {
  finalizeCoreSubscriptionTurn,
  recordCoreSubscriptionRefusal,
} from "../src/activities/agent-turn/subscription-core-settlement";
import { XAI_CORE_REFUSAL } from "../src/activities/agent-turn/xai-core";

// SuperGrok refusal settlement and finalization on the shared core
// (design 5.3, SuperGrok track X1b), the only SuperGrok path after X4.

const restores: Array<{ mockRestore(): void }> = [];
function spy<T extends object, K extends keyof T>(target: T, key: K) {
  // oxlint-disable-next-line typescript/no-explicit-any
  const handle = spyOn(target as any, key as any);
  restores.push(handle);
  return handle;
}
afterEach(() => {
  while (restores.length > 0) restores.pop()!.mockRestore();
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

const marked = (status: number, headers: Record<string, string> = {}) =>
  Object.assign(new Error(`xAI request failed (${status})`), {
    status,
    headers: new Headers({ ...headers, [XAI_SUBSCRIPTION_TRANSPORT_ERROR_HEADER]: "1" }),
  });

describe("SuperGrok provider-error classification", () => {
  test("definitive refusals become shared outcomes", () => {
    expect(classifyXaiProviderError(new XaiSubscriptionReloginRequired())).toEqual({
      kind: "unauthorized",
    });
    expect(classifyXaiProviderError(marked(401))).toEqual({ kind: "unauthorized" });
    expect(classifyXaiProviderError(marked(403))).toEqual({ kind: "forbidden" });
    expect(classifyXaiProviderError(marked(429, { "retry-after": "12" }))).toEqual({
      kind: "rate_limited",
      retryAfterMs: 12_000,
    });
    // No provider retry time: the adapter's fallback applies on the core.
    const capacity = new XaiSubscriptionStreamingTerminalError({
      message:
        "The model is currently at capacity due to high demand. Please try again in a few minutes.",
      code: "response_error",
      eventType: "error",
      status: 502,
    });
    expect(classifyXaiProviderError(capacity)).toEqual({
      kind: "rate_limited",
      retryAfterMs: null,
    });
    expect(classifyXaiProviderError(marked(503))).toBeNull();
    expect(
      classifyXaiProviderError(Object.assign(new Error("unrelated 401"), { status: 401 })),
    ).toBeNull();
  });

  test("an outdated-client refusal never refuses the account and fails with a clear message", () => {
    const refusal = "Grok CLI version (1.0.3) is outdated, update to 1.0.13";
    for (const status of [400, 403, 426]) {
      const error = Object.assign(marked(status), { message: `${status} ${refusal}` });
      expect(classifyXaiProviderError(error)).toBeNull();
      expect(agentRunFailurePayload(error)).toMatchObject({
        code: "xai_client_outdated",
        retryable: false,
        error: expect.stringContaining("xAI requires 1.0.13 or newer"),
      });
    }
  });
});

function core(overrides: Partial<SubscriptionCoreTurn> = {}): SubscriptionCoreTurn {
  return {
    identity,
    connectionId: "connection-core",
    placedRefreshGeneration: 4,
    personal: false,
    ...overrides,
  };
}

function failureDeps(error: unknown, coreTurn: SubscriptionCoreTurn | null) {
  const settle = mock(async (_input: unknown) => true);
  const counters: Array<{ name: string; labels: Record<string, string> }> = [];
  const releaseCurrent = mock(async () => true);
  return {
    settle,
    counters,
    releaseCurrent,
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
        incrementCounter: (metric: { name: string; labels: Record<string, string> }) => {
          counters.push({ name: metric.name, labels: metric.labels });
        },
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
      billingState: { isXaiTurn: true },
      eventing: { publish: async () => [], turnStartedPublished: true, settle },
      providerTurn: {
        effectiveXaiCredentialId: null,
        xaiSubscriptionCore: coreTurn,
        codexSubscriptionCore: null,
      },
      leases: {
        codex: { lost: false },
        xai: {
          lost: false,
          held: true,
          holderId: "xai-turn:session-1:turn-1",
          generation: 3,
          stopHeartbeat: () => undefined,
          releaseCurrent,
        },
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

/** Scripted SuperGrok core runtime; the binding itself stays unregistered. */
function coreRuntime(options: {
  refusals?: number | null;
  receipt?: boolean;
  disconnected?: boolean;
}) {
  const apply = mock(async (..._args: unknown[]) => ({
    receipt: options.receipt ?? true,
    health: true,
  }));
  const count = mock(async () => (options.refusals === undefined ? 1 : options.refusals));
  const touch = mock(async (..._args: unknown[]) => true);
  const settlementProviders: unknown[] = [];
  spy(db, "subscriptionCoreSettlement").mockImplementation(((provider: unknown) => {
    settlementProviders.push(provider);
    return { applySubscriptionCoreRefusal: apply };
  }) as never);
  spy(db, "subscriptionCoreTurns").mockReturnValue({
    countSubscriptionCoreTurnRefusals: count,
    touchSubscriptionCoreBinding: touch,
  } as never);
  spy(db, "subscriptionCoreRequests").mockReturnValue({
    isSubscriptionCoreSourceDisconnected: async () => options.disconnected ?? false,
  } as never);
  // The scoped legacy settlement (Claude's) is retired: the db package no
  // longer exports it, so a SuperGrok turn cannot reach it.
  const legacy = ["armClaudeCapacityWait", "reconcileClaudeCapacityWait"];
  return { apply, count, touch, settlementProviders, legacy };
}

describe("SuperGrok refusal settlement on the core", () => {
  test("the refusal plan follows the binding's credential behaviour, not a shared assumption", async () => {
    // SuperGrok's transport refreshes and retries an unauthorized request once.
    expect(XAI_CORE_REFUSAL.credential).toEqual({ renewable: true, refreshedBeforeRefusal: true });
    const runtime = coreRuntime({});
    const record = (credential: { renewable: boolean; refreshedBeforeRefusal: boolean }) =>
      recordCoreSubscriptionRefusal({
        db: {} as db.Database,
        provider: db.SUBSCRIPTION_CORE_XAI as db.SubscriptionCoreProvider,
        core: core(),
        lease: { holderId: "xai-turn:session-1:turn-1", generation: 3 },
        outcome: { kind: "unauthorized" },
        credential,
      });
    expect(await record(XAI_CORE_REFUSAL.credential)).toEqual({ receipt: true, health: true });
    expect(runtime.apply).toHaveBeenCalledTimes(1);
    // A renewable credential not yet refreshed for this refusal is not settled
    // as a sign-in failure: the plan asks for a refresh first.
    expect(await record({ renewable: true, refreshedBeforeRefusal: false })).toEqual({
      receipt: false,
      health: false,
    });
    expect(runtime.apply).toHaveBeenCalledTimes(1);
  });

  test("a rate limit is recorded against the leased connection and the same turn re-places", async () => {
    const runtime = coreRuntime({ refusals: 1 });
    spy(db, "settleSubscriptionTurnCapacityRefusal").mockResolvedValue({
      heldBack: true,
      repeats: 1,
    });
    const recovery = spy(db, "requestSessionTurnRecovery").mockResolvedValue({
      action: "recovering",
      events: [],
    } as never);
    spy(events, "publishDurableSessionEvents").mockResolvedValue(undefined as never);
    const coreTurn = core({ credentialVersion: 6 });
    const { deps, counters, releaseCurrent, settle } = failureDeps(
      marked(429, { "retry-after": "30" }),
      coreTurn,
    );
    expect(await settleTurnFailure(deps as never)).toMatchObject({ status: "recovering" });

    // The refusal plan is fenced on the generation the refused bearer carried.
    expect(runtime.settlementProviders[0]).toBe(db.SUBSCRIPTION_CORE_XAI);
    const [, appliedIdentity, ref, plan, fence] = runtime.apply.mock.calls[0]!;
    expect(appliedIdentity).toEqual(identity);
    expect(ref).toEqual({
      connectionId: "connection-core",
      holderId: "xai-turn:session-1:turn-1",
      generation: 3,
    });
    expect(plan).toMatchObject({ kind: "settle" });
    expect(fence).toMatchObject({ refreshGeneration: 6 });
    expect(runtime.count).toHaveBeenCalledTimes(1);
    expect(releaseCurrent).toHaveBeenCalledTimes(1);
    expect(recovery).toHaveBeenCalledWith(deps.db, "workspace-1", {
      sessionId: "session-1",
      turnId: "turn-1",
      triggerEventId: "trigger-1",
      attemptId: "attempt-1",
      reason: "xai_credential_failover",
      detail: {
        provider: "supergrok-subscription",
        credentialId: "connection-core",
        failureKind: "rate_limited",
      },
    });
    expect(settle).not.toHaveBeenCalled();
    expect(counters).toContainEqual({
      name: "opengeni_subscription_core_failover_settlements_total",
      labels: { provider: "xai", outcome: "core_failover" },
    });
    expect(counters.some((counter) => counter.name.startsWith("opengeni_codex_failover"))).toBe(
      false,
    );
    for (const name of runtime.legacy) expect(name in db, name).toBe(false);
  });

  test("an unsettled title does not fence SuperGrok refusal failover", async () => {
    coreRuntime({ refusals: 1 });
    const recovery = spy(db, "requestSessionTurnRecovery").mockResolvedValue({
      action: "recovering",
      events: [],
    } as never);
    spy(events, "publishDurableSessionEvents").mockResolvedValue(undefined as never);
    const titleRecoverable = mock(() => false);
    const { deps } = failureDeps(
      marked(429),
      core({
        titleRequests: {
          hasUnknownOutcome: () => true,
          canRecover: titleRecoverable,
        } as unknown as SubscriptionCoreTurn["titleRequests"],
      }),
    );
    expect(await settleTurnFailure(deps as never)).toMatchObject({ status: "recovering" });
    expect(recovery).toHaveBeenCalledTimes(1);
    expect(titleRecoverable).not.toHaveBeenCalled();
  });

  test("without a resolver report the plan is fenced on the placed generation", async () => {
    const runtime = coreRuntime({ refusals: 1 });
    spy(db, "requestSessionTurnRecovery").mockResolvedValue({
      action: "recovering",
      events: [],
    } as never);
    spy(events, "publishDurableSessionEvents").mockResolvedValue(undefined as never);
    const { deps } = failureDeps(marked(429), core());
    await settleTurnFailure(deps as never);
    expect(runtime.apply.mock.calls[0]![4]).toMatchObject({ refreshGeneration: 4 });
  });

  test("an account that is out of capacity never fails the turn, however many it met", async () => {
    // Neither bound applies, not even when it is used up or unreadable.
    coreRuntime({ refusals: null });
    spy(db, "readSubscriptionCoreTurnFailoverBudget").mockResolvedValue({
      changes: 4,
      refusals: 4,
      steps: 8,
    });
    spy(db, "settleSubscriptionTurnCapacityRefusal").mockResolvedValue({
      heldBack: true,
      repeats: 1,
    });
    const recovery = spy(db, "requestSessionTurnRecovery").mockResolvedValue({
      action: "recovering",
      events: [],
    } as never);
    spy(events, "publishDurableSessionEvents").mockResolvedValue(undefined as never);
    const { deps, settle } = failureDeps(marked(429), core());
    Object.assign(deps.settings, { subscriptionCrossProviderFailoverEnabled: true });
    expect(await settleTurnFailure(deps as never)).toEqual({
      status: "recovering",
      turnId: "turn-1",
    } as never);
    expect(settle).not.toHaveBeenCalled();
    expect(recovery.mock.calls[0]![2].retryAfterMs).toBeUndefined();
  });

  test("the same account out of capacity again pauses the turn before it asks once more", async () => {
    coreRuntime({ refusals: 0 });
    const counted = spy(db, "settleSubscriptionTurnCapacityRefusal");
    const recovery = spy(db, "requestSessionTurnRecovery").mockResolvedValue({
      action: "recovering",
      events: [],
    } as never);
    spy(events, "publishDurableSessionEvents").mockResolvedValue(undefined as never);
    for (const [refusals, delay] of [
      [2, 1_000],
      [3, 2_000],
      [40, 60_000],
    ] as const) {
      counted.mockResolvedValue({ heldBack: true, repeats: refusals });
      const { deps } = failureDeps(marked(429), core());
      expect(await settleTurnFailure(deps as never)).toMatchObject({
        status: "recovering",
        continueDelayMs: delay,
      });
      expect(recovery.mock.calls.at(-1)![2]).toMatchObject({ retryAfterMs: delay });
    }
  });

  test("an account that says it is out but is not held back uses up the bound", async () => {
    coreRuntime({ refusals: SUBSCRIPTION_CORE_TURN_REFUSAL_LIMIT });
    spy(db, "settleSubscriptionTurnCapacityRefusal").mockResolvedValue({
      heldBack: false,
      repeats: 4,
    });
    const recovery = spy(db, "requestSessionTurnRecovery");
    spy(parentWake, "deliverFailedChildTurnToParent").mockResolvedValue(undefined as never);
    spy(events, "publishDurableSessionEvents").mockResolvedValue(undefined as never);
    const { deps, settle } = failureDeps(marked(429), core());
    expect(await settleTurnFailure(deps as never)).toMatchObject({ status: "idle" });
    expect(recovery).not.toHaveBeenCalled();
    expect(settle.mock.calls[0]![0]).toMatchObject({
      events: [{ type: "turn.failed", payload: { code: "subscription_failover_exhausted" } }, {}],
    });
  });

  test("the refusal that reaches the shared bound fails the turn with SuperGrok copy", async () => {
    coreRuntime({ refusals: SUBSCRIPTION_CORE_TURN_REFUSAL_LIMIT });
    const recovery = spy(db, "requestSessionTurnRecovery");
    const parent = spy(parentWake, "deliverFailedChildTurnToParent").mockResolvedValue(
      undefined as never,
    );
    const { deps, settle, counters } = failureDeps(marked(401), core());
    expect(await settleTurnFailure(deps as never)).toMatchObject({ status: "idle" });
    expect(recovery).not.toHaveBeenCalled();
    const settled = settle.mock.calls[0]![0] as {
      events: Array<{ type: string; payload: Record<string, unknown> }>;
      sessionStatus: string;
    };
    expect(settled.sessionStatus).toBe("idle");
    expect(settled.events[0]).toMatchObject({
      type: "turn.failed",
      payload: {
        code: "subscription_failover_exhausted",
        refusals: SUBSCRIPTION_CORE_TURN_REFUSAL_LIMIT,
        maxRefusals: SUBSCRIPTION_CORE_TURN_REFUSAL_LIMIT,
        retryable: false,
        recovery: "user_message",
      },
    });
    expect(String(settled.events[0]!.payload.error)).toStartWith("SuperGrok accounts refused");
    expect(counters).toContainEqual({
      name: "opengeni_subscription_core_failover_settlements_total",
      labels: { provider: "xai", outcome: "core_exhausted" },
    });
    expect(parent).toHaveBeenCalledWith(expect.anything(), "workspace-1", "session-1", "turn-1");
  });

  test("an unrecorded sign-in refusal is never replayed and fails with typed copy", async () => {
    const runtime = coreRuntime({ receipt: false });
    const recovery = spy(db, "requestSessionTurnRecovery");
    spy(parentWake, "deliverFailedChildTurnToParent").mockResolvedValue(undefined as never);
    const { deps, settle } = failureDeps(new Error("wrapped", { cause: marked(401) }), core());
    expect(await settleTurnFailure(deps as never)).toMatchObject({ status: "idle" });
    expect(runtime.count).not.toHaveBeenCalled();
    expect(recovery).not.toHaveBeenCalled();
    const settled = settle.mock.calls[0]![0] as {
      events: Array<{ payload: Record<string, unknown> }>;
    };
    expect(settled.events[0]!.payload).toMatchObject({
      code: "subscription_account_refused",
      refusal: "sign_in",
      retryable: false,
    });
    expect(String(settled.events[0]!.payload.error)).toContain("SuperGrok");
  });

  test("a graceful disconnect re-places the same turn without a refusal or a count", async () => {
    const runtime = coreRuntime({ disconnected: true });
    const recovery = spy(db, "requestSessionTurnRecovery").mockResolvedValue({
      action: "recovering",
      events: [],
    } as never);
    spy(events, "publishDurableSessionEvents").mockResolvedValue(undefined as never);
    const { deps } = failureDeps(marked(401), core());
    expect(await settleTurnFailure(deps as never)).toMatchObject({ status: "recovering" });
    expect(runtime.apply).not.toHaveBeenCalled();
    expect(runtime.count).not.toHaveBeenCalled();
    expect(recovery.mock.calls[0]![2]).toMatchObject({
      reason: "xai_credential_failover",
      detail: { provider: "supergrok-subscription", failureKind: "source_disconnected" },
    });
    expect(
      (recovery.mock.calls[0]![2] as { detail: Record<string, unknown> }).detail,
    ).not.toHaveProperty("failoverCount");
  });

  test("a sibling turn's health quarantine met before dispatch re-places the same turn without a refusal or a count", async () => {
    const runtime = coreRuntime({});
    const recovery = spy(db, "requestSessionTurnRecovery").mockResolvedValue({
      action: "recovering",
      events: [],
    } as never);
    spy(events, "publishDurableSessionEvents").mockResolvedValue(undefined as never);
    const { deps } = failureDeps(
      new Error("request fenced", {
        cause: db.SUBSCRIPTION_CORE_XAI.errors.sourceUnavailable(),
      }),
      core(),
    );
    expect(await settleTurnFailure(deps as never)).toMatchObject({ status: "recovering" });
    expect(runtime.apply).not.toHaveBeenCalled();
    expect(runtime.count).not.toHaveBeenCalled();
    expect(recovery.mock.calls[0]![2]).toMatchObject({
      reason: "xai_credential_failover",
      detail: { provider: "supergrok-subscription", failureKind: "source_unavailable" },
    });
  });

  test("an unknown request outcome never records a refusal or re-places", async () => {
    const runtime = coreRuntime({});
    const recovery = spy(db, "requestSessionTurnRecovery");
    spy(parentWake, "deliverFailedChildTurnToParent").mockResolvedValue(undefined as never);
    const error = new Error("stream broke", {
      cause: db.SUBSCRIPTION_CORE_XAI.errors.requestOutcomeUnknown(),
    });
    const { deps } = failureDeps(error, core());
    await settleTurnFailure(deps as never).catch(() => undefined);
    expect(runtime.apply).not.toHaveBeenCalled();
    expect(runtime.count).not.toHaveBeenCalled();
    expect(recovery).not.toHaveBeenCalled();
  });

  test("a non-refusal provider failure leaves the core untouched", async () => {
    const runtime = coreRuntime({});
    const recovery = spy(db, "requestSessionTurnRecovery");
    spy(parentWake, "deliverFailedChildTurnToParent").mockResolvedValue(undefined as never);
    const { deps } = failureDeps(marked(503), core());
    await settleTurnFailure(deps as never).catch(() => undefined);
    expect(runtime.apply).not.toHaveBeenCalled();
    expect(runtime.count).not.toHaveBeenCalled();
    expect(recovery).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ reason: "xai_credential_failover" }),
    );
  });
});

describe("SuperGrok finalization on the core", () => {
  const lease = { holderId: "xai-turn:session-1:turn-1", generation: 3 } as never;
  const lane = (at: Date | null) =>
    ({ lastResponseReceivedAt: () => at }) as unknown as SubscriptionCoreTurn["requests"];

  test("a completed conversation call moves the binding clock; a title response does not", async () => {
    const runtime = coreRuntime({});
    const early = new Date("2026-10-11T03:00:00.000Z");
    const late = new Date("2026-10-11T03:00:05.000Z");
    await finalizeCoreSubscriptionTurn({
      db: {} as db.Database,
      provider: db.SUBSCRIPTION_CORE_XAI as db.SubscriptionCoreProvider,
      core: core({ requests: lane(early), titleRequests: lane(late) }),
      lease,
    });
    expect(runtime.touch).toHaveBeenCalledWith(
      {},
      identity,
      { connectionId: "connection-core", holderId: "xai-turn:session-1:turn-1", generation: 3 },
      early,
    );
  });

  test("a turn without a responded call leaves the binding clock", async () => {
    const runtime = coreRuntime({});
    await finalizeCoreSubscriptionTurn({
      db: {} as db.Database,
      provider: db.SUBSCRIPTION_CORE_XAI as db.SubscriptionCoreProvider,
      core: core({ requests: lane(null) }),
      lease,
    });
    expect(runtime.touch).not.toHaveBeenCalled();
  });
});

describe("SuperGrok turn finalization by route", () => {
  function finalizationDeps(placedOnCore: boolean) {
    const settings = { workspaceCaptureEnabled: false } as Settings;
    const context = createTurnContext({ settings, cancellationRequestedAt: null });
    context.control.activityStatus = "idle";
    context.control.turnMetricOutcome = "completed";
    context.attempt.turnId = "turn-1";
    context.attempt.executionGeneration = 3;
    context.providerTurn.effectiveXaiCredentialId = placedOnCore
      ? "connection-core"
      : "credential-legacy";
    context.providerTurn.xaiRequestContext = {} as never;
    if (placedOnCore) context.providerTurn.xaiSubscriptionCore = core();
    const release = mock(async () => true);
    return {
      release,
      deps: {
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
          codex: { held: false, stopHeartbeat() {} },
          xai: {
            held: placedOnCore,
            // A subject on both routes, so the route gate alone decides.
            subjectId: "user:owner",
            holderId: "xai-turn:session-1:turn-1",
            generation: 3,
            releaseCurrent: release,
            stopHeartbeat() {},
          },
          antigravity: { held: false, stopHeartbeat() {} },
          claude: { held: false, stopHeartbeat() {} },
        },
        machineOpObserver: { drainEvents: () => [] },
        stopLeaseHeartbeat() {},
        turnCompletionMemoryCollector: { schedule() {} },
        noteCancellationRequested() {},
      } as unknown as TurnFinalizationDeps,
    };
  }

  test("finalization never calls the retired quota path and finalizes only a core-placed binding", async () => {
    const quota = spy(xaiSubscription, "fetchXaiSubscriptionQuota").mockResolvedValue(
      null as never,
    );
    const finalize = spy(coreSettlementSteps, "finalizeCoreSubscriptionTurn").mockResolvedValue(
      undefined,
    );
    await finalizeTurnAttempt(finalizationDeps(false).deps);
    expect(quota).not.toHaveBeenCalled();
    expect(finalize).not.toHaveBeenCalled();
    const placed = finalizationDeps(true);
    await finalizeTurnAttempt(placed.deps);
    expect(quota).not.toHaveBeenCalled();
    expect(finalize).toHaveBeenCalledTimes(1);
    expect(placed.release).toHaveBeenCalledTimes(1);
  });
});

test("a cancelled session title checkpoints the title lane of whichever core turn placed it", () => {
  // Source-level wiring check (comments stripped, whitespace collapsed): the
  // parallel-title finish hook runs inside the stream attempt, which is not
  // unit-constructible. The lane itself is tested in the Codex suite.
  const source = moduleSource("apps/worker/src/activities/agent-turn/stream-attempt")
    .replace(/^\s*\/\/.*$/gm, "")
    .replace(/\s+/g, " ");
  const hook = source.slice(source.indexOf("async function persistParallelSessionTitle("));
  expect(hook.slice(hook.indexOf("} = run.deps;"))).toStartWith(
    "} = run.deps; if (!generated) { await subscriptionCoreTurnOf(providerTurn)?.titleRequests?.checkpoint(); return; }",
  );
  expect(source.includes("codexSubscriptionCore?.titleRequests?.checkpoint()")).toBe(false);
});
