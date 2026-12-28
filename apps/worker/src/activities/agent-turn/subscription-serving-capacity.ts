import {
  placeSubscriptionCoreTurnWithFailover,
  subscriptionCoreProvider,
  releaseSubscriptionTurnLease,
  withSubscriptionCoreAcceptedTurn,
  recordSubscriptionCoreServingPolicyForTurnAttempt,
  recordSubscriptionCoreServingSelectionForTurnAttempt,
  requestSessionTurnRecovery,
  SubscriptionCoreServingFailoverLimitError,
} from "@opengeni/db";
import { publishDurableSessionEvents } from "@opengeni/events";
import {
  isClaudeSubscriptionProviderId,
  sameModelId,
} from "@opengeni/contracts/claude-subscription-model-ids";
import { servingTurnProviders } from "./subscription-serving-providers";
import {
  noServingModelMapping,
  servingPolicyForSelection,
  type ServingAttempt,
} from "./subscription-serving-claim";
import { selectCoreSubscriptionTurnCapacity } from "./subscription-core-capacity";
import { subscriptionTurnLeaseHolderId } from "./subscription-lease";
import { subscriptionCoreUnsupportedFailure } from "./codex-core-errors";
import type { CapacityPhaseDeps, CapacityPhaseOutcome } from "./codex-capacity";

/** Between-attempt switch only: placement has committed before any provenance
 * or recovery writer runs. No model/tool call has started at this phase.
 */
export async function selectServingTurnCapacity(
  deps: CapacityPhaseDeps,
  context: ServingAttempt,
): Promise<CapacityPhaseOutcome> {
  const servingId = context.models.find(
    (model) => model.id === deps.turnExecutionPolicy.productModelId,
  )?.provider;
  const provider = servingTurnProviders().find((candidate) => candidate.id === servingId);
  if (!provider)
    throw subscriptionCoreUnsupportedFailure("Serving provider runtime", "Model account");
  const lease = provider.lease(deps);
  lease.holderId ??= subscriptionTurnLeaseHolderId(
    provider.id,
    provider.displayName,
    deps.input,
    context.identity.turnId,
  );
  await provider.recoverHealth(deps, context.identity);
  await provider.beforePlacement?.(deps, context.identity);
  const placement = await placeSubscriptionCoreTurnWithFailover(
    deps.db,
    subscriptionCoreProvider(context.homeProviderId),
    {
      identity: context.identity,
      attemptId: deps.input.attemptId,
      executionGeneration: deps.attempt.executionGeneration,
      holderId: lease.holderId,
      leaseTtlMs: provider.leaseTtlMs,
      models: context.models,
      crossProviderFailoverEnabled: true,
      productModelId: context.acceptedPolicy.productModelId,
      reasoningLevel: context.acceptedPolicy.reasoningEffort,
    },
  );
  const park = async (wait: Parameters<NonNullable<typeof provider.park>>[1]) => {
    // Wait against the accepted home provider, not the previous serving
    // provider. Fresh candidate hints wake this exact frozen turn on capacity
    // changes elsewhere; reconciliation never treats those hints as authority.
    const home = servingTurnProviders().find(
      (candidate) => candidate.id === context.homeProviderId,
    );
    if (!home?.park)
      throw subscriptionCoreUnsupportedFailure("Cross-provider capacity waiting", "Model account");
    return await home.park(deps, wait);
  };
  if (placement.kind === "wait") {
    if (placement.reason === "failover_no_model_mapping") throw noServingModelMapping();
    return await park({
      ...placement,
      reason: placement.reason,
      candidateProviders: placement.candidateProviders ?? [],
    });
  }
  if (placement.kind === "run") {
    const modelId = placement.modelId ?? context.acceptedPolicy.productModelId;
    const targetPolicy = servingPolicyForSelection(
      deps.settings,
      context.acceptedPolicy,
      modelId,
      placement.reasoningLevel ?? context.acceptedPolicy.reasoningEffort,
    );
    if (!context.revision) {
      // Claim had no available account. Before dispatch, establish the accepted
      // baseline; the connection is advisory, not permission to dispatch.
      const baseline = await recordSubscriptionCoreServingPolicyForTurnAttempt(deps.db, {
        ...context.identity,
        attemptId: deps.input.attemptId,
        executionGeneration: deps.attempt.executionGeneration,
        crossProviderFailoverEnabled: true,
        policy: deps.turnExecutionPolicy,
        connectionId: placement.connectionId,
        reason: "initial",
      });
      if (!baseline.accepted) throw new Error(`Serving baseline refused: ${baseline.reason}`);
      context.revision = baseline.revision;
    }
    // Two id forms of one Claude subscription model are the same model on
    // the same provider: never a serving change.
    const sameProvider =
      targetPolicy.providerId === deps.turnExecutionPolicy.providerId ||
      (isClaudeSubscriptionProviderId(targetPolicy.providerId) &&
        isClaudeSubscriptionProviderId(deps.turnExecutionPolicy.providerId));
    if (
      !sameModelId(targetPolicy.productModelId, deps.turnExecutionPolicy.productModelId) ||
      !sameProvider
    ) {
      const released = await withSubscriptionCoreAcceptedTurn(deps.db, context.identity, (tx) =>
        releaseSubscriptionTurnLease(tx, {
          ...context.identity,
          provider: placement.provider ?? context.homeProviderId,
          connectionId: placement.connectionId,
          holderId: lease.holderId!,
          generation: deps.attempt.executionGeneration,
        }),
      );
      if (released.status !== "completed") throw new Error("Serving recovery lost accepted turn");
      const recovery = await requestSessionTurnRecovery(deps.db, deps.input.workspaceId, {
        sessionId: deps.input.sessionId,
        turnId: context.identity.turnId,
        triggerEventId: deps.turn.triggerEventId,
        attemptId: deps.input.attemptId,
        reason: "subscription_serving_model_changed",
        subscriptionServingTarget: {
          crossProviderFailoverEnabled: true,
          executionGeneration: deps.attempt.executionGeneration,
          policy: targetPolicy,
          connectionId: placement.connectionId,
          reason: placement.switch,
        },
      }).catch((error: unknown) => {
        // The turn-locked writer is authoritative, including concurrent
        // refusal receipts. Its transaction rolls back; no target is staged.
        if (error instanceof SubscriptionCoreServingFailoverLimitError) return null;
        throw error;
      });
      // This turn may not change its model again, and the one it runs on has no
      // capacity now: it waits for it. Placement prefers that model once it is
      // servable, and a resumption that still finds only another one waits
      // longer each time (the waiter's false-resumption backoff).
      if (!recovery)
        return await park({
          kind: "wait",
          reason: "no_eligible_capacity",
          earliestResetAt: null,
          healthRetryAt: null,
          explicitConnectionId: null,
          candidateProviders: placement.candidateProviders ?? [],
        });
      if (recovery.action !== "recovering") {
        deps.acknowledgeLostAttemptOwnership();
        return {
          exit: deps.claimedResult({
            status: "cancelled",
            exitReason: "serving_model_recovery_stale",
          }),
        };
      }
      deps.acknowledgeRecoveryQuiescence();
      await publishDurableSessionEvents(
        deps.bus,
        deps.input.workspaceId,
        deps.input.sessionId,
        recovery.events,
      );
      deps.control.activityStatus = "recovering";
      deps.control.turnMetricOutcome = "recovering";
      deps.control.turnRecoveryCause = "provider";
      return { exit: deps.claimedResult({ status: "recovering" }) };
    }
  }
  // Preserve provider-specific adoption, guarded credentials, heartbeat and
  // selection alias. The placement result is already committed; do not place twice.
  return selectCoreSubscriptionTurnCapacity(deps, {
    ...provider,
    recoverHealth: async () => {},
    beforePlacement: async () => {},
    recordSelection: async (selectionDeps, selected, turnId) => {
      const receipt = await recordSubscriptionCoreServingSelectionForTurnAttempt(deps.db, {
        ...context.identity,
        turnId,
        attemptId: deps.input.attemptId,
        executionGeneration: deps.attempt.executionGeneration,
        provider: provider.id,
        connectionId: selected.connectionId,
        modelId: deps.turnExecutionPolicy.productModelId,
        reason: selected.switch,
      });
      await publishDurableSessionEvents(
        deps.bus,
        deps.input.workspaceId,
        deps.input.sessionId,
        receipt.events,
      );
      // Preserve the legacy alias for same-provider moves, not for a return
      // from another provider to an old binding that happened to exist here.
      await provider.recordSelection?.(
        selectionDeps,
        {
          ...selected,
          previousConnectionId:
            receipt.previousProvider !== null && receipt.previousProvider !== provider.id
              ? null
              : selected.previousConnectionId,
        },
        turnId,
      );
    },
    place: async () => placement,
  });
}
