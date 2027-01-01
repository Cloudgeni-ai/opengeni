/**
 * In-turn re-placement after a definitive refusal on a chat turn placed by
 * the shared subscription core, for any provider (generalized from the M3
 * Codex failover, PR 2a; Codex binds it in `codex-core-failover.ts` under
 * the names it shipped).
 *
 * The refusal was already recorded against the leased connection (failure
 * receipt plus the state that keeps placement away from it). After a durable
 * checkpoint the same accepted turn is recovered with a new attempt, whose
 * placement chooses again under the core rules: another eligible account, or
 * a durable wait when nothing can serve it. An explicit choice never fails
 * over: its placement waits on the chosen account.
 *
 * An account that is out of capacity, and is held back for it, never fails the
 * turn: a long turn may meet any number of them, and once none is left its
 * placement waits. Every other refusal since the model last answered, by any
 * account, counts toward the turn's bound, so a turn cannot alternate between
 * failing accounts forever; the refusal that reaches the bound fails the turn
 * with typed copy and leaves the session usable.
 */
import {
  isSubscriptionCapacityRefusal,
  requestSessionTurnRecovery,
  readSubscriptionCoreTurnFailoverBudget,
  settleSubscriptionTurnCapacityRefusal,
  SUBSCRIPTION_CORE_SERVING_FAILOVER_LIMIT,
  type Database,
  type SubscriptionCoreProvider,
  type SubscriptionCoreTurnIdentity,
} from "@opengeni/db";
import { publishDurableSessionEvents } from "@opengeni/events";
import { deliverFailedChildTurnToParent } from "../parent-wake";
import type { RunAgentTurnResult } from "../types";
import {
  subscriptionCoreFailoverExhaustedFailure,
  subscriptionCoreServingFailoverExhaustedFailure,
} from "./codex-core-errors";
import type { CoreSubscriptionTurnLease } from "./credential-leases";
import type { TurnFailureDeps } from "./failure-settlement/deps";
import type { SubscriptionCoreTurn } from "./turn-context";

/** One provider's failover inputs. */
export type CoreFailoverBinding = {
  provider: SubscriptionCoreProvider;
  displayName: string;
  lease: (deps: TurnFailureDeps) => CoreSubscriptionTurnLease;
  countRefusals: (db: Database, identity: SubscriptionCoreTurnIdentity) => Promise<number | null>;
  /** Refusals one turn may take before it stops. */
  refusalLimit: number;
  /** The in-turn recovery's reason and its detail's provider label. */
  recoveryReason: string;
  recoveryProvider: string;
  metrics: {
    checkpoints: { name: string; help: string };
    settlements: { name: string; help: string };
    labels: (deps: TurnFailureDeps) => Record<string, string>;
  };
};

/**
 * A recorded refusal (`unbounded`: it does not count toward the bound), a
 * graceful disconnect, or a health quarantine of the leased source met at
 * the pre-dispatch fence (recorded by this or any other turn's refusal; the
 * turn's authority over the source is intact).
 */
export type CoreFailoverRefusal =
  | {
      kind: string;
      unbounded: boolean;
      /** The refused model, when only it was refused. */
      modelId?: string;
    }
  | CoreSourceLifecycleRefusal;

/** A source state met before a request was admitted: no refusal of this turn to record or count. */
export type CoreSourceLifecycleRefusal = "source_disconnected" | "source_unavailable";

/**
 * Refusals one turn may take in a row before it stops: at most three in-turn switches
 * (the contract and design require a bound but do not fix it; this is the
 * small fixed bound chosen for M3, see design 5.1.1 "PR 2a"). The count starts
 * afresh when the model answers, and leaves out accounts held back because
 * they are out of capacity.
 */
export const SUBSCRIPTION_CORE_TURN_REFUSAL_LIMIT = 4;

const CAPACITY_REPEAT_MAX_MS = 60_000;

/**
 * The pause before the next attempt when the same account said again that it
 * is out of capacity. Placement normally keeps away from it, so the first time
 * needs none; an account whose quota still reads as available would otherwise
 * be asked again at once. An unreadable count pauses as the second time does.
 */
export function capacityRepeatDelayMs(refusals: number | null): number {
  const repeats = refusals === null ? 1 : refusals - 1;
  return repeats < 1 ? 0 : Math.min(CAPACITY_REPEAT_MAX_MS, 1_000 * 2 ** Math.min(6, repeats - 1));
}

/**
 * The shared failover metrics, labelled by provider (Codex keeps its M3
 * `opengeni_codex_failover_*` metrics with `workspace_key`).
 */
export function subscriptionCoreFailoverMetrics(provider: string): CoreFailoverBinding["metrics"] {
  return {
    checkpoints: {
      name: "opengeni_subscription_core_failover_checkpoints_total",
      help: "Durable subscription-core failover checkpoint attempts by provider and outcome.",
    },
    settlements: {
      name: "opengeni_subscription_core_failover_settlements_total",
      help: "Atomic subscription-core failover settlements by provider and outcome.",
    },
    labels: () => ({ provider }),
  };
}

/** Pure bound: fail over while under the limit, stop at it. */
export function coreFailoverDisposition(
  refusals: number | null,
  limit: number,
): "failover" | "exhausted" | "unrecorded" {
  if (refusals === null || !Number.isSafeInteger(refusals) || refusals < 1) return "unrecorded";
  return refusals >= limit ? "exhausted" : "failover";
}

/**
 * Re-place the same turn after graceful source disappearance or a health
 * quarantine met before dispatch, without a refusal budget, or settle a recorded refusal within its bound. Returns
 * null when automatic replay is unsafe (the checkpoint did not become
 * durable, or the bound could not be read): the caller then fails the turn
 * with its typed copy instead.
 */
export async function failOverCoreSubscriptionTurn(
  deps: TurnFailureDeps,
  core: SubscriptionCoreTurn,
  refusal: CoreFailoverRefusal,
  binding: CoreFailoverBinding,
): Promise<RunAgentTurnResult | null> {
  const {
    error,
    input,
    db,
    bus,
    settings,
    observability,
    wakeSessionWorkflow,
    control,
    attempt,
    eventing,
    historySink,
    claimedResult,
    flushRuntimeBatcher,
    acknowledgeLostAttemptOwnership,
    acknowledgeRecoveryQuiescence,
  } = deps;
  const turnId = attempt.turnId;
  if (!turnId || !attempt.triggerEventId || !eventing.publish || !eventing.settle) return null;
  try {
    await flushRuntimeBatcher();
    await historySink.reconcileConversationTruth({ requireDurable: true });
    await core.requests?.checkpoint();
  } catch {
    observability.incrementCounter({
      ...binding.metrics.checkpoints,
      labels: { ...binding.metrics.labels(deps), outcome: "failed" },
    });
    return null;
  }
  // Logical disconnect/lease loss never proves an outstanding fetch quiescent.
  // The tool-less session-title request is cancelled and joined before
  // settlement and never enters history, so it does not fence failover.
  if (core.requests && !core.requests.canRecover()) return null;
  // A source state met before dispatch is not this turn's refusal: it records
  // no receipt and takes no refusal budget. The serving bound still applies.
  const lifecycle = typeof refusal === "string";
  // Excused only when known to be held back: an unreadable answer counts, and
  // still pauses the next attempt.
  const capacity =
    !lifecycle && isSubscriptionCapacityRefusal(refusal.kind)
      ? await settleSubscriptionTurnCapacityRefusal(
          db,
          binding.provider,
          core.identity,
          core.connectionId,
          refusal.modelId ?? core.productModelId,
        ).catch(() => null)
      : undefined;
  const outOfCapacity = capacity?.heldBack === true;
  const refusals = lifecycle
    ? null
    : await binding.countRefusals(db, core.identity).catch(() => null);
  const bounded = settings.subscriptionCrossProviderFailoverEnabled && !outOfCapacity;
  const servingBudget = bounded
    ? await readSubscriptionCoreTurnFailoverBudget(db, core.identity).catch(() => null)
    : null;
  if (bounded && servingBudget === null) return null;
  const disposition =
    servingBudget && servingBudget.steps >= SUBSCRIPTION_CORE_SERVING_FAILOVER_LIMIT
      ? "exhausted"
      : lifecycle || outOfCapacity || refusal.unbounded
        ? "failover"
        : coreFailoverDisposition(refusals, binding.refusalLimit);
  observability.incrementCounter({
    ...binding.metrics.settlements,
    labels: { ...binding.metrics.labels(deps), outcome: `core_${disposition}` },
  });
  if (disposition === "unrecorded") return null;

  // The next placement must not wait for this attempt's lease to expire.
  const lease = binding.lease(deps);
  lease.stopHeartbeat();
  await lease.releaseCurrent().catch(() => false);
  lease.held = false;

  if (disposition === "exhausted") {
    const failure = servingBudget
      ? subscriptionCoreServingFailoverExhaustedFailure(
          servingBudget.steps,
          SUBSCRIPTION_CORE_SERVING_FAILOVER_LIMIT,
        )
      : subscriptionCoreFailoverExhaustedFailure(
          refusals!,
          binding.refusalLimit,
          binding.displayName,
        );
    if (
      !(await eventing.settle({
        events: [
          {
            type: "turn.failed",
            payload: { ...failure.payload, recovery: "user_message" },
          },
          { type: "session.status.changed", payload: { status: "idle" } },
        ],
        turnStatus: "failed",
        sessionStatus: "idle",
        activeTurnId: null,
      }))
    ) {
      return claimedResult({
        status: "cancelled",
        exitReason: "failover_failure_settlement_refused",
      });
    }
    control.turnMetricOutcome = "failed";
    control.activityStatus = "idle";
    control.activityError = error;
    await deliverFailedChildTurnToParent(
      { db, bus, settings, observability, wakeSessionWorkflow },
      input.workspaceId,
      input.sessionId,
      turnId,
    );
    return claimedResult({ status: "idle" });
  }

  const continueDelayMs =
    capacity === undefined ? 0 : capacityRepeatDelayMs(capacity?.repeats ?? null);
  const recovery = await requestSessionTurnRecovery(db, input.workspaceId, {
    sessionId: input.sessionId,
    turnId,
    triggerEventId: attempt.triggerEventId,
    attemptId: input.attemptId,
    reason: binding.recoveryReason,
    ...(continueDelayMs > 0 ? { retryAfterMs: continueDelayMs } : {}),
    detail: {
      provider: binding.recoveryProvider,
      credentialId: core.connectionId,
      failureKind: lifecycle ? refusal : refusal.kind,
      // The legacy detail shape counts switches: refusal n (below the
      // bound) starts switch n of at most limit - 1. The exhausted failure
      // reports the refusals themselves (refusals / maxRefusals).
      ...(lifecycle || outOfCapacity
        ? {}
        : { failoverCount: refusals, maxFailovers: binding.refusalLimit - 1 }),
      ...(continueDelayMs > 0 ? { continueDelayMs } : {}),
    },
  });
  if (recovery.action === "stale") {
    acknowledgeLostAttemptOwnership();
    control.activityStatus = "cancelled";
    control.turnMetricOutcome = "cancelled";
    return claimedResult({ status: "cancelled", exitReason: "failover_recovery_stale" });
  }
  acknowledgeRecoveryQuiescence();
  await publishDurableSessionEvents(bus, input.workspaceId, input.sessionId, recovery.events);
  control.activityStatus = "recovering";
  control.turnMetricOutcome = "recovering";
  control.turnRecoveryCause = "provider";
  control.activityError = error;
  return claimedResult({
    status: "recovering",
    ...(continueDelayMs > 0 ? { continueDelayMs } : {}),
  });
}
