import {
  antigravityProductModelId,
  antigravitySubscriptionOffersModel,
  type Settings,
} from "@opengeni/config";
import { subscriptionPersonalAuthorityForProviderV2 } from "@opengeni/contracts";
import {
  ANTIGRAVITY_CREDENTIAL_LEASE_TTL_MS,
  SUBSCRIPTION_CORE_ANTIGRAVITY,
  SubscriptionCoreError,
  buildSubscriptionCoreAntigravityTokenResolver,
  decodeSubscriptionCoreAntigravityQuota,
  subscriptionCoreRequests,
  subscriptionCoreTurns,
  type Database,
  type SubscriptionCoreProvider,
  type SubscriptionCoreTurnIdentity,
} from "@opengeni/db";
import type { AntigravitySubscriptionRequestContext } from "@opengeni/antigravity-subscription";
import { recoverCoreHealthAndWake } from "../subscription-core-codex-waits";
import { ANTIGRAVITY_CORE_WAIT_BINDING } from "../subscription-core-wait-bindings";
import type { CapacityPhaseDeps, CapacityPhaseOutcome } from "./codex-capacity";
import {
  subscriptionCoreAccountRefusedFailure,
  subscriptionCoreUnsupportedFailure,
} from "./codex-core-errors";
import type { CoreSubscriptionTurnLease } from "./credential-leases";
import { classifyAntigravityProviderError } from "./errors/provider-errors";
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

const provider = SUBSCRIPTION_CORE_ANTIGRAVITY as SubscriptionCoreProvider;
const displayName = "Antigravity";

/** A missing grant cannot be repaired by selecting a shared account. The core
 * checks the exact owner, generation and live access again under its locks. */
export function assertAntigravityAuthority(
  identity: SubscriptionCoreTurnIdentity,
  connectionId?: string,
) {
  const grant = subscriptionPersonalAuthorityForProviderV2(
    identity.acceptedAuthorityV2,
    "antigravity",
  );
  if (
    !identity.sessionOwnerSubjectId ||
    !identity.initiatingHumanSubjectId ||
    !grant ||
    (!grant.sharedSessionChoice &&
      (grant.ownerMembershipId !== identity.sessionOwnerMembershipId ||
        identity.sessionOwnerSubjectId !== identity.initiatingHumanSubjectId)) ||
    (grant.sharedSessionChoice &&
      (grant.sharedSessionChoice.sessionId !== identity.sessionId ||
        (connectionId && grant.sharedSessionChoice.connectionId !== connectionId)))
  ) {
    throw subscriptionCoreAccountRefusedFailure("access_lost", displayName, "user");
  }
}

export function assertAntigravityModel(
  settings: Settings,
  modelId: string,
  upstreamModelId: string,
) {
  const family = `antigravity/${upstreamModelId}`;
  if (
    !antigravitySubscriptionOffersModel(settings, modelId) ||
    antigravityProductModelId(modelId) !== family ||
    !antigravitySubscriptionOffersModel(settings, family)
  ) {
    throw subscriptionCoreUnsupportedFailure("This model", displayName);
  }
}

export const ANTIGRAVITY_CORE_TURN_PROVIDER: CoreTurnPlacementProvider = {
  id: "antigravity",
  displayName,
  startupPhaseProvider: "antigravity-subscription",
  leaseTtlMs: ANTIGRAVITY_CREDENTIAL_LEASE_TTL_MS,
  lease: (deps) => deps.leases.antigravity,
  recoverHealth: async ({ db, signalCodexCapacityWorkflow }, identity) => {
    assertAntigravityAuthority(identity);
    await recoverCoreHealthAndWake(
      { db, signalCodexCapacityWorkflow },
      ANTIGRAVITY_CORE_WAIT_BINDING,
      identity,
    );
  },
  place: (db, request) => subscriptionCoreTurns(provider).placeSubscriptionCoreTurn(db, request),
  adopt: ({ providerTurn, turnExecutionPolicy }, core) => {
    core.productModelId = turnExecutionPolicy.productModelId;
    providerTurn.antigravitySubscriptionCore = core;
  },
  park: (deps, wait) =>
    parkCoreSubscriptionTurn(deps, wait, ANTIGRAVITY_CORE_WAIT_BINDING, displayName),
  isSourceDisconnected: (db, identity, connectionId) =>
    subscriptionCoreRequests(provider).isSubscriptionCoreSourceDisconnected(
      db,
      identity,
      connectionId,
    ),
  sourceDisconnectedError: () => provider.errors.sourceDisconnected(),
  isAttemptFenced: () => false,
};

export async function selectAntigravityTurnCapacity(
  deps: CapacityPhaseDeps,
): Promise<CapacityPhaseOutcome> {
  const { billingState, turnExecutionPolicy: policy, settings, leases } = deps;
  if (!billingState.isAntigravityTurn) return { ok: true };
  assertAntigravityModel(settings, policy.productModelId, policy.upstreamModelId);
  if (
    policy.providerId !== "antigravity-subscription" ||
    policy.credentialSource.kind !== "connected_subscription" ||
    policy.credentialSource.provider !== "antigravity" ||
    policy.billing.upstreamPayer !== "connected_subscription" ||
    policy.billing.metering !== "external" ||
    !billingState.isOwnSubscriptionTurn ||
    !billingState.isExternallyBilledTurn ||
    billingState.chargesOpenGeniCredits
  ) {
    throw subscriptionCoreAccountRefusedFailure("access_lost", displayName);
  }
  const turnId = deps.attempt.turnId;
  if (!turnId) throw new Error("Turn id was not initialized");
  leases.antigravity.holderId ??= subscriptionTurnLeaseHolderId(
    "antigravity",
    displayName,
    deps.input,
    turnId,
  );
  return selectCoreSubscriptionTurnCapacity(deps, ANTIGRAVITY_CORE_TURN_PROVIDER);
}

/** Main, tool follow-ups and portable compaction share a lane. Titles can run
 * in parallel, but cannot advance the main request's refusal generation. */
export function antigravityRequestContexts(input: {
  db: Database;
  settings: Settings;
  core: SubscriptionCoreTurn | null;
  lease: CoreSubscriptionTurnLease;
  execution: { attemptId: string; executionGeneration: number };
  requestIdPrefix: string;
}) {
  const { db, core, settings, lease, execution, requestIdPrefix } = input;
  if (!core?.personal || !core.productModelId || !settings.antigravitySubscriptionEnabled)
    throw subscriptionCoreAccountRefusedFailure("access_lost", displayName, "user");
  assertAntigravityAuthority(core.identity, core.connectionId);
  const ref = coreLeaseRef(lease, core, displayName);
  const isLeaseLost = (error: unknown) =>
    error instanceof SubscriptionCoreError && error.code === "subscription_core_lease_lost";
  const resolver = guardCoreTokenResolver(
    db,
    ANTIGRAVITY_CORE_TURN_PROVIDER,
    core,
    lease,
    buildSubscriptionCoreAntigravityTokenResolver(db, settings, core.identity, ref, {
      modelId: core.productModelId,
    }),
    isLeaseLost,
  );
  const context = (lane: "requests" | "titleRequests"): AntigravitySubscriptionRequestContext => {
    const requests = createLeasedCoreRequests(provider, db, core.identity, ref, execution);
    core[lane] = requests;
    const main = lane === "requests";
    let sequence = 0;
    let generation: number | undefined;
    const load = async (read: typeof resolver.getToken) => {
      const snapshot = await read();
      generation = snapshot.credentialVersion;
      return { accessToken: snapshot.accessToken, projectId: snapshot.projectId };
    };
    return {
      sessionId: core.identity.sessionId,
      turnId: core.identity.turnId,
      conversation: main ? "main" : "title",
      getToken: () => load(resolver.getToken),
      refresh: () => load(resolver.refresh),
      nextRequestId: () => `${requestIdPrefix}:antigravity:${main ? "" : "title:"}${++sequence}`,
      beforeProviderDispatch: async (request) => {
        // A parallel title may refresh while this request is being built.
        // Fence health against this lane's bearer, not the resolver's latest.
        if (generation === undefined) throw provider.errors.accessLost();
        await admitCoreRequest(lease, () => requests.reserve(request), isLeaseLost);
        if (main) core.credentialVersion = generation;
      },
      onProviderRequestSettled: requests.observe,
      // The quota summary the turn's opening calls read becomes the account's
      // usage windows, fenced on the bearer generation that read it.
      ...(main
        ? {
            onQuotaSummary: async (summary: unknown) => {
              if (generation === undefined) return;
              const quota = decodeSubscriptionCoreAntigravityQuota({
                response: summary,
                observedAt: Date.now(),
                refreshGeneration: generation,
              });
              if (quota)
                await subscriptionCoreTurns(provider).recordSubscriptionCoreQuotaObservation(
                  db,
                  core.identity,
                  ref,
                  quota,
                );
            },
          }
        : {}),
    };
  };
  return { main: context("requests"), title: context("titleRequests") };
}

export const ANTIGRAVITY_CORE_REFUSAL: CoreRefusalBinding = {
  provider,
  displayName,
  credential: { renewable: true, refreshedBeforeRefusal: true },
  classify: classifyAntigravityProviderError,
  terminalForbidden: true,
  lease: (deps) => deps.leases.antigravity,
  isSourceDisconnected: ANTIGRAVITY_CORE_TURN_PROVIDER.isSourceDisconnected,
  failover: {
    provider,
    displayName,
    lease: (deps) => deps.leases.antigravity,
    countRefusals: (db, identity) =>
      subscriptionCoreTurns(provider).countSubscriptionCoreTurnRefusals(db, identity),
    refusalLimit: SUBSCRIPTION_CORE_TURN_REFUSAL_LIMIT,
    recoveryReason: "antigravity_credential_failover",
    recoveryProvider: "antigravity-subscription",
    metrics: subscriptionCoreFailoverMetrics("antigravity"),
  },
};
