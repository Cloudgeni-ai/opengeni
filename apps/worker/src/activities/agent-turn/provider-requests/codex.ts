import {
  CODEX_CLIENT_VERSION,
  type CodexRequestContext,
  buildModelResolver,
  createCodexTurnState,
} from "@opengeni/codex";
import { type Settings, codexUpstreamModelSlugs } from "@opengeni/config";
import type { TurnExecutionPolicyV1 } from "@opengeni/contracts";
import {
  canSpendSubscriptionCoreCodexExtraCredits,
  reserveSubscriptionCoreCodexRequest,
  settleSubscriptionCoreCodexRequest,
} from "@opengeni/db";
import { turnExecutionTelemetryKey } from "@opengeni/observability";
import { type ModelRequestPreDispatchStage } from "../../../observability-metrics/streaming";
import {
  type ModelRequestTransportLabel,
  codexRequestTransportLabel,
  recordModelRequestPhase,
} from "../../../observability-metrics/model-requests";
import { recordTurnStartupPhase } from "../../../observability-metrics/turn-startup";
import { runAuxiliaryProviderDispatch } from "../../auxiliary-provider-dispatch";
import type { RunAgentTurnInput, TurnActivityServices as ActivityServices } from "../../types";
import type { ClaimTurnOk } from "../claim";
import { codexCacheAffinityKey } from "../codex";
import {
  admitCoreCodexDispatch,
  assertCoreCodexSourceConnected,
  buildCoreCodexRequestTokenResolver,
} from "../codex-core-capacity";
import { createCoreCodexRequests } from "../codex-core-requests";
import {
  observeCodexResponseCompletion,
  recordCoreCodexUsageReading,
} from "../codex-core-settlement";
import { createCodexCreditGuard } from "../codex-credit-policy";
import { providerRecoveryCountAfterModelRequestPhase } from "../errors/provider-recovery";
import { logIncompleteModelRequest, publishModelRequestAudit } from "../model-usage/events";
import type { TurnStreamAttemptDeps } from "../stream-attempt/turn-stream";
import type { EventingState } from "../turn-context";

/**
 * Retain subscription credential/account authority for the title sidecar
 * without sharing main-stream recovery, startup, audit, or opaque-artifact
 * callbacks. Title usage is returned by the runtime and metered separately, and
 * its dispatches run the main checks without counting as a main-stream dispatch.
 */
export function sessionTitleCodexRequestContext(
  context: CodexRequestContext,
  nextRequestId: () => string,
  requests?: ReturnType<typeof createCoreCodexRequests>,
): CodexRequestContext {
  const mainChecks = context.beforeProviderDispatch;
  return {
    clientVersion: context.clientVersion,
    ...(context.sessionId !== undefined ? { sessionId: context.sessionId } : {}),
    getToken: context.getToken,
    refresh: context.refresh,
    resolveModel: context.resolveModel,
    ...(context.onUsageHeaders ? { onUsageHeaders: context.onUsageHeaders } : {}),
    ...(context.persistUsageHeaders ? { persistUsageHeaders: context.persistUsageHeaders } : {}),
    ...(context.onReportedUsage ? { onReportedUsage: context.onReportedUsage } : {}),
    ...(requests
      ? {
          beforeProviderDispatch: async (
            request: Parameters<NonNullable<CodexRequestContext["beforeProviderDispatch"]>>[0],
          ) => {
            if (mainChecks) await runAuxiliaryProviderDispatch(() => mainChecks());
            if (request) await requests.reserve(request);
          },
          onProviderRequestSettled: requests.observe,
        }
      : mainChecks
        ? {
            beforeProviderDispatch: (
              request: Parameters<NonNullable<CodexRequestContext["beforeProviderDispatch"]>>[0],
            ) => runAuxiliaryProviderDispatch(() => mainChecks(request)),
          }
        : {}),
    ...(context.responseTimeoutPolicy
      ? { responseTimeoutPolicy: context.responseTimeoutPolicy }
      : {}),
    nextRequestId,
    turnMetadata: { request_kind: "session_title" },
  };
}

/** The Codex request context of a turn on a Codex subscription: its credential, custody, credit guard, telemetry and request audit. Null for every other turn. */
export function createCodexRequestContext({
  input,
  db,
  observability,
  signalCodexCapacityWorkflow,
  attempt,
  sandboxState,
  eventing,
  providerTurn,
  dispatchId,
  requestIdPrefix,
  leases,
  checkpointBeforeProviderDispatch,
  session,
  turnExecutionPolicy,
  runSettings,
  resolvedModel,
  startupSurface,
}: {
  input: RunAgentTurnInput;
  db: ActivityServices["db"];
  observability: ActivityServices["observability"];
  signalCodexCapacityWorkflow: ActivityServices["signalCodexCapacityWorkflow"];
  attempt: TurnStreamAttemptDeps["attempt"];
  sandboxState: TurnStreamAttemptDeps["sandboxState"];
  eventing: EventingState;
  providerTurn: TurnStreamAttemptDeps["providerTurn"];
  dispatchId: string;
  requestIdPrefix: string;
  leases: TurnStreamAttemptDeps["leases"];
  checkpointBeforeProviderDispatch: () => Promise<void>;
  session: ClaimTurnOk["session"];
  turnExecutionPolicy: TurnExecutionPolicyV1;
  runSettings: Settings;
  resolvedModel: TurnStreamAttemptDeps["resolvedModel"];
  startupSurface: () => { backend: string; toolCount: number };
}) {
  let codexModelRequestSequence = 0;
  let firstModelRequestAuditRecorded = false;
  const firstModelRequestCheckpoints = new Set<string>();
  const enterModelRequestStage = (stage: ModelRequestPreDispatchStage) =>
    eventing.enterModelRequestStage?.(stage);
  const codexContext: CodexRequestContext | null =
    resolvedModel?.provider.kind === "codex-subscription"
      ? ((): CodexRequestContext => {
          const coreCodex = providerTurn.codexSubscriptionCore;
          if (!coreCodex) throw new Error("Codex core placement is required for dispatch");
          if (coreCodex) {
            const ref = {
              connectionId: coreCodex.connectionId,
              holderId: leases.codex.holderId!,
              generation: leases.codex.generation!,
            };
            const execution = {
              attemptId: input.attemptId,
              executionGeneration: attempt.executionGeneration!,
            };
            const requestDeps: Parameters<typeof createCoreCodexRequests>[0] = {
              reserve: (request) =>
                reserveSubscriptionCoreCodexRequest(db, coreCodex.identity, ref, {
                  ...request,
                  ...execution,
                }),
              settle: (request) =>
                settleSubscriptionCoreCodexRequest(db, coreCodex.identity, ref, {
                  ...request,
                  ...execution,
                }),
            };
            coreCodex.requests = createCoreCodexRequests(requestDeps);
            coreCodex.titleRequests = createCoreCodexRequests(requestDeps);
          }
          const resolver = buildCoreCodexRequestTokenResolver(
            db,
            runSettings,
            coreCodex,
            leases.codex,
            {
              signalCodexCapacityWorkflow,
            },
          );
          const trackToken = (token: Awaited<ReturnType<typeof resolver.getToken>>) => {
            providerTurn.effectiveCodexCredentialVersion = token.credentialVersion;
            return token;
          };
          const codexRequestTransports = new Map<string, ModelRequestTransportLabel>();
          const creditGuard = createCodexCreditGuard({
            canSpendCredits: async () => {
              if (!leases.codex.holderId || leases.codex.generation === null) return false;
              return await canSpendSubscriptionCoreCodexExtraCredits(db, {
                identity: coreCodex.identity,
                connectionId: coreCodex.connectionId,
                attemptId: input.attemptId,
                executionGeneration: attempt.executionGeneration!,
                holderId: leases.codex.holderId,
                productModelId: providerTurn.codexProductModelId!,
                reasoningLevel: turnExecutionPolicy.reasoningEffort,
                leaseTtlMs: 60_000,
              });
            },
          });
          const resolveTrackedToken = async (
            resolve: () => ReturnType<typeof resolver.getToken>,
          ) => {
            const token = trackToken(await resolve());
            await leases.codex.assertCurrentForDispatch();
            return token;
          };
          return {
            clientVersion: CODEX_CLIENT_VERSION,
            sessionId: input.sessionId,
            cacheAffinityKey: codexCacheAffinityKey(
              input.workspaceId,
              session.scopeSubjectId,
              input.sessionId,
            ),
            // One attempt is one turn for the backend's sticky routing:
            // a retried or resumed attempt starts with fresh routing.
            turnState: createCodexTurnState(),
            getToken: () => resolveTrackedToken(resolver.getToken),
            refresh: () => resolveTrackedToken(resolver.refresh),
            resolveModel: buildModelResolver(codexUpstreamModelSlugs(runSettings)),
            onUsageHeaders: (snapshot) => {
              providerTurn.latestCodexUsage = snapshot;
            }, // latest wins; flushed once in finally
            onReportedUsage: (usage) => creditGuard.observe(usage),
            persistUsageHeaders: async (snapshot) => {
              if (!coreCodex) return;
              await recordCoreCodexUsageReading({
                db,
                core: coreCodex,
                lease: leases.codex,
                usage: snapshot,
                credentialVersion: providerTurn.effectiveCodexCredentialVersion,
              });
            },
            beforeProviderDispatch: async (request) => {
              enterModelRequestStage("provider_admission");
              await admitCoreCodexDispatch({
                lease: leases.codex,
                assertSourceConnected: () => assertCoreCodexSourceConnected(db, coreCodex),
                assertCredits: creditGuard.assertKnownUsageAllowsDispatch,
                reserve: request ? () => coreCodex.requests!.reserve(request) : null,
              });
              enterModelRequestStage("transport");
            },
            ...(coreCodex ? { onProviderRequestSettled: coreCodex.requests!.observe } : {}),
            onRequestPreparationDiagnostic: (phase) => {
              enterModelRequestStage(phase === "transport_entry" ? "credential" : "request_build");
              if (
                eventing.firstModelRequestCheckpointAt === null ||
                firstModelRequestCheckpoints.has(phase)
              ) {
                return;
              }
              const now = performance.now();
              const metricPhase =
                phase === "transport_entry"
                  ? "model_sdk_serialization"
                  : phase === "credential_ready"
                    ? "model_credential_resolution"
                    : "model_wire_normalization";
              firstModelRequestCheckpoints.add(phase);
              recordTurnStartupPhase(observability, {
                phase: metricPhase,
                provider: turnExecutionPolicy.providerId,
                backend: startupSurface().backend,
                outcome: "completed",
                durationSeconds: (now - eventing.firstModelRequestCheckpointAt) / 1_000,
                count: startupSurface().toolCount,
              });
              eventing.firstModelRequestCheckpointAt = now;
            },
            onRequestOpaqueArtifacts: ({ fingerprints }) => {
              providerTurn.lastCodexRequestOpaqueArtifacts = fingerprints;
            },
            onModelRequestDiagnostic: (event) => {
              if (event.phase === "started") sandboxState.firstProviderRequestStarted = true;
              // Only a call that produced a response advances the core
              // binding's cache clock at finalization.
              observeCodexResponseCompletion(providerTurn, event);
              if (
                event.phase === "started" &&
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
              const phase =
                event.phase === "headers"
                  ? "headers"
                  : event.phase === "first_byte"
                    ? "first_byte"
                    : event.phase === "completed" ||
                        event.phase === "failed" ||
                        event.phase === "timed_out"
                      ? "terminal"
                      : null;
              if (!phase) return;
              // The transport is known once headers arrive; later
              // phases of the same request carry the same label.
              const transportKey = `${event.requestId}:${event.transportAttempt}`;
              if (event.transport) {
                codexRequestTransports.set(
                  transportKey,
                  codexRequestTransportLabel(event.transport),
                );
                if (
                  event.transport.kind === "websocket" &&
                  event.transport.handshakeMs !== undefined
                ) {
                  recordModelRequestPhase(observability, {
                    provider: "codex-subscription",
                    transport: "websocket_new",
                    phase: "handshake",
                    durationSeconds: event.transport.handshakeMs / 1000,
                  });
                }
              }
              const transport = codexRequestTransports.get(transportKey);
              if (phase === "terminal") codexRequestTransports.delete(transportKey);
              if (event.phase === "failed" || event.phase === "timed_out") {
                logIncompleteModelRequest(observability, {
                  correlationId: turnExecutionTelemetryKey(
                    input.workspaceId,
                    input.sessionId,
                    input.attemptId,
                  ),
                  provider: "codex-subscription",
                  model: event.model,
                  transportAttempt: event.transportAttempt,
                  outcome: event.phase,
                  durationMs: event.durationMs,
                  timeoutClass: event.timeoutClass,
                  transport,
                  stream: event.streamEvidence,
                });
              }
              recordModelRequestPhase(observability, {
                provider: "codex-subscription",
                ...(transport ? { transport } : {}),
                phase,
                ...(event.phase === "completed"
                  ? { outcome: "completed" as const }
                  : event.phase === "failed"
                    ? { outcome: "failed" as const }
                    : event.phase === "timed_out"
                      ? { outcome: "timed_out" as const }
                      : {}),
                durationSeconds: event.durationMs / 1000,
              });
            },
            nextRequestId: () => `${requestIdPrefix}:${++codexModelRequestSequence}`,
            onModelRequestEvent: async (event) => {
              if (!eventing.publish || !attempt.turnId) {
                throw new Error("Codex model request started before the turn event producer");
              }
              if (event.phase === "started") {
                enterModelRequestStage("dispatch_checkpoint");
                await checkpointBeforeProviderDispatch();
                enterModelRequestStage("request_audit");
              }
              const shouldRecordStartedAudit =
                event.phase === "started" && !firstModelRequestAuditRecorded;
              if (shouldRecordStartedAudit) {
                firstModelRequestAuditRecorded = true;
              }
              const auditStartedAt = shouldRecordStartedAudit ? performance.now() : null;
              let auditOutcome: "completed" | "failed" = "completed";
              try {
                await publishModelRequestAudit(eventing, event.phase, [
                  ...(shouldRecordStartedAudit &&
                  eventing.firstModelRequestPreparationStartedAt !== null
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
                    payload: {
                      ...event,
                      provider: "codex-subscription",
                      turnId: attempt.turnId,
                      attemptId: input.attemptId,
                      dispatchId,
                      executionGeneration: attempt.executionGeneration,
                    },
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
        })()
      : null;
  return { codexContext };
}
