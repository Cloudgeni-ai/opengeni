import type { Settings } from "@opengeni/config";
import { type TurnExecutionPolicyV1, resolveAgentToolFamilies } from "@opengeni/contracts";
import { turnExecutionTelemetryKey } from "@opengeni/observability";
import type { XaiSubscriptionRequestContext } from "@opengeni/xai-subscription";
import {
  modelRequestLifecycleMetricsFor,
  recordModelRequestPhase,
} from "../../../observability-metrics/model-requests";
import { recordTurnStartupPhase } from "../../../observability-metrics/turn-startup";
import type { RunAgentTurnInput, TurnActivityServices as ActivityServices } from "../../types";
import { type XaiTurnRequestContextOptions, xaiTurnRequestContext } from "../../xai-auth";
import type { ClaimTurnOk } from "../claim";
import { providerRecoveryCountAfterModelRequestPhase } from "../errors/provider-recovery";
import { logIncompleteModelRequest, publishModelRequestAudit } from "../model-usage/events";
import type { TurnStreamAttemptDeps } from "../stream-attempt/turn-stream";
import type { CoreSubscriptionRequests } from "../subscription-core-requests";
import type { EventingState } from "../turn-context";
import { type XaiCoreRequestAuthorization, buildXaiCoreRequestAuthorization } from "../xai-core";

/**
 * The durable `agent.model.request` payload of a SuperGrok request event. It
 * carries every transport field, including `meaningfulOutput` on `completed`,
 * which the shared false-resumption breaker resets on.
 */
export function xaiModelRequestEventPayload<Event extends object>(
  event: Event,
  ids: {
    turnId: string;
    attemptId: string;
    dispatchId: string | undefined;
    executionGeneration: number | null | undefined;
  },
): Event & { provider: "supergrok-subscription" } & typeof ids {
  return { ...event, provider: "supergrok-subscription", ...ids };
}

export function sessionTitleXaiRequestContext(
  context: XaiSubscriptionRequestContext,
  nextRequestId: () => string,
  /**
   * On the shared core: the turn's request admission (its reservation is the
   * dispatch fence), the title custody lane and the title lane's bearer (which never moves the main lane's refusal fence).
   */
  core?: {
    admit: (reserve: () => Promise<unknown>) => Promise<void>;
    requests: CoreSubscriptionRequests;
    getToken: XaiSubscriptionRequestContext["getToken"];
    refresh: XaiSubscriptionRequestContext["refresh"];
  },
): XaiSubscriptionRequestContext {
  return {
    clientVersion: context.clientVersion,
    sessionId: context.sessionId,
    turnId: context.turnId,
    getToken: core?.getToken ?? context.getToken,
    refresh: core?.refresh ?? context.refresh,
    resolveModel: context.resolveModel,
    ...(context.streamIdleTimeoutMs !== undefined
      ? { streamIdleTimeoutMs: context.streamIdleTimeoutMs }
      : {}),
    ...(context.hostedToolContinuationTimeoutMs !== undefined
      ? { hostedToolContinuationTimeoutMs: context.hostedToolContinuationTimeoutMs }
      : {}),
    ...(core
      ? {
          beforeProviderDispatch: async (request) => {
            await core.admit(() => core.requests.reserve(request));
          },
          onProviderRequestSettled: core.requests.observe,
        }
      : {}),
    nextRequestId,
  };
}

/** Gives a SuperGrok turn its request context. Any other turn is left as it is. */
export function createXaiCoreAuthorization({
  input,
  db,
  observability,
  attempt,
  sandboxState,
  eventing,
  providerTurn,
  dispatchId,
  requestIdPrefix,
  leases,
  checkpointBeforeProviderDispatch,
  turn,
  session,
  turnExecutionPolicy,
  runSettings,
  resolvedModel,
  startupSurface,
}: {
  input: RunAgentTurnInput;
  db: ActivityServices["db"];
  observability: ActivityServices["observability"];
  attempt: TurnStreamAttemptDeps["attempt"];
  sandboxState: TurnStreamAttemptDeps["sandboxState"];
  eventing: EventingState;
  providerTurn: TurnStreamAttemptDeps["providerTurn"];
  dispatchId: string;
  requestIdPrefix: string;
  leases: TurnStreamAttemptDeps["leases"];
  checkpointBeforeProviderDispatch: () => Promise<void>;
  turn: ClaimTurnOk["turn"];
  session: ClaimTurnOk["session"];
  turnExecutionPolicy: TurnExecutionPolicyV1;
  runSettings: Settings;
  resolvedModel: TurnStreamAttemptDeps["resolvedModel"];
  startupSurface: () => { backend: string; toolCount: number };
}) {
  let xaiCoreAuthorization: XaiCoreRequestAuthorization | null = null;
  if (resolvedModel?.provider.kind === "xai-subscription") {
    const xaiCore = providerTurn.xaiSubscriptionCore;
    if (!providerTurn.effectiveXaiCredentialId || !xaiCore) {
      throw new Error("SuperGrok subscription execution has no leased credential");
    }
    let xaiModelRequestSequence = 0;
    let firstModelRequestAuditRecorded = false;
    const xaiRequestOptions: XaiTurnRequestContextOptions = {
      sessionId: input.sessionId,
      turnId: turn.id,
      hostedSearch: {
        webSearch: resolveAgentToolFamilies(session.agent, {
          webSearch: runSettings.webSearchEnabled,
        }).webSearch,
        xSearch: resolveAgentToolFamilies(session.agent, {
          webSearch: runSettings.webSearchEnabled,
        }).webSearch,
      },
      streamIdleTimeoutMs: runSettings.supergrokResponseStreamIdleTimeoutMs,
      nextRequestId: () => `${requestIdPrefix}:xai:${++xaiModelRequestSequence}`,
      onModelRequestDiagnostic: (event) => {
        const requestKey = `${event.requestId}:${event.transportAttempt}`;
        if (event.phase === "started") {
          sandboxState.firstProviderRequestStarted = true;
          modelRequestLifecycleMetricsFor(observability).start(
            requestKey,
            "supergrok-subscription",
          );
          if (
            eventing.firstModelRequestPreparationStartedAt !== null &&
            !eventing.firstModelRequestPreparationRecorded
          ) {
            eventing.firstModelRequestPreparationRecorded = true;
            recordTurnStartupPhase(observability, {
              phase: "model_request_preparation",
              provider: turnExecutionPolicy.providerId,
              backend: startupSurface().backend,
              outcome: "completed",
              durationSeconds:
                (performance.now() - eventing.firstModelRequestPreparationStartedAt) / 1_000,
              count: startupSurface().toolCount,
            });
          }
        }
        if (event.phase === "first_event" || event.phase === "progress") {
          modelRequestLifecycleMetricsFor(observability).event(
            requestKey,
            event.phase === "progress" ? event.interEventGapMs : undefined,
          );
        }
        const terminal =
          event.phase === "completed" || event.phase === "failed" || event.phase === "timed_out";
        if (terminal) {
          modelRequestLifecycleMetricsFor(observability).finish(requestKey);
        }
        if (event.phase === "failed" || event.phase === "timed_out") {
          logIncompleteModelRequest(observability, {
            correlationId: turnExecutionTelemetryKey(
              input.workspaceId,
              input.sessionId,
              input.attemptId,
            ),
            provider: "supergrok-subscription",
            model: event.model,
            transportAttempt: event.transportAttempt,
            outcome: event.phase,
            durationMs: event.durationMs,
            timeoutClass: event.timeoutClass,
            stream: {
              events: event.eventCount,
              lastEventType: event.lastEventType,
            },
          });
        }
        const phase =
          event.phase === "headers"
            ? "headers"
            : event.phase === "first_event"
              ? "first_byte"
              : terminal
                ? "terminal"
                : null;
        if (!phase) return;
        recordModelRequestPhase(observability, {
          provider: "supergrok-subscription",
          phase,
          ...(terminal
            ? {
                outcome:
                  event.phase === "completed"
                    ? ("completed" as const)
                    : event.phase === "timed_out"
                      ? ("timed_out" as const)
                      : ("failed" as const),
              }
            : {}),
          durationSeconds: event.durationMs / 1_000,
        });
      },
      onModelRequestEvent: async (event) => {
        if (!eventing.publish || !attempt.turnId) {
          throw new Error("SuperGrok model request started before the turn event producer");
        }
        if (event.phase === "started") {
          await checkpointBeforeProviderDispatch();
        }
        const shouldRecordStartedAudit =
          event.phase === "started" && !firstModelRequestAuditRecorded;
        if (shouldRecordStartedAudit) firstModelRequestAuditRecorded = true;
        const auditStartedAt = shouldRecordStartedAudit ? performance.now() : null;
        let auditOutcome: "completed" | "failed" = "completed";
        try {
          await publishModelRequestAudit(eventing, event.phase, [
            ...(shouldRecordStartedAudit && eventing.firstModelRequestPreparationStartedAt !== null
              ? [
                  {
                    type: "turn.startup.phase.completed" as const,
                    payload: {
                      phase: "model_preparation",
                      durationMs: Math.max(
                        0,
                        Math.round(
                          performance.now() - eventing.firstModelRequestPreparationStartedAt,
                        ),
                      ),
                    },
                  },
                ]
              : []),
            {
              type: "agent.model.request",
              payload: xaiModelRequestEventPayload(event, {
                turnId: attempt.turnId,
                attemptId: input.attemptId,
                dispatchId,
                executionGeneration: attempt.executionGeneration,
              }),
            },
          ]);
          attempt.providerRecoveryCount = providerRecoveryCountAfterModelRequestPhase(
            attempt.providerRecoveryCount,
            event.phase,
          );
        } catch (error) {
          auditOutcome = "failed";
          throw error;
        } finally {
          if (auditStartedAt !== null) {
            recordTurnStartupPhase(observability, {
              phase: "model_request_audit",
              provider: turnExecutionPolicy.providerId,
              backend: startupSurface().backend,
              outcome: auditOutcome,
              durationSeconds: (performance.now() - auditStartedAt) / 1_000,
              count: startupSurface().toolCount,
            });
          }
        }
      },
    };
    // The bearer, refresh and request custody come from the core
    // placement.
    xaiCoreAuthorization = buildXaiCoreRequestAuthorization({
      db,
      settings: runSettings,
      core: xaiCore,
      lease: leases.xai,
      execution: {
        attemptId: input.attemptId,
        executionGeneration: attempt.executionGeneration!,
      },
    });
    providerTurn.xaiRequestContext = xaiTurnRequestContext(xaiRequestOptions, xaiCoreAuthorization);
  }
  return { xaiCoreAuthorization };
}
