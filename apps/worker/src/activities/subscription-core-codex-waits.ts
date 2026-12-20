/**
 * Durable capacity waits and wakes for Codex chat turns on the shared
 * subscription core (M3 PR 2a, inventory EP-T09/T10). Reached only for an
 * account whose Codex cutover row is enabled; the legacy Codex waiter path is
 * untouched. Workflow activity names, signal names and argument shapes stay
 * those of the legacy Codex wait: the activities look a waiter id up in the
 * core table first and fall back to the legacy table.
 *
 * The wait, wake and reconcile steps are provider-neutral (SuperGrok track
 * X1b): a `CoreWaitBinding` supplies one provider's database entry points.
 * The Codex-named functions are Codex's bindings and are unchanged.
 */
import {
  abandonSubscriptionCapacityWakeDelivery,
  armSubscriptionCoreCapacityWait,
  armSubscriptionCoreCodexCapacityWait,
  claimSubscriptionCapacityWakeDeliveries,
  evaluateSubscriptionCoreCodexPlacement,
  evaluateSubscriptionCorePlacementWithFailover,
  getSession,
  getSessionTurn,
  getSubscriptionCoreCapacityWaitById,
  getSubscriptionCoreCodexCapacityWaitById,
  markSubscriptionCapacityWakeDelivered,
  readSubscriptionCoreCodexTurnModel,
  readSubscriptionCoreTurnIdentity,
  readSubscriptionCapacityReleaseState,
  reconcileSubscriptionCoreCodexCapacityWait,
  reconcileSubscriptionCoreCapacityWait,
  recoverSubscriptionCoreCodexConnectionHealth,
  retrySubscriptionCapacityWakeDelivery,
  slowCapacityReleaseLine,
  subscriptionCapacityLine,
  subscriptionCoreCodexCapacityWaitRef,
  subscriptionCoreProvider,
  takeCapacityReleaseTicket,
  wakeSubscriptionCoreCodexCapacityWaiters,
  withSubscriptionCapacityWakeOutboxScope,
  withSubscriptionCoreAcceptedTurn,
  CAPACITY_RELEASE_LINE,
  type Database,
  type SubscriptionCapacityReleaseTicket,
  type SubscriptionCoreCodexCapacityWait,
  type SubscriptionCoreCodexWaitEvaluation,
  type SubscriptionCoreCodexWakeScope,
  type SubscriptionCoreCodexPlacementEvaluation,
  type SubscriptionCoreTurnIdentity,
  type SubscriptionCoreWaiterProvider,
} from "@opengeni/db";
import { publishDurableSessionEvents, type EventBus } from "@opengeni/events";
import type { Settings } from "@opengeni/config";
import type { Observability } from "@opengeni/observability";
import { readTurnExecutionPolicyV1 } from "@opengeni/contracts";
import { refreshCoreCodexModelEntitlements } from "@opengeni/core";
import { servingCatalogForBlockedTurn } from "./agent-turn/subscription-serving-catalog";
import { refreshExhaustedCodexCoreQuota } from "./subscription-core-codex-quota";
import { subscriptionCoreWaitBindings } from "./subscription-core-wait-bindings";
import type { CodexCapacityWaitRef, SignalCodexCapacityWorkflow } from "./types";
import { workflowIdForSession } from "./common";

/** Typed wake signal attempts before the outbox gives the fast path up. */
export const CORE_CODEX_WAKE_DELIVERY_MAX_ATTEMPTS = 8;
const CORE_CODEX_WAKE_DELIVERY_BATCH = 100;
const CORE_CODEX_WAKE_CLAIM_TTL_MS = 60_000;
/**
 * How long a waiter holding a ticket the line has not reached rechecks with
 * the one cheap read before it is evaluated in full again: the cadence of an
 * ordinary parked check (15 min), well past one hold (at most 5 min) plus its
 * timer spread (up to 60 s), so a waiter far back in line still checks
 * cheaply.
 */
export const HELD_TICKET_FULL_CHECK_MS = 15 * 60_000;

/** Exponential retry for one typed wake signal: 1 s doubling to 5 minutes. */
export function coreCodexWakeRetryDelayMs(attemptCount: number): number {
  const exponent = Math.max(0, Math.min(attemptCount - 1, 16));
  return Math.min(1_000 * 2 ** exponent, 5 * 60_000);
}

export type CoreCodexWakeServices = {
  db: Database;
  settings?: Settings;
  signalCodexCapacityWorkflow?: SignalCodexCapacityWorkflow | null | undefined;
};

/** One provider's database entry points for its core waiters. */
type CapacityWaitStore = {
  arm: typeof armSubscriptionCoreCodexCapacityWait;
  getWaiterById: (
    db: Database,
    input: { workspaceId: string; sessionId: string; waiterId: string },
  ) => Promise<SubscriptionCoreCodexCapacityWait | null>;
  reconcileWaiter: typeof reconcileSubscriptionCoreCodexCapacityWait;
};

export type CoreWaitBinding = CapacityWaitStore & {
  provider: SubscriptionCoreWaiterProvider;
  /** A model unconfigured while the turn waited must not leave a permanent waiter. */
  acceptsModel?: (settings: Settings, modelId: string) => boolean;
  readTurnModel: typeof readSubscriptionCoreCodexTurnModel;
  recoverHealth: (db: Database, identity: SubscriptionCoreTurnIdentity) => Promise<number>;
  evaluatePlacement: (
    db: Database,
    request: {
      identity: SubscriptionCoreTurnIdentity;
      productModelId: string;
      reasoningLevel: string;
    },
  ) => Promise<SubscriptionCoreCodexPlacementEvaluation>;
  wakeWaiters: (
    db: Database,
    input: { accountId: string; reason: string; workspaceIds?: readonly string[] },
  ) => Promise<SubscriptionCoreCodexWakeScope[]>;
  /**
   * Re-read the provider's usage before a timed or woken reconcile evaluates
   * placement, for a provider whose usage read can end an exhaustion before
   * its stored reset (its waiters then recheck on a bounded backoff), under
   * the parked turn's exact accepted identity (the same read placement
   * evaluation uses; never called without one), and refresh any other
   * placement input the resumed turn refreshes before it places, so the
   * reconcile resumes the turn only when the turn's own placement would run.
   * Best effort: a failure leaves the stored state, and placement decides.
   */
  refreshBeforeReconcile?: (
    services: { db: Database; settings: Settings },
    turn: SubscriptionCoreTurnIdentity,
  ) => Promise<void>;
};

export type CapacityWaitBinding = CoreWaitBinding | (CapacityWaitStore & { provider: "api_key" });

/** API-key billing refusals use the same waiter, workflow timer and release path. */
export const API_KEY_CAPACITY_WAIT_BINDING: CapacityWaitBinding = {
  provider: "api_key",
  arm: (db, input) => armSubscriptionCoreCapacityWait(db, "api_key", input),
  getWaiterById: async (db, input) => {
    const waiter = await getSubscriptionCoreCapacityWaitById(db, input);
    return waiter?.provider === "api_key" ? waiter : null;
  },
  reconcileWaiter: (db, input) =>
    reconcileSubscriptionCoreCapacityWait(db, { ...input, provider: "api_key" }),
};

/** Codex's binding (each call resolves the Codex-named entry point at call time). */
export const CODEX_CORE_WAIT_BINDING: CoreWaitBinding = {
  provider: "codex",
  arm: (db, input) => armSubscriptionCoreCodexCapacityWait(db, input),
  getWaiterById: (db, input) => getSubscriptionCoreCodexCapacityWaitById(db, input),
  readTurnModel: (db, input) => readSubscriptionCoreCodexTurnModel(db, input),
  recoverHealth: (db, identity) => recoverSubscriptionCoreCodexConnectionHealth(db, identity),
  evaluatePlacement: (db, request) => evaluateSubscriptionCoreCodexPlacement(db, request),
  wakeWaiters: (db, input) => wakeSubscriptionCoreCodexCapacityWaiters(db, input),
  reconcileWaiter: (db, input) => reconcileSubscriptionCoreCodexCapacityWait(db, input),
  // OpenAI can reset a Codex limit before the reset it reported, so a parked
  // turn re-reads `/wham/usage` (rate-limited per connection) at each bounded
  // recheck instead of sleeping until a stale reset. It then reads the
  // accounts' live model lists exactly as the resumed turn will before it
  // places (`beforePlacement`): placement reads an expired list as "may
  // serve this model", so without this read the reconcile would judge a
  // different pool than the turn. It would resume the turn onto an account
  // whose list lacks the model (the turn parks again at once) and quote the
  // reset of an account that cannot serve the model at all.
  refreshBeforeReconcile: async ({ db, settings }, turn) => {
    await refreshExhaustedCodexCoreQuota({
      db,
      settings,
      accountId: turn.accountId,
      workspaceId: turn.workspaceId,
      personalTurn: turn,
    }).catch(() => undefined);
    await refreshCoreCodexModelEntitlements(db, settings, {
      accountId: turn.accountId,
      workspaceId: turn.workspaceId,
      subjectId: turn.initiatingHumanSubjectId,
    });
  },
};

export type CoreCodexWakeDeliveryResult = {
  claimed: number;
  delivered: number;
  retried: number;
  abandoned: number;
};

/**
 * Drain one workspace's due typed wake obligations: claim (fenced by claim
 * generation), signal `codexCapacityChanged` with the waiter's wake revision,
 * then mark delivered; a failed signal is retried with bounded backoff and
 * given up after a fixed number of attempts. Idempotent across a crash
 * between the database wake and the signal: an unacknowledged claim becomes
 * due again when its claim expires, and the generic session workflow wake
 * committed with the same database wake still reaches the workflow.
 */
export async function deliverSubscriptionCoreCodexWakes(
  services: CoreCodexWakeServices,
  scope: SubscriptionCoreCodexWakeScope,
): Promise<CoreCodexWakeDeliveryResult> {
  const result: CoreCodexWakeDeliveryResult = {
    claimed: 0,
    delivered: 0,
    retried: 0,
    abandoned: 0,
  };
  const signal = services.signalCodexCapacityWorkflow;
  // A host without a typed signaler claims nothing: the rows stay pending for
  // a worker that can signal (the generic durable wake committed with each
  // row still reaches the workflow meanwhile).
  if (!signal) return result;
  const deliveries = await withSubscriptionCapacityWakeOutboxScope(services.db, scope, (tx) =>
    claimSubscriptionCapacityWakeDeliveries(tx, {
      limit: CORE_CODEX_WAKE_DELIVERY_BATCH,
      claimTtlMs: CORE_CODEX_WAKE_CLAIM_TTL_MS,
    }),
  );
  result.claimed = deliveries.length;
  for (const delivery of deliveries) {
    try {
      await signal({
        accountId: delivery.accountId,
        workspaceId: delivery.workspaceId,
        sessionId: delivery.sessionId,
        workflowId: workflowIdForSession(delivery.sessionId),
        wakeRevision: delivery.wakeRevision,
      });
      await withSubscriptionCapacityWakeOutboxScope(services.db, scope, (tx) =>
        markSubscriptionCapacityWakeDelivered(tx, delivery),
      );
      result.delivered += 1;
    } catch {
      const exhausted = delivery.attemptCount >= CORE_CODEX_WAKE_DELIVERY_MAX_ATTEMPTS;
      await withSubscriptionCapacityWakeOutboxScope(services.db, scope, (tx) =>
        exhausted
          ? abandonSubscriptionCapacityWakeDelivery(tx, {
              id: delivery.id,
              claimGeneration: delivery.claimGeneration,
              failureCode: "signal_attempts_exhausted",
            })
          : retrySubscriptionCapacityWakeDelivery(tx, {
              id: delivery.id,
              claimGeneration: delivery.claimGeneration,
              retryInMs: coreCodexWakeRetryDelayMs(delivery.attemptCount),
              failureCode: "signal_failed",
            }),
      ).catch(() => false);
      if (exhausted) result.abandoned += 1;
      else result.retried += 1;
    }
  }
  return result;
}

/**
 * A capacity change for the account's Codex pool: wake every waiting core
 * waiter (database first, outbox and generic wake in the same commit), then
 * deliver the typed signals. Best effort after the commit; never throws.
 */
export async function wakeSubscriptionCoreCodexWaitersAndDeliver(
  services: CoreCodexWakeServices,
  input: { accountId: string; reason: string; workspaceIds?: readonly string[] },
): Promise<SubscriptionCoreCodexWakeScope[]> {
  return await wakeSubscriptionCoreWaitersAndDeliver(services, CODEX_CORE_WAIT_BINDING, input);
}

/** The same wake for any provider's core waiters. */
export async function wakeSubscriptionCoreWaitersAndDeliver(
  services: CoreCodexWakeServices,
  binding: Pick<CoreWaitBinding, "wakeWaiters">,
  input: { accountId: string; reason: string; workspaceIds?: readonly string[] },
): Promise<SubscriptionCoreCodexWakeScope[]> {
  let scopes: SubscriptionCoreCodexWakeScope[] = [];
  try {
    scopes = await binding.wakeWaiters(services.db, input);
  } catch {
    return [];
  }
  await Promise.allSettled(
    scopes.map((scope) => deliverSubscriptionCoreCodexWakes(services, scope)),
  );
  return scopes;
}

/**
 * What core placement says about a blocked turn now: run, wait (with its
 * reason, earliest reset and quarantine end), revoked (the exact accepted
 * turn no longer authorizes core use) or paused (the blocked turn is no
 * longer live; the work stays parked). Due quarantines are returned to service first, and
 * a recovery wakes the account's other waiters.
 */
export async function evaluateCoreCodexBlockedTurn(
  services: CoreCodexWakeServices,
  input: { accountId: string; workspaceId: string; sessionId: string; turnId: string },
): Promise<SubscriptionCoreCodexWaitEvaluation> {
  return await evaluateCoreBlockedTurn(services, CODEX_CORE_WAIT_BINDING, input);
}

/** The same evaluation for any provider's blocked turn. */
export async function evaluateCoreBlockedTurn(
  services: CoreCodexWakeServices,
  binding: CoreWaitBinding,
  input: { accountId: string; workspaceId: string; sessionId: string; turnId: string },
): Promise<SubscriptionCoreCodexWaitEvaluation> {
  const identity = await readSubscriptionCoreTurnIdentity(services.db, input);
  if (!identity) return { kind: "revoked" };
  const model = await binding.readTurnModel(services.db, input);
  if (
    !model ||
    (services.settings &&
      binding.acceptsModel &&
      !binding.acceptsModel(services.settings, model.productModelId))
  )
    return { kind: "revoked" };
  await recoverCoreHealthAndWake(services, binding, identity);
  const failover = await evaluateFailoverBlockedTurn(services, binding, identity, model);
  if (failover) return failover;
  const evaluation = await binding.evaluatePlacement(services.db, {
    identity,
    productModelId: model.productModelId,
    reasoningLevel: model.reasoningLevel,
  });
  switch (evaluation.kind) {
    case "not_visible":
      return { kind: "revoked" };
    case "run":
      return { kind: "run" };
    case "wait":
      return {
        kind: "wait",
        waitReason: evaluation.reason,
        ...(evaluation.waitAccount ? { waitAccount: evaluation.waitAccount } : {}),
        earliestResetAt: evaluation.earliestResetAt,
        healthRetryAt: evaluation.healthRetryAt,
      };
  }
}

/** Fresh accepted policy + current readiness/settings decide the whole pool.
 * Stored waiter candidates are deliberately not an input to this evaluator.
 * A wake grants no credentials: the resumed attempt still claims and leases.
 */
async function evaluateFailoverBlockedTurn(
  services: CoreCodexWakeServices,
  home: CoreWaitBinding,
  identity: SubscriptionCoreTurnIdentity,
  model: { productModelId: string; reasoningLevel: string },
): Promise<SubscriptionCoreCodexWaitEvaluation | null> {
  const settings = services.settings;
  if (!settings?.subscriptionCrossProviderFailoverEnabled) return null;
  const context = await withSubscriptionCoreAcceptedTurn(services.db, identity, async (tx) => {
    const session = await getSession(tx, identity.workspaceId, identity.sessionId);
    const turn = await getSessionTurn(tx, identity.workspaceId, identity.turnId);
    if (!session || !turn || turn.sessionId !== identity.sessionId) return null;
    const accepted = readTurnExecutionPolicyV1(turn.metadata);
    return (
      session.codexCompactionMode === "portable" &&
      turn.source !== "compaction" &&
      accepted.kind === "valid" &&
      accepted.policy.credentialRestriction === undefined &&
      accepted.policy.productModelId === model.productModelId
    );
  });
  if (context.status !== "completed" || context.value === null) return { kind: "revoked" };
  if (!context.value) return null;
  const bindings = subscriptionCoreWaitBindings();
  const models = await servingCatalogForBlockedTurn(
    services.db,
    settings,
    identity,
    model.productModelId,
    bindings.map((binding) => binding.provider),
  );
  if (
    !models.some(
      (candidate) => candidate.id === model.productModelId && candidate.provider === home.provider,
    )
  )
    return null;
  const request = { identity, ...model, models, crossProviderFailoverEnabled: true };
  let evaluation = await evaluateSubscriptionCorePlacementWithFailover(
    services.db,
    subscriptionCoreProvider(home.provider),
    request,
  );
  // Only candidates derived by the live authority/policy evaluator can have
  // their health or usage refreshed. Personal billing keeps the same accepted
  // identity, including shared-session and frozen-background restrictions.
  const candidates = new Set(evaluation.candidateProviders ?? []);
  for (const binding of bindings) {
    if (binding.provider === home.provider || !candidates.has(binding.provider)) continue;
    await recoverCoreHealthAndWake(services, binding, identity);
    await binding
      .refreshBeforeReconcile?.({ db: services.db, settings }, identity)
      .catch(() => undefined);
  }
  if ([...candidates].some((provider) => provider !== home.provider)) {
    evaluation = await evaluateSubscriptionCorePlacementWithFailover(
      services.db,
      subscriptionCoreProvider(home.provider),
      request,
    );
  }
  switch (evaluation.kind) {
    case "not_visible":
      return { kind: "revoked" };
    case "run":
      return { kind: "run", candidateProviders: evaluation.candidateProviders ?? [] };
    case "wait":
      // Leave the capacity wait once to surface the actionable configuration
      // failure at claim. This is not a capacity/authority grant, and does not
      // fabricate a provider or strand work behind an unrelated quota reset.
      if (evaluation.reason === "failover_no_model_mapping")
        return { kind: "run", candidateProviders: [] };
      return {
        kind: "wait",
        waitReason: evaluation.reason,
        ...(evaluation.waitAccount ? { waitAccount: evaluation.waitAccount } : {}),
        earliestResetAt: evaluation.earliestResetAt,
        healthRetryAt: evaluation.healthRetryAt,
        candidateProviders: evaluation.candidateProviders ?? [],
      };
  }
}

/** Return due quarantines to service under this accepted turn; wake others if any recovered. */
export async function recoverCoreCodexHealthAndWake(
  services: CoreCodexWakeServices,
  identity: SubscriptionCoreTurnIdentity,
): Promise<number> {
  return await recoverCoreHealthAndWake(services, CODEX_CORE_WAIT_BINDING, identity);
}

/** The same recovery for any provider's connections. */
export async function recoverCoreHealthAndWake(
  services: CoreCodexWakeServices,
  binding: Pick<CoreWaitBinding, "recoverHealth" | "wakeWaiters">,
  identity: SubscriptionCoreTurnIdentity,
): Promise<number> {
  const recovered = await binding.recoverHealth(services.db, identity).catch(() => 0);
  if (recovered > 0) {
    await wakeSubscriptionCoreWaitersAndDeliver(services, binding, {
      accountId: identity.accountId,
      reason: "connection_health_recovered",
    });
  }
  return recovered;
}

export type CoreCodexReconcileResult =
  | ({ action: "waiting" } & CodexCapacityWaitRef)
  | { action: "resumed" | "paused" | "superseded" | "stale" };

/**
 * Reconcile one core waiter for the workflow (timer, signal, queue wake or
 * recovery). Returns null when the waiter id is not a core waiter, so the
 * caller falls back to the legacy Codex waiter with the same reference.
 */
export async function reconcileCoreCodexCapacityWait(
  services: CoreCodexWakeServices & { bus: EventBus },
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    waiterId: string;
    generation: number;
  },
): Promise<CoreCodexReconcileResult | null> {
  return await reconcileCoreCapacityWait(services, CODEX_CORE_WAIT_BINDING, input);
}

/**
 * The same reconcile for any provider: the waiter is looked up by the exact
 * id and generation the workflow recorded. Null when the id names no core
 * waiter of the binding's provider.
 */
export async function reconcileCoreCapacityWait(
  services: CoreCodexWakeServices & {
    bus: EventBus;
    /** Present on the workflow's reconcile; the in-turn arm has just placed. */
    settings?: Settings;
    /** Logs the end of a wait this reconcile settles. */
    observability?: Observability;
  },
  binding: CapacityWaitBinding,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    waiterId: string;
    generation: number;
    now?: Date;
  },
): Promise<CoreCodexReconcileResult | null> {
  let waiter = await binding.getWaiterById(services.db, input);
  if (!waiter) return null;
  if (waiter.accountId !== input.accountId || waiter.generation !== input.generation) {
    await deliverSubscriptionCoreCodexWakes(services, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
    }).catch(() => undefined);
    return { action: "stale" };
  }
  // Parked turns of one pool are released through the pool's line, in order
  // and at a pace (capacity-release-line.ts), so capacity coming back never
  // resumes the whole backlog at once. Only a turn that may hold a ticket
  // reads its standing here; any other reads it once capacity is back.
  const nowMs = input.now?.getTime() ?? Date.now();
  const releaseLine = subscriptionCapacityLine(waiter.provider, input.accountId);
  const readReleaseState = async () =>
    await readSubscriptionCapacityReleaseState(services.db, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      turnId: waiter!.blockedTurnId,
      executionGeneration: waiter!.blockedTurnGeneration,
      line: releaseLine,
    }).catch(() => null);
  const releaseState =
    waiter.blockedTurnLive === false ||
    waiter.blockedTurnHoldsReleaseTicket === false ||
    (binding.provider === "api_key" && waiter.nextCheckAt.getTime() > nowMs)
      ? undefined
      : await readReleaseState();
  const heldTicket = releaseState?.ticket ?? null;
  // A plain timer recheck of a turn the line has not reached is this one
  // read, without the wake repair, a usage refresh or a placement
  // evaluation. A wake (capacity, goal or access news) or a turn that has
  // not been evaluated in full for HELD_TICKET_FULL_CHECK_MS evaluates in
  // full and keeps its place, so revocation, supersession and failover are
  // never held up by the line for longer than an ordinary parked check.
  // A waiter read without its timestamp is evaluated in full.
  const timerRecheck =
    waiter.wakeRevision <= waiter.observedWakeRevision &&
    waiter.updatedAt !== undefined &&
    nowMs - waiter.updatedAt.getTime() < HELD_TICKET_FULL_CHECK_MS;
  if (heldTicket && !heldTicket.admitted && timerRecheck) {
    // The admission time is on the database clock: bound it on this one, so
    // a skewed worker clock neither spins on an immediate recheck nor waits
    // past the longest hold.
    return {
      action: "waiting",
      ...subscriptionCoreCodexCapacityWaitRef(waiter),
      nextCheckAt: new Date(
        Math.min(
          Math.max(heldTicket.admitAtMs, nowMs + CAPACITY_RELEASE_LINE.minHoldMs),
          nowMs + CAPACITY_RELEASE_LINE.maxHoldMs,
        ),
      ).toISOString(),
    };
  }
  // Repair: drain this workspace's typed wakes that a crash left behind.
  await deliverSubscriptionCoreCodexWakes(services, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
  }).catch(() => undefined);
  if (
    binding.provider === "api_key" &&
    waiter.blockedTurnLive !== false &&
    waiter.nextCheckAt.getTime() > (input.now?.getTime() ?? Date.now())
  ) {
    // Generic API keys have no common balance endpoint. Only the due timer
    // releases the exact blocked turn to try its request again. An ordinary
    // input wake neither sends a request nor pushes that timer farther out.
    return {
      action: "waiting",
      ...subscriptionCoreCodexCapacityWaitRef(waiter),
      nextCheckAt: waiter.nextCheckAt.toISOString(),
    };
  }
  if (
    binding.provider !== "api_key" &&
    binding.refreshBeforeReconcile &&
    services.settings &&
    waiter.blockedTurnLive !== false
  ) {
    const turn = await readSubscriptionCoreTurnIdentity(services.db, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      turnId: waiter.blockedTurnId,
    });
    // Without the exact accepted identity the evaluation below revokes.
    if (turn) {
      await binding
        .refreshBeforeReconcile({ db: services.db, settings: services.settings }, turn)
        .catch(() => undefined);
    }
    // A recovery the re-read found woke this waiter: evaluate at that revision.
    waiter = await binding.getWaiterById(services.db, input);
    if (!waiter || waiter.accountId !== input.accountId || waiter.generation !== input.generation)
      return { action: "stale" };
  }
  // A row left behind by a Steer, Cancel or other transition is superseded by
  // the reconcile without placing (a non-run evaluation never resumes).
  const evaluation: SubscriptionCoreCodexWaitEvaluation =
    waiter.blockedTurnLive === false
      ? { kind: "paused" }
      : binding.provider === "api_key"
        ? { kind: "run" }
        : await evaluateCoreBlockedTurn(services, binding, {
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            sessionId: input.sessionId,
            turnId: waiter.blockedTurnId,
          });
  // Capacity is back for this turn: it takes its place in the pool's line
  // (or keeps the one it holds). A turn whose retry is still held takes none
  // (it would not use it), and when its standing could not be read, or the
  // line cannot be reached, nothing is paced.
  const standing =
    evaluation.kind === "run" && waiter.blockedTurnLive !== false
      ? releaseState === undefined
        ? await readReleaseState()
        : releaseState
      : null;
  const release: SubscriptionCapacityReleaseTicket | undefined =
    !standing || standing.retryHeldUntilMs !== null
      ? undefined
      : (standing.ticket ??
        (await takeCapacityReleaseTicket(services.db, { line: releaseLine })
          .then((taken) => ({
            line: releaseLine,
            ticket: taken.ticket,
            admitted: taken.admitted,
            admitAtMs: taken.admitAtMs,
          }))
          .catch(() => undefined)));
  const result = await binding.reconcileWaiter(services.db, {
    ...input,
    evaluatedWakeRevision: waiter.wakeRevision,
    evaluation,
    ...(release ? { release } : {}),
  });
  if (heldTicket && evaluation.kind === "wait") {
    // The line released this turn but its pool ran out again: the line
    // slows, so the rest of the backlog is not released into a dry pool.
    await slowCapacityReleaseLine(services.db, heldTicket).catch(() => undefined);
  }
  await publishDurableSessionEvents(
    services.bus,
    input.workspaceId,
    input.sessionId,
    result.events,
  );
  if (result.action === "resumed" || (result.action === "superseded" && result.reason)) {
    // Pairs with "Turn started waiting for subscription capacity" (the arm).
    // A Steer or Cancel that ends a wait deletes the waiter in its own
    // commit and is logged by neither line.
    const parkedAt = result.parkedAt ?? null;
    services.observability?.info("Turn stopped waiting for subscription capacity", {
      provider: waiter.provider,
      outcome: result.action,
      reason: result.action === "superseded" ? result.reason : "capacity_available",
      waitReason: waiter.waitReason,
      waitedSeconds: parkedAt
        ? Math.max(0, Math.round((Date.now() - parkedAt.getTime()) / 1000))
        : null,
      waiterId: waiter.waiterId,
      generation: waiter.generation,
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      turnId: waiter.blockedTurnId,
    });
  }
  if (result.action === "waiting") {
    return { action: "waiting", ...subscriptionCoreCodexCapacityWaitRef(result.waiter) };
  }
  return { action: result.action };
}
