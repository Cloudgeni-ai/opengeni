import { recordTurnStartupPhase } from "../../../observability-metrics/turn-startup";
import { assertProviderOverloadRecoveryActive } from "../errors/provider-recovery";
import { sdkResponseHasMeaningfulOutput } from "../meaningful-output";
import type { TurnEventPublisher } from "../model-usage/events";
import { subscriptionCoreTurnOf } from "../turn-context";
import { type StreamAttempt, enterModelRequestStage, requestProvider } from "./model-stream";

export async function publishFallbackProviderEvents(
  modelStream: StreamAttempt,
  events: Parameters<TurnEventPublisher>[0],
) {
  const { eventing } = modelStream.run.deps;

  if (receiptsFollowDispatch(modelStream)) {
    // Follow-up lifecycle receipts are observation, not dispatch authority.
    // The existing ordered lane joins them at the next awaited append and
    // at finalization; the history/admission checkpoint still gates fetch.
    publishFallbackProviderRequestStart(modelStream);
    eventing.publishInBackground!(events);
  } else {
    await eventing.publish!(events);
  }
}

function receiptsFollowDispatch(modelStream: StreamAttempt): boolean {
  return (
    !modelStream.fallbackProviderRequestIsStartup &&
    modelStream.run.deps.eventing.publishInBackground !== undefined
  );
}

/**
 * Publishes a follow-up request's start receipt as the request leaves. Its
 * append takes the turn row's exclusive lock, and a subscription request's
 * reservation, the last step before the wire, reads that row under a share
 * lock: published any earlier, the receipt delays the request it announces.
 * The request's next receipt publishes it first if no dispatch was reported.
 */
export function publishFallbackProviderRequestStart(modelStream: StreamAttempt): void {
  const start = modelStream.fallbackProviderRequestStart;
  if (start.length === 0) return;
  modelStream.fallbackProviderRequestStart = [];
  modelStream.run.deps.eventing.publishInBackground?.(start);
}

export function fallbackProviderCompletionEvents(
  modelStream: StreamAttempt,
  event: Parameters<typeof sdkResponseHasMeaningfulOutput>[0],
): Parameters<TurnEventPublisher>[0] {
  const { input, dispatchId, attempt, eventing, providerTurn } = modelStream.run.deps;

  if (
    modelStream.providerPublishesNativeRequestEvents ||
    modelStream.fallbackProviderRequestLifecycleStartedAt === null
  )
    return [];
  return [
    {
      type: "agent.model.request",
      occurredAt: new Date(),
      payload: {
        phase: "completed",
        provider: requestProvider(modelStream),
        durationMs: Math.round(
          Math.max(0, performance.now() - modelStream.fallbackProviderRequestLifecycleStartedAt),
        ),
        turnId: modelStream.run.activeTurnId,
        attemptId: input.attemptId,
        dispatchId,
        executionGeneration: attempt.executionGeneration,
        ...eventing.initialModelWireDispatch.payload({
          provider: modelStream.streamProvider,
          dispatchId,
        }),
        ...(subscriptionCoreTurnOf(providerTurn)
          ? { meaningfulOutput: sdkResponseHasMeaningfulOutput(event) }
          : {}),
      },
    },
  ];
}

export async function recordFallbackProviderDispatchAtWire(
  modelStream: StreamAttempt,
): Promise<void> {
  const {
    input,
    observability,
    dispatchId,
    attempt,
    sandboxState,
    eventing,
    checkpointBeforeProviderDispatch,
    activeSandboxBackend,
    groupBoxBackend,
    turnExecutionPolicy,
    turnTools,
  } = modelStream.run.deps;

  enterModelRequestStage(modelStream, "dispatch_checkpoint");
  await checkpointBeforeProviderDispatch();
  if (modelStream.providerPublishesNativeRequestEvents) {
    enterModelRequestStage(modelStream, "transport");
    return;
  }
  enterModelRequestStage(modelStream, "request_audit");
  sandboxState.firstProviderRequestStarted = true;
  modelStream.fallbackProviderRequestIsStartup = !eventing.firstModelRequestPreparationRecorded;
  const preparationDurationMs =
    !eventing.firstModelRequestPreparationRecorded &&
    eventing.firstModelRequestPreparationStartedAt !== null
      ? Math.max(0, performance.now() - eventing.firstModelRequestPreparationStartedAt)
      : null;
  if (preparationDurationMs !== null) {
    eventing.firstModelRequestPreparationRecorded = true;
    recordTurnStartupPhase(observability, {
      phase: "model_request_preparation",
      provider: turnExecutionPolicy.providerId,
      backend: activeSandboxBackend ?? groupBoxBackend,
      outcome: "completed",
      durationSeconds: preparationDurationMs / 1_000,
      count: turnTools.length,
    });
  }
  const auditStartedAt = performance.now();
  let auditOutcome: "completed" | "failed" = "completed";
  try {
    const events: Parameters<TurnEventPublisher>[0] = [
      ...(preparationDurationMs === null
        ? []
        : [
            {
              type: "turn.startup.phase.completed" as const,
              payload: {
                phase: "model_preparation",
                durationMs: Math.round(preparationDurationMs),
              },
            },
          ]),
      {
        type: "agent.model.request",
        occurredAt: new Date(),
        payload: {
          phase: "started",
          provider: requestProvider(modelStream),
          turnId: modelStream.run.activeTurnId,
          attemptId: input.attemptId,
          dispatchId,
          executionGeneration: attempt.executionGeneration,
        },
      },
    ];
    if (receiptsFollowDispatch(modelStream))
      modelStream.fallbackProviderRequestStart.push(...events);
    else await publishFallbackProviderEvents(modelStream, events);
    modelStream.fallbackProviderRequestStartedAt = performance.now();
    modelStream.fallbackProviderRequestLifecycleStartedAt =
      modelStream.fallbackProviderRequestStartedAt;
    modelStream.fallbackProviderFirstByteAt = null;
  } catch (error) {
    auditOutcome = "failed";
    throw error;
  } finally {
    if (preparationDurationMs !== null) {
      recordTurnStartupPhase(observability, {
        phase: "model_request_audit",
        provider: turnExecutionPolicy.providerId,
        backend: activeSandboxBackend ?? groupBoxBackend,
        outcome: auditOutcome,
        durationSeconds: (performance.now() - auditStartedAt) / 1_000,
        count: turnTools.length,
      });
    }
  }
  // The required startup audit may have consumed the remaining window.
  // This awaited observer still owns the literal pre-fetch boundary.
  assertProviderOverloadRecoveryActive({
    failureCode: attempt.providerRecoveryPolicyCode,
    providerRecoveryCount: attempt.providerRecoveryCount,
    recoveryStartedAt: attempt.providerRecoveryStartedAt,
  });
  enterModelRequestStage(modelStream, "transport");
}

export async function settleFallbackProviderFirstByte(modelStream: StreamAttempt): Promise<void> {
  const { input, dispatchId, attempt, eventing } = modelStream.run.deps;

  if (modelStream.fallbackProviderRequestStartedAt === null) return;
  modelStream.fallbackProviderFirstByteAt = performance.now();
  const durationMs = Math.max(
    0,
    modelStream.fallbackProviderFirstByteAt - modelStream.fallbackProviderRequestStartedAt,
  );
  modelStream.fallbackProviderRequestStartedAt = null;
  await publishFallbackProviderEvents(modelStream, [
    {
      type: "agent.model.request",
      occurredAt: new Date(),
      payload: {
        phase: "first_byte",
        provider: requestProvider(modelStream),
        durationMs: Math.round(durationMs),
        turnId: modelStream.run.activeTurnId,
        attemptId: input.attemptId,
        dispatchId,
        executionGeneration: attempt.executionGeneration,
        ...eventing.initialModelWireDispatch.payload({
          provider: modelStream.streamProvider,
          dispatchId,
        }),
      },
    },
  ]);
}

/** Closes the request's audit once its response is recorded, and ends the recovery it was part of. */
export async function settleFallbackProviderCompletion(
  modelStream: StreamAttempt,
  event: Parameters<typeof sdkResponseHasMeaningfulOutput>[0],
  responseResult: { usageReported: boolean },
): Promise<void> {
  if (
    modelStream.providerPublishesNativeRequestEvents ||
    modelStream.fallbackProviderRequestLifecycleStartedAt === null
  )
    return;
  // Usage-bearing responses already committed completion with their
  // response checkpoint. Providers omitting usage retain an audit.
  if (!responseResult.usageReported)
    await publishFallbackProviderEvents(
      modelStream,
      fallbackProviderCompletionEvents(modelStream, event),
    );
  modelStream.fallbackProviderRequestLifecycleStartedAt = null;
  modelStream.run.deps.attempt.providerRecoveryCount = 0;
}
