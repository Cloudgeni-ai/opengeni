import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import {
  resolveTurnExecutionPolicyV1,
  withCursorSubscriptionCatalogProvider,
} from "@opengeni/config";
import * as db from "@opengeni/db";
import * as events from "@opengeni/events";
import {
  ToolCallError,
  cursorSubscriptionRequestStorage,
  resolveTurnModel,
  summarizeForCompaction,
} from "@opengeni/runtime";
import { useNoSessionUsageLimitForFakeDatabases } from "@opengeni/testing/session-usage-limits";
import { testSettings } from "@opengeni/testing/settings";
import {
  rememberPreparedModelRequest,
  withPreparedCompactionRequest,
} from "../../../packages/runtime/src/prepared-compaction-request";
import * as admission from "../src/activities/agent-turn/admission";
import {
  turnExecutionPolicyBillingIdentity,
  turnExecutionPolicyOwnFunding,
} from "../src/activities/agent-turn/admission";
import type { CapacityPhaseDeps } from "../src/activities/agent-turn/codex-capacity";
import { prepareCompaction } from "../src/activities/agent-turn/compaction-prep";
import { createTurnCredentialLeases } from "../src/activities/agent-turn/credential-leases";
import {
  cursorRequestContexts,
  selectCursorTurnCapacity,
} from "../src/activities/agent-turn/cursor-core";
import { shouldRecoverCompactionProviderFailure } from "../src/activities/agent-turn/errors/compaction-recovery";
import { classifyCursorProviderError } from "../src/activities/agent-turn/errors/provider-errors";
import { ownInterruptedCoreRequestRecovery } from "../src/activities/agent-turn/failure-settlement/interrupted-response";
import { settleTurnFailure } from "../src/activities/agent-turn/failure-settlement/settle";
import { servingCatalog } from "../src/activities/agent-turn/subscription-serving-claim";
import {
  createTurnContext,
  subscriptionCoreTurnOf,
} from "../src/activities/agent-turn/turn-context";
import * as parentWake from "../src/activities/parent-wake";
import { evaluateCoreBlockedTurn } from "../src/activities/subscription-core-codex-waits";
import {
  CURSOR_CORE_WAIT_BINDING,
  subscriptionCoreWaitBindings,
} from "../src/activities/subscription-core-wait-bindings";

// Fake databases have no per-task usage limit state.
useNoSessionUsageLimitForFakeDatabases();

const productModelId = "cursor/composer-2.5";
const connectionId = "personal-connection";
const provider = db.SUBSCRIPTION_CORE_CURSOR;
const serviceKey = "c".repeat(64);

/** Stands in for the engine service over real HTTP; `reply` answers each request. */
const seen: { service: string | null; account: string | null; body: string }[] = [];
let reply: () => Response = () => new Response(null, { status: 500 });
const service = Bun.serve({
  port: 0,
  async fetch(request) {
    seen.push({
      service: request.headers.get("authorization"),
      account: request.headers.get("x-cursor-key"),
      body: await request.text(),
    });
    return reply();
  },
});
service.unref();

const settings = withCursorSubscriptionCatalogProvider(
  {
    ...testSettings(),
    cursorSubscriptionEnabled: true,
    localEnginesUrl: `http://127.0.0.1:${service.port}/v1`,
    localEnginesKey: serviceKey,
  },
  [productModelId],
);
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
    personal: [{ provider: "cursor", ownerMembershipId: membership, authorityGeneration: 2 }],
  },
};
const execution = { attemptId: "attempt", executionGeneration: 3 };
const ref = { connectionId, holderId: "cursor-turn:workflow:turn:attempt", generation: 3 };
const observed = new Proxy(
  {},
  { get: () => () => undefined },
) as CapacityPhaseDeps["observability"];
const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
  seen.length = 0;
  mock.restore();
});

// Only the repository is scripted. The billing, lease, request, transport,
// wait and failure-settlement steps are the real ones.
function fixture(source = "user") {
  const context = createTurnContext({ settings, cancellationRequestedAt: null });
  const database = {} as db.Database;
  const billing = turnExecutionPolicyBillingIdentity(policy);
  const own = turnExecutionPolicyOwnFunding(policy, {
    chargesOpenGeniCredits: false,
    providerKind: "cursor-subscription",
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
  cleanups.push(() => leases.cursor.stopHeartbeat());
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
      isCursorTurn: true,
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
  spyOn(db, "subscriptionCoreTurns").mockReturnValue({
    placeSubscriptionCoreTurn: place,
    recoverSubscriptionCoreConnectionHealth: async () => 0,
    evaluateSubscriptionCorePlacement: evaluate,
    countSubscriptionCoreTurnRefusals: async () => 1,
  } as never);
  const reserve = mock(async (..._args: unknown[]) => ({ operationId: crypto.randomUUID() }));
  const finish = mock(async (..._args: unknown[]) => {});
  spyOn(db, "subscriptionCoreRequests").mockReturnValue({
    reserveSubscriptionCoreRequest: reserve,
    settleSubscriptionCoreRequest: finish,
    isSubscriptionCoreSourceDisconnected: async () => false,
  } as never);
  const resolver = spyOn(db, "buildSubscriptionCoreCursorTokenResolver").mockReturnValue({
    getToken: async () => ({ apiKey: "account-key", credentialVersion: 4 }),
    refresh: async () => ({ apiKey: "never", credentialVersion: 5 }),
  });
  const contexts = () =>
    cursorRequestContexts({
      settings,
      db: database,
      core: deps.providerTurn.cursorSubscriptionCore,
      lease: leases.cursor,
      execution,
      requestIdPrefix: "attempt:3",
    });
  return { deps, leases, settle, read, place, evaluate, reserve, finish, resolver, contexts };
}

/** One streamed request through the normal model client, returning its text or its error. */
async function ask(main: ReturnType<ReturnType<typeof fixture>["contexts"]>["main"]) {
  const model = resolveTurnModel(settings, productModelId)!;
  return await cursorSubscriptionRequestStorage.run(main, async () => {
    try {
      let text = "";
      const stream = await model.client.chat.completions.create({
        model: policy.upstreamModelId,
        stream: true,
        messages: [{ role: "user", content: "test" }],
      });
      for await (const chunk of stream) text += chunk.choices[0]?.delta.content ?? "";
      return text;
    } catch (error) {
      return error as Error;
    }
  });
}
const chunk = (content: string, finish_reason: string | null = null) =>
  `data: ${JSON.stringify({
    id: "a",
    object: "chat.completion.chunk",
    created: 1,
    model: "composer-2.5",
    choices: [{ index: 0, delta: { content }, finish_reason }],
  })}\n\n`;
const stream = (body: BodyInit) =>
  new Response(body, { headers: { "content-type": "text/event-stream" } });
const refused = (status: number, code?: string, wait?: string) => () =>
  Response.json(
    { error: { message: "private detail", ...(code ? { code } : {}) } },
    { status, headers: wait ? { "retry-after": wait } : {} },
  );

describe("personal Cursor capacity", () => {
  test("is off by default and never uses credits or another provider", async () => {
    const { deps, read } = fixture();
    expect(testSettings().cursorSubscriptionEnabled).toBe(false);
    await expect(
      selectCursorTurnCapacity({
        ...deps,
        settings: { ...settings, cursorSubscriptionEnabled: false },
      }),
    ).rejects.toThrow();
    expect(deps.billingState).toMatchObject({
      isOwnSubscriptionTurn: true,
      isExternallyBilledTurn: true,
      countsTowardTokenCap: false,
      isByokTurn: false,
    });
    await expect(
      selectCursorTurnCapacity({
        ...deps,
        billingState: { ...deps.billingState, chargesOpenGeniCredits: true },
      }),
    ).rejects.toThrow();
    expect(servingCatalog(settings, ["cursor"])).toEqual([]);
    expect(read).not.toHaveBeenCalled();
  });

  test("only the chat's owner can use their own account", async () => {
    const { deps, read, place } = fixture();
    const grant = identity.acceptedAuthorityV2.personal[0]!;
    for (const next of [
      { ...identity, initiatingHumanSubjectId: null },
      { ...identity, initiatingHumanSubjectId: "user:someone-else" },
      { ...identity, sessionOwnerMembershipId: "other" },
      { ...identity, acceptedAuthorityV2: { version: 2 as const, personal: [] } },
      {
        ...identity,
        acceptedAuthorityV2: {
          version: 2 as const,
          personal: [{ ...grant, sharedSessionChoice: { sessionId: "other", connectionId } }],
        },
      },
    ]) {
      read.mockResolvedValue(next);
      await expect(selectCursorTurnCapacity(deps)).rejects.toThrow();
    }
    expect(place).not.toHaveBeenCalled();
  });

  test("a shared placement cannot authorize any request", async () => {
    const { deps, contexts, resolver, place } = fixture();
    place.mockResolvedValue({ kind: "run", connectionId, personal: false, refreshGeneration: 4 });
    await selectCursorTurnCapacity(deps);
    expect(contexts).toThrow();
    expect(resolver).not.toHaveBeenCalled();
  });

  test("when every account is used up, the chat waits and is rechecked as the same person", async () => {
    const { deps, place, evaluate, leases, resolver } = fixture();
    const reset = new Date(Date.now() + 60_000);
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
      provider: "cursor",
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
    const waiting = { action: "waiting" as const, waiter, events: [] };
    const arm = spyOn(db, "armSubscriptionCoreCapacityWait").mockResolvedValue(waiting);
    spyOn(db, "getSubscriptionCoreCapacityWaitById").mockResolvedValue(waiter);
    spyOn(db, "reconcileSubscriptionCoreCapacityWait").mockResolvedValue(waiting);
    expect(await selectCursorTurnCapacity(deps)).toMatchObject({
      exit: {
        status: "waiting_capacity",
        capacityWait: { provider: "cursor", waiterId: "waiter", generation: 1 },
      },
    });
    expect(arm).toHaveBeenCalledWith(
      deps.db,
      "cursor",
      expect.objectContaining({ turnId: identity.turnId, earliestResetAt: reset }),
    );
    expect(leases.cursor.held).toBe(false);
    expect(resolver).not.toHaveBeenCalled();

    expect(subscriptionCoreWaitBindings()).toContain(CURSOR_CORE_WAIT_BINDING);
    evaluate.mockResolvedValue({ kind: "run", connectionId });
    const recheck = (current: typeof settings) =>
      evaluateCoreBlockedTurn(
        { db: deps.db, settings: current },
        CURSOR_CORE_WAIT_BINDING,
        identity,
      );
    expect(await recheck(settings)).toEqual({ kind: "run" });
    expect(await recheck(testSettings())).toEqual({ kind: "revoked" });
  });
});

describe("Cursor requests", () => {
  test("each request carries the leased account's key and settles once", async () => {
    const { deps, contexts, reserve, finish, place } = fixture();
    expect(await selectCursorTurnCapacity(deps)).toEqual({ ok: true });
    expect(place).toHaveBeenCalledWith(
      deps.db,
      expect.objectContaining({ identity, productModelId, holderId: ref.holderId }),
    );
    const { main, title } = contexts();
    expect(title.nextRequestId!()).not.toBe(main.nextRequestId!());
    reply = () => stream(`${chunk("done", "stop")}data: [DONE]\n\n`);
    expect(await ask(main)).toBe("done");
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ service: `Bearer ${serviceKey}`, account: "account-key" });
    expect(seen[0]!.body).not.toContain("account-key");
    expect(reserve).toHaveBeenCalledWith(deps.db, identity, ref, {
      ...execution,
      requestId: "attempt:3:cursor:2",
      transportAttempt: 1,
    });
    await subscriptionCoreTurnOf(deps.providerTurn)!.requests!.checkpoint();
    expect(finish).toHaveBeenCalledTimes(1);
  });

  test("nothing is sent without a turn's own account", async () => {
    const model = resolveTurnModel(settings, productModelId)!;
    const sent = async () =>
      await model.client.chat.completions.create({
        model: policy.upstreamModelId,
        messages: [{ role: "user", content: "test" }],
      });
    await expect(sent()).rejects.toThrow();
    expect(seen).toHaveLength(0);
  });

  test("one checkpoint may take several requests: a history read in parts, or a tool call instead of a summary", async () => {
    const { deps, contexts, reserve, finish } = fixture();
    await selectCursorTurnCapacity(deps);
    const { main } = contexts();
    spyOn(db, "recordUsageEvent").mockResolvedValue(undefined as never);
    spyOn(db, "recordModelCallFact").mockResolvedValue(undefined as never);
    spyOn(admission, "ensureRunAllowedBetweenModelCalls").mockResolvedValue(undefined);
    const prepared = await prepareCompaction({
      ...deps,
      agentPrompt: null,
      claimedModelUsageSourceKeys: new Set(),
      emittedModelUsageSourceKeys: new Set(),
      modelUsageDispatchId: "dispatch",
      resolvedModel: resolveTurnModel(settings, productModelId),
      summarizeContextForCompaction: summarizeForCompaction,
      withProviderRequestContext: (send: () => Promise<unknown>) =>
        cursorSubscriptionRequestStorage.run(main, send),
    } as never);
    if (!("ok" in prepared)) throw new Error("Compaction was not prepared");
    const agent = {};
    await withPreparedCompactionRequest(agent, () =>
      rememberPreparedModelRequest({
        systemInstructions: "instructions",
        input: [],
        modelSettings: {},
        tools: [
          {
            type: "function",
            name: "read_file",
            description: "Read a file",
            parameters: {
              type: "object",
              properties: {},
              required: [],
              additionalProperties: false,
            },
            strict: false,
          },
        ],
        handoffs: [],
        outputType: "text",
        tracing: false,
      }),
    );
    prepared.ok.remotePrefix.agent = agent as never;
    const toolCall = `data: ${JSON.stringify({
      id: "a",
      object: "chat.completion.chunk",
      created: 1,
      model: "composer-2.5",
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              {
                index: 0,
                id: "c",
                type: "function",
                function: { name: "read_file", arguments: "{}" },
              },
            ],
          },
          finish_reason: "tool_calls",
        },
      ],
    })}\n\n`;
    const answers = [chunk("part one", "stop"), toolCall, chunk("the whole", "stop")];
    reply = () => stream(`${answers.shift()}data: [DONE]\n\n`);
    const summarize = prepared.ok.compactionSummarizerFor();
    const part = (content: string) => [{ type: "message", role: "user", content }];

    expect(await summarize(settings, part("oldest"))).toBe("part one");
    expect(await summarize(settings, part("the rest"))).toBe("the whole");

    expect(seen).toHaveLength(3);
    // Every request is still reserved once, and settles the answer before it.
    const ids = await Promise.all(reserve.mock.results.map(({ value }) => value));
    expect(reserve.mock.calls.map((call) => (call[3] as any).answeredOperationIds)).toEqual([
      undefined,
      [ids[0].operationId],
      [ids[1].operationId],
    ]);
    expect(finish).not.toHaveBeenCalled();
    const core = subscriptionCoreTurnOf(deps.providerTurn)!;
    await core.requests!.checkpoint();
    expect(finish).toHaveBeenCalledTimes(1);
    expect(core.requests!.canRecover()).toBe(true);
  });

  test("an answer that is cut off recovers this attempt", async () => {
    const { deps, contexts } = fixture();
    await selectCursorTurnCapacity(deps);
    let sent = false;
    reply = () =>
      stream(
        new ReadableStream({
          async pull(controller) {
            if (sent) {
              await Bun.sleep(20);
              controller.error(new Error("gone"));
            } else controller.enqueue(new TextEncoder().encode(chunk("half")));
            sent = true;
          },
        }),
      );
    const error = await ask(contexts().main);
    expect(error).toBeInstanceOf(Error);
    expect(classifyCursorProviderError(error)).toBeNull();
    expect(shouldRecoverCompactionProviderFailure(error)).toBe(true);
    expect(
      ownInterruptedCoreRequestRecovery(error, subscriptionCoreTurnOf(deps.providerTurn)!, {
        displayName: "Cursor",
        isCodexTurn: false,
      }),
    ).toMatchObject({ code: "provider_unavailable", retryable: true });
  });
});

describe("Cursor refusals", () => {
  for (const [code, status, wait, kind] of [
    ["limit", 429, "3600", "exhausted"],
    ["busy", 429, "12", "rate_limited"],
    ["sign_in", 401, undefined, "unauthorized"],
  ] as const)
    test(`${code} marks the refused account or model and moves the turn to another one`, async () => {
      const { deps, contexts } = fixture();
      await selectCursorTurnCapacity(deps);
      reply = refused(status, code, wait);
      const error = await ask(contexts().main);
      // A refused account is never asked twice.
      expect(seen).toHaveLength(1);
      expect(String(error)).not.toContain("private detail");
      const outcome = classifyCursorProviderError(error, productModelId);
      expect(outcome).toMatchObject({ kind });
      if (outcome?.kind === "rate_limited") expect(outcome.retryAfterMs).toBe(12_000);
      if (outcome?.kind === "exhausted")
        expect(outcome.resetAt! - Date.now()).toBeGreaterThan(3_590_000);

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
      spyOn(deps.leases.cursor, "releaseCurrent").mockResolvedValue(true as never);
      const result = await settleTurnFailure({
        ...deps,
        error,
        sandboxRotationController: new AbortController(),
        flushRuntimeBatcher: async () => {},
        historySink: { reconcileConversationTruth: async () => {} },
      } as never);
      expect(result.status).toBe("recovering");
      expect(settlement).toHaveBeenCalledWith(provider);
      expect(apply).toHaveBeenCalledWith(
        deps.db,
        identity,
        ref,
        expect.objectContaining({
          kind: "settle",
          // Cursor's own models and other makers' have separate allowances, so
          // a refusal rests only this model and the account keeps its others.
          health: expect.objectContaining(
            code === "sign_in"
              ? { kind: "quarantine" }
              : {
                  kind: "model_cooldown",
                  modelId: productModelId,
                  cause: code === "limit" ? "quota" : "rate_limit",
                },
          ),
        }),
        expect.objectContaining({ refreshGeneration: 4 }),
      );
      expect(recovery.mock.calls[0]![2]).toMatchObject({
        reason: "cursor_credential_failover",
        detail: { provider: "cursor-subscription", credentialId: connectionId, failureKind: kind },
      });
    });

  test("the service's own refusal or a tool's error says nothing about the account", async () => {
    const { deps, contexts } = fixture();
    await selectCursorTurnCapacity(deps);
    const { main } = contexts();
    for (const status of [401, 429, 422, 503]) {
      reply = refused(status);
      const error = await ask(main);
      expect(error).toBeInstanceOf(Error);
      expect(String(error)).not.toContain("private detail");
      expect(classifyCursorProviderError(error)).toBeNull();
      await subscriptionCoreTurnOf(deps.providerTurn)!.requests!.checkpoint();
    }
    reply = refused(429, "limit");
    const limit = await ask(main);
    expect(classifyCursorProviderError(new ToolCallError("tool", limit as Error))).toBeNull();
  });
});
