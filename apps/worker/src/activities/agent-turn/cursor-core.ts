import { cursorSubscriptionOffersModel, type Settings } from "@opengeni/config";
import { subscriptionPersonalAuthorityForProviderV2 } from "@opengeni/contracts";
import {
  CURSOR_CREDENTIAL_LEASE_TTL_MS,
  SUBSCRIPTION_CORE_CURSOR,
  SubscriptionCoreError,
  buildSubscriptionCoreCursorTokenResolver,
  subscriptionCoreRequests,
  subscriptionCoreTurns,
  type Database,
  type SubscriptionCoreProvider,
  type SubscriptionCoreTurnIdentity,
} from "@opengeni/db";
import type { CursorSubscriptionRequestContext } from "@opengeni/runtime";
import { recoverCoreHealthAndWake } from "../subscription-core-codex-waits";
import { CURSOR_CORE_WAIT_BINDING } from "../subscription-core-wait-bindings";
import type { CapacityPhaseDeps, CapacityPhaseOutcome } from "./codex-capacity";
import {
  subscriptionCoreAccountRefusedFailure,
  subscriptionCoreUnsupportedFailure,
} from "./codex-core-errors";
import type { CoreSubscriptionTurnLease } from "./credential-leases";
import { classifyCursorProviderError } from "./errors/provider-errors";
import {
  admitCoreRequest,
  coreLeaseRef,
  guardCoreTokenResolver,
  parkCoreSubscriptionTurn,
  selectCoreSubscriptionTurnCapacity,
  type CoreTurnPlacementProvider,
} from "./subscription-core-capacity";
import {
  SUBSCRIPTION_CORE_TURN_REFUSAL_LIMIT,
  subscriptionCoreFailoverMetrics,
} from "./subscription-core-failover";
import { createLeasedCoreRequests } from "./subscription-core-requests";
import type { CoreRefusalBinding } from "./subscription-core-settlement";
import { subscriptionTurnLeaseHolderId } from "./subscription-lease";
import type { SubscriptionCoreTurn } from "./turn-context";

const provider = SUBSCRIPTION_CORE_CURSOR as SubscriptionCoreProvider;
const displayName = "Cursor";

/** A missing grant cannot be repaired by selecting a shared account. The core
 * checks the exact owner, generation and live access again under its locks. */
export function assertCursorAuthority(
  identity: SubscriptionCoreTurnIdentity,
  connectionId?: string,
) {
  const grant = subscriptionPersonalAuthorityForProviderV2(identity.acceptedAuthorityV2, "cursor");
  const shared = grant?.sharedSessionChoice;
  if (
    !identity.sessionOwnerSubjectId ||
    !identity.initiatingHumanSubjectId ||
    !grant ||
    (shared
      ? shared.sessionId !== identity.sessionId ||
        (connectionId && shared.connectionId !== connectionId)
      : grant.ownerMembershipId !== identity.sessionOwnerMembershipId ||
        identity.sessionOwnerSubjectId !== identity.initiatingHumanSubjectId)
  )
    throw subscriptionCoreAccountRefusedFailure("access_lost", displayName, "user");
}

export function assertCursorModel(settings: Settings, modelId: string, upstreamModelId: string) {
  if (!cursorSubscriptionOffersModel(settings, modelId) || modelId !== `cursor/${upstreamModelId}`)
    throw subscriptionCoreUnsupportedFailure("This model", displayName);
}

export const CURSOR_CORE_TURN_PROVIDER: CoreTurnPlacementProvider = {
  id: "cursor",
  displayName,
  startupPhaseProvider: "cursor-subscription",
  leaseTtlMs: CURSOR_CREDENTIAL_LEASE_TTL_MS,
  lease: (deps) => deps.leases.cursor,
  recoverHealth: async ({ db, signalCodexCapacityWorkflow }, identity) => {
    assertCursorAuthority(identity);
    await recoverCoreHealthAndWake(
      { db, signalCodexCapacityWorkflow },
      CURSOR_CORE_WAIT_BINDING,
      identity,
    );
  },
  place: (db, request) => subscriptionCoreTurns(provider).placeSubscriptionCoreTurn(db, request),
  adopt: ({ providerTurn, turnExecutionPolicy }, core) => {
    core.productModelId = turnExecutionPolicy.productModelId;
    providerTurn.cursorSubscriptionCore = core;
  },
  park: (deps, wait) => parkCoreSubscriptionTurn(deps, wait, CURSOR_CORE_WAIT_BINDING, displayName),
  isSourceDisconnected: (db, identity, connectionId) =>
    subscriptionCoreRequests(provider).isSubscriptionCoreSourceDisconnected(
      db,
      identity,
      connectionId,
    ),
  sourceDisconnectedError: () => provider.errors.sourceDisconnected(),
  isAttemptFenced: () => false,
};

export async function selectCursorTurnCapacity(
  deps: CapacityPhaseDeps,
): Promise<CapacityPhaseOutcome> {
  const { billingState, turnExecutionPolicy: policy, settings, leases } = deps;
  if (!billingState.isCursorTurn) return { ok: true };
  assertCursorModel(settings, policy.productModelId, policy.upstreamModelId);
  if (
    policy.providerId !== "cursor-subscription" ||
    policy.credentialSource.kind !== "connected_subscription" ||
    policy.credentialSource.provider !== "cursor" ||
    policy.billing.upstreamPayer !== "connected_subscription" ||
    policy.billing.metering !== "external" ||
    !billingState.isOwnSubscriptionTurn ||
    !billingState.isExternallyBilledTurn ||
    billingState.chargesOpenGeniCredits
  )
    throw subscriptionCoreAccountRefusedFailure("access_lost", displayName);
  const turnId = deps.attempt.turnId;
  if (!turnId) throw new Error("Turn id was not initialized");
  leases.cursor.holderId ??= subscriptionTurnLeaseHolderId(
    "cursor",
    displayName,
    deps.input,
    turnId,
  );
  return selectCoreSubscriptionTurnCapacity(deps, CURSOR_CORE_TURN_PROVIDER);
}

/** Main, tool follow-ups and portable compaction share a lane. Titles can run
 * in parallel, but cannot advance the main request's refusal generation. */
export function cursorRequestContexts(input: {
  db: Database;
  settings: Settings;
  core: SubscriptionCoreTurn | null;
  lease: CoreSubscriptionTurnLease;
  execution: { attemptId: string; executionGeneration: number };
  requestIdPrefix: string;
}) {
  const { db, core, settings, lease, execution, requestIdPrefix } = input;
  if (!core?.personal || !core.productModelId || !settings.cursorSubscriptionEnabled)
    throw subscriptionCoreAccountRefusedFailure("access_lost", displayName, "user");
  assertCursorAuthority(core.identity, core.connectionId);
  const ref = coreLeaseRef(lease, core, displayName);
  const isLeaseLost = (error: unknown) =>
    error instanceof SubscriptionCoreError && error.code === "subscription_core_lease_lost";
  const resolver = guardCoreTokenResolver(
    db,
    CURSOR_CORE_TURN_PROVIDER,
    core,
    lease,
    buildSubscriptionCoreCursorTokenResolver(db, settings, core.identity, ref, {
      modelId: core.productModelId,
    }),
    isLeaseLost,
  );
  const context = (lane: "requests" | "titleRequests"): CursorSubscriptionRequestContext => {
    const requests = createLeasedCoreRequests(provider, db, core.identity, ref, execution);
    core[lane] = requests;
    const main = lane === "requests";
    let sequence = 0;
    let generation: number | undefined;
    return {
      getToken: async () => {
        const snapshot = await resolver.getToken();
        generation = snapshot.credentialVersion;
        return { apiKey: snapshot.apiKey };
      },
      nextRequestId: () => `${requestIdPrefix}:cursor:${main ? "" : "title:"}${++sequence}`,
      beforeProviderDispatch: async (request) => {
        // Fence health against this lane's key, not the resolver's latest.
        if (generation === undefined) throw provider.errors.accessLost();
        await admitCoreRequest(lease, () => requests.reserve(request), isLeaseLost);
        if (main) core.credentialVersion = generation;
      },
      onProviderRequestSettled: requests.observe,
    };
  };
  return { main: context("requests"), title: context("titleRequests") };
}

export const CURSOR_CORE_REFUSAL: CoreRefusalBinding = {
  provider,
  displayName,
  // A Cursor key never renews. Its owner signs in again.
  credential: { renewable: false, refreshedBeforeRefusal: false },
  classify: classifyCursorProviderError,
  terminalForbidden: true,
  lease: (deps) => deps.leases.cursor,
  isSourceDisconnected: CURSOR_CORE_TURN_PROVIDER.isSourceDisconnected,
  failover: {
    provider,
    displayName,
    lease: (deps) => deps.leases.cursor,
    countRefusals: (db, identity) =>
      subscriptionCoreTurns(provider).countSubscriptionCoreTurnRefusals(db, identity),
    refusalLimit: SUBSCRIPTION_CORE_TURN_REFUSAL_LIMIT,
    recoveryReason: "cursor_credential_failover",
    recoveryProvider: "cursor-subscription",
    metrics: subscriptionCoreFailoverMetrics("cursor"),
  },
};
