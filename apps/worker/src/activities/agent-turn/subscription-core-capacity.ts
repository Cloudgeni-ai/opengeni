/**
 * Chat-turn placement on the shared subscription core, for any provider
 * (generalized from the M3 Codex placement, inventory EP-T01..T05). A
 * provider supplies a `CoreTurnPlacementProvider`: its database runtimes and
 * the few genuinely provider-specific steps (Codex refreshes plan
 * entitlements before placement and records a selection receipt). Nothing
 * here names a provider.
 */
import {
  childWaitingCapacityDedupeKey,
  getSessionGoal,
  slowCapacityReleaseLine,
  subscriptionCoreTurnActor,
} from "@opengeni/db";
import type {
  Database,
  SubscriptionCorePlacement,
  SubscriptionCorePlacementRequest,
  SubscriptionCoreTurnIdentity,
} from "@opengeni/db";
import { readSubscriptionCoreTurnIdentity } from "@opengeni/db";
import { publishDurableSessionEvents } from "@opengeni/events";
import { deliverChildLifecycleOutboxToParent } from "../parent-wake";
import { handOverWaitToSteer } from "./waiting-steer";
import {
  recordTurnStartupPhase,
  measureTurnStartupPhase,
  type TurnStartupPhase,
} from "../../observability-metrics/turn-startup";
import type { CapacityPhaseDeps, CapacityPhaseOutcome } from "./codex-capacity";
import {
  subscriptionCoreCapacityFailure,
  subscriptionCoreCapacityWaitPayload,
  subscriptionCoreLeaseBusyFailure,
} from "./codex-core-errors";
import type { CoreSubscriptionTurnLease } from "./credential-leases";
import type { RunAgentTurnResult } from "../types";
import type { SubscriptionCoreTurn } from "./turn-context";
import {
  reconcileCoreCapacityWait,
  type CapacityWaitBinding,
} from "../subscription-core-codex-waits";
import { type CoreWaitBinding } from "../subscription-core-codex-wait-binding";
import {
  subscriptionCapacityArmingDiagnostic,
  subscriptionCapacityArmingFailure,
} from "./subscription-capacity-arming";

type WaitPlacement = Extract<SubscriptionCorePlacement, { kind: "wait" }> & {
  /** Fresh failover evaluation hints, never authority. */
  candidateProviders?: readonly string[];
};
type RunPlacement = Extract<SubscriptionCorePlacement, { kind: "run" }>;

/** One provider's chat placement on the core, as the worker uses it. */
export type CoreTurnPlacementProvider = {
  /** The provider id on the core. */
  id: string;
  /** The provider's name in failure copy. */
  displayName: string;
  /** The startup-phase metric's provider label. */
  startupPhaseProvider: string;
  leaseTtlMs: number;
  /** The turn's lease for this provider. */
  lease: (deps: CapacityPhaseDeps) => CoreSubscriptionTurnLease;
  place: (
    db: Database,
    request: SubscriptionCorePlacementRequest,
  ) => Promise<SubscriptionCorePlacement>;
  /** Quarantines that ran out return to service before placement reads the world. */
  recoverHealth: (deps: CapacityPhaseDeps, identity: SubscriptionCoreTurnIdentity) => Promise<void>;
  /** A provider-specific read before placement (Codex: plan entitlements). */
  beforePlacement?: (
    deps: CapacityPhaseDeps,
    identity: SubscriptionCoreTurnIdentity,
  ) => Promise<void>;
  /** Record the placement on the provider's turn fields. */
  adopt: (deps: CapacityPhaseDeps, core: SubscriptionCoreTurn, placement: RunPlacement) => void;
  /** The provider's selection receipt (events and metrics), if it records one. */
  recordSelection?: (
    deps: CapacityPhaseDeps,
    placement: RunPlacement,
    turnId: string,
  ) => Promise<void>;
  /**
   * Park a chat turn on the durable core waiter. Without it a wait is a
   * terminal capacity failure (fail closed; the session stays usable).
   */
  park?: (deps: CapacityPhaseDeps, wait: WaitPlacement) => Promise<CapacityPhaseOutcome>;
  isSourceDisconnected: (
    db: Database,
    identity: SubscriptionCoreTurnIdentity,
    connectionId: string,
  ) => Promise<boolean>;
  sourceDisconnectedError: () => Error;
  /** The attempt-fence refusal the selection receipt raises. */
  isAttemptFenced: (error: unknown) => boolean;
};

/**
 * Whether an error (or a cause up to eight deep) is a core source disconnect
 * of any provider: every provider's `sourceDisconnectedError` carries the
 * shared code `subscription_core_source_disconnected`.
 */
export function isCoreSourceDisconnectedError(error: unknown): boolean {
  let current = error;
  for (let depth = 0; depth < 8 && current instanceof Error; depth++) {
    if ((current as { code?: unknown }).code === "subscription_core_source_disconnected")
      return true;
    current = current.cause;
  }
  return false;
}

const CORE_SOURCE_LIFECYCLE_CODES = new Set([
  "subscription_core_source_disconnected",
  "subscription_core_source_unavailable",
]);

/**
 * Whether an error (or a cause up to eight deep) is a core source state met
 * at the pre-dispatch fence, of any provider: a graceful disconnect or a
 * health quarantine. Both re-place the same turn, so callers that rethrow
 * for recovery treat them alike.
 */
export function isCoreSourceLifecycleError(error: unknown): boolean {
  let current = error;
  for (let depth = 0; depth < 8 && current instanceof Error; depth++) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && CORE_SOURCE_LIFECYCLE_CODES.has(code)) return true;
    current = current.cause;
  }
  return false;
}

/** Lifecycle disappearance is not an auth refusal or an ordinary account pause. */
export async function assertCoreSourceConnected(
  db: Database,
  provider: Pick<CoreTurnPlacementProvider, "isSourceDisconnected" | "sourceDisconnectedError">,
  core: Pick<SubscriptionCoreTurn, "identity" | "connectionId">,
): Promise<void> {
  if (await provider.isSourceDisconnected(db, core.identity, core.connectionId)) {
    throw provider.sourceDisconnectedError();
  }
}

/**
 * Wrap a core credential resolver for one attempt: every read and refresh
 * rechecks the source (a read through its own credential load) and this
 * attempt's live lease. A lost lease marks the
 * local holder lost, so dispatch stops with the ordinary lease-loss error; a
 * failure is reclassified as a disconnect only on proven lifecycle
 * disconnect, never on an ordinary pause.
 */
export function guardCoreTokenResolver<Snapshot>(
  db: Database,
  provider: Pick<CoreTurnPlacementProvider, "isSourceDisconnected" | "sourceDisconnectedError">,
  core: SubscriptionCoreTurn,
  lease: CoreSubscriptionTurnLease,
  resolver: { getToken: () => Promise<Snapshot>; refresh: () => Promise<Snapshot> },
  isLeaseLost: (error: unknown) => boolean,
): { getToken: () => Promise<Snapshot>; refresh: () => Promise<Snapshot> } {
  // A read needs no source check before it: a disconnected connection is
  // disabled and scrubbed (a table check), so the credential load refuses it
  // in its own lease-scoped transaction, and the catch below names that
  // refusal a disconnect. A refresh may reach the provider, so it checks the
  // source first.
  const guarded =
    (resolve: () => Promise<Snapshot>, checkSourceFirst: boolean) =>
    async (): Promise<Snapshot> => {
      if (checkSourceFirst) await assertCoreSourceConnected(db, provider, core);
      try {
        lease.assertUsable();
        return await resolve();
      } catch (error) {
        // The loader/refresh may have raced secret scrubbing or lease expiry.
        // Reclassify only a proven lifecycle disconnect, never ordinary pause.
        await assertCoreSourceConnected(db, provider, core);
        if (isLeaseLost(error)) {
          lease.markLost("not_found");
          lease.assertUsable();
        }
        throw error;
      }
    };
  const load = guarded(resolver.getToken, false);
  let next: Promise<Snapshot> | null = null;
  core.loadNextCredential = () => {
    next = load();
    return next.then(
      () => undefined,
      () => undefined,
    );
  };
  return {
    getToken: () => {
      const loaded = next ?? load();
      next = null;
      return loaded;
    },
    refresh: guarded(resolver.refresh, true),
  };
}

/**
 * The last step before a core request reaches the wire: its reservation.
 * The reservation is the dispatch fence. In one transaction it rechecks the
 * accepted turn and attempt, reads the source under the connection lock
 * (disconnected or paused refuses) and holds the live lease KEY SHARE while
 * it inserts the one-shot permit, so separate source and lease reads before
 * it would prove nothing more and cost two more sequential transactions per
 * model request. A lease the reservation finds lost marks the local holder
 * lost and stops with the lease's own loss error, as the separate lease read
 * did.
 */
export async function admitCoreRequest<T>(
  lease: Pick<CoreSubscriptionTurnLease, "assertUsable" | "markLost">,
  reserve: () => Promise<T>,
  isLeaseLost: (error: unknown) => boolean,
): Promise<T> {
  lease.assertUsable();
  try {
    return await reserve();
  } catch (error) {
    if (isLeaseLost(error)) {
      lease.markLost("not_found");
      lease.assertUsable();
    }
    throw error;
  }
}

/** The lease reference a core turn's credential reads and requests carry. */
export function coreLeaseRef(
  lease: CoreSubscriptionTurnLease,
  core: Pick<SubscriptionCoreTurn, "connectionId">,
  displayName: string,
): { connectionId: string; holderId: string; generation: number } {
  if (!lease.holderId || lease.generation === null) {
    throw new Error(`Core ${displayName} lease was not acquired before credential materialization`);
  }
  if (lease.subscriptionCoreConnection !== core.connectionId) {
    throw new Error(`Core ${displayName} lease does not hold the placed connection`);
  }
  return {
    connectionId: core.connectionId,
    holderId: lease.holderId,
    generation: lease.generation,
  };
}

export async function selectCoreSubscriptionTurnCapacity(
  deps: CapacityPhaseDeps,
  provider: CoreTurnPlacementProvider,
): Promise<CapacityPhaseOutcome> {
  const {
    input,
    db,
    observability,
    control,
    attempt,
    claimedResult,
    acknowledgeLostAttemptOwnership,
    turn,
    turnExecutionPolicy,
  } = deps;
  const lease = provider.lease(deps);
  const turnId = attempt.turnId;
  const holderId = lease.holderId;
  if (!turnId) throw new Error("Turn id was not initialized");
  if (!holderId) throw new Error(`${provider.displayName} lease holder was not initialized`);
  // A compaction turn places, leases and refreshes exactly like a chat turn
  // (PR 2c): the same accepted authority (copied from the turn it compacts
  // after), lease, and history sanitization. A session locked to a provider
  // by its compaction state keeps it because placement uses only the
  // accepted model with cross-provider failover off.

  const fenced = (exitReason: string): CapacityPhaseOutcome => {
    acknowledgeLostAttemptOwnership();
    control.activityStatus = "cancelled";
    control.turnMetricOutcome = "cancelled";
    return { exit: claimedResult({ status: "cancelled", exitReason }) };
  };

  const startedAt = performance.now();
  const measure = <T>(phase: TurnStartupPhase, run: () => Promise<T>) =>
    measureTurnStartupPhase(
      observability,
      {
        phase,
        provider: provider.startupPhaseProvider,
        backend: turn.sandboxBackend,
      },
      run,
    );
  let outcome: "completed" | "failed" = "completed";
  try {
    const identity = await measure("credential_identity_read", () =>
      readSubscriptionCoreTurnIdentity(db, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        turnId,
      }),
    );
    if (!identity) return fenced("placement_identity_missing");
    await measure("credential_health_recovery", () => provider.recoverHealth(deps, identity));
    await provider.beforePlacement?.(deps, identity);
    const leaseRequestedAt = performance.now();
    const placement = await measure("credential_placement", () =>
      provider.place(db, {
        identity,
        attemptId: input.attemptId,
        executionGeneration: attempt.executionGeneration,
        holderId,
        productModelId: turnExecutionPolicy.productModelId,
        reasoningLevel: turnExecutionPolicy.reasoningEffort,
        leaseTtlMs: provider.leaseTtlMs,
      }),
    );
    switch (placement.kind) {
      case "not_visible":
      case "attempt_fenced":
        return fenced(`placement_${placement.kind}`);
      case "lease_busy":
        throw subscriptionCoreLeaseBusyFailure(
          placement.leasedUntil,
          placement.cause,
          provider.displayName,
        );
      case "wait":
        // Maintenance never parks: compaction is cancelled instead of holding
        // a capacity waiter. An operator request is preserved and runs again
        // with the session's next work; an automatic `proactive` request is
        // dropped, so it cannot keep winning claims ahead of pending input
        // with nothing to wake it when capacity returns.
        if (turn.source === "compaction") return await deferCoreCompaction(deps, placement);
        // Park the same turn on the durable core waiter (EP-T09); it resumes
        // when placement can serve it again (a reset, a wake or a timer).
        if (provider.park) return await provider.park(deps, placement);
        throw subscriptionCoreCapacityFailure(
          placement.reason,
          placement.earliestResetAt,
          provider.displayName,
          placement.waitAccount,
        );
      case "run":
        break;
    }

    provider.adopt(
      deps,
      {
        identity,
        connectionId: placement.connectionId,
        placedRefreshGeneration: placement.refreshGeneration,
        personal: placement.personal,
      },
      placement,
    );
    lease.useSubscriptionCoreLease(placement.connectionId, subscriptionCoreTurnActor(identity));
    lease.generation = attempt.executionGeneration;
    lease.confirmedUntilMs = leaseRequestedAt + provider.leaseTtlMs;
    lease.held = true;
    lease.startHeartbeat();

    if (provider.recordSelection) {
      await measure("credential_selection_receipt", () =>
        provider.recordSelection!(deps, placement, turnId),
      );
    }
    return { ok: true };
  } catch (error) {
    outcome = "failed";
    if (provider.isAttemptFenced(error)) return fenced("placement_selection_fenced");
    throw error;
  } finally {
    recordTurnStartupPhase(observability, {
      phase: "credential_selection",
      provider: provider.startupPhaseProvider,
      backend: turn.sandboxBackend,
      outcome,
      durationSeconds: (performance.now() - startedAt) / 1_000,
    });
  }
}

/**
 * The compaction capacity outcome on a core wait. The settlement decides from
 * the request label under the session lock: an operator request is preserved
 * (`requestPreserved: true`), a `proactive` one is dropped with a
 * `capacity_unavailable` skipped landmark (`requestPreserved: false`).
 */
async function deferCoreCompaction(
  deps: CapacityPhaseDeps,
  wait: WaitPlacement,
): Promise<CapacityPhaseOutcome> {
  const { eventing, control, claimedResult } = deps;
  const settled = await eventing.settle({
    events: [
      {
        type: "turn.cancelled",
        payload: {
          maintenance: "context_compaction",
          reason: "subscription_capacity_unavailable",
          waitReason: wait.reason,
          requestPreserved: true,
        },
      },
      { type: "session.status.changed", payload: { status: "idle" } },
    ],
    turnStatus: "cancelled",
    sessionStatus: "idle",
    activeTurnId: null,
    dropProactiveCompactionRequest: true,
  });
  if (!settled)
    return {
      exit: claimedResult({ status: "cancelled", exitReason: "compaction_deferral_refused" }),
    };
  control.turnMetricOutcome = "cancelled";
  control.activityStatus = "idle";
  return { exit: claimedResult({ status: "idle", deferredUntilWake: true }) };
}

/**
 * Arm the session's core waiter for this attempt's turn and re-evaluate it at
 * once: a capacity change that committed before the waiter existed could not
 * wake it, so the arm closes that edge itself (as the legacy Codex arm does).
 * Any provider: `waits` supplies its waiter entry points.
 */
export async function parkCoreSubscriptionTurn(
  deps: CapacityPhaseDeps,
  wait: WaitPlacement,
  waits: CoreWaitBinding,
  displayName: string,
): Promise<CapacityPhaseOutcome> {
  return await parkProviderCapacityTurn(
    deps,
    wait,
    waits,
    subscriptionCoreCapacityWaitPayload(
      wait.reason,
      wait.earliestResetAt,
      displayName,
      wait.waitAccount,
    ),
  );
}

type ParkCapacityDeps = Pick<
  CapacityPhaseDeps,
  | "input"
  | "db"
  | "bus"
  | "settings"
  | "control"
  | "attempt"
  | "claimedResult"
  | "acknowledgeLostAttemptOwnership"
  | "observability"
  | "wakeSessionWorkflow"
  | "signalCodexCapacityWorkflow"
> & {
  eventing: { settle: CapacityPhaseDeps["eventing"]["settle"] };
  session: Pick<CapacityPhaseDeps["session"], "parentSessionId">;
};

/** Both placement and a definitive billing refusal park the same logical turn. */
export async function parkProviderCapacityTurn(
  deps: ParkCapacityDeps,
  wait: Pick<
    WaitPlacement,
    "reason" | "earliestResetAt" | "healthRetryAt" | "waitAccount" | "candidateProviders"
  >,
  waits: CapacityWaitBinding,
  failurePayload: Record<string, unknown>,
): Promise<{ exit: RunAgentTurnResult }> {
  const {
    input,
    db,
    bus,
    control,
    attempt,
    claimedResult,
    acknowledgeLostAttemptOwnership,
    signalCodexCapacityWorkflow,
  } = deps;
  const turnId = attempt.turnId!;
  // A turn its pool's line just released found the pool exhausted again (or
  // its credits still gone): the line slows, so the rest of the backlog
  // follows the pool's capacity instead of piling back into the wait.
  const released = attempt.subscriptionCapacityRelease;
  if (released && released.executionGeneration + 1 === attempt.executionGeneration) {
    await slowCapacityReleaseLine(db, { line: released.line, ticket: released.ticket }).catch(
      () => undefined,
    );
  }
  const arm = async () => {
    const goal = await getSessionGoal(db, input.workspaceId, input.sessionId);
    const activeGoal = goal?.status === "active" ? goal : null;
    return await waits.arm(db, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      turnId,
      attemptId: input.attemptId,
      goalId: activeGoal?.id ?? null,
      goalVersion: activeGoal?.version ?? null,
      waitReason: wait.reason,
      earliestResetAt: wait.earliestResetAt,
      healthRetryAt: wait.healthRetryAt,
      ...(wait.waitAccount ? { waitAccount: wait.waitAccount } : {}),
      ...(wait.candidateProviders !== undefined
        ? { candidateProviders: wait.candidateProviders }
        : {}),
      failurePayload,
    });
  };
  let armed: Awaited<ReturnType<CoreWaitBinding["arm"]>>;
  try {
    armed = await arm();
    // The goal changed between its read and the arm: read it again.
    for (
      let retry = 0;
      retry < 2 && armed.action === "stale" && armed.reason === "goal_changed";
      retry++
    )
      armed = await arm();
  } catch (error) {
    // Connectivity failures may hide a committed waiter: recover this exact
    // attempt rather than overwriting it with a terminal failure.
    const failure = subscriptionCapacityArmingFailure(waits.provider, error);
    if (!failure) throw error;
    deps.observability.warn(
      "Subscription capacity wait could not be armed",
      subscriptionCapacityArmingDiagnostic(waits.provider, error),
    );
    const settled = await deps.eventing.settle({
      events: [
        { type: "turn.failed", payload: failure },
        { type: "session.status.changed", payload: { status: "idle" } },
      ],
      turnStatus: "failed",
      sessionStatus: "idle",
      activeTurnId: null,
    });
    if (!settled) {
      acknowledgeLostAttemptOwnership();
      control.turnMetricOutcome = "cancelled";
      control.activityStatus = "cancelled";
      return {
        exit: claimedResult({
          status: "cancelled",
          exitReason: "capacity_wait_failure_settlement_refused",
        }),
      };
    }
    control.activityError = error;
    control.turnMetricOutcome = "failed";
    control.activityStatus = "idle";
    return { exit: claimedResult({ status: "idle" }) };
  }
  await publishDurableSessionEvents(bus, input.workspaceId, input.sessionId, armed.events);
  let exitReason: string;
  if (armed.action === "waiting") {
    // A replayed arm that finds its own wait already in place writes no
    // events and is not a new wait.
    if (armed.events.length > 0) {
      deps.observability.info("Turn started waiting for subscription capacity", {
        provider: armed.waiter.provider,
        waitReason: armed.waiter.waitReason,
        earliestResetAt: armed.waiter.earliestResetAt?.toISOString() ?? null,
        nextCheckAt: armed.waiter.nextCheckAt.toISOString(),
        waiterId: armed.waiter.waiterId,
        generation: armed.waiter.generation,
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        turnId,
        attemptId: input.attemptId,
      });
    }
    // A Steer that was waiting for this turn's next model step replaces the
    // capacity wait now (its waiter goes with the superseded turn).
    if (
      await handOverWaitToSteer(db, bus, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        turnId,
      })
    ) {
      if (armed.events.length > 0) {
        deps.observability.info("Turn stopped waiting for subscription capacity", {
          provider: armed.waiter.provider,
          outcome: "superseded",
          reason: "steer",
          waitReason: armed.waiter.waitReason,
          waitedSeconds: 0,
          waiterId: armed.waiter.waiterId,
          generation: armed.waiter.generation,
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          turnId,
        });
      }
      control.turnMetricOutcome = "cancelled";
      control.activityStatus = "idle";
      return { exit: claimedResult({ status: "idle" }) };
    }
    const evaluated = await reconcileCoreCapacityWait(
      {
        db,
        bus,
        signalCodexCapacityWorkflow,
        settings: deps.settings,
        observability: deps.observability,
      },
      waits,
      {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        waiterId: armed.waiter.waiterId,
        generation: armed.waiter.generation,
      },
    );
    if (evaluated?.action === "resumed") {
      control.turnMetricOutcome = "recovering";
      control.turnRecoveryCause = "provider";
      control.activityStatus = "recovering";
      return { exit: claimedResult({ status: "recovering" }) };
    }
    if (evaluated?.action === "waiting") {
      // A long wait told the worker's parent in the arm commit; deliver it now
      // so the parent hears at once (the outbox reaper is only the fallback).
      if (deps.settings.childLifecycleNoticesEnabled && deps.session.parentSessionId) {
        await deliverChildLifecycleOutboxToParent(
          {
            db,
            bus,
            settings: deps.settings,
            observability: deps.observability,
            wakeSessionWorkflow: deps.wakeSessionWorkflow,
          },
          input.workspaceId,
          input.sessionId,
          childWaitingCapacityDedupeKey({
            childSessionId: input.sessionId,
            waiterId: armed.waiter.waiterId,
          }),
          { requireRow: false },
        );
      }
      control.turnMetricOutcome = "waiting_capacity";
      control.activityStatus = "waiting_capacity";
      return {
        exit: claimedResult({
          status: "waiting_capacity",
          capacityWait: {
            ...(evaluated.provider ? { provider: evaluated.provider } : {}),
            waiterId: evaluated.waiterId,
            generation: evaluated.generation,
            nextCheckAt: evaluated.nextCheckAt,
            wakeRevision: evaluated.wakeRevision,
          },
        }),
      };
    }
    exitReason = `capacity_reconcile_${evaluated?.action ?? "unavailable"}`;
  } else {
    exitReason = `capacity_wait_${armed.reason}`;
  }
  acknowledgeLostAttemptOwnership();
  control.turnMetricOutcome = "cancelled";
  control.activityStatus = "cancelled";
  return { exit: claimedResult({ status: "cancelled", exitReason }) };
}
