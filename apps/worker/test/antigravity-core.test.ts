import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import {
  AntigravitySubscriptionReloginRequired,
  antigravitySubscriptionRequestStorage,
  antigravityWire,
} from "@opengeni/antigravity-subscription";
import {
  resolveTurnExecutionPolicyV1,
  withAntigravitySubscriptionCatalogProvider,
} from "@opengeni/config";
import * as db from "@opengeni/db";
import * as events from "@opengeni/events";
import {
  CompactionProviderResponseError,
  ToolCallError,
  resolveTurnModel,
} from "@opengeni/runtime";
import { planSubscriptionCoreRefusal } from "@opengeni/subscriptions";
import { testSettings } from "@opengeni/testing/settings";
import { XaiSubscriptionStreamInterruptedError } from "@opengeni/xai-subscription";
import {
  turnExecutionPolicyBillingIdentity,
  turnExecutionPolicyOwnFunding,
} from "../src/activities/agent-turn/admission";
import {
  antigravityRequestContexts,
  selectAntigravityTurnCapacity,
} from "../src/activities/agent-turn/antigravity-core";
import type { CapacityPhaseDeps } from "../src/activities/agent-turn/codex-capacity";
import { createTurnCredentialLeases } from "../src/activities/agent-turn/credential-leases";
import { classifyAntigravityProviderError } from "../src/activities/agent-turn/errors/provider-errors";
import { shouldRecoverCompactionProviderFailure } from "../src/activities/agent-turn/errors/compaction-recovery";
import { ownInterruptedCoreRequestRecovery } from "../src/activities/agent-turn/failure-settlement/interrupted-response";
import { settleTurnFailure } from "../src/activities/agent-turn/failure-settlement/settle";
import { finalizeTurnAttempt } from "../src/activities/agent-turn/finalization";
import { settleAnsweredWithNextSubscriptionRequest } from "../src/activities/agent-turn/subscription-core-placed";
import {
  claimServingAttempt,
  servingCatalog,
} from "../src/activities/agent-turn/subscription-serving-claim";
import {
  createTurnContext,
  subscriptionCoreTurnOf,
} from "../src/activities/agent-turn/turn-context";
import * as parentWake from "../src/activities/parent-wake";
import { withSessionTitleCustody } from "../src/activities/session-title-custody";
import { evaluateCoreBlockedTurn } from "../src/activities/subscription-core-codex-waits";
import {
  ANTIGRAVITY_CORE_WAIT_BINDING,
  subscriptionCoreWaitBindings,
} from "../src/activities/subscription-core-wait-bindings";

const productModelId = "antigravity/gemini-3-flash";
const connectionId = "personal-connection";
const provider = db.SUBSCRIPTION_CORE_ANTIGRAVITY;
const settings = withAntigravitySubscriptionCatalogProvider({
  ...testSettings(),
  antigravitySubscriptionEnabled: true,
  antigravitySubscriptionModels: ["gemini-3-flash"],
  antigravityClientVersion: "1.2.3",
  antigravityClientBuild: "1000000001",
});

/** Stands in for the network: the CLI's calls before a turn get fixture answers, and `reply`
 * answers each generate request (counted from 1). Returns the mock of the generate requests. */
function mockWire(reply: (call: number) => Response) {
  const generate = mock((call: number) => reply(call));
  let calls = 0;
  spyOn(antigravityWire, "request").mockImplementation(async (request) => {
    if (request.url.includes("streamGenerateContent")) return generate(++calls);
    if (request.url.endsWith("fetchAvailableModels"))
      return Response.json({
        models: { "gemini-3-flash": { model: "MODEL_PLACEHOLDER_M1", maxOutputTokens: 4096 } },
      });
    return Response.json({});
  });
  return generate;
}
const sse = (value: unknown) =>
  new Response(`data: ${JSON.stringify(value)}\r\n\r\n`, {
    headers: { "content-type": "text/event-stream" },
  });
const policy = resolveTurnExecutionPolicyV1(settings, {
  modelId: productModelId,
  requestedModelId: null,
  modelSource: "session",
  reasoningEffort: "medium",
  reasoningSource: "session",
});
const membership = "00000000-0000-4000-8000-000000000001";
const identity: db.SubscriptionCoreTurnIdentity = {
  accountId: "account",
  workspaceId: "workspace",
  sessionId: "session",
  turnId: "turn",
  sessionOwnerSubjectId: "user:owner",
  sessionOwnerMembershipId: membership,
  initiatingHumanSubjectId: "user:owner",
  acceptedAuthorityV2: {
    version: 2,
    personal: [{ provider: "antigravity", ownerMembershipId: membership, authorityGeneration: 2 }],
  },
};
const execution = { attemptId: "attempt", executionGeneration: 3 };
const ref = { connectionId, holderId: "antigravity-turn:workflow:turn:attempt", generation: 3 };
const observed = new Proxy(
  {},
  { get: () => () => undefined },
) as CapacityPhaseDeps["observability"];
const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
  mock.restore();
});

// Only the repository is scripted. Exercise the real billing, lease, request,
// wait, revalidation and failure-settlement steps without credentials or I/O.
function fixture(source = "user") {
  const context = createTurnContext({ settings, cancellationRequestedAt: null });
  const database = {} as db.Database;
  const billing = turnExecutionPolicyBillingIdentity(policy);
  const own = turnExecutionPolicyOwnFunding(policy, {
    chargesOpenGeniCredits: false,
    providerKind: "antigravity-subscription",
  });
  const leases = createTurnCredentialLeases({
    db: database,
    observability: observed,
    accountId: identity.accountId,
    workspaceId: identity.workspaceId,
    codexWorkspaceKey: "fixture",
    getTurnId: () => identity.turnId,
    getSessionId: () => identity.sessionId,
  });
  cleanups.push(() => leases.antigravity.stopHeartbeat());
  const settle = mock(async (_value: unknown) => true);
  const deps = {
    ...context,
    settings,
    db: database,
    bus: {},
    observability: observed,
    leases,
    input: { ...identity, ...execution, workflowId: "workflow", workflowRunId: "run" },
    attempt: {
      ...context.attempt,
      ...execution,
      turnId: identity.turnId,
      triggerEventId: "trigger",
      dispatchId: "dispatch",
      modelRequestStarted: true,
      triggerType: "user",
    },
    turn: { id: identity.turnId, source, sandboxBackend: "none" },
    session: {},
    billingState: {
      ...context.billingState,
      ...own,
      isAntigravityTurn: true,
      countsTowardTokenCap: billing.countsTowardTokenCap,
      isExternallyBilledTurn: billing.externallyBilled,
      chargesOpenGeniCredits: false,
    },
    turnExecutionPolicy: policy,
    eventing: { ...context.eventing, publish: async () => [], settle, turnStartedPublished: true },
    claimedResult: (result: object) => ({ ...result, turnId: identity.turnId }),
    acknowledgeLostAttemptOwnership: () => {},
    acknowledgeRecoveryQuiescence: () => {},
  } as unknown as CapacityPhaseDeps;
  const read = spyOn(db, "readSubscriptionCoreTurnIdentity").mockResolvedValue(identity);
  const place = mock(async (..._args: unknown[]): Promise<unknown> => ({
    kind: "run",
    connectionId,
    personal: true,
    refreshGeneration: 4,
  }));
  const evaluate = mock(async (..._args: unknown[]): Promise<unknown> => ({
    kind: "run",
    connectionId,
  }));
  const count = mock(async () => 1);
  const recordQuota = mock(async (..._args: unknown[]) => true);
  const turns = spyOn(db, "subscriptionCoreTurns").mockReturnValue({
    placeSubscriptionCoreTurn: place,
    recoverSubscriptionCoreConnectionHealth: async () => 0,
    evaluateSubscriptionCorePlacement: evaluate,
    countSubscriptionCoreTurnRefusals: count,
    recordSubscriptionCoreQuotaObservation: recordQuota,
  } as never);
  const reserve = mock(async (..._args: unknown[]) => ({ operationId: crypto.randomUUID() }));
  const finish = mock(async (..._args: unknown[]) => {});
  const disconnected = mock(async () => false);
  spyOn(db, "subscriptionCoreRequests").mockReturnValue({
    reserveSubscriptionCoreRequest: reserve,
    settleSubscriptionCoreRequest: finish,
    reserveSubscriptionCoreOperationRequest: reserve,
    settleSubscriptionCoreOperationRequest: finish,
    isSubscriptionCoreSourceDisconnected: disconnected,
  } as never);
  const snapshot = { accessToken: "fixture", projectId: "fixture-project", credentialVersion: 4 };
  const refresh = mock(async () => ({ ...snapshot, credentialVersion: 5 }));
  const resolver = spyOn(db, "buildSubscriptionCoreAntigravityTokenResolver").mockReturnValue({
    getToken: async () => snapshot,
    refresh,
  });
  const contexts = () =>
    antigravityRequestContexts({
      settings,
      db: database,
      core: deps.providerTurn.antigravitySubscriptionCore,
      lease: leases.antigravity,
      execution,
      requestIdPrefix: "attempt:3",
    });
  return {
    deps,
    leases,
    settle,
    read,
    place,
    evaluate,
    turns,
    count,
    reserve,
    finish,
    disconnected,
    refresh,
    resolver,
    contexts,
    recordQuota,
  };
}

describe("personal Antigravity capacity", () => {
  test("off by default, unavailable when removed, never switches to a paid or alternate provider", async () => {
    const { deps, read } = fixture();
    const disabled = testSettings();
    expect(disabled.antigravitySubscriptionEnabled).toBe(false);
    for (const changed of [disabled, { ...settings, antigravitySubscriptionModels: [] }]) {
      await expect(selectAntigravityTurnCapacity({ ...deps, settings: changed })).rejects.toThrow();
    }
    expect(deps.billingState).toMatchObject({
      isOwnSubscriptionTurn: true,
      isExternallyBilledTurn: true,
      countsTowardTokenCap: false,
      isByokTurn: false,
    });
    await expect(
      selectAntigravityTurnCapacity({
        ...deps,
        billingState: { ...deps.billingState, chargesOpenGeniCredits: true },
      }),
    ).rejects.toThrow();
    expect(servingCatalog(settings, ["antigravity"])).toEqual([]);
    expect(
      await claimServingAttempt({
        ...identity,
        ...execution,
        db: deps.db,
        settings: { ...settings, subscriptionCrossProviderFailoverEnabled: true },
        acceptedPolicy: policy,
        providerIds: db.subscriptionCoreProviderIds(),
        compactionMode: "portable",
        source: "user",
      }),
    ).toBeNull();
    expect(read).not.toHaveBeenCalled();
  });

  test("no person, no accepted grant, wrong owner or another session's choice cannot place", async () => {
    const { deps, read, place } = fixture();
    for (const next of [
      { ...identity, initiatingHumanSubjectId: null },
      { ...identity, initiatingHumanSubjectId: "user:someone-else" },
      { ...identity, sessionOwnerMembershipId: "other" },
      { ...identity, acceptedAuthorityV2: { version: 2 as const, personal: [] } },
      {
        ...identity,
        acceptedAuthorityV2: {
          version: 2 as const,
          personal: [
            {
              ...identity.acceptedAuthorityV2.personal[0]!,
              sharedSessionChoice: { sessionId: "other", connectionId },
            },
          ],
        },
      },
    ]) {
      read.mockResolvedValue(next);
      await expect(selectAntigravityTurnCapacity(deps)).rejects.toThrow();
    }
    expect(place).not.toHaveBeenCalled();
  });

  test("a shared placement cannot authorize any request", async () => {
    const { deps, contexts, resolver, place } = fixture();
    place.mockResolvedValue({ kind: "run", connectionId, personal: false, refreshGeneration: 4 });
    await selectAntigravityTurnCapacity(deps);
    expect(contexts).toThrow();
    expect(resolver).not.toHaveBeenCalled();
  });

  test("a reconnect rechecks the blocked turn's own authority; removing the model revokes it", async () => {
    const { deps, evaluate } = fixture();
    spyOn(db, "readSubscriptionCoreTurnModel").mockResolvedValue({
      productModelId,
      reasoningLevel: "medium",
    });
    const binding = ANTIGRAVITY_CORE_WAIT_BINDING;
    expect(subscriptionCoreWaitBindings()).toContain(binding);
    const services = { db: deps.db, settings };
    expect(await evaluateCoreBlockedTurn(services, binding, identity)).toEqual({ kind: "run" });
    expect(evaluate).toHaveBeenCalledWith(deps.db, {
      identity,
      productModelId,
      reasoningLevel: "medium",
    });
    expect(
      await evaluateCoreBlockedTurn({ ...services, settings: testSettings() }, binding, identity),
    ).toEqual({ kind: "revoked" });
    expect(evaluate).toHaveBeenCalledTimes(1);
  });

  test("a chat with no capacity parks the same turn on its Antigravity waiter", async () => {
    const { deps, place, evaluate, leases, resolver } = fixture();
    const reset = new Date(Date.now() + 60000);
    const wait = {
      kind: "wait",
      reason: "no_eligible_capacity",
      earliestResetAt: reset,
      healthRetryAt: null,
    };
    place.mockResolvedValue(wait);
    evaluate.mockResolvedValue(wait);
    spyOn(db, "getSessionGoal").mockResolvedValue(null);
    spyOn(db, "resolveWaitingSteer").mockResolvedValue(null);
    spyOn(db, "readSubscriptionCoreTurnModel").mockResolvedValue({
      productModelId,
      reasoningLevel: "medium",
    });
    spyOn(events, "publishDurableSessionEvents").mockResolvedValue(undefined as never);
    const waiter = {
      accountId: identity.accountId,
      workspaceId: identity.workspaceId,
      sessionId: identity.sessionId,
      provider: "antigravity",
      waiterId: "waiter",
      generation: 1,
      blockedTurnId: identity.turnId,
      blockedTurnGeneration: 3,
      wakeRevision: 1,
      observedWakeRevision: 1,
      waitReason: wait.reason,
      resetKind: "authoritative",
      earliestResetAt: reset,
      nextCheckAt: reset,
      refreshAttempt: 0,
      goalId: null,
      goalVersion: null,
      lastWakeReason: "capacity_wait_armed",
    } as db.SubscriptionCoreCodexCapacityWait;
    const arm = spyOn(db, "armSubscriptionCoreCapacityWait").mockResolvedValue({
      action: "waiting",
      waiter,
      events: [],
    });
    spyOn(db, "getSubscriptionCoreCapacityWaitById").mockResolvedValue(waiter);
    const reconcile = spyOn(db, "reconcileSubscriptionCoreCapacityWait").mockResolvedValue({
      action: "waiting",
      waiter,
      events: [],
    });
    expect(await selectAntigravityTurnCapacity(deps)).toMatchObject({
      exit: {
        status: "waiting_capacity",
        turnId: identity.turnId,
        capacityWait: { provider: "antigravity", waiterId: "waiter", generation: 1 },
      },
    });
    expect(arm).toHaveBeenCalledWith(
      deps.db,
      "antigravity",
      expect.objectContaining({
        turnId: identity.turnId,
        attemptId: execution.attemptId,
        waitReason: wait.reason,
        earliestResetAt: reset,
      }),
    );
    expect(reconcile.mock.calls[0]![1]).toMatchObject({
      provider: "antigravity",
      evaluation: { kind: "wait" },
    });
    expect(leases.antigravity.held).toBe(false);
    expect(resolver).not.toHaveBeenCalled();
  });

  test("unavailable compaction preserves its request without parking or using another rail", async () => {
    const { deps, place, settle } = fixture("compaction");
    const arm = spyOn(db, "armSubscriptionCoreCapacityWait");
    place.mockResolvedValue({
      kind: "wait",
      reason: "all_accounts_exhausted",
      earliestResetAt: null,
      healthRetryAt: null,
    });
    expect(await selectAntigravityTurnCapacity(deps)).toEqual({
      exit: { status: "idle", deferredUntilWake: true, turnId: identity.turnId },
    });
    expect(JSON.stringify(settle.mock.calls)).toContain('"requestPreserved":true');
    expect(arm).not.toHaveBeenCalled();
  });
});

describe("Antigravity request custody", () => {
  test("the normal model client refreshes one 401, reports Gemini usage, then releases the warmed binding", async () => {
    const { deps, contexts, reserve, finish, refresh, turns, leases } = fixture();
    await selectAntigravityTurnCapacity(deps);
    const { main } = contexts();
    const network = mockWire((call) =>
      call === 1
        ? new Response(null, { status: 401 })
        : sse({
            response: {
              candidates: [
                { content: { role: "model", parts: [{ text: "done" }] }, finishReason: "STOP" },
              ],
              usageMetadata: {
                promptTokenCount: 80,
                cachedContentTokenCount: 30,
                candidatesTokenCount: 4,
                totalTokenCount: 84,
              },
            },
          }),
    );
    const model = resolveTurnModel(settings, productModelId)!;
    const result = await antigravitySubscriptionRequestStorage.run(
      main,
      async () =>
        await model.client.chat.completions.create({
          model: policy.upstreamModelId,
          messages: [{ role: "user", content: "test" }],
        }),
    );
    expect(result.usage).toMatchObject({
      prompt_tokens: 80,
      completion_tokens: 4,
      total_tokens: 84,
      prompt_tokens_details: { cached_tokens: 30 },
    });
    expect(network).toHaveBeenCalledTimes(2);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(reserve.mock.calls.map((call) => call[3])).toEqual(
      [1, 2].map((transportAttempt) => ({
        ...execution,
        requestId: "attempt:3:antigravity:1",
        transportAttempt,
      })),
    );
    expect(finish).toHaveBeenCalledTimes(1);
    await subscriptionCoreTurnOf(deps.providerTurn)!.requests!.checkpoint();
    expect(finish).toHaveBeenCalledTimes(2);
    const order: string[] = [];
    const touch = mock(async (..._args: unknown[]) => {
      order.push("touch");
      return true;
    });
    turns.mockReturnValue({ touchSubscriptionCoreBinding: touch } as never);
    spyOn(leases.antigravity, "releaseCurrent").mockImplementation(async () => {
      order.push("release");
      return true;
    });
    const context = createTurnContext({ settings, cancellationRequestedAt: null });
    await finalizeTurnAttempt({
      ...context,
      ...deps,
      control: { ...deps.control, activityStatus: "idle", turnMetricOutcome: "completed" },
      activityStarted: performance.now(),
      activitySpan: { end() {} },
      sandboxResumeController: new AbortController(),
      activityContext: { heartbeat() {} },
      machineOpObserver: { drainEvents: () => [] },
      stopLeaseHeartbeat() {},
      turnCompletionMemoryCollector: { schedule() {} },
      noteCancellationRequested() {},
    } as never);
    expect(touch).toHaveBeenCalledWith(deps.db, identity, ref, expect.any(Date));
    expect(order).toEqual(["touch", "release"]);
    expect(leases.antigravity.held).toBe(false);
  });

  test("each physical request carries the exact accepted turn, model and lease; history fences the next tool step", async () => {
    const { deps, contexts, turns, place, reserve, finish, resolver } = fixture();
    expect(await selectAntigravityTurnCapacity(deps)).toEqual({ ok: true });
    expect(turns).toHaveBeenCalledWith(provider);
    expect(place).toHaveBeenCalledWith(deps.db, {
      identity,
      ...execution,
      holderId: ref.holderId,
      productModelId,
      reasoningLevel: policy.reasoningEffort,
      leaseTtlMs: db.ANTIGRAVITY_CREDENTIAL_LEASE_TTL_MS,
    });
    const core = subscriptionCoreTurnOf(deps.providerTurn)!;
    const { main, title } = contexts();
    expect(resolver).toHaveBeenCalledWith(deps.db, settings, identity, ref, {
      modelId: productModelId,
    });
    const operations = new Map<string, string>();
    reserve.mockImplementation(async (...args: unknown[]) => {
      const { requestId, transportAttempt } = args[3] as typeof request;
      const operationId = crypto.randomUUID();
      operations.set(`${requestId}:${transportAttempt}`, operationId);
      return { operationId };
    });
    const operationOf = (sent: { requestId: string; transportAttempt: number }) =>
      operations.get(`${sent.requestId}:${sent.transportAttempt}`);
    const request = { requestId: main.nextRequestId!(), transportAttempt: 1 };
    const auxiliary = { requestId: title.nextRequestId!(), transportAttempt: 1 };
    expect(auxiliary.requestId).not.toBe(request.requestId);
    await main.getToken();
    await main.beforeProviderDispatch(request);
    expect(reserve).toHaveBeenCalledWith(deps.db, identity, ref, { ...request, ...execution });
    await title.refresh();
    await title.beforeProviderDispatch(auxiliary);
    await title.onProviderRequestSettled({ ...auxiliary, outcome: "response_received" });
    expect(core.credentialVersion).toBe(4);
    await main.onProviderRequestSettled({ ...request, outcome: "refused" });
    const retry = { ...request, transportAttempt: 2 };
    await main.refresh();
    await main.beforeProviderDispatch(retry);
    expect(core.credentialVersion).toBe(5);
    await main.onProviderRequestSettled({ ...retry, outcome: "response_received" });
    expect(finish).toHaveBeenCalledTimes(1);
    const toolStep = { ...request, requestId: main.nextRequestId!() };
    await expect(main.beforeProviderDispatch(toolStep)).rejects.toThrow();
    settleAnsweredWithNextSubscriptionRequest(deps.providerTurn);
    // Nothing is written until the next request, whose reservation settles it.
    expect(finish).toHaveBeenCalledTimes(1);
    expect(core.requests!.canRecover()).toBe(false);
    await main.beforeProviderDispatch(toolStep);
    expect(reserve).toHaveBeenLastCalledWith(deps.db, identity, ref, {
      ...toolStep,
      ...execution,
      answeredOperationIds: [operationOf(retry)],
    });
    expect(finish).toHaveBeenCalledTimes(1);
    expect(core.titleRequests!.canRecover()).toBe(false);
    await core.titleRequests!.checkpoint();
    await main.onProviderRequestSettled({ ...toolStep, outcome: "unknown" });
    expect(core.requests!.canRecover()).toBe(false);
    const interrupted = Object.assign(new Error("premature EOF"), {
      code: "antigravity_stream_interrupted",
    });
    expect(shouldRecoverCompactionProviderFailure(interrupted)).toBe(true);
    const options = { displayName: "Antigravity", isCodexTurn: false };
    expect(ownInterruptedCoreRequestRecovery(interrupted, core, options)).toMatchObject({
      code: "provider_unavailable",
      retryable: true,
    });
    // A SuperGrok stream cut before its terminal event follows the same rule.
    const cut = new XaiSubscriptionStreamInterruptedError("request-id");
    expect(
      shouldRecoverCompactionProviderFailure(
        new CompactionProviderResponseError({ code: cut.code }, cut),
      ),
    ).toBe(true);
    expect(ownInterruptedCoreRequestRecovery(cut, core, options)).toMatchObject({
      code: "provider_unavailable",
      retryable: true,
    });
    expect(
      ownInterruptedCoreRequestRecovery(new Error("invalid result"), core, options),
    ).toBeNull();
    await expect(
      main.beforeProviderDispatch({ ...toolStep, requestId: main.nextRequestId!() }),
    ).rejects.toThrow();
  });

  test("the turn's quota summary becomes the account's usage windows, fenced on the bearer that read it", async () => {
    const { deps, contexts, recordQuota } = fixture();
    expect(await selectAntigravityTurnCapacity(deps)).toEqual({ ok: true });
    const { main, title } = contexts();
    expect(title.onQuotaSummary).toBeUndefined();
    const resetAt = new Date(Date.now() + 3_600_000).toISOString();
    const summary = {
      groups: [
        {
          buckets: [
            { bucketId: "gemini-5h", remainingFraction: 0.4, resetTime: resetAt },
            { bucketId: "gemini-weekly", remainingFraction: 0.75, resetTime: resetAt },
          ],
        },
      ],
    };
    // No bearer read yet: nothing to fence the reading on, so nothing is stored.
    await main.onQuotaSummary!(summary);
    expect(recordQuota).not.toHaveBeenCalled();
    await main.getToken();
    await main.onQuotaSummary!(summary);
    expect(recordQuota).toHaveBeenCalledTimes(1);
    const [, recordedIdentity, recordedRef, quota] = recordQuota.mock.calls[0]!;
    expect(recordedIdentity).toEqual(identity);
    expect(recordedRef).toMatchObject({ connectionId });
    expect(quota).toMatchObject({
      observedRefreshGeneration: 4,
      source: "usage_endpoint",
      exhaustedUntil: null,
      windows: [
        { id: "five_hour", usedPercent: 60, resetsAt: Date.parse(resetAt), status: "ok" },
        { id: "seven_day", usedPercent: 25, resetsAt: Date.parse(resetAt), status: "ok" },
      ],
    });
    await main.onQuotaSummary!({ groups: [] });
    expect(recordQuota).toHaveBeenCalledTimes(1);
  });

  test("an incomplete Gemini stream recovers only this attempt's settled interruption", async () => {
    const { deps, contexts, finish } = fixture();
    await selectAntigravityTurnCapacity(deps);
    const { main } = contexts();
    const part = {
      response: { candidates: [{ content: { role: "model", parts: [{ text: "partial" }] } }] },
    };
    mockWire(() => sse(part));
    const model = resolveTurnModel(settings, productModelId)!;
    const error = await antigravitySubscriptionRequestStorage.run(main, async () => {
      try {
        const stream = await model.client.chat.completions.create({
          model: policy.upstreamModelId,
          stream: true,
          messages: [{ role: "user", content: "test" }],
        });
        for await (const chunk of stream) void chunk;
      } catch (failure) {
        return failure;
      }
      throw new Error("An incomplete response was accepted");
    });
    const core = subscriptionCoreTurnOf(deps.providerTurn)!;
    expect(finish).toHaveBeenCalledTimes(1);
    expect(core.requests!.unknownIsOwnAndSettled()).toBe(true);
    expect(
      ownInterruptedCoreRequestRecovery(error, core, {
        displayName: "Antigravity",
        isCodexTurn: false,
      }),
    ).toMatchObject({ code: "provider_unavailable", retryable: true });
  });

  test("an unresolved earlier generation never authorizes replay", async () => {
    const { deps, contexts, reserve } = fixture();
    await selectAntigravityTurnCapacity(deps);
    const { main } = contexts();
    await main.getToken();
    const refusal = provider.errors.requestOutcomeUnknown();
    reserve.mockRejectedValueOnce(refusal);
    await expect(
      main.beforeProviderDispatch({ requestId: "r", transportAttempt: 1 }),
    ).rejects.toThrow();
    const core = subscriptionCoreTurnOf(deps.providerTurn)!;
    expect(core.requests!.admissionRefused()).toBe(true);
    expect(
      ownInterruptedCoreRequestRecovery(refusal, core, {
        displayName: "Antigravity",
        isCodexTurn: false,
      }),
    ).toBeNull();
  });

  test("disconnect stops refresh and a stale reservation fences the whole attempt", async () => {
    const { deps, contexts, disconnected, refresh, leases, reserve } = fixture();
    await selectAntigravityTurnCapacity(deps);
    const { main } = contexts();
    disconnected.mockResolvedValueOnce(true);
    await expect(main.refresh()).rejects.toMatchObject({
      code: "subscription_core_source_disconnected",
    });
    expect(refresh).not.toHaveBeenCalled();
    await main.getToken();
    reserve.mockRejectedValueOnce(provider.errors.leaseLost());
    await expect(
      main.beforeProviderDispatch({ requestId: "r", transportAttempt: 1 }),
    ).rejects.toThrow();
    expect(leases.servingLost()).toBe(true);
    await expect(main.getToken()).rejects.toThrow();
  });

  test("independent title retains the exact source turn, operation lease and live model entitlement", async () => {
    const { deps, reserve, finish } = fixture();
    const acquire = mock(async () => ({ kind: "acquired" }));
    const release = mock(async () => {});
    spyOn(db, "subscriptionCoreOperations").mockReturnValue({
      acquireSubscriptionCoreOperationLease: acquire,
      releaseSubscriptionCoreOperationLease: release,
      renewSubscriptionCoreOperationLease: async () => true,
    } as never);
    spyOn(db, "renewSessionTitleOperation").mockResolvedValue(true as never);
    const load = mock(async () => ({
      credential: { accessToken: "fixture", projectId: "fixture-project" },
      providerAccountId: "personal",
      providerState: { modelIds: [productModelId] },
    }));
    spyOn(db, "subscriptionCoreOperationConnections").mockReturnValue({
      buildSubscriptionCoreConnectionTokenResolver: () => ({ getToken: load, refresh: load }),
    } as never);
    const operation = {
      ...identity,
      id: "title",
      provider: "antigravity",
      connectionId,
      sourceTurnId: identity.turnId,
      sourceAttemptId: execution.attemptId,
      holderId: "holder",
      generation: 2,
    } as unknown as db.SessionTitleOperation;
    const input = {
      operation,
      db: deps.db,
      settings,
      productModelId,
      providerId: policy.providerId,
      upstreamModelId: policy.upstreamModelId,
      reasoningLevel: policy.reasoningEffort,
      onCleanupError: () => {},
      onQuotaRecovered: async () => {},
    };
    await withSessionTitleCustody(input, async (next, lane) => {
      expect(next.openaiMaxRetries).toBe(0);
      const title = antigravitySubscriptionRequestStorage.getStore()!;
      expect(title.turnId).toBe(identity.turnId);
      const request = { requestId: title.nextRequestId!(), transportAttempt: 1 };
      await title.getToken();
      await title.beforeProviderDispatch(request);
      await title.onProviderRequestSettled({ ...request, outcome: "response_received" });
      expect(finish).not.toHaveBeenCalled();
      await lane!.checkpoint();
      load.mockResolvedValueOnce({ ...(await load()), providerState: { modelIds: [] } });
      await expect(title.refresh()).rejects.toThrow();
    });
    const scope = { kind: "turn", identity };
    const opRef = {
      operationId: "title",
      operationKind: "session_title",
      attemptId: execution.attemptId,
      holderId: "holder",
      generation: 2,
      connectionId,
    };
    expect(acquire).toHaveBeenCalledWith(deps.db, scope, opRef);
    expect(reserve).toHaveBeenCalledWith(deps.db, scope, opRef, connectionId, {
      requestId: "session-title:title:2:1",
      transportAttempt: 1,
    });
    expect(finish).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledWith(deps.db, scope, opRef);
    const run = mock(async () => {});
    await expect(
      withSessionTitleCustody({ ...input, operation: { ...operation, connectionId: null } }, run),
    ).rejects.toThrow();
    expect(run).not.toHaveBeenCalled();
  });
});

const marked = (status: number, delay?: string, quotaReset?: number) =>
  Object.assign(new Error("model refusal"), {
    status,
    headers: new Headers({
      "x-opengeni-antigravity-subscription": "1",
      ...(delay ? { "retry-after": delay } : {}),
      ...(quotaReset ? { "x-opengeni-antigravity-quota-reset": String(quotaReset) } : {}),
    }),
  });

describe("Antigravity refusal settlement", () => {
  test("a usage-limit refusal without a retry time waits for the spent bucket's reset, not the fallback hour", () => {
    const now = Date.now();
    const reset = now + 3 * 60 * 60_000;
    const limit = "Google Antigravity has reached its current usage limit.";
    const refused = (quotaReset?: number) =>
      Object.assign(marked(429, undefined, quotaReset), { message: limit });
    expect(classifyAntigravityProviderError(refused(reset))).toEqual({
      kind: "exhausted",
      resetAt: reset,
    });
    const input = { now, refreshGeneration: 4, renewable: true, refreshed: true };
    const plan = planSubscriptionCoreRefusal(
      provider.adapter,
      classifyAntigravityProviderError(refused(reset)),
      input,
    );
    expect(plan).toMatchObject({
      kind: "settle",
      health: {
        kind: "quota",
        observation: { windows: [], exhaustedUntil: reset, exhaustedKind: "quota" },
      },
    });
    // Without a summary reset the shared fallback hold still applies.
    expect(classifyAntigravityProviderError(refused())).toEqual({
      kind: "exhausted",
      resetAt: null,
    });
    expect(
      planSubscriptionCoreRefusal(
        provider.adapter,
        classifyAntigravityProviderError(refused()),
        input,
      ),
    ).toMatchObject({
      health: {
        observation: {
          windows: [
            {
              id: "exhausted_without_reset",
              resetsAt: now + provider.adapter.health.exhaustedFallbackMs,
            },
          ],
        },
      },
    });
    // Google's own retry time wins over the summary.
    const hinted = classifyAntigravityProviderError(
      Object.assign(marked(429, "86400", reset), { message: limit }),
    );
    expect(hinted?.kind).toBe("exhausted");
    const hintedReset = hinted?.kind === "exhausted" ? hinted.resetAt : null;
    expect(hintedReset).toBeGreaterThanOrEqual(now + 86_400_000);
  });

  test("a busy-model refusal while the weekly bucket is near its limit holds for the fallback hour, not until the weekly reset", async () => {
    const { deps, contexts } = fixture();
    await selectAntigravityTurnCapacity(deps);
    const { main } = contexts();
    const weeklyReset = Date.now() + 5 * 24 * 60 * 60_000;
    const refusal = async (reason: string) => {
      spyOn(antigravityWire, "request").mockImplementation(async (request) => {
        if (request.url.includes("streamGenerateContent"))
          return Response.json(
            {
              error: {
                code: 429,
                message: "Resource has been exhausted (e.g. check quota).",
                status: "RESOURCE_EXHAUSTED",
                details: [
                  {
                    "@type": "type.googleapis.com/google.rpc.ErrorInfo",
                    reason,
                    domain: "cloudcode-pa.googleapis.com",
                  },
                ],
              },
            },
            { status: 429 },
          );
        if (request.url.endsWith("fetchAvailableModels"))
          return Response.json({
            models: { "gemini-3-flash": { model: "MODEL_PLACEHOLDER_M1", maxOutputTokens: 4096 } },
          });
        if (request.url.includes("retrieveUserQuotaSummary"))
          return Response.json({
            groups: [
              {
                buckets: [
                  {
                    bucketId: "gemini-weekly",
                    resetTime: new Date(weeklyReset).toISOString(),
                    remainingFraction: 0.08,
                  },
                  { bucketId: "gemini-5h", remainingFraction: 1 },
                ],
              },
            ],
          });
        return Response.json({});
      });
      const model = resolveTurnModel(settings, productModelId)!;
      const error = await antigravitySubscriptionRequestStorage.run(
        { ...main },
        async () =>
          await model.client.chat.completions
            .create({
              model: policy.upstreamModelId,
              messages: [{ role: "user", content: "test" }],
            })
            .catch((failure: unknown) => failure),
      );
      const now = Date.now();
      return {
        now,
        plan: planSubscriptionCoreRefusal(
          provider.adapter,
          classifyAntigravityProviderError(error),
          {
            now,
            refreshGeneration: 4,
            renewable: true,
            refreshed: true,
          },
        ),
      };
    };
    const busy = await refusal("MODEL_CAPACITY_EXHAUSTED");
    expect(busy.plan).toMatchObject({
      kind: "settle",
      health: {
        observation: {
          exhaustedUntil: null,
          windows: [
            {
              id: "exhausted_without_reset",
              resetsAt: busy.now + provider.adapter.health.exhaustedFallbackMs,
            },
          ],
        },
      },
    });
    // A spent limit still waits for the weekly reset the turn read.
    const spent = await refusal("QUOTA_EXHAUSTED");
    expect(spent.plan).toMatchObject({
      kind: "settle",
      health: {
        observation: {
          windows: [],
          exhaustedUntil: Date.parse(new Date(weeklyReset).toISOString()),
          exhaustedKind: "quota",
        },
      },
    });
  });

  test("only marked transport failures and credential failures affect health, including during compaction", () => {
    for (const error of [
      new db.AntigravityReloginRequired(),
      new AntigravitySubscriptionReloginRequired(),
      marked(401),
    ]) {
      const wrapped = new Error("checkpoint", { cause: error });
      expect(classifyAntigravityProviderError(wrapped)).toEqual({ kind: "unauthorized" });
      expect(shouldRecoverCompactionProviderFailure(wrapped)).toBe(true);
    }
    expect(classifyAntigravityProviderError(marked(429, "12"))).toEqual({
      kind: "rate_limited",
      retryAfterMs: 12000,
    });
    expect(classifyAntigravityProviderError(marked(429, "86400"))).toMatchObject({
      kind: "exhausted",
    });
    expect(classifyAntigravityProviderError(marked(503))).toBeNull();
    for (const status of [401, 403, 429]) {
      expect(
        classifyAntigravityProviderError(Object.assign(new Error("tool"), { status })),
      ).toBeNull();
      expect(
        classifyAntigravityProviderError(new ToolCallError("tool", marked(status))),
      ).toBeNull();
    }
  });

  for (const [status, kind] of [
    [401, "unauthorized"],
    [429, "rate_limited"],
    [403, "forbidden"],
  ] as const) {
    test(`${status} settles the serving generation${status === 403 ? " without rotation" : " before re-placement"}`, async () => {
      const { deps, settle, contexts, count, refresh } = fixture();
      await selectAntigravityTurnCapacity(deps);
      const { main } = contexts();
      const network = mockWire(
        () => new Response(null, { status, headers: { "retry-after": "12" } }),
      );
      const model = resolveTurnModel(settings, productModelId)!;
      const error = await antigravitySubscriptionRequestStorage.run(
        main,
        async () =>
          await model.client.chat.completions
            .create({
              model: policy.upstreamModelId,
              messages: [{ role: "user", content: "test" }],
            })
            .catch((failure: unknown) => failure),
      );
      expect(network).toHaveBeenCalledTimes(status === 401 ? 2 : 1);
      expect(refresh).toHaveBeenCalledTimes(status === 401 ? 1 : 0);
      expect(classifyAntigravityProviderError(error)).toMatchObject({ kind });
      const apply = mock(async (..._args: unknown[]) => ({ receipt: true, health: true }));
      const settlement = spyOn(db, "subscriptionCoreSettlement").mockReturnValue({
        applySubscriptionCoreRefusal: apply,
      } as never);
      const recovery = spyOn(db, "requestSessionTurnRecovery").mockResolvedValue({
        action: "recovering",
        events: [],
      } as never);
      spyOn(events, "publishDurableSessionEvents").mockResolvedValue(undefined as never);
      spyOn(parentWake, "deliverFailedChildTurnToParent").mockResolvedValue(undefined as never);
      spyOn(deps.leases.antigravity, "releaseCurrent").mockResolvedValue(true as never);
      const result = await settleTurnFailure({
        ...deps,
        error,
        sandboxRotationController: new AbortController(),
        flushRuntimeBatcher: async () => {},
        historySink: { reconcileConversationTruth: async () => {} },
      } as never);
      expect(settlement).toHaveBeenCalledWith(provider);
      expect(apply).toHaveBeenCalledWith(
        deps.db,
        identity,
        ref,
        expect.objectContaining({ kind: "settle" }),
        expect.objectContaining({ refreshGeneration: status === 401 ? 5 : 4 }),
      );
      if (status === 403) {
        expect(result.status).toBe("idle");
        expect(count).not.toHaveBeenCalled();
        expect(recovery).not.toHaveBeenCalled();
        expect(settle.mock.calls[0]![0]).toMatchObject({
          events: expect.arrayContaining([
            expect.objectContaining({
              type: "turn.failed",
              payload: expect.objectContaining({
                code: "subscription_account_refused",
                refusal: "forbidden",
                recoveryHint: "user",
                retryable: false,
              }),
            }),
          ]),
        });
      } else {
        expect(result.status).toBe("recovering");
        expect(recovery.mock.calls[0]![2]).toMatchObject({
          reason: "antigravity_credential_failover",
          turnId: identity.turnId,
          attemptId: execution.attemptId,
          detail: { provider: policy.providerId, credentialId: connectionId, failureKind: kind },
        });
      }
    });
  }
});
