/**
 * Chat turns on the shared subscription core, for any provider (M3 PR 1,
 * extracted in M4).
 *
 * Everything here runs under the exact accepted turn (`withSubscriptionCoreAcceptedTurn`),
 * so a caller cannot use it as a general account, connection or session
 * reader. The provider is data (`SubscriptionCoreProvider`): its adapter
 * decodes and refreshes the credential, and supplies the health policy and
 * cache facts. The connection's `refresh_generation` advances on every
 * persisted refresh and fences quota observations.
 */
import { sql, type SQL } from "drizzle-orm";
import { subscriptionModelListNames, subscriptionTurnCatalogEntries } from "./known-model-list";
import { recordSubscriptionUsageReading, withSubscriptionUsageReading } from "./usage-reading";
import type { SubscriptionCoreOperationLeaseRef } from "./operations";

import { environmentsEncryptionKeyBytes, type Settings } from "@opengeni/config";

import {
  readTurnExecutionPolicyV1,
  EMPTY_SUBSCRIPTION_PERSONAL_AUTHORITY_V2,
  SubscriptionPersonalAuthorityV2,
  subscriptionPersonalAuthorityForProviderV2,
} from "@opengeni/contracts";

import {
  applyQuotaObservation,
  bindingStickiness,
  connectionIneligibility,
  connectionUsesExtraCredits,
  automaticallyUsable,
  decidePlacement,
  modelListRecheckAt,
  quotaCapacity,
  storedQuotaDocument,
  type Ineligibility,
  type ModelCooldownCause,
  type PlacementDecision,
  type PlacementInput,
  type PlacementSwitch,
  type ReselectionPoint,
  type ReselectionReason,
  type SubscriptionQuota,
} from "@opengeni/subscriptions";

import { type Answer, type Database, rawRows, withRlsContext } from "../database";
import { sent } from "../sent-together";

import {
  withSubscriptionCoreAcceptedTurn,
  withSubscriptionCoreProviderPlacementWorld,
  withSubscriptionCoreRefreshLock,
  type SubscriptionCoreAcceptedTurnIdentity,
} from "../subscription-core-placement-world";

import {
  acquireSubscriptionTurnLease,
  advanceSubscriptionBindingCacheClock,
  assertSubscriptionTurnLeaseCurrent,
  isSubscriptionSessionBindingRollingConflict,
  persistSubscriptionCoreRefreshWithPlan,
  readSubscriptionSessionBinding,
  releaseSubscriptionTurnLease,
  subscriptionTurnLeaseHeldSql,
  writeSubscriptionSessionBinding,
  type SubscriptionSessionBinding,
  subscriptionTurnLeaseCurrentSql,
} from "../subscription-core-repository";
import { decodeSubscriptionQuota } from "./quota-codec";

import {
  decodeSubscriptionCoreCredential,
  rotateSubscriptionCoreCredential,
} from "./credential-rotation";

import {
  memoByProvider,
  subscriptionCoreConnectionKind,
  subscriptionCoreProviderId,
  type SubscriptionCoreProvider,
} from "./provider";
import { projectSubscriptionCoreWait, type SubscriptionCoreWaitPresentation } from "./wait-reason";
import {
  countedSubscriptionTurnRefusalsSql,
  firstTurnRefusalEvidenceSql,
  nextTurnRefusalEvidenceSql,
} from "./turn-refusals";

/** The exact accepted turn plus its immutable v2 authority, read once per attempt. */
export type SubscriptionCoreTurnIdentity = SubscriptionCoreAcceptedTurnIdentity & {
  /** Parsed from `session_turns.subscription_authority`; NULL means no personal authority. */
  acceptedAuthorityV2: SubscriptionPersonalAuthorityV2;
};

/** The live chat-turn lease that authorizes credential reads and writes. */
export type SubscriptionCoreLeaseRef = {
  connectionId: string;
  holderId: string;
  generation: number;
};

/**
 * Read the session owner tuple and the turn's immutable v2 authority. The
 * owner is the session's recorded owner and its membership, never a viewer,
 * creator or live-membership inference; NULL authority is no personal
 * authority. A malformed stored value fails closed.
 */
export async function readSubscriptionCoreTurnIdentity(
  db: Database,
  input: { accountId: string; workspaceId: string; sessionId: string; turnId: string },
): Promise<SubscriptionCoreTurnIdentity | null> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (tx) => {
      const [row] = await rawRows<{
        owner_subject_id: string | null;
        owner_membership_id: string | null;
        initiating_human_subject_id: string | null;
        subscription_authority: unknown;
      }>(
        tx,
        sql`select session.owner_subject_id,
            session.owner_organization_membership_id::text as owner_membership_id,
            turn.initiating_human_subject_id, turn.subscription_authority
          from sessions session
          join session_turns turn on turn.account_id = session.account_id
            and turn.workspace_id = session.workspace_id and turn.session_id = session.id
          where session.account_id = ${input.accountId}::uuid
            and session.workspace_id = ${input.workspaceId}::uuid
            and session.id = ${input.sessionId}::uuid
            and turn.id = ${input.turnId}::uuid
          limit 1`,
      );
      if (!row) return null;
      return {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        turnId: input.turnId,
        sessionOwnerSubjectId: row.owner_subject_id,
        sessionOwnerMembershipId: row.owner_membership_id,
        initiatingHumanSubjectId: row.initiating_human_subject_id,
        acceptedAuthorityV2:
          row.subscription_authority === null
            ? EMPTY_SUBSCRIPTION_PERSONAL_AUTHORITY_V2
            : SubscriptionPersonalAuthorityV2.parse(row.subscription_authority),
      };
    },
  );
}

/**
 * The accepted model and reasoning level of a (waiting) turn, for evaluating
 * where it could run. The frozen execution policy wins; the turn columns are
 * the fallback for turns accepted without one. The resumed attempt re-verifies
 * its policy at claim, so this read never authorizes anything by itself.
 */
export async function readSubscriptionCoreTurnModel(
  db: Database,
  input: { accountId: string; workspaceId: string; sessionId: string; turnId: string },
): Promise<{ productModelId: string; reasoningLevel: string } | null> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (tx) => {
      const [row] = await rawRows<{
        model: string;
        reasoning_effort: string;
        metadata: Record<string, unknown> | null;
      }>(
        tx,
        sql`select model, reasoning_effort, metadata from session_turns
          where account_id = ${input.accountId}::uuid
            and workspace_id = ${input.workspaceId}::uuid
            and session_id = ${input.sessionId}::uuid and id = ${input.turnId}::uuid`,
      );
      if (!row) return null;
      const policy = readTurnExecutionPolicyV1(row.metadata ?? {});
      return policy.kind === "valid"
        ? {
            productModelId: policy.policy.productModelId,
            reasoningLevel: policy.policy.reasoningEffort,
          }
        : { productModelId: row.model, reasoningLevel: row.reasoning_effort };
    },
  );
}

/**
 * The RLS actor that core lease and credential operations run as for this turn.
 *
 * For a service-initiated turn in an owned session the session owner stands in
 * as the actor's initiating human, as `withSubscriptionCoreAcceptedTurn` does,
 * only so the owner's session rows are visible. It grants no personal
 * authority: personal access is decided from the turn's stored
 * `initiating_human_subject_id`, which stays NULL for service turns. The v2
 * placement helper refuses a NULL turn human, and the lease guard's
 * `authorize_subscription_personal_access` matches the stored turn human
 * exactly, so a service turn never leases, reads or refreshes a personal
 * connection.
 */
export function subscriptionCoreTurnActor(identity: SubscriptionCoreAcceptedTurnIdentity): {
  subjectId: string;
  initiatingHumanSubjectId: string | null;
} {
  return {
    subjectId: "service:subscription-core",
    initiatingHumanSubjectId: identity.sessionOwnerSubjectId
      ? (identity.initiatingHumanSubjectId ?? identity.sessionOwnerSubjectId)
      : null,
  };
}

export type SubscriptionCorePlacementRequest = {
  identity: SubscriptionCoreTurnIdentity;
  attemptId: string;
  executionGeneration: number;
  holderId: string;
  /** The turn's accepted product model; placement is strict to this provider's models. */
  productModelId: string;
  reasoningLevel: string;
  leaseTtlMs: number;
  now?: Date;
};

export type SubscriptionCorePlacement =
  | { kind: "not_visible" }
  /** Another attempt owns the turn, or a newer lease generation exists. */
  | { kind: "attempt_fenced" }
  /**
   * An older attempt's lease of this turn is still live; it expires at
   * `leasedUntil`. With `cause: "binding_conflict"`, no attempt holds the
   * turn: the session's binding kept changing while this placement was
   * deciding (retried like a busy lease).
   */
  | { kind: "lease_busy"; leasedUntil: Date | null; cause?: "binding_conflict" }
  | (SubscriptionCoreWaitPresentation & {
      kind: "wait";
      /** When a quarantined connection in this world returns, if any. */
      healthRetryAt: Date | null;
      explicitConnectionId: string | null;
    })
  | {
      kind: "run";
      connectionId: string;
      personal: boolean;
      switch: PlacementSwitch;
      /** This exact attempt already held a live lease on the connection. */
      reusedLease: boolean;
      explicit: boolean;
      previousConnectionId: string | null;
      rotationMode: "primary_first" | "spread";
      refreshGeneration: number;
      leasedUntil: Date;
      eligibleCount: number;
      connectedCount: number;
      /**
       * Why an automatic binding's account was not simply kept
       * (SUB-STICK-03): a forced reason or a cold cache. Null when the warm
       * account was kept, for an explicit choice and for a reused lease.
       */
      reselection: {
        reason: ReselectionReason;
        ineligibility: readonly Ineligibility[];
        points: readonly ReselectionPoint[];
      } | null;
    };

class SubscriptionBindingConflict extends Error {
  constructor() {
    super("Subscription session binding changed during placement");
    this.name = "SubscriptionBindingConflict";
  }
}

const BINDING_CONFLICT_RETRIES = 3;

/**
 * How long before its settlement a refusal's response headers may have
 * claimed the cooldown the settlement records (`recordSubscriptionCoreModelCooldown`).
 */
export const SUBSCRIPTION_CORE_REFUSAL_CLAIM_MS = 2 * 60_000;

/**
 * The session's explicit choice for this provider names a connection that was
 * deleted: it can never serve the work, so the turn waits on it (D-24) until
 * the person chooses again.
 */
const DELETED_EXPLICIT_WAIT = {
  kind: "wait",
  reason: "pinned_account_ineligible",
  earliestResetAt: null,
} as const satisfies PlacementDecision;

/**
 * Re-selection points since the binding's last model call (SUB-STICK-05).
 *
 * - `model_changed`: the turn's accepted model is not the bound model.
 * - `compaction_completed`: the session's durable `session.context.compacted`
 *   or `session.context.cleared` event occurred after the binding's last
 *   model call, so the cached prefix the binding kept warm was replaced. The
 *   explicit event is the marker: an unknown input-token count (an aggregate
 *   usage fallback, a provider that reports none) is not a compaction.
 *
 * Both only ever release an automatic binding; an explicit choice is kept.
 */
export function subscriptionCoreReselectionPoints(input: {
  binding: { modelId: string; lastModelCallAt: number } | null;
  productModelId: string;
  /** When the session's context was last compacted or cleared (epoch ms). */
  lastContextReplacedAt: number | null;
}): ReselectionPoint[] {
  const { binding } = input;
  if (!binding) return [];
  const points: ReselectionPoint[] = [];
  if (
    binding.lastModelCallAt > 0 &&
    input.lastContextReplacedAt !== null &&
    input.lastContextReplacedAt > binding.lastModelCallAt
  ) {
    points.push("compaction_completed");
  }
  if (binding.modelId !== input.productModelId) points.push("model_changed");
  return points;
}

/** The latest compaction or context clear of the session (newest per type by sequence). */
async function readLastContextReplacedAt(
  tx: Database,
  identity: SubscriptionCoreAcceptedTurnIdentity,
): Promise<number | null> {
  const [row] = await rawRows<{ replaced_at: Date | string | null }>(
    tx,
    sql`select greatest(
        (select occurred_at from session_events
          where workspace_id = ${identity.workspaceId}::uuid
            and session_id = ${identity.sessionId}::uuid
            and type = 'session.context.compacted'
          order by sequence desc limit 1),
        (select occurred_at from session_events
          where workspace_id = ${identity.workspaceId}::uuid
            and session_id = ${identity.sessionId}::uuid
            and type = 'session.context.cleared'
          order by sequence desc limit 1)
      ) as replaced_at`,
  );
  return row?.replaced_at === null || row?.replaced_at === undefined
    ? null
    : new Date(row.replaced_at).getTime();
}

export type SubscriptionCorePlacementEvaluation =
  | { kind: "not_visible" }
  | { kind: "run"; connectionId: string; switch: PlacementSwitch }
  | (SubscriptionCoreWaitPresentation & {
      kind: "wait";
      /** When a quarantined connection in this world returns, if sooner than any reset. */
      healthRetryAt: Date | null;
      explicitConnectionId: string | null;
    });

async function readAttemptFence(
  tx: Database,
  request: SubscriptionCorePlacementRequest,
): Promise<boolean> {
  const { identity } = request;
  const [row] = await rawRows<{
    status: string;
    active_attempt_id: string | null;
    execution_generation: number | string;
    session_status: string;
    active_turn_id: string | null;
  }>(
    tx,
    sql`select turn.status, turn.active_attempt_id::text as active_attempt_id,
        turn.execution_generation, session.status as session_status,
        session.active_turn_id::text as active_turn_id
      from session_turns turn
      join sessions session on session.account_id = turn.account_id
        and session.workspace_id = turn.workspace_id and session.id = turn.session_id
      where turn.account_id = ${identity.accountId}::uuid
        and turn.workspace_id = ${identity.workspaceId}::uuid
        and turn.session_id = ${identity.sessionId}::uuid
        and turn.id = ${identity.turnId}::uuid
      limit 1`,
  );
  return (
    row !== undefined &&
    row.status === "running" &&
    row.session_status === "running" &&
    row.active_turn_id === identity.turnId &&
    row.active_attempt_id === request.attemptId &&
    Number(row.execution_generation) === request.executionGeneration
  );
}

function bindingSwitchReason(
  placementSwitch: PlacementSwitch,
  current: SubscriptionSessionBinding["lastSwitchReason"],
): SubscriptionSessionBinding["lastSwitchReason"] {
  return placementSwitch === "sticky" || placementSwitch === "pinned" ? current : placementSwitch;
}

export type SubscriptionCoreCredential<Credential = unknown> = {
  connectionId: string;
  ownership: "shared" | "personal";
  refreshGeneration: number;
  /** The decoded secret (the adapter's credential codec). */
  credential: Credential;
  /** The provider's account id for this sign-in (sent upstream by some providers). */
  providerAccountId: string | null;
  /** Provider-owned connection facts; only the provider's adapter interprets them. */
  providerState: Record<string, unknown>;
  planType: string | null;
  expiresAt: Date | null;
  lastRefreshAt: Date | null;
};

export type SubscriptionCoreCredentialLoad<Credential = unknown> =
  | { kind: "loaded"; credential: SubscriptionCoreCredential<Credential> }
  | { kind: "lease_lost" }
  /** The turn, or the connection under its authority, is not visible. */
  | { kind: "not_visible" }
  | { kind: "needs_relogin" }
  /**
   * The connection is in a health quarantine (`error`), written by this or
   * any other turn's refusal. The turn's authority over it is intact.
   */
  | { kind: "source_unavailable" }
  | { kind: "unavailable" };

export type SubscriptionCoreRefreshOutcome =
  | {
      kind: "refreshed";
      /** The rotated credential, already persisted. */
      credential: unknown;
      refreshGeneration: number;
      planType: string | null;
    }
  /** Another refresh or credential writer already advanced the generation. */
  | { kind: "superseded" }
  | { kind: "relogin"; message: string; marked: boolean }
  | { kind: "lease_lost" }
  | { kind: "not_visible" }
  | { kind: "refused" }
  | { kind: "error"; error: unknown };

export type SubscriptionCoreRefreshDeps = {
  now?: () => Date;
  /**
   * Called after a persisted refresh whose id_token reports a plan different
   * from the recorded one. The database already cleared the connection's
   * model cooldowns; the caller wakes waiters that may now place.
   */
  onPlanChanged?: (connectionId: string) => void;
};

/**
 * The chat-turn runtime bound to one provider: placement and lease, credential
 * load and refresh, health and quota observations, and settlement facts. One
 * instance per provider (memoized); the functions are identical for every
 * provider and take every provider fact from `provider`.
 */
export const subscriptionCoreTurns = memoByProvider((provider: SubscriptionCoreProvider) => {
  const providerId = subscriptionCoreProviderId(provider);
  /**
   * Place one chat turn on the core and acquire its generation-fenced
   * lease in one transaction. Strict policy: this provider's models only (the turn's
   * accepted product model), no cross-provider failover, explicit choices are
   * honoured or wait (D-24), and the binding is written only through its
   * compare-and-swap API. Ownerless sessions never write a binding (the
   * database refuses one without an exact turn) and are shared-only.
   */
  async function placeSubscriptionCoreTurn(
    db: Database,
    request: SubscriptionCorePlacementRequest,
  ): Promise<SubscriptionCorePlacement> {
    if (!Number.isSafeInteger(request.executionGeneration) || request.executionGeneration < 1)
      throw new Error(
        `Core ${provider.adapter.displayName} placement requires a positive execution generation`,
      );
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await placeOnce(db, request);
      } catch (error) {
        if (!(error instanceof SubscriptionBindingConflict)) throw error;
        // Only first bindings of one session can race (no row to lock yet);
        // past the retries the worker treats it as a busy lease and retries.
        if (attempt >= BINDING_CONFLICT_RETRIES)
          return { kind: "lease_busy", leasedUntil: null, cause: "binding_conflict" };
      }
    }
  }

  async function placeOnce(
    db: Database,
    request: SubscriptionCorePlacementRequest,
  ): Promise<SubscriptionCorePlacement> {
    const { identity } = request;
    const now = request.now ?? new Date();
    const result = await withSubscriptionCoreProviderPlacementWorld(
      db,
      provider,
      {
        ...placementWorldRequest(identity, request.productModelId, request.reasoningLevel, now),
        // The binding row is locked before the lease (binding, then the
        // connection), as a pin locks it, so the two never deadlock.
        lockBinding: true,
      },
      async (tx, worldInput): Promise<SubscriptionCorePlacement> => {
        const fence = await readAttemptFence(tx, request);
        if (!fence) return { kind: "attempt_fenced" };

        const { input, deletedExplicit } = await providerPlacementInput(
          tx,
          identity,
          worldInput,
          request.productModelId,
        );
        const lease = {
          accountId: identity.accountId,
          workspaceId: identity.workspaceId,
          sessionId: identity.sessionId,
          turnId: identity.turnId,
          provider: providerId,
          holderId: request.holderId,
          generation: request.executionGeneration,
        };

        // Exact-turn reuse first: a Temporal retry of this same attempt keeps
        // its live lease while the connection can still serve the turn.
        const existing = await readTurnLease(tx, identity);
        let reuse: string | null = null;
        if (existing) {
          const ours =
            existing.holderId === request.holderId &&
            existing.generation === request.executionGeneration;
          // A newer or equal generation held by someone else is not this attempt.
          if (!ours && existing.generation >= request.executionGeneration) {
            return { kind: "attempt_fenced" };
          }
          // An older attempt's lease is replaced only after it expires.
          if (!ours && existing.live) {
            return { kind: "lease_busy", leasedUntil: existing.leasedUntil };
          }
          if (ours) {
            const connection = input.connections.find((row) => row.id === existing.connectionId);
            const servable =
              existing.live &&
              connection !== undefined &&
              connectionIneligibility(input, connection, request.productModelId).length === 0;
            if (servable) reuse = existing.connectionId;
            else
              await releaseSubscriptionTurnLease(tx, {
                ...lease,
                connectionId: existing.connectionId,
              });
          }
        }

        const binding = input.session.binding;
        const explicitConnectionId = binding?.choice === "explicit" ? binding.connectionId : null;
        const reused =
          reuse !== null &&
          !deletedExplicit &&
          (explicitConnectionId === null || explicitConnectionId === reuse) &&
          !connectionUsesExtraCredits(
            input,
            input.connections.find((row) => row.id === reuse)!,
          );
        const decision = deletedExplicit
          ? DELETED_EXPLICIT_WAIT
          : reused
            ? ({ kind: "run", connectionId: reuse!, switch: "sticky" } as const)
            : decidePlacement(input);
        // Why an automatic binding moved or was re-evaluated (SUB-STICK-03).
        const stickiness =
          reused || explicitConnectionId !== null ? null : bindingStickiness(input);
        const reselection =
          stickiness?.kind === "reselect"
            ? {
                reason: stickiness.reason,
                ineligibility: stickiness.ineligibility,
                points: stickiness.points,
              }
            : null;
        if (decision.kind === "wait") {
          if (reuse !== null)
            await releaseSubscriptionTurnLease(tx, { ...lease, connectionId: reuse });
          return {
            kind: "wait",
            ...projectSubscriptionCoreWait(input, decision, provider),
            healthRetryAt: await earliestHealthRetryAt(tx, identity, input),
            explicitConnectionId,
          };
        }
        if (reuse !== null && decision.connectionId !== reuse) {
          await releaseSubscriptionTurnLease(tx, { ...lease, connectionId: reuse });
        }
        const connection = input.connections.find((row) => row.id === decision.connectionId);
        if (!connection) throw new Error("Core placement chose a connection outside its world");
        const acquired = await acquireSubscriptionTurnLease(tx, {
          ...lease,
          connectionId: connection.id,
          ttlMs: request.leaseTtlMs,
        });
        if (!acquired) return { kind: "lease_busy", leasedUntil: existing?.leasedUntil ?? null };

        const previousConnectionId = binding?.connectionId ?? null;
        if (identity.sessionOwnerSubjectId) {
          await commitBinding(tx, identity, {
            decidedFrom: binding,
            clockDecided:
              stickiness?.kind === "reselect" &&
              (stickiness.reason === "cache_cold" || stickiness.reason === "reselection_point"),
            connectionId: connection.id,
            modelId: request.productModelId,
            placementSwitch: decision.switch,
            now,
            // A retried attempt that keeps its lease made no new selection: it
            // never restarts a clock a pin change cleared (D-31).
            restartClock: !reused,
          });
        }
        const rotation = input.settings.rotation[providerId];
        return {
          kind: "run",
          connectionId: connection.id,
          personal: connection.ownership.kind === "personal",
          switch: decision.switch,
          reusedLease: reuse === connection.id,
          explicit: explicitConnectionId === connection.id,
          previousConnectionId,
          rotationMode: rotation?.mode ?? "spread",
          refreshGeneration: connection.refreshGeneration,
          leasedUntil: acquired.leasedUntil,
          eligibleCount: input.connections.filter(
            (row) => connectionIneligibility(input, row, request.productModelId).length === 0,
          ).length,
          connectedCount: input.connections.length,
          reselection,
        };
      },
    );
    return result.status === "not_visible" ? { kind: "not_visible" } : result.value;
  }

  /** The world request for one chat turn: its accepted product model only. */
  function placementWorldRequest(
    identity: SubscriptionCoreTurnIdentity,
    productModelId: string,
    reasoningLevel: string,
    now: Date,
  ) {
    return {
      ...identity,
      preferredModelId: productModelId,
      reasoningLevel,
      // This provider only: no cross-provider failover on the core (M3 policy).
      models: [{ id: productModelId, provider: providerId, reasoningLevels: [reasoningLevel] }],
      // Re-selection points are derived inside the transaction from the
      // binding and session it reads (providerPlacementInput).
      reselectionPoints: [],
      now,
    };
  }

  /**
   * Strict placement input: this provider's connections and this provider's
   * binding only (a session keeps one binding per provider, D-32), no
   * cross-provider failover. `deletedExplicit` reports this provider's
   * explicit choice of a connection that was deleted (the foreign key cleared
   * the reference and the world shows no binding): it waits as
   * `pinned_account_ineligible` (D-24) and never turns into a choice of the
   * account placement would pick.
   */
  async function providerPlacementInput(
    tx: Database,
    identity: SubscriptionCoreAcceptedTurnIdentity,
    worldInput: PlacementInput,
    productModelId: string,
  ): Promise<{ input: PlacementInput; deletedExplicit: boolean }> {
    const binding = worldInput.session.binding;
    // The world read (and, for a placement, locked) this row in this
    // transaction; only a row whose reference was cleared needs a second look.
    const stored =
      binding === null
        ? await readSubscriptionSessionBinding(tx, {
            workspaceId: identity.workspaceId,
            sessionId: identity.sessionId,
            provider: providerId,
          })
        : null;
    const deletedExplicit = stored?.choice === "explicit" && stored.connectionId === null;
    const lastContextReplacedAt =
      binding && binding.lastModelCallAt > 0 ? await readLastContextReplacedAt(tx, identity) : null;
    const [turn] = await rawRows<{ metadata: Record<string, unknown> | null }>(
      tx,
      sql`select metadata from session_turns where account_id = ${identity.accountId}::uuid
      and workspace_id = ${identity.workspaceId}::uuid and session_id = ${identity.sessionId}::uuid
      and id = ${identity.turnId}::uuid`,
    );
    const policy = readTurnExecutionPolicyV1(turn?.metadata ?? {});
    // Keep accepted retired models: a picker catalog is not the execution contract.
    // Legacy turns without a frozen mapping retain unknown entitlement.
    const upstreamModelId =
      policy.kind === "valid" && policy.policy.productModelId === productModelId
        ? policy.policy.upstreamModelId
        : null;
    // An Ultrafast turn needs an account that offers the model at that tier;
    // an observed list records it next to the slug.
    const requiredCatalogEntries =
      upstreamModelId === null || policy.kind !== "valid"
        ? null
        : subscriptionTurnCatalogEntries(policy.policy);
    const providerConnections = worldInput.connections.filter(
      (connection) => connection.provider === providerId,
    );
    // A fresh catalog routes the turn to the accounts that list its model. An
    // account whose list is due but named the model within the hour counts as
    // listing it (known-model-list.ts); one whose due list lacks it is unknown.
    // When no account lists it, the catalog cannot choose, and its silence is
    // ambiguous: the plan may lack the model, a rollout may be in progress, or
    // the provider may hide it from this client version. This turn has no
    // other provider to move to, so waiting would strand it behind an
    // unrelated reset. Placement then runs on capacity alone, and the
    // provider's answer decides: a plan refusal takes the plan-entitlement
    // path, a client-version refusal fails the turn visibly. Cross-provider
    // failover keeps its own catalog view (failover-world.ts).
    const catalogDecides =
      upstreamModelId !== null &&
      providerConnections.some(
        (connection) =>
          connection.observedModelSlugs?.includes(upstreamModelId) === true ||
          (connection.lastObservedModelSlugs != null &&
            connection.modelCatalogObservedAt != null &&
            subscriptionModelListNames(
              {
                slugs: connection.lastObservedModelSlugs,
                observedAt: connection.modelCatalogObservedAt,
              },
              [upstreamModelId],
              worldInput.now,
            )),
      );
    const input: PlacementInput = {
      ...worldInput,
      session: {
        ...worldInput.session,
        reselectionPoints: subscriptionCoreReselectionPoints({
          binding: binding
            ? { modelId: binding.modelId, lastModelCallAt: binding.lastModelCallAt }
            : null,
          productModelId,
          lastContextReplacedAt,
        }),
      },
      settings: { ...worldInput.settings, crossProviderFailover: false, fallbackOrder: {} },
      connections: providerConnections.map((connection) =>
        catalogDecides && requiredCatalogEntries !== null && connection.observedModelSlugs != null
          ? {
              ...connection,
              entitledModelIds:
                (connection.entitledModelIds === null ||
                  connection.entitledModelIds.includes(productModelId)) &&
                requiredCatalogEntries.every((entry) =>
                  connection.observedModelSlugs!.includes(entry),
                )
                  ? [productModelId]
                  : [],
            }
          : connection,
      ),
    };
    return { input, deletedExplicit };
  }

  /**
   * Earliest retry when a quarantine of this provider's connections of its
   * registered kind ends, or when a fresh model list that alone keeps an
   * account from this turn expires (`modelListRecheckAt`). Other lists'
   * expiry is not a retry: it cannot change the decision.
   */
  async function earliestHealthRetryAt(
    tx: Database,
    identity: SubscriptionCoreAcceptedTurnIdentity,
    input: PlacementInput,
  ): Promise<Date | null> {
    const kind = subscriptionCoreConnectionKind(provider);
    const [row] = await rawRows<{ retry_at: Date | string | null }>(
      tx,
      sql`select min(health_retry_at) as retry_at from subscription_connections
        where account_id = ${identity.accountId}::uuid and provider = ${providerId}
          and kind = ${kind} and status = 'error' and health_retry_at > clock_timestamp()`,
    );
    const deadlines = [
      ...(row?.retry_at ? [new Date(row.retry_at).getTime()] : []),
      ...[modelListRecheckAt(input)].filter((at): at is number => at !== null),
    ];
    return deadlines.length ? new Date(Math.min(...deadlines)) : null;
  }

  /**
   * Decide where this exact accepted turn would run now, without leasing,
   * binding or writing anything. Waiter reconciliation uses it to decide
   * between resuming the blocked turn and waiting longer; the resumed attempt
   * then places (and leases) through placeSubscriptionCoreTurn, which
   * rechecks everything in its own transaction.
   */
  /** Read live credit consent and placement without changing a binding or lease. */
  async function canSpendSubscriptionCoreExtraCredits(
    db: Database,
    request: SubscriptionCorePlacementRequest & {
      connectionId: string;
      operationRef?: SubscriptionCoreOperationLeaseRef;
    },
  ): Promise<boolean> {
    const { identity } = request;
    const now = new Date();
    const result = await withSubscriptionCoreProviderPlacementWorld(
      db,
      provider,
      placementWorldRequest(identity, request.productModelId, request.reasoningLevel, now),
      async (tx, worldInput) => {
        if (request.operationRef) {
          const ref = request.operationRef;
          if (
            ref.operationKind !== "session_title" ||
            ref.attemptId !== request.attemptId ||
            ref.connectionId !== request.connectionId
          )
            return false;
          await authorizeSubscriptionCoreFrozenPersonal(tx, identity);
          const [connection] = await rawRows<{ status: string }>(
            tx,
            sql`
            select status from opengeni_private.read_subscription_core_connection_credential(${providerId},
              ${identity.accountId}::uuid, ${identity.workspaceId}::uuid, ${ref.connectionId}::uuid,
              ${ref.operationId}::uuid, ${ref.attemptId}::uuid, ${ref.holderId}::text, ${ref.generation}::bigint)`,
          );
          if (connection?.status !== "active") return false;
        } else if (
          !(await readAttemptFence(tx, request)) ||
          !(await assertSubscriptionTurnLeaseCurrent(tx, {
            ...identity,
            provider: providerId,
            connectionId: request.connectionId,
            holderId: request.holderId,
            generation: request.executionGeneration,
          }))
        )
          return false;
        const { input, deletedExplicit } = await providerPlacementInput(
          tx,
          identity,
          worldInput,
          request.productModelId,
        );
        // A deleted explicit choice waits (D-24); it never approves spending.
        if (deletedExplicit) return false;
        const current = input.connections.find((row) => row.id === request.connectionId);
        if (!current?.extraCreditsEnabled) return false;
        // The exact accepted lease remains usable after allocator pause.
        current.allocatorEnabled = true;
        current.quota = {
          modelCooldowns: {},
          exhaustedUntil: null,
          exhaustedKind: null,
          revision: 0,
          observedAt: now.getTime(),
          observedRefreshGeneration: current.refreshGeneration,
          source: "usage_endpoint",
          ...current.quota,
          windows: [
            ...(current.quota?.windows ?? []),
            {
              id: "included_admission",
              status: "exhausted",
              usedPercent: 100,
              resetsAt: now.getTime() + 60_000,
            },
          ],
        };
        const decision = decidePlacement(input);
        return decision.kind === "run" && decision.connectionId === request.connectionId;
      },
    );
    return result.status === "completed" && result.value;
  }

  /** Funding checks never mint personal authority or expose it to workspace readers.
   * Temporary capacity waits remain subscription-funded; static access and model
   * eligibility use exactly the placement world's frozen accepted authority. */
  async function subscriptionCoreAcceptedTurnIsFunded(
    db: Database,
    request: {
      accountId: string;
      workspaceId: string;
      sessionId: string;
      turnId: string;
      productModelId: string;
    },
  ): Promise<boolean> {
    const identity = await readSubscriptionCoreTurnIdentity(db, request);
    if (!identity) return false;
    const result = await withSubscriptionCoreProviderPlacementWorld(
      db,
      provider,
      placementWorldRequest(identity, request.productModelId, "medium", new Date()),
      async (tx, world) => {
        const { input } = await providerPlacementInput(tx, identity, world, request.productModelId);
        return input.connections.some(
          (connection) =>
            automaticallyUsable(input, connection) &&
            connectionIneligibility(input, connection, request.productModelId).every(
              (reason) => reason === "exhausted" || reason === "model_cooling_down",
            ),
        );
      },
    );
    return result.status === "completed" && result.value;
  }

  async function evaluateSubscriptionCorePlacement(
    db: Database,
    request: {
      identity: SubscriptionCoreTurnIdentity;
      productModelId: string;
      reasoningLevel: string;
      now?: Date;
    },
  ): Promise<SubscriptionCorePlacementEvaluation> {
    const { identity } = request;
    const now = request.now ?? new Date();
    const result = await withSubscriptionCoreProviderPlacementWorld(
      db,
      provider,
      placementWorldRequest(identity, request.productModelId, request.reasoningLevel, now),
      async (tx, worldInput): Promise<SubscriptionCorePlacementEvaluation> => {
        const { input, deletedExplicit } = await providerPlacementInput(
          tx,
          identity,
          worldInput,
          request.productModelId,
        );
        const decision: PlacementDecision = deletedExplicit
          ? DELETED_EXPLICIT_WAIT
          : decidePlacement(input);
        if (decision.kind === "run") {
          return { kind: "run", connectionId: decision.connectionId, switch: decision.switch };
        }
        const binding = input.session.binding;
        return {
          kind: "wait",
          ...projectSubscriptionCoreWait(input, decision, provider),
          healthRetryAt: await earliestHealthRetryAt(tx, identity, input),
          explicitConnectionId: binding?.choice === "explicit" ? binding.connectionId : null,
        };
      },
    );
    return result.status === "not_visible" ? { kind: "not_visible" } : result.value;
  }

  /**
   * Return due time-bound quarantines (a 403 refusal) to service, inside this
   * exact accepted turn's own transaction. The SQL function filters explicitly
   * (it does not rely on row-level security, which its owner may bypass):
   * shared connections by the ordinary visibility rule for this workspace and
   * turn, personal connections only for the owner's own turn (stored turn
   * human = owner; never a service or API-key turn) with the owner's
   * membership still active and a frozen v2 entry for the connection's
   * membership and generation. Sign-in failures and administrator status changes
   * are never cleared here (any other status or error write drops the retry
   * time). Returns how many connections recovered, so the caller can wake
   * waiters that may now place.
   */
  async function recoverSubscriptionCoreConnectionHealth(
    db: Database,
    identity: SubscriptionCoreTurnIdentity,
  ): Promise<number> {
    const access = await withSubscriptionCoreAcceptedTurn(db, identity, async (tx) => {
      const [row] = await rawRows<{ recovered: number | string }>(
        tx,
        sql`select opengeni_private.recover_subscription_core_connection_health(${providerId},
          ${identity.accountId}::uuid, ${identity.workspaceId}::uuid,
          ${identity.sessionId}::uuid, ${identity.turnId}::uuid
        ) as recovered`,
      );
      return Number(row?.recovered ?? 0);
    });
    return access.status === "completed" ? access.value : 0;
  }

  /**
   * Record a refusal that survived refresh as connection health, so eligibility
   * excludes the connection and sticky placement does not return to it:
   * a revoked sign-in becomes `needs_relogin` (cleared only by a new sign-in),
   * and a 403 becomes an `error` quarantine, until reconnect unless the
   * provider defines a retry window. Written only for the
   * exact accepted turn holding the live lease, under the refresh-generation
   * compare-and-swap of the credential that was refused.
   */
  async function quarantineSubscriptionCoreConnection(
    db: Database,
    identity: SubscriptionCoreTurnIdentity,
    lease: SubscriptionCoreLeaseRef,
    input: {
      kind: "sign_in" | "forbidden";
      refreshGeneration: number;
      now?: Date;
    },
  ): Promise<boolean> {
    const now = input.now ?? new Date();
    const forbidden = input.kind === "forbidden";
    const retryMs = provider.adapter.health.forbiddenQuarantineMs;
    const access = await withLeasedConnection(db, identity, lease, async (tx) => {
      const [row] = await rawRows<{ marked: boolean }>(
        tx,
        sql`select opengeni_private.quarantine_subscription_core_connection(${providerId},
          ${identity.accountId}::uuid, ${identity.workspaceId}::uuid,
          ${identity.sessionId}::uuid, ${identity.turnId}::uuid,
          ${lease.connectionId}::uuid, ${lease.holderId}, ${lease.generation}::bigint,
          ${input.refreshGeneration}::bigint,
          ${forbidden ? "error" : "needs_relogin"},
          ${
            forbidden
              ? retryMs === null
                ? "The provider denied model access for this account (HTTP 403). Check its permissions, then reconnect it."
                : "model request was forbidden for this credential"
              : "model request remained unauthorized after refresh"
          },
          ${
            forbidden && retryMs !== null ? new Date(now.getTime() + retryMs).toISOString() : null
          }::timestamptz
        ) as marked`,
      );
      return row?.marked === true;
    });
    return access.status === "ok" && access.value;
  }

  /**
   * Keep one model off the leased connection until `until` after a refusal
   * (SUB-ELIG-03). The cooldown is part of the connection's quota
   * state, so placement excludes the model there, a waiter learns when it
   * returns, and a plan change seen on refresh clears it early. Fenced on the
   * refresh generation the refused bearer carried; never shortens a cooldown.
   *
   * The cooldown's claim (`QuotaBlockClaim`: which limits it came from, so a
   * usage reading may end it early) stays only when it is the same refusal's:
   * the response headers of a refused request are joined before its
   * settlement, so a claim observed within `SUBSCRIPTION_CORE_REFUSAL_CLAIM_MS`
   * before `refusedAt` that still explains the stored deadline is moved to
   * the merged deadline. Any other claim of the model is dropped: a refusal
   * without that evidence keeps the model cooled until its own end.
   */
  async function recordSubscriptionCoreModelCooldown(
    db: Database,
    identity: SubscriptionCoreTurnIdentity,
    lease: SubscriptionCoreLeaseRef,
    input: {
      modelId: string;
      until: Date;
      refreshGeneration: number;
      refusedAt?: number;
      cause?: ModelCooldownCause;
    },
  ): Promise<boolean> {
    if (!input.modelId.trim() || input.modelId.length > 256) return false;
    const claimSince =
      input.refusedAt === undefined ? null : input.refusedAt - SUBSCRIPTION_CORE_REFUSAL_CLAIM_MS;
    const access = await withLeasedConnection(db, identity, lease, async (tx) => {
      const [connection] = await rawRows<{ refresh_generation: number | string }>(
        tx,
        sql`select refresh_generation from subscription_connections
        where account_id = ${identity.accountId}::uuid and provider = ${providerId}
          and id = ${lease.connectionId}::uuid`,
      );
      if (!connection || Number(connection.refresh_generation) !== input.refreshGeneration)
        return false;
      const empty = {
        windows: [],
        modelCooldowns: { [input.modelId]: input.until.getTime() },
        ...(input.cause
          ? {
              modelCooldownCauses: {
                [input.modelId]: { until: input.until.getTime(), cause: input.cause },
              },
            }
          : {}),
        exhaustedUntil: null,
        exhaustedKind: null,
        source: "refusal",
      };
      const stored = sql`subscription_connection_quota.quota`;
      const oldUntil = sql`coalesce((${stored}->'modelCooldowns'->>${input.modelId}::text)::bigint, 0)`;
      const until = sql`greatest(
        ${oldUntil},
        ${input.until.getTime()}::bigint
      )`;
      const claim = sql`(${stored}->'modelCooldownClaims'->${input.modelId}::text)`;
      const withDeadline = sql`jsonb_set(
        case when jsonb_typeof(${stored}->'modelCooldowns') = 'object'
          then ${stored}
          else jsonb_set(${stored}, '{modelCooldowns}', '{}'::jsonb)
        end,
        array['modelCooldowns', ${input.modelId}],
        to_jsonb(${until})
      )`;
      const causes = sql`case when jsonb_typeof(${stored}->'modelCooldownCauses') = 'object'
        then ${stored}->'modelCooldownCauses' else '{}'::jsonb end`;
      // A shorter refusal does not explain the winning deadline. An equal
      // deadline with conflicting evidence is also ambiguous.
      const cooled = sql`case when ${oldUntil} > ${input.until.getTime()}::bigint
        then ${withDeadline}
        else jsonb_set(${withDeadline}, '{modelCooldownCauses}',
          ((${causes}) - ${input.modelId}::text) || case
            when ${input.cause ?? null}::text is not null and (
              ${oldUntil} < ${input.until.getTime()}::bigint or (
                (${causes})->${input.modelId}::text->>'cause' = ${input.cause ?? null}::text
                and (${causes})->${input.modelId}::text->'until' = to_jsonb(${oldUntil})
              )
            ) then jsonb_build_object(${input.modelId}::text,
              jsonb_build_object('until', ${until}, 'cause', ${input.cause ?? null}::text))
            else '{}'::jsonb end)
        end`;
      // The same refusal's claim, still tied to the stored deadline.
      const keepClaim = sql`(
        ${claimSince}::bigint is not null
        and jsonb_typeof(${claim}) = 'object'
        and ${claim}->'until' = ${stored}->'modelCooldowns'->${input.modelId}::text
        and case when jsonb_typeof(${claim}->'observedAt') = 'number'
          then (${claim}->>'observedAt')::numeric >= ${claimSince}::bigint
          else false end
      )`;
      const rows = await rawRows<{ connection_id: string }>(
        tx,
        sql`insert into subscription_connection_quota (
          account_id, connection_id, quota, observed_refresh_generation, revision, updated_at
        ) values (
          ${identity.accountId}::uuid, ${lease.connectionId}::uuid,
          ${JSON.stringify(empty)}::jsonb,
          ${input.refreshGeneration}, 1, clock_timestamp()
        )
        on conflict (connection_id) do update
          -- A row without quota for this refresh generation (for example one
          -- the model catalog created) holds no observation to merge into:
          -- the cooldown becomes its observation. Readers ignore quota whose
          -- observed generation is missing.
          set quota = case
                when subscription_connection_quota.observed_refresh_generation
                  is distinct from excluded.observed_refresh_generation
                then excluded.quota
                when ${stored}->'modelCooldownClaims' is null then ${cooled}
                when jsonb_typeof(${stored}->'modelCooldownClaims') <> 'object'
                  then ${cooled} - 'modelCooldownClaims'
                else jsonb_set(
                  ${cooled},
                  '{modelCooldownClaims}',
                  ((${stored}->'modelCooldownClaims') - ${input.modelId}::text) ||
                    case when ${keepClaim}
                      then jsonb_build_object(
                        ${input.modelId}::text,
                        ${claim} || jsonb_build_object('until', ${until})
                      )
                      else '{}'::jsonb
                    end
                )
              end,
              updated_at = case
                when subscription_connection_quota.observed_refresh_generation
                  is distinct from excluded.observed_refresh_generation
                then excluded.updated_at
                else subscription_connection_quota.updated_at
              end,
              observed_refresh_generation = excluded.observed_refresh_generation,
              revision = subscription_connection_quota.revision + 1
          where subscription_connection_quota.account_id = excluded.account_id
        returning connection_id::text as connection_id`,
      );
      return rows.length === 1;
    });
    return access.status === "ok" && access.value;
  }

  async function readTurnLease(
    tx: Database,
    identity: SubscriptionCoreAcceptedTurnIdentity,
  ): Promise<{
    connectionId: string;
    holderId: string;
    generation: number;
    leasedUntil: Date;
    live: boolean;
  } | null> {
    const [row] = await rawRows<{
      connection_id: string;
      provider: string;
      holder_id: string;
      generation: number | string;
      leased_until: Date | string;
      live: boolean;
    }>(
      tx,
      sql`select connection_id::text as connection_id, provider, holder_id, generation,
        leased_until, ${subscriptionTurnLeaseHeldSql()} as live
      from subscription_leases
      where account_id = ${identity.accountId}::uuid
        and workspace_id = ${identity.workspaceId}::uuid
        and session_id = ${identity.sessionId}::uuid
        and turn_id = ${identity.turnId}::uuid`,
    );
    if (!row) return null;
    if (row.provider !== providerId)
      throw new Error("A core turn lease belongs to another provider");
    return {
      connectionId: row.connection_id,
      holderId: row.holder_id,
      generation: Number(row.generation),
      leasedUntil: new Date(row.leased_until),
      live: row.live,
    };
  }

  /**
   * Commit the placement to the session binding (SUB-STICK-02). The world read
   * the binding under its row lock, so no pin or other placement of the
   * session changed it since the decision; the comparison below is defense
   * in depth, and the only race left is two first placements of a session
   * that has no binding row yet (the insert's compare-and-swap, or while it
   * exists 0733's rolling index, refuses the second, which retries). Placing
   * a turn uses the account: the clock moves
   * to the placement time, so a placement that waited for the row lock finds
   * the account warm and keeps it. A cache clock never carries to another
   * account or model (the database trigger
   * `subscription_session_bindings_cache_clock` enforces the same for every
   * writer).
   */
  async function commitBinding(
    tx: Database,
    identity: SubscriptionCoreAcceptedTurnIdentity,
    next: {
      /** The binding the placement world showed when the decision was made. */
      decidedFrom: PlacementInput["session"]["binding"];
      /** Whether the decision depended on the cache clock. */
      clockDecided: boolean;
      connectionId: string;
      modelId: string;
      placementSwitch: PlacementSwitch;
      now: Date;
      /** Whether this placement may start a cleared clock (a new selection). */
      restartClock: boolean;
    },
  ): Promise<void> {
    const current = await readSubscriptionSessionBinding(tx, {
      ...identity,
      provider: providerId,
      forUpdate: true,
    });
    const seen = current?.connectionId ? current : null;
    const decided = next.decidedFrom;
    const unchanged =
      seen === null
        ? decided === null
        : decided !== null &&
          seen.connectionId === decided.connectionId &&
          seen.provider === decided.provider &&
          seen.modelId === decided.modelId &&
          seen.choice === decided.choice &&
          // A decision that read the clock needs the same clock. Any other
          // only tolerates a clock that moved forward (a request); a cleared
          // or earlier clock means a pin changed in between.
          (next.clockDecided
            ? (seen.lastModelCallAt?.getTime() ?? 0) === decided.lastModelCallAt
            : (seen.lastModelCallAt?.getTime() ?? 0) >= decided.lastModelCallAt);
    if (!unchanged) throw new SubscriptionBindingConflict();
    // Placement never replaces a choice of a deleted connection (placeOnce
    // waits on it instead); a retry re-reads it under the lock and waits.
    if (current?.choice === "explicit" && current.connectionId === null)
      throw new SubscriptionBindingConflict();
    if (current && current.connectionId === next.connectionId && current.modelId === next.modelId) {
      await advanceSubscriptionBindingCacheClock(tx, {
        workspaceId: identity.workspaceId,
        sessionId: identity.sessionId,
        provider: providerId,
        connectionId: next.connectionId,
        at: next.now,
        restart: next.restartClock,
      });
      return;
    }
    let written: number | null;
    try {
      written = await writeSubscriptionSessionBinding(tx, {
        accountId: identity.accountId,
        workspaceId: identity.workspaceId,
        sessionId: identity.sessionId,
        provider: providerId,
        connectionId: next.connectionId,
        modelId: next.modelId,
        // A person's explicit choice is changed only by that person.
        choice: current?.choice ?? "automatic",
        onlyThisModel: current?.onlyThisModel ?? false,
        // The clock starts on the new account or model at this placement, or
        // cold when the placement made no new selection.
        lastModelCallAt: next.restartClock ? next.now : null,
        lastSwitchReason: bindingSwitchReason(
          next.placementSwitch,
          current?.lastSwitchReason ?? null,
        ),
        expectedVersion: current?.version ?? null,
      });
    } catch (error) {
      // A racing first binding of the session met 0733's rolling index: a lost
      // compare-and-swap, retried in a new transaction.
      if (isSubscriptionSessionBindingRollingConflict(error))
        throw new SubscriptionBindingConflict();
      throw error;
    }
    if (written === null) throw new SubscriptionBindingConflict();
  }

  /**
   * Give this transaction the per-connection personal capability for the
   * turn's frozen v2 entry for this provider. A no-op without that entry, for service and
   * ownerless turns.
   */
  /** The call that decides it, or nothing when the turn has no personal authority here. */
  function subscriptionCoreFrozenPersonalAccess(
    identity: SubscriptionCoreTurnIdentity,
  ): SQL | undefined {
    const personal = subscriptionPersonalAuthorityForProviderV2(
      identity.acceptedAuthorityV2,
      providerId as SubscriptionPersonalAuthorityV2["personal"][number]["provider"],
    );
    if (
      !personal ||
      !identity.sessionOwnerSubjectId ||
      !identity.initiatingHumanSubjectId ||
      (identity.sessionOwnerMembershipId !== personal.ownerMembershipId &&
        personal.sharedSessionChoice?.sessionId !== identity.sessionId)
    ) {
      return undefined;
    }
    return sql`opengeni_private.authorize_subscription_personal_placement_access(
        ${identity.accountId}::uuid, ${identity.workspaceId}::uuid,
        ${identity.sessionId}::uuid, ${identity.turnId}::uuid, ${providerId},
        ${personal.ownerMembershipId}::uuid, ${personal.authorityGeneration}::bigint,
        ${identity.sessionOwnerSubjectId}, ${identity.initiatingHumanSubjectId})`;
  }

  async function authorizeSubscriptionCoreFrozenPersonal(
    tx: Database,
    identity: SubscriptionCoreTurnIdentity,
  ): Promise<boolean> {
    const access = subscriptionCoreFrozenPersonalAccess(identity);
    if (!access) return false;
    const [row] = await rawRows<{ authorized: boolean }>(tx, sql`select ${access} as authorized`);
    return row?.authorized === true;
  }

  /**
   * Exact accepted turn + live lease + (for personal) frozen v2 authority. They
   * leave together with what the operation reads first, which finds nothing
   * without access or a live lease.
   */
  async function withLeasedConnection<T>(
    db: Database,
    identity: SubscriptionCoreTurnIdentity,
    ref: SubscriptionCoreLeaseRef,
    operation: (tx: Database, first: Answer) => Promise<T>,
    /** Its statement: one read of the leased connection, whose WHERE holds `allowed`. */
    read?: (allowed: SQL) => SQL,
  ): Promise<{ status: "not_visible" } | { status: "lease_lost" } | { status: "ok"; value: T }> {
    const held = {
      accountId: identity.accountId,
      workspaceId: identity.workspaceId,
      sessionId: identity.sessionId,
      turnId: identity.turnId,
      provider: providerId,
      connectionId: ref.connectionId,
      holderId: ref.holderId,
      generation: ref.generation,
    };
    const current = subscriptionTurnLeaseCurrentSql(held);
    const personal = subscriptionCoreFrozenPersonalAccess(identity);
    const access = await withSubscriptionCoreAcceptedTurn<
      { status: "lease_lost" } | { status: "ok"; value: T },
      "lease" | "personal" | "first"
    >(
      db,
      identity,
      async (tx, { lease, first }) => {
        if (!lease<{ current: boolean }>()[0]?.current) return { status: "lease_lost" } as const;
        // It checks the lease itself, which may have ended after the first check.
        if (read && !first().length && !(await assertSubscriptionTurnLeaseCurrent(tx, held)))
          return { status: "lease_lost" } as const;
        return { status: "ok", value: await operation(tx, first) } as const;
      },
      undefined,
      (granted) => ({
        lease: sql`select ${current} as current where ${granted}`,
        // Grants personal access when the turn has it; what follows finds the
        // connection or not, whatever it answers.
        personal: personal && sql`select ${personal} as authorized where ${granted} and ${current}`,
        first: read?.(sql`${granted} and ${current}`),
      }),
    );
    return access.status === "not_visible" ? access : access.value;
  }

  function decodeCredential(key: Uint8Array, encrypted: string): unknown {
    return decodeSubscriptionCoreCredential(provider, key, encrypted);
  }

  function encryptionKey(settings: Settings): Uint8Array {
    const key = environmentsEncryptionKeyBytes(settings);
    if (!key) {
      throw new Error(
        `core ${provider.adapter.displayName} credential present but OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY is not configured`,
      );
    }
    return key;
  }

  /**
   * Materialize the leased connection's credential for this exact turn. Reads
   * require the accepted turn, the live lease, and for a personal connection
   * the turn's frozen v2 entry. Ownerless turns never read a personal or
   * people-scoped connection.
   */
  async function loadSubscriptionCoreCredential(
    db: Database,
    settings: Settings,
    identity: SubscriptionCoreTurnIdentity,
    lease: SubscriptionCoreLeaseRef,
  ): Promise<SubscriptionCoreCredentialLoad> {
    const key = encryptionKey(settings);
    const access = await withLeasedConnection(
      db,
      identity,
      lease,
      async (_tx, first) =>
        first<{
          id: string;
          kind: string;
          status: string;
          ownership: "shared" | "personal";
          scope_kind: string;
          credential_encrypted: string;
          expires_at: Date | string | null;
          last_refresh_at: Date | string | null;
          refresh_generation: number | string;
          provider_account_id: string | null;
          plan_type: string | null;
          provider_state: Record<string, unknown> | null;
        }>()[0] ?? null,
      (allowed) => sql`select id::text as id, kind, status, ownership, scope_kind,
          credential_encrypted, expires_at, last_refresh_at, refresh_generation,
          provider_account_id, plan_type, provider_state
        from subscription_connections
        where account_id = ${identity.accountId}::uuid and provider = ${providerId}
          and id = ${lease.connectionId}::uuid and ${allowed}
        limit 1`,
    );
    if (access.status !== "ok") return { kind: access.status };
    const row = access.value;
    if (!row) return { kind: "not_visible" };
    if (
      identity.sessionOwnerSubjectId === null &&
      (row.ownership !== "shared" ||
        (row.scope_kind !== "organization" && row.scope_kind !== "workspaces"))
    ) {
      return { kind: "not_visible" };
    }
    // Only this provider's kind of connection (a subscription or an API key).
    if (row.kind !== subscriptionCoreConnectionKind(provider)) return { kind: "unavailable" };
    if (row.status === "needs_relogin") return { kind: "needs_relogin" };
    if (row.status === "error") return { kind: "source_unavailable" };
    if (row.status !== "active") return { kind: "unavailable" };
    return {
      kind: "loaded",
      credential: {
        connectionId: row.id,
        ownership: row.ownership,
        refreshGeneration: Number(row.refresh_generation),
        credential: decodeCredential(key, row.credential_encrypted),
        providerAccountId: row.provider_account_id,
        providerState: row.provider_state ?? {},
        planType: row.plan_type,
        expiresAt: row.expires_at === null ? null : new Date(row.expires_at),
        lastRefreshAt: row.last_refresh_at === null ? null : new Date(row.last_refresh_at),
      },
    };
  }

  /**
   * Rotate the leased connection's refresh token through the core's single
   * per-connection lock. Authorization happens in begin, before the provider
   * call; the rotated token is persisted immediately after it returns. A
   * permanent OAuth refusal marks the connection needs-relogin through the
   * same one-shot authorization. Failures are returned, never thrown inside
   * the lock, so that status write commits.
   */
  async function refreshSubscriptionCoreCredential(
    db: Database,
    settings: Settings,
    identity: SubscriptionCoreTurnIdentity,
    lease: SubscriptionCoreLeaseRef,
    observedRefreshGeneration: number,
    deps: SubscriptionCoreRefreshDeps = {},
  ): Promise<SubscriptionCoreRefreshOutcome> {
    const key = encryptionKey(settings);
    const now = deps.now ?? (() => new Date());
    const result = await withSubscriptionCoreRefreshLock(
      db,
      provider,
      {
        ...identity,
        connectionId: lease.connectionId,
        holderId: lease.holderId,
        generation: lease.generation,
      },
      // The lock already began the refresh: the shared rotation persists
      // through the turn's one-shot authorization.
      (tx, credential): Promise<SubscriptionCoreRefreshOutcome> =>
        rotateSubscriptionCoreCredential(
          tx,
          provider,
          key,
          {
            begin: async () => credential,
            persist: (writeTx, input) =>
              persistSubscriptionCoreRefreshWithPlan(writeTx, {
                provider: providerId,
                accountId: identity.accountId,
                workspaceId: identity.workspaceId,
                sessionId: identity.sessionId,
                turnId: identity.turnId,
                connectionId: lease.connectionId,
                expectedRefreshGeneration: input.refreshGeneration,
                credentialEncrypted: input.credentialEncrypted,
                expiresAt: input.expiresAt,
                lastRefreshAt: input.refreshedAt,
                planType: input.planType,
              }),
            fail: async (writeTx, input) => {
              const [marked] = await rawRows<{ marked: boolean }>(
                writeTx,
                sql`select opengeni_private.fail_subscription_core_refresh(${providerId},
                  ${identity.accountId}::uuid, ${identity.workspaceId}::uuid,
                  ${identity.sessionId}::uuid, ${identity.turnId}::uuid,
                  ${lease.connectionId}::uuid, ${input.refreshGeneration}::bigint,
                  ${input.message}
                ) as marked`,
              );
              return marked?.marked === true;
            },
          },
          observedRefreshGeneration,
          now,
        ),
    );
    if (result.status !== "completed") return { kind: result.status };
    return result.value;
  }

  /**
   * Apply one quota observation (usage headers or a refusal) to the leased
   * connection. The observation applies only to the refresh generation it was
   * made with, and never shortens a running exhaustion (design 2.2).
   */
  async function recordSubscriptionCoreQuotaObservation(
    db: Database,
    identity: SubscriptionCoreTurnIdentity,
    lease: SubscriptionCoreLeaseRef,
    observation: SubscriptionQuota,
  ): Promise<boolean> {
    return (await applySubscriptionCoreQuotaObservation(db, identity, lease, observation)).applied;
  }

  /** Every actual reading is telemetry, independent of the allocator's latest-only merge. */
  async function recordSubscriptionCoreTurnUsageReading(
    db: Database,
    identity: SubscriptionCoreTurnIdentity,
    lease: SubscriptionCoreLeaseRef,
    observation: SubscriptionQuota,
  ): Promise<boolean> {
    if (observation.source !== "usage_endpoint" && observation.source !== "response_headers")
      return false;
    const access = await withLeasedConnection(db, identity, lease, async (tx) => {
      await recordSubscriptionUsageReading(
        tx,
        identity.accountId,
        lease.connectionId,
        providerId,
        observation,
      );
      return true;
    });
    return access.status === "ok" && access.value;
  }

  /**
   * Same as recordSubscriptionCoreQuotaObservation, and also reports
   * whether the observation ended an exhaustion the store still held: that is
   * a capacity change other waiters must hear about (the caller wakes them).
   */
  async function applySubscriptionCoreQuotaObservation(
    db: Database,
    identity: SubscriptionCoreTurnIdentity,
    lease: SubscriptionCoreLeaseRef,
    observation: SubscriptionQuota,
  ): Promise<{ applied: boolean; recovered: boolean }> {
    const access = await withLeasedConnection(
      db,
      identity,
      lease,
      async (tx, first) => {
        const [connection] = first<{ refresh_generation: number | string }>();
        if (!connection) return { applied: false, recovered: false };
        const reading =
          observation.source === "usage_endpoint" || observation.source === "response_headers"
            ? sent(
                recordSubscriptionUsageReading(
                  tx,
                  identity.accountId,
                  lease.connectionId,
                  providerId,
                  observation,
                ),
              )
            : undefined;
        const refreshGeneration = Number(connection.refresh_generation);
        const reads = rawRows<{
          quota: unknown;
          quota_revision: number | string | null;
          quota_observed_refresh_generation: number | string | null;
          quota_updated_at: Date | string | null;
        }>(
          tx,
          sql`select quota, revision as quota_revision,
          observed_refresh_generation as quota_observed_refresh_generation,
          updated_at as quota_updated_at
        from subscription_connection_quota
        where account_id = ${identity.accountId}::uuid and connection_id = ${lease.connectionId}::uuid
        for update`,
        );
        const quota = sent(reads);
        await reading;
        const [row] = await quota;
        const current = row ? decodeSubscriptionQuota(row) : null;
        const next = applyQuotaObservation({ refreshGeneration, quota: current }, observation, {
          usageReadingsComplete: provider.adapter.usageReadingsComplete === true,
        });
        if (!next || next === current) return { applied: false, recovered: false };
        const observedNow = observation.observedAt ?? Date.now();
        const recovered =
          current !== null &&
          quotaCapacity(current, observedNow).kind === "exhausted" &&
          quotaCapacity(next, observedNow).kind !== "exhausted";
        const stored = withSubscriptionUsageReading(storedQuotaDocument(next), observation);
        const observedAt = new Date(next.observedAt ?? Date.now()).toISOString();
        await tx.execute(
          sql`insert into subscription_connection_quota (
          account_id, connection_id, quota, observed_refresh_generation, revision, updated_at
        ) values (
          ${identity.accountId}::uuid, ${lease.connectionId}::uuid, ${JSON.stringify(stored)}::jsonb,
          ${refreshGeneration}, 1, ${observedAt}::timestamptz
        )
        on conflict (connection_id) do update
          set quota = excluded.quota,
              observed_refresh_generation = excluded.observed_refresh_generation,
              revision = subscription_connection_quota.revision + 1,
              updated_at = excluded.updated_at
          where subscription_connection_quota.account_id = excluded.account_id`,
        );
        return { applied: true, recovered };
      },
      (allowed) => sql`select refresh_generation from subscription_connections
        where account_id = ${identity.accountId}::uuid and provider = ${providerId}
          and id = ${lease.connectionId}::uuid and ${allowed}`,
    );
    return access.status === "ok" ? access.value : { applied: false, recovered: false };
  }

  /** A (turn, connection) failure receipt for core settlement and audit. */
  async function recordSubscriptionCoreTurnFailure(
    db: Database,
    identity: SubscriptionCoreTurnIdentity,
    lease: SubscriptionCoreLeaseRef,
    failure: { kind: string; evidence?: Record<string, string | number | boolean | null> },
  ): Promise<boolean> {
    // Exact accepted turn, enabled gate and this turn's live lease, as for
    // every other core write about the leased connection.
    const access = await withLeasedConnection(db, identity, lease, async (tx) => {
      const rows = await rawRows<{ turn_id: string }>(
        tx,
        sql`insert into subscription_turn_failures (
          account_id, workspace_id, session_id, turn_id, connection_id, provider,
          failure_kind, recovery_evidence
        ) values (
          ${identity.accountId}::uuid, ${identity.workspaceId}::uuid, ${identity.sessionId}::uuid,
          ${identity.turnId}::uuid, ${lease.connectionId}::uuid, ${providerId}, ${failure.kind},
          ${JSON.stringify(failure.evidence ?? {})}::jsonb
            || ${firstTurnRefusalEvidenceSql(identity, failure.kind)}
        )
        on conflict (workspace_id, turn_id, connection_id) do update
          set failure_kind = excluded.failure_kind,
              -- Every refusal of this turn by this connection is counted, so
              -- the per-turn failover bound covers alternating accounts too.
              recovery_evidence = excluded.recovery_evidence
                || ${nextTurnRefusalEvidenceSql(identity, failure.kind)}
          where subscription_turn_failures.account_id = excluded.account_id
        returning turn_id::text as turn_id`,
      );
      return rows.length === 1;
    });
    return access.status === "ok" && access.value;
  }

  /**
   * How many times connections refused this exact turn since its model last
   * answered, apart from the accounts that were out of capacity and are held
   * back for it (`settleSubscriptionTurnCapacityRefusal`): a turn may outlive
   * any number of those, and placement answers "wait" once none is left. The
   * in-turn failover bound reads it after recording the refusal it is
   * settling. Null when the turn is not visible or the gate is off, which
   * callers treat as "do not fail over".
   */
  async function countSubscriptionCoreTurnRefusals(
    db: Database,
    identity: SubscriptionCoreTurnIdentity,
  ): Promise<number | null> {
    const access = await withSubscriptionCoreAcceptedTurn(db, identity, async (tx) => {
      const [row] = await rawRows<{ refusals: number | string | null }>(
        tx,
        sql`select coalesce(sum(${countedSubscriptionTurnRefusalsSql(identity)}), 0)
          as refusals
        from subscription_turn_failures
        where account_id = ${identity.accountId}::uuid
          and workspace_id = ${identity.workspaceId}::uuid
          and session_id = ${identity.sessionId}::uuid
          and turn_id = ${identity.turnId}::uuid and provider = ${providerId}`,
      );
      return Number(row?.refusals ?? 0);
    });
    return access.status === "completed" ? access.value : null;
  }

  /**
   * Record a completed model call on the session's chat binding so the next
   * placement measures cache warmth from it (design 3.4). Only the leased
   * connection's binding moves, and only forward; the clock is not part of
   * the binding version (`advanceSubscriptionBindingCacheClock`).
   *
   * An adapter that declares an exact lifetime (`exact_ttl`) refreshes its
   * cache when a request starts, not when it ends (SUB-STICK-04): its clock
   * is advanced only when the request is reserved, so a long call never
   * stretches warmth past the lifetime the provider applies.
   */
  async function touchSubscriptionCoreBinding(
    db: Database,
    identity: SubscriptionCoreTurnIdentity,
    lease: SubscriptionCoreLeaseRef,
    lastModelCallAt: Date,
  ): Promise<boolean> {
    if (!identity.sessionOwnerSubjectId) return false;
    if (provider.adapter.cacheFacts.kind === "exact_ttl") return false;
    const access = await withLeasedConnection(db, identity, lease, (tx) =>
      advanceSubscriptionBindingCacheClock(tx, {
        workspaceId: identity.workspaceId,
        sessionId: identity.sessionId,
        provider: providerId,
        connectionId: lease.connectionId,
        at: lastModelCallAt,
      }),
    );
    return access.status === "ok" && access.value;
  }

  return {
    placeSubscriptionCoreTurn,
    canSpendSubscriptionCoreExtraCredits,
    subscriptionCoreAcceptedTurnIsFunded,
    evaluateSubscriptionCorePlacement,
    recoverSubscriptionCoreConnectionHealth,
    quarantineSubscriptionCoreConnection,
    recordSubscriptionCoreModelCooldown,
    authorizeSubscriptionCoreFrozenPersonal,
    subscriptionCoreFrozenPersonalAccess,
    loadSubscriptionCoreCredential,
    refreshSubscriptionCoreCredential,
    recordSubscriptionCoreQuotaObservation,
    recordSubscriptionCoreTurnUsageReading,
    applySubscriptionCoreQuotaObservation,
    recordSubscriptionCoreTurnFailure,
    countSubscriptionCoreTurnRefusals,
    touchSubscriptionCoreBinding,
  };
});
