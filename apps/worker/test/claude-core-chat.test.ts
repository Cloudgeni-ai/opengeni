import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as db from "@opengeni/db";
import * as events from "@opengeni/events";
import { testSettings } from "@opengeni/testing/settings";
import { withClaudeUsageObserver } from "../../../packages/runtime/src/claude-subscription-usage";
import { instrumentedModelFetch } from "../../../packages/runtime/src/model-provider-client";
import { AnthropicMessagesModel } from "../../../packages/runtime/src/anthropic-messages";
import { anthropicSearchAccountScope } from "../../../packages/runtime/src/anthropic-web-search";
import {
  parseModelProvidersJson,
  withClaudeConnectionCatalog,
  withClaudeConnectionCredential,
  type ResolvedModelProvider,
} from "@opengeni/config";
import type { CapacityPhaseDeps } from "../src/activities/agent-turn/codex-capacity";
import {
  createTurnCredentialLeases,
  type TurnCredentialLeaseDeps,
} from "../src/activities/agent-turn/credential-leases";
import {
  buildClaudeCoreRequestAuthorization,
  CLAUDE_CORE_SETTINGS_PLACEHOLDER_TOKEN,
  withClaudeCoreConnectionCredential,
  claudeCoreSettingsCredential,
  claudeCoreSettingsPlaceholderToken,
  claudeCoreRequestOutcomeUnknown,
  claudeCoreRequestPreparer,
  claudeResponseInspector,
  claudeSubscriptionProviderIds,
  claudeSubscriptionUpstreamModelIds,
  selectClaudeTurnCapacity,
} from "../src/activities/agent-turn/claude-core";
import {
  subscriptionCoreTurnOf,
  type SubscriptionCoreTurn,
} from "../src/activities/agent-turn/turn-context";
import { placedSubscriptionCore } from "../src/activities/agent-turn/subscription-core-placed";
import { createCoreSubscriptionRequests } from "../src/activities/agent-turn/subscription-core-requests";
import { assertTurnModelConnection } from "../src/activities/agent-turn/codex-core-capacity";

// Claude chat on the shared core (design 5.3, Claude track C1a), dormant
// behind its provider route. No network: every upstream is scripted.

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

const PRODUCT_MODEL = "organization-claude-subscription/claude-sonnet-5";
const PROVIDER_ID = "organization-claude-subscription";
const MESSAGES_URL = "https://api.anthropic.com/v1/messages";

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
  return createTurnCredentialLeases(deps);
}

function capacityDeps(overrides: { source?: string; isClaudeTurn?: boolean } = {}) {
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
    dispatchId: "dispatch-1",
    control: { activityStatus: "running", turnMetricOutcome: null },
    attempt: { turnId: "turn-1", executionGeneration: 3 },
    billingState: { isClaudeTurn: overrides.isClaudeTurn ?? true },
    eventing: { publish: async () => [], settle: async () => true },
    providerTurn: {
      effectiveClaudeCredentialId: null,
      claudeSubscriptionCore: null,
      xaiSubscriptionCore: null,
      codexSubscriptionCore: null,
    },
    leases: leases(),
    claimedResult: (value: Record<string, unknown>) => ({ ...value, turnId: "turn-1" }),
    acknowledgeLostAttemptOwnership: () => undefined,
    turn: { id: "turn-1", source: overrides.source ?? "user", sandboxBackend: "none" },
    turnExecutionPolicy: {
      productModelId: PRODUCT_MODEL,
      upstreamModelId: "claude-sonnet-5",
      reasoningEffort: "medium",
      providerId: PROVIDER_ID,
    },
  };
  return deps as unknown as CapacityPhaseDeps;
}

function scopedDb() {
  spy(db, "withRlsContext").mockImplementation(
    async (_db: unknown, _context: unknown, callback: (scoped: never) => Promise<unknown>) =>
      await callback({} as never),
  );
}

function coreTurns(
  placement: db.SubscriptionCorePlacement,
  evaluation?: Awaited<ReturnType<typeof db.evaluateSubscriptionCoreCodexPlacement>>,
  recovered = 0,
) {
  const place = spyOn({ place: async () => placement }, "place");
  const recover = spyOn({ recover: async () => recovered }, "recover");
  const evaluate = spyOn({ evaluate: async () => evaluation }, "evaluate");
  spy(db, "subscriptionCoreTurns").mockReturnValue({
    placeSubscriptionCoreTurn: place,
    recoverSubscriptionCoreConnectionHealth: recover,
    evaluateSubscriptionCorePlacement: evaluate,
  } as never);
  return { place, recover, evaluate };
}

const runPlacement = {
  kind: "run",
  connectionId: "connection-core",
  personal: false,
  switch: "initial",
  reusedLease: false,
  explicit: false,
  previousConnectionId: null,
  rotationMode: "spread",
  refreshGeneration: 4,
  leasedUntil: new Date(Date.now() + 60_000),
  eligibleCount: 1,
  connectedCount: 1,
} as unknown as db.SubscriptionCorePlacement;

describe("Claude capacity on the shared core", () => {
  test("a non-Claude turn is not placed", async () => {
    scopedDb();
    expect(await selectClaudeTurnCapacity(capacityDeps({ isClaudeTurn: false }))).toEqual({
      ok: true,
    });
  });

  test("core places the accepted turn and adopts the core lease", async () => {
    scopedDb();
    spy(db, "readSubscriptionCoreTurnIdentity").mockResolvedValue(identity);
    const { place, recover } = coreTurns(runPlacement);
    const deps = capacityDeps();
    try {
      expect(await selectClaudeTurnCapacity(deps)).toEqual({ ok: true });
      expect(recover).toHaveBeenCalledTimes(1);
      expect(place).toHaveBeenCalledWith(deps.db, {
        identity,
        attemptId: "attempt-1",
        executionGeneration: 3,
        holderId: "claude-turn:session-session-1:turn-1:attempt-1",
        productModelId: PRODUCT_MODEL,
        reasoningLevel: "medium",
        leaseTtlMs: db.SUBSCRIPTION_CORE_CLAUDE_LEASE_TTL_MS,
      });
      expect(deps.providerTurn.claudeSubscriptionCore).toEqual({
        identity,
        connectionId: "connection-core",
        placedRefreshGeneration: 4,
        personal: false,
        productModelId: PRODUCT_MODEL,
      });
      expect(deps.providerTurn.codexSubscriptionCore).toBeNull();
      expect(deps.providerTurn.xaiSubscriptionCore).toBeNull();
      expect(deps.providerTurn.effectiveClaudeCredentialId).toBe("connection-core");
      expect(deps.leases.claude.subscriptionCoreConnection).toBe("connection-core");
      expect(deps.leases.claude.generation).toBe(3);
      expect(deps.leases.claude.held).toBe(true);
    } finally {
      deps.leases.claude.stopHeartbeat();
    }
  });

  test("a recovered connection wakes the account's Claude waiters, never Codex's", async () => {
    scopedDb();
    spy(db, "readSubscriptionCoreTurnIdentity").mockResolvedValue(identity);
    const wake = spy(db, "wakeSubscriptionCoreProviderCapacityWaiters").mockResolvedValue([]);
    const codexWake = spy(db, "wakeSubscriptionCoreCodexCapacityWaiters");
    const { recover } = coreTurns(runPlacement, undefined, 1);
    const deps = capacityDeps();
    try {
      expect(await selectClaudeTurnCapacity(deps)).toEqual({ ok: true });
      expect(recover).toHaveBeenCalledTimes(1);
      expect(wake).toHaveBeenCalledWith(deps.db, "claude", {
        accountId: identity.accountId,
        reason: "connection_health_recovered",
      });
      expect(codexWake).not.toHaveBeenCalled();
    } finally {
      deps.leases.claude.stopHeartbeat();
    }
  });

  test("a core wait parks the same turn on its Claude core waiter and re-evaluates it", async () => {
    scopedDb();
    spy(db, "readSubscriptionCoreTurnIdentity").mockResolvedValue(identity);
    spy(db, "readSubscriptionCoreTurnModel").mockResolvedValue({
      productModelId: PRODUCT_MODEL,
      reasoningLevel: "medium",
    });
    spy(db, "getSessionGoal").mockResolvedValue(null);
    // No Steer is waiting for this turn's next model step.
    spy(db, "resolveWaitingSteer").mockResolvedValue(null);
    spy(events, "publishDurableSessionEvents").mockResolvedValue(undefined as never);
    const resetAt = new Date(Date.now() + 3_600_000);
    const wait = {
      kind: "wait",
      reason: "no_eligible_capacity",
      earliestResetAt: resetAt,
      healthRetryAt: null,
      explicitConnectionId: null,
    } as const;
    const { evaluate } = coreTurns(wait as unknown as db.SubscriptionCorePlacement, wait);
    const waiter = {
      waiterId: "waiter-1",
      provider: "claude",
      accountId: "account-1",
      workspaceId: "workspace-1",
      sessionId: "session-1",
      blockedTurnId: "turn-1",
      blockedTurnGeneration: 3,
      generation: 1,
      wakeRevision: 1,
      observedWakeRevision: 1,
      waitReason: "no_eligible_capacity",
      resetKind: "authoritative",
      refreshAttempt: 0,
      earliestResetAt: resetAt,
      nextCheckAt: resetAt,
      goalId: null,
      goalVersion: null,
      lastWakeReason: "capacity_wait_armed",
    } satisfies db.SubscriptionCoreCodexCapacityWait;
    const arm = spy(db, "armSubscriptionCoreCapacityWait").mockResolvedValue({
      action: "waiting",
      waiter,
      events: [],
    });
    const codexArm = spy(db, "armSubscriptionCoreCodexCapacityWait");
    spy(db, "getSubscriptionCoreCapacityWaitById").mockResolvedValue(waiter);
    const reconcile = spy(db, "reconcileSubscriptionCoreCapacityWait").mockResolvedValue({
      action: "waiting",
      waiter,
      events: [],
    });
    const deps = capacityDeps();
    expect(await selectClaudeTurnCapacity(deps)).toEqual({
      exit: {
        status: "waiting_capacity",
        capacityWait: {
          provider: "claude",
          waiterId: "waiter-1",
          generation: 1,
          nextCheckAt: resetAt.toISOString(),
          wakeRevision: 1,
        },
        turnId: "turn-1",
      },
    });
    expect(arm).toHaveBeenCalledTimes(1);
    expect(arm.mock.calls[0]![1]).toBe("claude");
    expect(arm.mock.calls[0]![2]).toMatchObject({
      turnId: "turn-1",
      attemptId: "attempt-1",
      waitReason: "no_eligible_capacity",
      earliestResetAt: resetAt,
      failurePayload: { code: "subscription_capacity_unavailable" },
    });
    expect(
      String((arm.mock.calls[0]![2] as { failurePayload: { error: string } }).failurePayload.error),
    ).toContain("Claude");
    expect(codexArm).not.toHaveBeenCalled();
    expect(evaluate).toHaveBeenCalledTimes(1);
    expect(reconcile.mock.calls[0]![1]).toMatchObject({
      waiterId: "waiter-1",
      generation: 1,
      provider: "claude",
      evaluation: { kind: "wait", waitReason: "no_eligible_capacity" },
    });
    expect(deps.leases.claude.held).toBe(false);
  });

  test.each([
    [null, "None of the Claude subscriptions available to this turn can run claude-sonnet-5."],
    ["connection-pinned", "cannot use this model on its current plan"],
  ])(
    "accounts without the model end the turn with that reason, never a wait (pinned: %s)",
    async (explicitConnectionId, text) => {
      scopedDb();
      spy(db, "readSubscriptionCoreTurnIdentity").mockResolvedValue(identity);
      spy(db, "readSubscriptionCoreTurnModel").mockResolvedValue({
        productModelId: PRODUCT_MODEL,
        reasoningLevel: "medium",
      });
      const wait = {
        kind: "wait",
        reason: "no_eligible_capacity",
        earliestResetAt: new Date(Date.now() + 86_400_000),
        healthRetryAt: null,
        explicitConnectionId,
        planRefusedModelId: PRODUCT_MODEL,
      } as const;
      coreTurns(wait as unknown as db.SubscriptionCorePlacement, wait);
      const arm = spy(db, "armSubscriptionCoreCapacityWait");
      const error = await selectClaudeTurnCapacity(capacityDeps()).catch(
        (failure: unknown) => failure,
      );
      expect(error).toMatchObject({
        payload: {
          code: "subscription_account_refused",
          refusal: "entitlement",
          retryable: false,
          error: expect.stringContaining(text),
        },
      });
      expect(arm).not.toHaveBeenCalled();
    },
  );

  test("a core wait for compaction defers with its request preserved, never parks", async () => {
    scopedDb();
    spy(db, "readSubscriptionCoreTurnIdentity").mockResolvedValue(identity);
    coreTurns({
      kind: "wait",
      reason: "all_accounts_exhausted",
      earliestResetAt: null,
      healthRetryAt: null,
      explicitConnectionId: null,
    } as unknown as db.SubscriptionCorePlacement);
    const deps = capacityDeps({ source: "compaction" });
    const settled: unknown[] = [];
    (deps.eventing as { settle: (value: unknown) => Promise<boolean> }).settle = async (value) => {
      settled.push(value);
      return true;
    };
    expect(await selectClaudeTurnCapacity(deps)).toEqual({
      exit: { status: "idle", deferredUntilWake: true, turnId: "turn-1" },
    });
    expect(JSON.stringify(settled)).toContain('"requestPreserved":true');
  });
});

function credential(token: string) {
  return {
    version: 1,
    token,
    identity: { accountUuid: "account-uuid", organizationUuid: "organization-uuid" },
  } as unknown as db.SubscriptionCoreClaudeTokenSnapshot["credential"];
}

/** A placed core turn with a held core lease and scripted request custody. */
function placedCore(options: { reserveError?: Error; refreshAdvances?: boolean } = {}) {
  const order: string[] = [];
  // Separate source or lease reads before a request's reservation.
  const reads: string[] = [];
  let operation = 0;
  const runtime = {
    reserveSubscriptionCoreRequest: async (
      _db: unknown,
      _identity: unknown,
      _ref: unknown,
      request: { requestId: string; transportAttempt: number },
    ) => {
      order.push(`reserve:${request.requestId}:${request.transportAttempt}`);
      if (options.reserveError) throw options.reserveError;
      return { operationId: `operation-${++operation}` };
    },
    settleSubscriptionCoreRequest: async (
      _db: unknown,
      _identity: unknown,
      _ref: unknown,
      request: { operationId: string; outcome: string },
    ) => {
      order.push(`settle:${request.operationId}:${request.outcome}`);
    },
    isSubscriptionCoreSourceDisconnected: async () => {
      reads.push("source");
      return false;
    },
  };
  spy(db, "subscriptionCoreRequests").mockReturnValue(runtime as never);
  let refreshes = 0;
  let current = { credential: credential("sk-ant-oat01-core"), credentialVersion: 4 };
  const resolverInputs: unknown[] = [];
  spy(db, "buildSubscriptionCoreClaudeTokenResolver").mockImplementation(((...args: unknown[]) => {
    resolverInputs.push(args);
    return {
      getToken: async () => current,
      refresh: async () => {
        refreshes += 1;
        if (options.refreshAdvances !== false)
          current = { credential: credential("sk-ant-oat01-fresh"), credentialVersion: 5 };
        return current;
      },
    };
  }) as never);
  const turnLeases = leases();
  const lease = turnLeases.claude;
  lease.holderId = "claude-turn:session-1:turn-1";
  lease.generation = 3;
  lease.useSubscriptionCoreLease("connection-core");
  lease.held = true;
  lease.confirmedUntilMs = performance.now() + 60_000;
  spyOn(lease, "assertCurrentForDispatch").mockImplementation(async () => {
    reads.push("lease");
  });
  const core: SubscriptionCoreTurn = {
    identity,
    connectionId: "connection-core",
    placedRefreshGeneration: 4,
    personal: false,
  };
  const authorization = buildClaudeCoreRequestAuthorization({
    db: {} as db.Database,
    settings: testSettings({ claudeSubscriptionEnabled: true }),
    core,
    lease,
    execution: { attemptId: "attempt-1", executionGeneration: 3 },
    upstreamModelIds: ["claude-sonnet-5", "claude-opus-5-5"],
  });
  return { order, reads, core, lease, authorization, refreshes: () => refreshes, resolverInputs };
}

function sse(...items: Array<[string, unknown]>): Response {
  return new Response(
    items.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join(""),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}

const answered = () =>
  sse(
    ["message_start", { type: "message_start" }],
    ["content_block_start", { type: "content_block_start", index: 0 }],
    ["content_block_delta", { type: "content_block_delta", index: 0 }],
    ["content_block_stop", { type: "content_block_stop", index: 0 }],
    ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" } }],
    ["message_stop", { type: "message_stop" }],
  );

function send(
  placed: ReturnType<typeof placedCore>,
  responses: Array<() => Response>,
  options: { lane?: "requests" | "titleRequests"; prefix?: string; providerId?: string } = {},
) {
  let call = 0;
  let sequence = 0;
  const sent: Array<{ authorization: string | null; apiKey: string | null; body: string }> = [];
  const providerId = options.providerId ?? PROVIDER_ID;
  const fetcher = instrumentedModelFetch(providerId, (async (
    _input: Parameters<typeof fetch>[0],
    init?: RequestInit,
  ) => {
    const headers = new Headers(init?.headers);
    sent.push({
      authorization: headers.get("authorization"),
      apiKey: headers.get("x-api-key"),
      body: String(init?.body),
    });
    const next = responses[call++];
    if (!next) throw new Error("unexpected provider call");
    return next();
  }) as typeof fetch);
  const lane = placed.core[options.lane ?? "requests"]!;
  const response = withClaudeUsageObserver(
    () => undefined,
    () =>
      fetcher(MESSAGES_URL, {
        method: "POST",
        headers: { "x-api-key": "placeholder" },
        body: JSON.stringify({ model: "claude-sonnet-5", messages: [] }),
      }),
    claudeCoreRequestPreparer({
      authorization: placed.authorization,
      lane,
      mainLane: (options.lane ?? "requests") === "requests",
      nextRequestId: () => `${options.prefix ?? "attempt-1:1:1:claude"}:${++sequence}`,
      providerIds: new Set([PROVIDER_ID]),
      observe: placed.authorization.observeResponse,
    }),
  );
  return { response, calls: () => call, sent };
}

describe("Claude request custody on the core", () => {
  test("the bearer comes from the core resolver for the exact turn and lease", async () => {
    const placed = placedCore();
    expect(await placed.authorization.getToken()).toEqual({
      credential: credential("sk-ant-oat01-core"),
      credentialVersion: 4,
    });
    // Obtaining a bearer moves no refusal fence: only an admitted main-lane request does.
    expect(placed.core.credentialVersion).toBeUndefined();
    expect((placed.resolverInputs[0] as unknown[])[2]).toEqual(identity);
    expect((placed.resolverInputs[0] as unknown[])[3]).toEqual({
      connectionId: "connection-core",
      holderId: "claude-turn:session-1:turn-1",
      generation: 3,
    });
  });

  test("each physical request is fenced and reserved before network I/O and settled once", async () => {
    const placed = placedCore();
    const sent = send(placed, [answered]);
    await (await sent.response).text();
    expect(sent.sent).toEqual([
      {
        authorization: "Bearer sk-ant-oat01-core",
        apiKey: null,
        body: JSON.stringify({ model: "claude-sonnet-5", messages: [] }),
      },
    ]);
    expect(placed.order).toEqual(["reserve:attempt-1:1:1:claude:1:1"]);
    // The refusal settlement fences on the generation the admitted main-lane bearer carried.
    expect(placed.core.credentialVersion).toBe(4);
    // A completed response is settled only after the history checkpoint.
    await placed.core.requests!.checkpoint();
    expect(placed.order.at(-1)).toBe("settle:operation-1:response_received");
    expect(placed.core.requests!.canRecover()).toBe(true);
  });

  test("a 401 forces one refresh and retries the same request as a new reservation when the generation advanced", async () => {
    const placed = placedCore();
    const sent = send(placed, [
      () => new Response(JSON.stringify({ type: "error" }), { status: 401 }),
      answered,
    ]);
    await (await sent.response).text();
    expect(sent.calls()).toBe(2);
    expect(placed.refreshes()).toBe(1);
    expect(sent.sent.map((request) => request.authorization)).toEqual([
      "Bearer sk-ant-oat01-core",
      "Bearer sk-ant-oat01-fresh",
    ]);
    expect(sent.sent[1]!.body).toBe(sent.sent[0]!.body);
    expect(placed.order).toEqual([
      "reserve:attempt-1:1:1:claude:1:1",
      "settle:operation-1:refused",
      "reserve:attempt-1:1:1:claude:1:2",
    ]);
    expect(placed.core.credentialVersion).toBe(5);
    await placed.core.requests!.checkpoint();
    expect(placed.order.at(-1)).toBe("settle:operation-2:response_received");
  });

  test("a refresh that does not advance the generation surfaces the 401 on the same connection", async () => {
    const placed = placedCore({ refreshAdvances: false });
    const sent = send(placed, [() => new Response("{}", { status: 401 })]);
    expect((await sent.response).status).toBe(401);
    expect(sent.calls()).toBe(1);
    expect(placed.refreshes()).toBe(1);
    expect(placed.order).toEqual([
      "reserve:attempt-1:1:1:claude:1:1",
      "settle:operation-1:refused",
    ]);
  });

  test("the attempt's one forced refresh is never repeated", async () => {
    const placed = placedCore();
    const first = send(placed, [
      () => new Response("{}", { status: 401 }),
      () => new Response("{}", { status: 401 }),
    ]);
    // The retried request was refused too: it surfaces, with no third send.
    expect((await first.response).status).toBe(401);
    expect(first.calls()).toBe(2);
    const second = send(placed, [() => new Response("{}", { status: 401 })], {
      prefix: "attempt-1:1:2:claude",
    });
    expect((await second.response).status).toBe(401);
    expect(second.calls()).toBe(1);
    expect(second.sent[0]!.authorization).toBe("Bearer sk-ant-oat01-fresh");
    expect(placed.refreshes()).toBe(1);
  });

  test("an overload (529) is a refusal on the same connection: no refresh, no retry here", async () => {
    const placed = placedCore();
    const sent = send(placed, [
      () =>
        new Response(JSON.stringify({ type: "error", error: { type: "overloaded_error" } }), {
          status: 529,
        }),
    ]);
    expect((await sent.response).status).toBe(529);
    expect(placed.refreshes()).toBe(0);
    expect(placed.order).toEqual([
      "reserve:attempt-1:1:1:claude:1:1",
      "settle:operation-1:refused",
    ]);
    expect(placed.core.requests!.canRecover()).toBe(true);
  });

  test("an HTTP 200 error event before any content is a refusal", async () => {
    const placed = placedCore();
    const sent = send(placed, [
      () =>
        sse(
          ["message_start", { type: "message_start" }],
          ["error", { type: "error", error: { type: "overloaded_error" } }],
        ),
    ]);
    await (await sent.response).text();
    expect(placed.order).toEqual([
      "reserve:attempt-1:1:1:claude:1:1",
      "settle:operation-1:refused",
    ]);
  });

  test("an unknown outcome is settled unknown and never replayed", async () => {
    const placed = placedCore();
    const dropped = send(placed, [() => new Response("gateway timeout", { status: 504 })]);
    expect((await dropped.response).status).toBe(504);
    expect(placed.order).toEqual([
      "reserve:attempt-1:1:1:claude:1:1",
      "settle:operation-1:unknown",
    ]);
    expect(placed.core.requests!.hasUnknownOutcome()).toBe(true);
    expect(placed.core.requests!.canRecover()).toBe(false);
    expect(claudeCoreRequestOutcomeUnknown(new Error("plain"), placed.core)).toMatchObject({
      code: "subscription_core_request_outcome_unknown",
    });
    // A later request in the same attempt is refused locally before network I/O.
    const replay = send(placed, [answered], { prefix: "attempt-1:1:1:claude-again" });
    await expect(replay.response).rejects.toMatchObject({
      code: "subscription_core_request_outcome_unknown",
    });
    expect(replay.calls()).toBe(0);
  });

  test("a stream cut after content began is unknown", async () => {
    const placed = placedCore();
    const sent = send(placed, [
      () =>
        sse(
          ["message_start", { type: "message_start" }],
          ["content_block_start", { type: "content_block_start", index: 0 }],
          ["error", { type: "error", error: { type: "api_error" } }],
        ),
    ]);
    await (await sent.response).text();
    expect(placed.order.at(-1)).toBe("settle:operation-1:unknown");
    expect(claudeCoreRequestOutcomeUnknown(new Error("plain"), placed.core)).not.toBeNull();
  });

  test("a request is fenced by its reservation alone, with no separate source or lease read", async () => {
    const placed = placedCore();
    await (await send(placed, [answered]).response).text();
    expect(placed.order).toEqual(["reserve:attempt-1:1:1:claude:1:1"]);
    expect(placed.reads).toEqual([]);
  });

  test("a locally lost core lease stops dispatch before any reservation", async () => {
    const placed = placedCore();
    placed.lease.markLost("not_found");
    const sent = send(placed, [answered]);
    await expect(sent.response).rejects.toMatchObject({ code: "claude_credential_lease_lost" });
    expect(sent.calls()).toBe(0);
    expect(placed.order).toEqual([]);
  });

  test("a lease the reservation finds lost marks the holder lost and stops before network I/O", async () => {
    const placed = placedCore({ reserveError: db.SUBSCRIPTION_CORE_CLAUDE.errors.leaseLost() });
    const sent = send(placed, [answered]);
    await expect(sent.response).rejects.toMatchObject({ code: "claude_credential_lease_lost" });
    expect(sent.calls()).toBe(0);
    expect(placed.order).toEqual(["reserve:attempt-1:1:1:claude:1:1"]);
    expect(() => placed.lease.assertUsable()).toThrow();
  });

  test("a disconnected source the reservation finds is surfaced as is", async () => {
    const disconnected = Object.assign(new Error("source disconnected"), {
      code: "subscription_core_source_disconnected",
    });
    const placed = placedCore({ reserveError: disconnected });
    const sent = send(placed, [answered]);
    await expect(sent.response).rejects.toBe(disconnected);
    expect(sent.calls()).toBe(0);
    expect(() => placed.lease.assertUsable()).not.toThrow();
  });

  test("session-title requests use their own custody lane under the same fence", async () => {
    const placed = placedCore();
    expect(placed.core.titleRequests).toBeDefined();
    expect(placed.core.titleRequests).not.toBe(placed.core.requests);
    const dropped = send(placed, [() => new Response("timeout", { status: 504 })], {
      lane: "titleRequests",
      prefix: "attempt-1:1:1:claude:title",
    });
    await dropped.response;
    expect(placed.order).toEqual([
      "reserve:attempt-1:1:1:claude:title:1:1",
      "settle:operation-1:unknown",
    ]);
    expect(placed.core.titleRequests!.hasUnknownOutcome()).toBe(true);
    expect(placed.core.requests!.hasUnknownOutcome()).toBe(false);
    // The tool-less title never enters history and cannot fence main recovery.
    expect(claudeCoreRequestOutcomeUnknown(new Error("plain"), placed.core)).toBeNull();
  });

  test("a session-title request, even one renewed after a 401, never moves the main lane's refusal fence", async () => {
    const placed = placedCore();
    const main = send(placed, [answered]);
    await (await main.response).text();
    expect(placed.core.credentialVersion).toBe(4);
    const title = send(placed, [() => new Response("{}", { status: 401 }), answered], {
      lane: "titleRequests",
      prefix: "attempt-1:1:1:claude:title",
    });
    await (await title.response).text();
    expect(title.sent.map((request) => request.authorization)).toEqual([
      "Bearer sk-ant-oat01-core",
      "Bearer sk-ant-oat01-fresh",
    ]);
    expect(placed.core.credentialVersion).toBe(4);
  });

  test("a request to another provider passes through without custody", async () => {
    const placed = placedCore();
    const sent = send(placed, [() => new Response("ok")], { providerId: "openai" });
    expect(await (await sent.response).text()).toBe("ok");
    expect(sent.sent[0]!.authorization).toBeNull();
    expect(placed.order).toEqual([]);
  });
});

describe("Claude usage headers on the core", () => {
  const sonnetReset = Math.floor(Date.now() / 1000) + 3_600;
  const familyLimited =
    (status = 200) =>
    () =>
      new Response(status === 200 ? "{}" : JSON.stringify({ type: "error" }), {
        status,
        headers: {
          "anthropic-ratelimit-unified-7d-sonnet-utilization": "1",
          "anthropic-ratelimit-unified-7d-sonnet-reset": String(sonnetReset),
        },
      });

  function quotaRuntime(recovered = false) {
    const apply = spyOn(
      {
        apply: async (..._args: unknown[]) => ({ applied: true, recovered }),
      },
      "apply",
    );
    spy(db, "subscriptionCoreTurns").mockReturnValue({
      applySubscriptionCoreQuotaObservation: apply,
    } as never);
    return apply;
  }

  test("a response's usage headers become a quota observation fenced on its bearer's generation", async () => {
    const placed = placedCore();
    const apply = quotaRuntime();
    const sent = send(placed, [familyLimited()]);
    await (await sent.response).text();
    expect(await placed.core.quota!.settled()).toBe(false);
    expect(apply).toHaveBeenCalledTimes(1);
    const [, appliedIdentity, ref, quota] = apply.mock.calls[0]!;
    expect(appliedIdentity).toEqual(identity);
    expect(ref).toEqual({
      connectionId: "connection-core",
      holderId: "claude-turn:session-1:turn-1",
      generation: 3,
    });
    // A family window cools each listed model of that family (the catalog's,
    // under both product prefixes); other families keep serving.
    expect(quota).toMatchObject({
      observedRefreshGeneration: 4,
      source: "response_headers",
      revision: 0,
      exhaustedUntil: null,
      modelCooldowns: {
        "organization-claude-subscription/claude-sonnet-5": sonnetReset * 1000,
        "workspace-claude-subscription/claude-sonnet-5": sonnetReset * 1000,
      },
    });
    expect(Object.keys((quota as { modelCooldowns: object }).modelCooldowns)).not.toContain(
      "organization-claude-subscription/claude-opus-5-5",
    );
  });

  test("the observation after a renewal carries the renewed generation", async () => {
    const placed = placedCore();
    const apply = quotaRuntime();
    const sent = send(placed, [familyLimited(401), familyLimited()]);
    await (await sent.response).text();
    await placed.core.quota!.settled();
    expect(
      apply.mock.calls.map(
        (call) => (call[3] as { observedRefreshGeneration: number }).observedRefreshGeneration,
      ),
    ).toEqual([4, 5]);
  });

  test("an observation that ended a stored exhaustion is reported when the turn joins them", async () => {
    const placed = placedCore();
    quotaRuntime(true);
    const sent = send(placed, [familyLimited()]);
    await (await sent.response).text();
    expect(await placed.core.quota!.settled()).toBe(true);
  });

  test("a response without usage headers records nothing; a failed write never throws", async () => {
    const placed = placedCore();
    const apply = quotaRuntime();
    apply.mockImplementation(async () => {
      throw new Error("database unavailable");
    });
    const quiet = send(placed, [answered]);
    await (await quiet.response).text();
    await placed.core.requests!.checkpoint();
    expect(apply).not.toHaveBeenCalled();
    const failing = send(placed, [familyLimited()], { prefix: "attempt-1:1:2:claude" });
    await (await failing.response).text();
    expect(await placed.core.quota!.settled()).toBe(false);
    expect(apply).toHaveBeenCalledTimes(1);
  });

  test("a later failed write keeps what an earlier observation recovered", async () => {
    const placed = placedCore();
    const apply = quotaRuntime(true);
    const first = send(placed, [familyLimited()]);
    await (await first.response).text();
    await placed.core.requests!.checkpoint();
    apply.mockImplementation(async () => {
      throw new Error("database unavailable");
    });
    const second = send(placed, [familyLimited()], { prefix: "attempt-1:1:2:claude" });
    await (await second.response).text();
    expect(await placed.core.quota!.settled()).toBe(true);
    expect(apply).toHaveBeenCalledTimes(2);
  });
});

describe("Claude response inspection", () => {
  const chunks = (inspector: ReturnType<typeof claudeResponseInspector>, text: string) => {
    const bytes = new TextEncoder().encode(text);
    // Split mid-line: event names are read across chunk boundaries.
    inspector.chunk(bytes.slice(0, 9));
    inspector.chunk(bytes.slice(9));
  };
  const streamed = () =>
    new Response(null, { headers: { "content-type": "text/event-stream; charset=utf-8" } });

  test("a final message delta is a response even when the reader stops right after it", () => {
    const inspector = claudeResponseInspector(streamed());
    chunks(inspector, "event: content_block_start\ndata: {}\n\nevent: message_delta\ndata: {}\n\n");
    expect(inspector.outcome(false)).toBe("response_received");
  });

  const error = (type: string) =>
    `event: error\ndata: ${JSON.stringify({ type: "error", error: { type, message: "x" } })}\n\n`;

  test("an overload or rate-limit error event before any content is refused; after content it is unknown", () => {
    for (const type of ["overloaded_error", "rate_limit_error"]) {
      const refused = claudeResponseInspector(streamed());
      chunks(refused, `event: message_start\ndata: {}\n\n${error(type)}`);
      expect(refused.outcome(true)).toBe("refused");
      const cut = claudeResponseInspector(streamed());
      chunks(cut, `event: content_block_start\ndata: {}\n\n${error(type)}`);
      expect(cut.outcome(true)).toBe("unknown");
    }
  });

  test("any other stream error, or one without a readable type, is unknown", () => {
    for (const body of [
      error("timeout_error"),
      error("conflict_error"),
      error("api_error"),
      "event: error\ndata: {}\n\n",
      "event: error\ndata: not json\n\n",
    ]) {
      const inspector = claudeResponseInspector(streamed());
      chunks(inspector, `event: message_start\ndata: {}\n\n${body}`);
      expect(inspector.outcome(true)).toBe("unknown");
    }
  });

  test("a stream that ends without a final event is unknown; a plain body is a response once it ends", () => {
    const ended = claudeResponseInspector(streamed());
    chunks(ended, "event: message_start\ndata: {}\n\n");
    expect(ended.outcome(true)).toBe("unknown");
    const plain = claudeResponseInspector(new Response("{}"));
    expect(plain.outcome(true)).toBe("response_received");
    expect(plain.outcome(false)).toBe("unknown");
  });
});

describe("Claude model scope and provider ids", () => {
  test("a core-placed credential reaches every Claude subscription list", () => {
    const catalog = withClaudeConnectionCatalog(
      withClaudeConnectionCatalog(
        testSettings({ claudeSubscriptionEnabled: true }),
        { claude_subscription: { models: [{ upstreamModelId: "claude-sonnet-5" }] } },
        "workspace",
      ),
      { claude_subscription: { models: [{ upstreamModelId: "claude-opus-5-5" }] } },
      "organization",
    );
    const binding = { connectionId: "20000000-0000-4000-8000-000000000003", credentialVersion: 3 };
    const settings = withClaudeCoreConnectionCredential(catalog, "placeholder-bearer", binding);
    const providers = parseModelProvidersJson(settings.modelProvidersJson);
    for (const id of ["workspace-claude-subscription", "organization-claude-subscription"]) {
      const provider = providers.find((candidate) => candidate.id === id);
      expect(provider?.apiKey).toBe("placeholder-bearer");
      expect(provider?.anthropic?.credentialBinding).toEqual(binding);
    }
    // Workspace model policy treats every Claude subscription provider id as
    // one provider, so every id form names all of them.
    for (const modelId of [
      "claude/claude-sonnet-5",
      "workspace-claude-subscription/claude-sonnet-5",
      "organization-claude-subscription/claude-sonnet-5",
    ])
      expect(db.subscriptionCoreClaudeModelPolicyProviderIds(modelId)).toEqual([
        "claude-subscription",
        "workspace-claude-subscription",
        "organization-claude-subscription",
      ]);
    expect(db.subscriptionCoreClaudeModelPolicyProviderIds("supergrok/grok-4")).toEqual([
      "organization-claude-subscription",
    ]);
  });

  test("only the Claude subscription providers of the catalog carry core custody", () => {
    const provider = (id: string, kind: string) => ({
      id,
      kind,
      api: "anthropic-messages",
      apiKey: "sk-ant-api03-fixture",
      baseUrl: "https://api.anthropic.com",
      models: [{ id: `${id}/claude-sonnet-5`, upstreamModelId: "claude-sonnet-5" }],
    });
    const ids = claudeSubscriptionProviderIds({
      modelProvidersJson: JSON.stringify([
        provider("workspace-claude-subscription", "claude-subscription-workspace"),
        provider("organization-claude-subscription", "claude-subscription-organization"),
        provider("organization-anthropic", "anthropic-organization"),
      ]),
    });
    expect([...ids].toSorted()).toEqual([
      "organization-claude-subscription",
      "workspace-claude-subscription",
    ]);
  });

  test("header observations decode against every Claude model of the deployment's catalog", () => {
    const provider = (
      id: string,
      kind: string,
      models: Array<{ id: string; upstreamModelId?: string }>,
    ) => ({
      id,
      kind,
      api: "anthropic-messages",
      apiKey: "sk-ant-api03-fixture",
      baseUrl: "https://api.anthropic.com",
      models,
    });
    const ids = claudeSubscriptionUpstreamModelIds({
      modelProvidersJson: JSON.stringify([
        provider("workspace-claude-subscription", "claude-subscription-workspace", [
          {
            id: "workspace-claude-subscription/claude-sonnet-5",
            upstreamModelId: "claude-sonnet-5",
          },
          { id: "claude-haiku-5" },
        ]),
        provider("organization-claude-subscription", "claude-subscription-organization", [
          {
            id: "organization-claude-subscription/claude-sonnet-5",
            upstreamModelId: "claude-sonnet-5",
          },
          {
            id: "organization-claude-subscription/claude-opus-5-5",
            upstreamModelId: "claude-opus-5-5",
          },
        ]),
        provider("organization-anthropic", "anthropic-organization", [
          { id: "organization-anthropic/claude-api-only", upstreamModelId: "claude-api-only" },
        ]),
      ]),
    });
    // Both Claude subscription kinds, the model id when no upstream id is
    // set, each model once, and no other provider's models.
    expect(ids.toSorted()).toEqual(["claude-haiku-5", "claude-opus-5-5", "claude-sonnet-5"]);
  });
});

test("a core-placed Claude turn is the turn's placement for attribution, checkpoints and revalidation", async () => {
  const core: SubscriptionCoreTurn = {
    identity,
    connectionId: "connection-core",
    placedRefreshGeneration: 4,
    personal: false,
  };
  const providerTurn = {
    codexSubscriptionCore: null,
    xaiSubscriptionCore: null,
    claudeSubscriptionCore: core,
  };
  expect(subscriptionCoreTurnOf(providerTurn)).toBe(core);
  expect(placedSubscriptionCore(providerTurn)).toMatchObject({ core, provider: { id: "claude" } });
  // The legacy connection check never receives a core connection id.
  const legacyCheck = spy(db, "assertModelConnectionAllowsTurn");
  await assertTurnModelConnection({} as db.Database, providerTurn, {
    workspaceId: "workspace-1",
    subjectId: "user:owner",
    modelId: PRODUCT_MODEL,
    codexCredentialId: null,
    xaiCredentialId: null,
  } as never);
  expect(legacyCheck).not.toHaveBeenCalled();
});

describe("Claude custody edge paths on the core", () => {
  test("the settings credential keeps the account identity with the placeholder bearer only", () => {
    const accountIdentity = {
      accountUuid: "10000000-0000-4000-8000-000000000001",
      deviceId: "a".repeat(64),
    };
    const live = {
      credential: {
        version: 1,
        token: "sk-ant-oat01-live-secret",
        identity: accountIdentity,
        oauth: {
          refreshToken: "refresh-secret",
          expiresAt: "2026-10-12T00:00:00.000Z",
          scopes: ["user:inference"],
        },
      } as unknown as db.SubscriptionCoreClaudeTokenSnapshot["credential"],
      credentialVersion: 7,
    } as db.SubscriptionCoreClaudeTokenSnapshot;
    const connectionId = "20000000-0000-4000-8000-000000000002";
    const serialized = claudeCoreSettingsCredential(live, connectionId);
    expect(JSON.parse(serialized)).toEqual({
      version: 1,
      token: claudeCoreSettingsPlaceholderToken(connectionId, 7),
      identity: accountIdentity,
    });
    expect(JSON.parse(serialized).token).toStartWith(CLAUDE_CORE_SETTINGS_PLACEHOLDER_TOKEN);
    expect(serialized).not.toContain("live-secret");
    expect(serialized).not.toContain("refresh-secret");
    const settings = withClaudeConnectionCredential(
      withClaudeConnectionCatalog(
        testSettings({ claudeSubscriptionEnabled: true }),
        { claude_subscription: { models: [{ upstreamModelId: "claude-opus-5-5" }] } },
        "organization",
      ),
      "claude_subscription",
      serialized,
      "organization",
      { connectionId, credentialVersion: 7 },
    );
    // The settings accept it as a strict Claude subscription credential and
    // map only the placeholder bearer and the account identity.
    const parsed = parseModelProvidersJson(settings.modelProvidersJson);
    const mapped = parsed.find((provider) => provider.id === "organization-claude-subscription");
    expect(mapped?.apiKey).toBe(claudeCoreSettingsPlaceholderToken(connectionId, 7));
    expect(mapped?.anthropic?.identity).toEqual(accountIdentity);
    expect(mapped?.anthropic?.credentialBinding).toEqual({
      connectionId,
      credentialVersion: 7,
    });
    const providers = JSON.stringify(parsed);
    expect(providers).not.toContain("live-secret");
    expect(providers).not.toContain("refresh-secret");
  });

  test("connections without an account UUID keep separate web-search scopes on the core", () => {
    // A setup-token account has no UUID, so a stored hosted search is scoped
    // by the settings' key: one shared placeholder would replay one
    // account's encrypted results to another, which Anthropic rejects.
    const scopeOf = (connectionId: string, credentialVersion: number) => {
      const snapshot = {
        credential: {
          version: 1,
          token: "sk-ant-oat01-live-secret",
          identity: { accountUuid: "", deviceId: "b".repeat(64) },
        },
        credentialVersion,
      } as unknown as db.SubscriptionCoreClaudeTokenSnapshot;
      const settings = withClaudeConnectionCredential(
        withClaudeConnectionCatalog(
          testSettings({ claudeSubscriptionEnabled: true }),
          { claude_subscription: { models: [{ upstreamModelId: "claude-opus-5-5" }] } },
          "organization",
        ),
        "claude_subscription",
        claudeCoreSettingsCredential(snapshot, connectionId),
        "organization",
        { connectionId, credentialVersion },
      );
      const mapped = parseModelProvidersJson(settings.modelProvidersJson).find(
        (provider) => provider.id === "organization-claude-subscription",
      )!;
      return anthropicSearchAccountScope(mapped);
    };
    const a = "20000000-0000-4000-8000-00000000000a";
    const b = "20000000-0000-4000-8000-00000000000b";
    expect(scopeOf(a, 3)).toStartWith("credential:");
    // Different connections never share a scope, so a search from one reaches
    // the other as readable facts (the runtime's cross-account replay).
    expect(scopeOf(a, 3)).not.toBe(scopeOf(b, 3));
    // The same connection at the same version replays natively.
    expect(scopeOf(a, 3)).toBe(scopeOf(a, 3));
    // A refresh, like a rotated live token on the legacy path, only costs a
    // readable replay.
    expect(scopeOf(a, 4)).not.toBe(scopeOf(a, 3));
  });

  const claudeProvider: ResolvedModelProvider = {
    id: PROVIDER_ID,
    label: "Claude",
    kind: "api-key",
    api: "anthropic-messages",
    wireProfile: "openai",
    builtin: false,
    baseUrl: "https://api.anthropic.com/v1",
    apiKey: "sk-ant-oat01-opengeni-core-custody-only",
    credentialSource: { kind: "deployment", mechanism: "api_key" },
    billing: { upstreamPayer: "deployment", metering: "external" },
  };
  const message = (id: string, text: string, stop: string) => ({
    id,
    type: "message",
    role: "assistant",
    content: [{ type: "text", text }],
    stop_reason: stop,
    usage: { input_tokens: 10, output_tokens: 5 },
  });
  const streamed = (id: string, text: string, stop: string) =>
    sse(
      [
        "message_start",
        {
          type: "message_start",
          message: { ...message(id, "", ""), content: [], stop_reason: null },
        },
      ],
      [
        "content_block_start",
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      ],
      [
        "content_block_delta",
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
      ],
      ["content_block_stop", { type: "content_block_stop", index: 0 }],
      [
        "message_delta",
        { type: "message_delta", delta: { stop_reason: stop }, usage: { output_tokens: 5 } },
      ],
      ["message_stop", { type: "message_stop" }],
    );
  const modelRequest = {
    input: "Search",
    systemInstructions: "Instructions",
    modelSettings: {},
    tools: [],
    handoffs: [],
    outputType: "text",
    tracing: false,
  } as never;
  // The production subscription provider: OAuth auth with the settings'
  // placeholder bearer (`claudeCoreSettingsCredential`).
  const oauthProvider: ResolvedModelProvider = {
    ...claudeProvider,
    apiKey: claudeCoreSettingsPlaceholderToken("20000000-0000-4000-8000-000000000002", 4),
    anthropic: {
      auth: "oauth",
      identity: { accountUuid: "10000000-0000-4000-8000-000000000001", deviceId: "a".repeat(64) },
      cacheTtl: "5m",
      maxOutputTokens: 32000,
      streamIdleTimeoutMs: 600000,
    },
  };
  function model(
    placed: ReturnType<typeof placedCore>,
    responses: Array<() => Response>,
    provider: ResolvedModelProvider = claudeProvider,
  ) {
    let call = 0;
    let sequence = 0;
    const sent: Headers[] = [];
    const fetcher = instrumentedModelFetch(PROVIDER_ID, (async (
      _url: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      sent.push(new Headers(init?.headers));
      const next = responses[call++];
      if (!next) throw new Error("unexpected provider call");
      return next();
    }) as typeof fetch);
    const claude = new AnthropicMessagesModel(provider, "claude-sonnet-5", fetcher);
    const custody = <T>(fn: () => Promise<T>) =>
      withClaudeUsageObserver(
        () => undefined,
        fn,
        claudeCoreRequestPreparer({
          authorization: placed.authorization,
          lane: placed.core.requests!,
          mainLane: true,
          nextRequestId: () => `attempt-1:1:1:claude:${++sequence}`,
          providerIds: new Set([PROVIDER_ID]),
        }),
      );
    return { claude, custody, calls: () => call, sent };
  }

  test("an OAuth subscription request and its continuation leave with the live bearer, never the placeholder", async () => {
    const placed = placedCore();
    const { claude, custody, calls, sent } = model(
      placed,
      [
        () => Response.json(message("msg_1", "Searching.", "pause_turn")),
        () => Response.json(message("msg_2", "Done.", "end_turn")),
      ],
      oauthProvider,
    );
    await custody(() => claude.getResponse(modelRequest));
    expect(calls()).toBe(2);
    expect(sent).toHaveLength(2);
    for (const headers of sent) {
      expect(headers.get("authorization")).toBe("Bearer sk-ant-oat01-core");
      expect(headers.get("x-api-key")).toBeNull();
      expect(headers.get("anthropic-beta")).toContain("oauth-2025-04-20");
      expect([...headers.values()].join("\n")).not.toContain(
        CLAUDE_CORE_SETTINGS_PLACEHOLDER_TOKEN,
      );
    }
  });

  test("a paused search continues as its own reservation; both settle once at the checkpoint", async () => {
    const placed = placedCore();
    const { claude, custody, calls } = model(placed, [
      () => Response.json(message("msg_1", "Searching.", "pause_turn")),
      () => Response.json(message("msg_2", "Done.", "end_turn")),
    ]);
    await custody(() => claude.getResponse(modelRequest));
    expect(calls()).toBe(2);
    expect(placed.order).toEqual([
      "reserve:attempt-1:1:1:claude:1:1",
      "reserve:attempt-1:1:1:claude:2:1",
    ]);
    expect(placed.core.requests!.canRecover()).toBe(false);
    await placed.core.requests!.checkpoint();
    expect(placed.order.slice(2)).toEqual([
      "settle:operation-1:response_received",
      "settle:operation-2:response_received",
    ]);
    expect(placed.core.requests!.canRecover()).toBe(true);
    expect(placed.core.requests!.hasUnknownOutcome()).toBe(false);
  });

  test("a streamed paused search continues the same way", async () => {
    const placed = placedCore();
    const { claude, custody, calls } = model(placed, [
      () => streamed("msg_1", "Searching.", "pause_turn"),
      () => streamed("msg_2", "Done.", "end_turn"),
    ]);
    await custody(async () => {
      for await (const _event of claude.getStreamedResponse(modelRequest));
    });
    expect(calls()).toBe(2);
    await placed.core.requests!.checkpoint();
    expect(placed.order.filter((step) => step.startsWith("settle:"))).toEqual([
      "settle:operation-1:response_received",
      "settle:operation-2:response_received",
    ]);
    expect(placed.core.requests!.canRecover()).toBe(true);
  });

  test("no further request is admitted after a response without its final event", async () => {
    const placed = placedCore();
    const first = send(placed, [
      () =>
        sse(
          ["message_start", { type: "message_start" }],
          ["content_block_start", { type: "content_block_start", index: 0 }],
        ),
    ]);
    await (await first.response).text();
    expect(placed.core.requests!.hasUnknownOutcome()).toBe(true);
    const second = send(placed, [answered], { prefix: "attempt-1:1:1:claude:next" });
    await expect(second.response).rejects.toMatchObject({
      code: "subscription_core_request_outcome_unknown",
    });
    expect(second.calls()).toBe(0);
  });

  // The continuation rule only admits a further reservation once every
  // pending request has its response: Claude's main lane stays sequential.
  test("a request still waiting for its response blocks the next reservation", async () => {
    const placed = placedCore();
    const lane = placed.core.requests!;
    await lane.reserve({ requestId: "attempt-1:1:1:claude:1", transportAttempt: 1 });
    await expect(
      lane.reserve({ requestId: "attempt-1:1:1:claude:2", transportAttempt: 1 }),
    ).rejects.toMatchObject({ code: "subscription_core_request_outcome_unknown" });
    expect(placed.order).toEqual(["reserve:attempt-1:1:1:claude:1:1"]);
  });

  test("after a response, a second request in flight blocks a third; the checkpoint settles both once", async () => {
    const placed = placedCore();
    const lane = placed.core.requests!;
    const first = { requestId: "attempt-1:1:1:claude:1", transportAttempt: 1 };
    const second = { requestId: "attempt-1:1:1:claude:2", transportAttempt: 1 };
    await lane.reserve(first);
    await lane.observe({ ...first, outcome: "response_received" });
    await lane.reserve(second);
    await expect(
      lane.reserve({ requestId: "attempt-1:1:1:claude:3", transportAttempt: 1 }),
    ).rejects.toMatchObject({ code: "subscription_core_request_outcome_unknown" });
    expect(placed.order.filter((step) => step.startsWith("reserve:"))).toHaveLength(2);
    await lane.observe({ ...second, outcome: "response_received" });
    await lane.checkpoint();
    await lane.checkpoint();
    expect(placed.order.filter((step) => step.startsWith("settle:"))).toEqual([
      "settle:operation-1:response_received",
      "settle:operation-2:response_received",
    ]);
    expect(lane.canRecover()).toBe(true);
  });

  describe("a response in durable history settles with the next reservation", () => {
    const request = (n: number) => ({ requestId: `request-${n}`, transportAttempt: 1 });
    const lane = (reserve?: () => Promise<void>, settle?: () => Promise<void>) => {
      const reserved: unknown[] = [];
      const settled: string[] = [];
      const requests = createCoreSubscriptionRequests({
        reserve: async (sent) => {
          reserved.push(sent.answeredOperationIds ?? []);
          await reserve?.();
          return { operationId: `operation-${sent.requestId}` };
        },
        settle: async ({ operationId }) => {
          await settle?.();
          settled.push(operationId);
        },
        displayName: "Claude",
        outcomeUnknown: () => new Error("unknown outcome"),
        isOutcomeUnknown: () => false,
        continuesAfterResponse: true,
      });
      return { requests, reserved, settled };
    };
    const answer = async (requests: ReturnType<typeof lane>["requests"], n: number) => {
      await requests.reserve(request(n));
      await requests.observe({ ...request(n), outcome: "response_received" });
    };

    test("once, in the reservation, and without a write of its own", async () => {
      const { requests, reserved, settled } = lane();
      await answer(requests, 1);
      requests.settleAnsweredWithNextRequest();
      expect(requests.canRecover()).toBe(false);
      await answer(requests, 2);
      expect(reserved).toEqual([[], ["operation-request-1"]]);
      await requests.checkpoint();
      expect(settled).toEqual(["operation-request-2"]);
      expect(requests.canRecover()).toBe(true);
    });

    test("not while its history is still being written: a continuation leaves it reserved", async () => {
      const { requests, reserved, settled } = lane();
      await answer(requests, 1);
      await answer(requests, 2);
      expect(reserved).toEqual([[], []]);
      requests.settleAnsweredWithNextRequest();
      await requests.reserve(request(3));
      expect(reserved[2]).toEqual(["operation-request-1", "operation-request-2"]);
      expect(settled).toEqual([]);
    });

    test("not for a request still waiting for its response", async () => {
      const { requests, reserved } = lane();
      await answer(requests, 1);
      await requests.reserve(request(2));
      requests.settleAnsweredWithNextRequest();
      await expect(requests.reserve(request(3))).rejects.toThrow("unknown outcome");
      expect(reserved).toHaveLength(2);
    });

    test("on its own when that reservation is refused", async () => {
      let refuse = false;
      const { requests, settled } = lane(async () => {
        if (refuse) throw new Error("refused");
      });
      await answer(requests, 1);
      requests.settleAnsweredWithNextRequest();
      refuse = true;
      await expect(requests.reserve(request(2))).rejects.toThrow("refused");
      expect(settled).toEqual(["operation-request-1"]);
      expect(requests.canRecover()).toBe(true);
    });

    test("not when a reservation is refused before its history is written", async () => {
      let refuse = false;
      const { requests, settled } = lane(async () => {
        if (refuse) throw new Error("refused");
      });
      await answer(requests, 1);
      refuse = true;
      await expect(requests.reserve(request(2))).rejects.toThrow("refused");
      expect(settled).toEqual([]);
      expect(requests.canRecover()).toBe(false);
    });

    test("later, at the checkpoint, when that write fails: the refusal stays the reported error", async () => {
      let broken = false;
      const fail = async () => {
        if (broken) throw new Error("settle write failed");
      };
      const { requests, settled } = lane(async () => {
        if (broken) throw new Error("refused");
      }, fail);
      await answer(requests, 1);
      requests.settleAnsweredWithNextRequest();
      broken = true;
      await expect(requests.reserve(request(2))).rejects.toThrow("refused");
      expect(requests.canRecover()).toBe(false);
      broken = false;
      await requests.checkpoint();
      expect(settled).toEqual(["operation-request-1"]);
      expect(requests.canRecover()).toBe(true);
    });
  });

  test("the session-title lane never continues after a response", async () => {
    const placed = placedCore();
    const lane = placed.core.titleRequests!;
    const first = { requestId: "attempt-1:1:1:claude:title:1", transportAttempt: 1 };
    await lane.reserve(first);
    await lane.observe({ ...first, outcome: "response_received" });
    await expect(
      lane.reserve({ requestId: "attempt-1:1:1:claude:title:2", transportAttempt: 1 }),
    ).rejects.toMatchObject({ code: "subscription_core_request_outcome_unknown" });
  });

  test("a refused request whose settle write failed blocks the next reservation", async () => {
    const lane = createCoreSubscriptionRequests({
      reserve: async () => ({ operationId: "operation-1" }),
      settle: async () => {
        throw new Error("settle write failed");
      },
      displayName: "Claude",
      outcomeUnknown: () =>
        Object.assign(new Error("unknown"), { code: "subscription_core_request_outcome_unknown" }),
      isOutcomeUnknown: () => false,
      continuesAfterResponse: true,
    });
    const refused = { requestId: "attempt-1:1:1:claude:1", transportAttempt: 1 };
    await lane.reserve(refused);
    await expect(lane.observe({ ...refused, outcome: "refused" })).rejects.toThrow(
      "settle write failed",
    );
    await expect(
      lane.reserve({ requestId: "attempt-1:1:1:claude:2", transportAttempt: 1 }),
    ).rejects.toMatchObject({ code: "subscription_core_request_outcome_unknown" });
    expect(lane.canRecover()).toBe(false);
  });

  test("a body cancelled before its final event, or a read error, settles unknown", async () => {
    const cancelled = placedCore();
    const sent = send(cancelled, [
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("event: message_start\ndata: {}\n\n"));
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        ),
    ]);
    const body = (await sent.response).body!.getReader();
    await body.read();
    await body.cancel();
    expect(cancelled.order.at(-1)).toBe("settle:operation-1:unknown");
    expect(cancelled.core.requests!.hasUnknownOutcome()).toBe(true);

    const broken = placedCore();
    const failing = send(broken, [
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("event: message_start\ndata: {}\n\n"));
              controller.error(new Error("socket reset"));
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        ),
    ]);
    await expect((await failing.response).text()).rejects.toThrow("socket reset");
    expect(broken.order.at(-1)).toBe("settle:operation-1:unknown");
  });

  test("a renewal that fails cancels the refused body, surfaces the error and reserves nothing more", async () => {
    const placed = placedCore();
    spyOn(placed.authorization, "renewAfterUnauthorized").mockRejectedValue(
      new Error("refresh failed"),
    );
    let cancelled = false;
    const sent = send(placed, [
      () =>
        new Response(
          new ReadableStream({
            cancel() {
              cancelled = true;
            },
          }),
          { status: 401 },
        ),
    ]);
    await expect(sent.response).rejects.toThrow("refresh failed");
    expect(cancelled).toBe(true);
    expect(sent.calls()).toBe(1);
    expect(placed.order).toEqual([
      "reserve:attempt-1:1:1:claude:1:1",
      "settle:operation-1:refused",
    ]);
  });
});
