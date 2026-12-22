import { createHash } from "node:crypto";
import { agentPrivateFileOwnerSubjectId, unboundGitHubRepositoryResources } from "@opengeni/core";
import {
  getSessionAuthorityProjection,
  getSlackPrivateSessionOwnerSubjectId,
  canSpendSubscriptionCoreCodexExtraCredits,
  reserveSubscriptionCoreCodexRequest,
  settleSubscriptionCoreCodexRequest,
  readActiveSandbox,
  getWorkspaceCredentialProvider,
  markSessionTurnModelTransportHttpOnly,
  readSessionAgentPrompt,
  readSessionOrgAgentVersion,
  markOrganizationAnthropicApiKeyCreditRefused,
  readCodexCapacityRecovery,
  restoreOrganizationAnthropicApiKeyAfterCreditRecheck,
} from "@opengeni/db";
import { orgAgentEndUserSubject, resolveOrgAgentToolLogins } from "./org-agent-tool-logins";
import { lazyProvisionEnabled, routingEnabled } from "../../sandbox-routing";
import { gitTokensMintedByOpengeni } from "../../standalone-git-credentials";
import { createAttemptVaultAccess } from "./secret-resolver";
import { promptEpochModelKey, resolveAgentToolFamilies } from "@opengeni/contracts";
import {
  freezeAgentLearningPolicy,
  recoverLegacyKnowledgeConfirmations,
  withSessionRlsActorContext,
} from "@opengeni/db";
import {
  setSessionLastInputTokensForTurnAttempt,
  getMaterializedSandboxFileResources,
  markSandboxFileResourcesMaterialized,
  getSessionResourcesForAuthority,
} from "@opengeni/db";
import {
  sandboxOperationMetricObserver,
  turnExecutionTelemetryKey,
  withTraceContext,
  withMcpTelemetry,
} from "@opengeni/observability";
import {
  REMOTE_COMPACTION_V2_BETA_FEATURE,
  REMOTE_COMPACTION_V2_IMPLEMENTATION,
  awaitModelCallAdmission,
  bindAgentGitCredentialSession,
  materializeSandboxFileDownloads,
  sandboxFileDownloadFailureNote,
  type SandboxFileDownload,
  type SandboxFileDownloadFailure,
  type CodemodeTokenWriterSession,
  warmCodexResponsesWebSocket,
  warmOpenAIResponsesWebSocket,
} from "@opengeni/runtime";

import {
  buildModelResolver,
  CODEX_CLIENT_VERSION,
  codexRequestStorage,
  createCodexTurnState,
  withCodexRequestOverrides,
  withResponsesConversation,
  createResponsesTurn,
  type CodexRequestContext,
} from "@opengeni/codex";
import { codexUpstreamModelSlugs } from "@opengeni/config";
import {
  withAnthropicApiKeyRefusals,
  withBedrockCaller,
  withClaudeUsageObserver,
  withInferenceResidency,
} from "@opengeni/runtime";
import { settingsWithTurnInferenceResidency } from "./inference-residency-gate";
import { sessionTitlePromptFor } from "./session-title";
import { createCodexCreditGuard } from "./codex-credit-policy";
import { recordCoreCodexUsageReading } from "./codex-core-settlement";
import {
  xaiSubscriptionRequestStorage,
  type XaiSubscriptionRequestContext,
} from "@opengeni/xai-subscription";
import { xaiTurnRequestContext, type XaiTurnRequestContextOptions } from "../xai-auth";
import { antigravitySubscriptionRequestStorage } from "@opengeni/antigravity-subscription";
import { antigravityRequestContexts, selectAntigravityTurnCapacity } from "./antigravity-core";
import { TurnAttemptFencedError } from "../turn-attempt-fenced";
import { currentActivityContext, startActivityHeartbeat } from "../streaming";
import type {
  TurnActivityServices as ActivityServices,
  RunAgentTurnInput,
  RunAgentTurnResult,
} from "../types";
import {
  codexRequestTransportLabel,
  makeMachineOpObserver,
  modelRequestLifecycleMetricsFor,
  recordModelRequestPhase,
  recordResponsesTransportDiagnostic,
  type ModelRequestTransportLabel,
  type ModelRequestPreDispatchStage,
  recordCompanyBrainContributions,
  recordTurnStartupPhase,
  measureTurnStartupPhase,
  runtimeMetricsHooksForObservability,
} from "../../observability-metrics";
import { summarizeCompanyBrainContributions } from "../../model-context-contributions";
import { ToolResultStore } from "./tool-result-store";
import { attendanceChangeNote } from "./unattended";
import {
  createEagerOwnedSandboxSetup,
  deliveredSandboxDirectories,
  eagerSandboxIdentity,
  hasEagerOwnedSandboxSetup,
  type DeliveredSandboxDirectories,
} from "./owned-sandbox-setup";
import { createTurnCredentialLeases } from "./credential-leases";
import { createTurnMediaArtifacts } from "./media-artifacts";
import { createTurnHistorySink } from "./history-sink";
import {
  ActiveRouteDispatchBoundary,
  activeRouteSessionForBoundary,
  checkpointHistoryBeforeProviderDispatch,
} from "./provider-dispatch-barrier";
import {
  assertProviderOverloadRecoveryActive,
  providerRecoveryCountAfterModelRequestPhase,
  sandboxRouteTransitionCode,
} from "./errors";
import { randomUUID } from "node:crypto";
import { createModelCheckpointMemoryCollector } from "../../model-checkpoint-memory-collector";

import { codexCacheAffinityKey, codexWorkspaceMetricKey } from "./codex";
import {
  filterUnmaterializedSandboxFileDownloads,
  sandboxFileMaterializationOutcome,
  sandboxFileDownloadsForRun,
  objectStorageForSandboxDownloads,
} from "./file-resources";
import {
  logIncompleteModelRequest,
  publishModelRequestAudit,
  TurnEventPublisher,
} from "./model-usage";
import { waitForTurnOperation } from "./sandbox-provision";
import { createTurnContext, type EventingState } from "./turn-context";
import { finalizeTurnAttempt } from "./finalization";
import { createTurnEndGoalStep } from "../goals";
import { settleTurnFailure } from "./failure-settlement";
import { runTurnStreamAttempt } from "./stream-attempt";
import { claimTurnAttempt } from "./claim";
import { selectServingTurnCapacity } from "./subscription-serving-capacity";
import { selectCodexTurnCapacity, type CapacityPhaseDeps } from "./codex-capacity";
import {
  admitCoreCodexDispatch,
  assertTurnModelConnection,
  assertCoreCodexSourceConnected,
  buildCoreCodexRequestTokenResolver,
  prepareCoreCodexTurnEntitlements,
} from "./codex-core-capacity";
import { createCoreCodexRequests, providerRequestIdPrefix } from "./codex-core-requests";
import { observeCodexResponseCompletion } from "./codex-core-settlement";
import { prepareGovernanceAndModel } from "./governance-model";
import { prepareCompaction, runPostAgentCompaction } from "./compaction-prep";
import { createSandboxTurnRuntime } from "./sandbox-runtime";
import {
  resolveSandboxRoute,
  establishTurnSandbox,
  bindLazySandboxProvisioner,
} from "./sandbox-establish";
import {
  buildClaudeCoreRequestAuthorization,
  claudeCoreSettingsCredential,
  claudeCoreRequestPreparer,
  claudeSubscriptionProviderIds,
  claudeSubscriptionUpstreamModelIds,
  selectClaudeTurnCapacity,
  withClaudeCoreConnectionCredential,
  type ClaudeCoreRequestAuthorization,
} from "./claude-core";
import {
  buildXaiCoreRequestAuthorization,
  selectXaiTurnCapacity,
  xaiCoreTitleCustody,
  type XaiCoreRequestAuthorization,
} from "./xai-core";
import type { CoreSubscriptionRequests } from "./subscription-core-requests";
import { prepareRunCredentials } from "./run-credentials";
import { prepareTurnToolPolicy, prepareTurnToolRuntime } from "./tool-environment";
import { applyTurnGitHubRepositoryBindings } from "./github-repository-bindings";
import { dropUnavailableOptionalRepositories } from "./optional-repositories";
import { buildTurnAgent, type BuildTurnAgentOk } from "./agent-build";
import { createSameTurnRepositoryAttach } from "./same-turn-repository-attach";
import { createPromptEpochBinding, promptEpochSkillVersions } from "./prompt-epoch";
import { assertTurnSandboxBackendServed, shouldDeferRepositorySkillIndex } from "./sandbox-route";
import { runAuxiliaryProviderDispatch } from "../auxiliary-provider-dispatch";
import { untilWorkerShutdown } from "./worker-shutdown-handoff";
import type { ClaimTurnOk } from "./claim";
import type { TurnStreamAttemptDeps } from "./stream-attempt";
import type { Settings } from "@opengeni/config";
import type { TurnExecutionPolicyV1 } from "@opengeni/contracts";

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

/** How long a claim may heartbeat before it is taken for stuck. Claims took
 * about two minutes on a saturated database (staging, 2026-12-19); this is
 * the bound the two-minute heartbeat timeout gave claims before they
 * heartbeated, made generous. */
export const TURN_CLAIM_STALL_MS = 10 * 60_000;

/** The Codex request context of a turn on a Codex subscription: its credential, custody, credit guard, telemetry and request audit. Null for every other turn. */
function createCodexRequestContext({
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

/** Gives a SuperGrok turn its request context. Any other turn is left as it is. */
function createXaiCoreAuthorization({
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

/** Runs a model request with the credentials and connection of the turn's provider, for the turn itself, its session title and Codex's remote compaction. */
function createProviderRequestLanes({
  input,
  db,
  observability,
  providerTurn,
  requestIdPrefix,
  turn,
  claudeCoreAuthorization,
  claudeCore,
  runSettings,
  codexContext,
  responsesTurn,
  antigravity,
  xaiCoreAuthorization,
}: {
  input: RunAgentTurnInput;
  db: ActivityServices["db"];
  observability: ActivityServices["observability"];
  providerTurn: TurnStreamAttemptDeps["providerTurn"];
  requestIdPrefix: string;
  turn: ClaimTurnOk["turn"];
  claudeCoreAuthorization: ClaudeCoreRequestAuthorization | null;
  claudeCore: TurnStreamAttemptDeps["providerTurn"]["claudeSubscriptionCore"] | null;
  runSettings: Settings;
  codexContext: CodexRequestContext | null;
  responsesTurn: ReturnType<typeof createResponsesTurn>;
  antigravity: ReturnType<typeof antigravityRequestContexts> | null;
  xaiCoreAuthorization: XaiCoreRequestAuthorization | null;
}) {
  // A core-placed Claude turn: every physical request carries the core
  // bearer and the custody of its lane (the agent's, or the session
  // title's). Any other turn sends no Claude subscription request.
  const claudeProviderIds = claudeSubscriptionProviderIds(runSettings);
  let claudeModelRequestSequence = 0;
  let claudeTitleRequestSequence = 0;
  const withClaudeCoreLane =
    (lane: "requests" | "titleRequests") =>
    <T>(fn: () => Promise<T>): Promise<T> => {
      const custody = claudeCore?.[lane];
      if (!claudeCoreAuthorization || !custody)
        throw new Error("Claude core request custody was not initialized");
      return withClaudeUsageObserver(
        () => undefined,
        fn,
        claudeCoreRequestPreparer({
          authorization: claudeCoreAuthorization,
          lane: custody,
          mainLane: lane === "requests",
          nextRequestId: () =>
            lane === "requests"
              ? `${requestIdPrefix}:claude:${++claudeModelRequestSequence}`
              : `${requestIdPrefix}:claude:title:${++claudeTitleRequestSequence}`,
          providerIds: claudeProviderIds,
          observe: claudeCoreAuthorization.observeResponse,
        }),
      );
    };
  // The organization's pooled Anthropic API keys: one Anthropic
  // refuses for lack of credits is recorded, so later turns skip it.
  // Recording never holds up or fails the turn.
  const creditRecheckStartedAt = readCodexCapacityRecovery(turn.metadata).apiKeyRecheck
    ? new Date()
    : null;
  const restoredAnthropicKeys = new Set<string>();
  const recordAnthropicCreditRecheck = creditRecheckStartedAt
    ? (providerId: string, keyId: string) => {
        if (providerId !== "organization-anthropic" || restoredAnthropicKeys.has(keyId)) return;
        restoredAnthropicKeys.add(keyId);
        void restoreOrganizationAnthropicApiKeyAfterCreditRecheck(db, {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          keyId,
          checkedAfter: creditRecheckStartedAt,
        }).catch(() =>
          observability.warn(
            "Could not restore an Anthropic API key after a successful credit recheck",
          ),
        );
      }
    : undefined;
  const recordAnthropicApiKeyRefusal = (providerId: string, keyId: string) => {
    if (providerId !== "organization-anthropic") return;
    void markOrganizationAnthropicApiKeyCreditRefused(db, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      keyId,
      ...(creditRecheckStartedAt ? { recheck: true } : {}),
    }).catch((error: unknown) =>
      observability.warn("Could not record an Anthropic API key out of credits", {
        error: error instanceof Error ? error.message : String(error),
      }),
    );
  };
  // Amazon Bedrock bills the person who started the turn when the
  // deployment configured per-user attribution (docs/amazon-bedrock.md).
  const withClaudeUsage = <T>(fn: () => Promise<T>): Promise<T> =>
    withBedrockCaller(turn.initiatingHumanSubjectId, () =>
      withAnthropicApiKeyRefusals(
        recordAnthropicApiKeyRefusal,
        () => (claudeCore ? withClaudeCoreLane("requests")(fn) : fn()),
        recordAnthropicCreditRecheck,
      ),
    );
  const withClaudeTitleUsage = <T>(fn: () => Promise<T>): Promise<T> =>
    withBedrockCaller(turn.initiatingHumanSubjectId, () =>
      withAnthropicApiKeyRefusals(recordAnthropicApiKeyRefusal, () =>
        claudeCore ? withClaudeCoreLane("titleRequests")(fn) : fn(),
      ),
    );
  const withCodex = <T>(fn: () => Promise<T>): Promise<T> =>
    codexContext ? codexRequestStorage.run(codexContext, fn) : fn();
  // The turn's model requests belong to this session's conversation,
  // so OpenAI/Azure Responses requests can share one WebSocket
  // connection and continue the previous response on it.
  const withProviderRequestContext = <T>(fn: () => Promise<T>): Promise<T> =>
    withResponsesConversation(responsesTurn, () =>
      withClaudeUsage(() =>
        providerTurn.xaiRequestContext
          ? xaiSubscriptionRequestStorage.run(providerTurn.xaiRequestContext, fn)
          : antigravity
            ? antigravitySubscriptionRequestStorage.run(antigravity.main, fn)
            : withCodex(fn),
      ),
    );
  let codexSessionTitleRequestSequence = 0;
  let xaiSessionTitleRequestSequence = 0;
  const codexSessionTitleContext = codexContext
    ? sessionTitleCodexRequestContext(
        codexContext,
        () => `${requestIdPrefix}:title:${++codexSessionTitleRequestSequence}`,
        providerTurn.codexSubscriptionCore?.titleRequests,
      )
    : null;
  const xaiSessionTitleContext = providerTurn.xaiRequestContext
    ? sessionTitleXaiRequestContext(
        providerTurn.xaiRequestContext,
        () => `${requestIdPrefix}:xai:title:${++xaiSessionTitleRequestSequence}`,
        xaiCoreTitleCustody(providerTurn.xaiSubscriptionCore, xaiCoreAuthorization),
      )
    : null;
  const withSessionTitleProviderRequestContext = <T>(fn: () => Promise<T>): Promise<T> =>
    withResponsesConversation(undefined, () =>
      withClaudeTitleUsage(() =>
        xaiSessionTitleContext
          ? xaiSubscriptionRequestStorage.run(xaiSessionTitleContext, fn)
          : codexSessionTitleContext
            ? codexRequestStorage.run(codexSessionTitleContext, fn)
            : antigravity
              ? antigravitySubscriptionRequestStorage.run(antigravity.title, fn)
              : fn(),
      ),
    );
  const withCodexRemoteCompaction = <T>(fn: () => Promise<T>): Promise<T> =>
    withClaudeUsage(() =>
      withCodex(() =>
        withCodexRequestOverrides(
          {
            betaFeatures: [REMOTE_COMPACTION_V2_BETA_FEATURE],
            turnMetadata: {
              request_kind: "compaction",
              compaction: {
                implementation: REMOTE_COMPACTION_V2_IMPLEMENTATION,
                strategy: "memento",
              },
            },
          },
          fn,
        ),
      ),
    );
  return {
    withProviderRequestContext,
    withSessionTitleProviderRequestContext,
    withCodexRemoteCompaction,
  };
}

/** The files the turn's sandbox needs: its attached files and the generated videos it still lacks. */
async function collectSandboxFileDownloads({
  input,
  db,
  objectStorage,
  observability,
  cancellationSignal,
  eventing,
  media,
  requiredGeneratedVideoFiles,
  turn,
  fileAuthoritySubjectId,
  turnExecutionPolicy,
  runSettings,
  activeSandboxBackend,
  groupBoxBackend,
}: {
  input: RunAgentTurnInput;
  db: ActivityServices["db"];
  objectStorage: ActivityServices["objectStorage"];
  observability: ActivityServices["observability"];
  cancellationSignal: AbortSignal | undefined;
  eventing: EventingState;
  media: TurnStreamAttemptDeps["media"];
  requiredGeneratedVideoFiles: Array<{
    operationId: string;
    artifactId: string;
    fileId: string;
    objectKey: string;
    sizeBytes: number;
    sha256: string;
    filename: string;
  }>;
  turn: ClaimTurnOk["turn"];
  fileAuthoritySubjectId: string | null;
  turnExecutionPolicy: TurnExecutionPolicyV1;
  runSettings: Settings;
  activeSandboxBackend: TurnStreamAttemptDeps["activeSandboxBackend"];
  groupBoxBackend: TurnStreamAttemptDeps["groupBoxBackend"];
}) {
  const ordinaryFileResourceDownloads = await (async () => {
    const fileResolutionStartedAt = performance.now();
    let fileResolutionOutcome: "completed" | "failed" = "completed";
    try {
      return await waitForTurnOperation(
        sandboxFileDownloadsForRun(
          runSettings,
          db,
          objectStorage,
          input.accountId,
          input.workspaceId,
          fileAuthoritySubjectId,
          turn.resources,
          activeSandboxBackend ?? groupBoxBackend,
        ),
        cancellationSignal,
        undefined,
      );
    } catch (error) {
      fileResolutionOutcome = "failed";
      throw error;
    } finally {
      recordTurnStartupPhase(observability, {
        phase: "file_resolution",
        provider: turnExecutionPolicy.providerId,
        backend: activeSandboxBackend ?? groupBoxBackend,
        outcome: fileResolutionOutcome,
        durationSeconds: (performance.now() - fileResolutionStartedAt) / 1_000,
        count: turn.resources.length,
      });
    }
  })();
  if (requiredGeneratedVideoFiles.length > 0 && !objectStorage) {
    throw new Error("Generated video materialization requires object storage");
  }
  const generatedVideoDownloads: SandboxFileDownload[] = [];
  if (objectStorage && requiredGeneratedVideoFiles.length > 0) {
    const downloadStorage = objectStorageForSandboxDownloads(
      eventing.modelRunSettings,
      objectStorage,
      media.sandboxFileDownloadBackend,
    );
    for (const file of requiredGeneratedVideoFiles) {
      const signed = await downloadStorage.createGetUrl({
        key: file.objectKey,
      });
      generatedVideoDownloads.push({
        fileId: file.fileId,
        mountPath: "generated-videos",
        filename: file.filename,
        url: signed.url,
        expiresAt: signed.expiresAt,
        sizeBytes: file.sizeBytes,
        sha256: file.sha256,
      });
    }
  }
  const fileResourceDownloads = [
    ...new Map(
      [...ordinaryFileResourceDownloads, ...generatedVideoDownloads].map((download) => [
        download.fileId,
        download,
      ]),
    ).values(),
  ];
  return { fileResourceDownloads };
}

/** Copies the turn's files into its sandbox before the first model request, and names the ones that could not be copied. */
async function deliverSandboxFiles({
  input,
  db,
  observability,
  sandboxState,
  eventing,
  runWorkspaceMutationForSandbox,
  requiredGeneratedVideoFiles,
  session,
  turnExecutionPolicy,
  activeSandboxBackend,
  groupBoxBackend,
  fileResourceDownloads,
}: {
  input: RunAgentTurnInput;
  db: ActivityServices["db"];
  observability: ActivityServices["observability"];
  sandboxState: TurnStreamAttemptDeps["sandboxState"];
  eventing: EventingState;
  runWorkspaceMutationForSandbox: TurnStreamAttemptDeps["runWorkspaceMutationForSandbox"];
  requiredGeneratedVideoFiles: Array<{
    operationId: string;
    artifactId: string;
    fileId: string;
    objectKey: string;
    sizeBytes: number;
    sha256: string;
    filename: string;
  }>;
  session: ClaimTurnOk["session"];
  turnExecutionPolicy: TurnExecutionPolicyV1;
  activeSandboxBackend: TurnStreamAttemptDeps["activeSandboxBackend"];
  groupBoxBackend: TurnStreamAttemptDeps["groupBoxBackend"];
  fileResourceDownloads: SandboxFileDownload[];
}) {
  let fileMaterializationFailures: SandboxFileDownloadFailure[] = [];
  let fileDownloadsMaterializedForRun = false;
  let deliveredFileDirectories: DeliveredSandboxDirectories | undefined;
  if (
    sandboxState.resolvedSandbox &&
    sandboxState.setupBoxSession &&
    fileResourceDownloads.length > 0
  ) {
    const fileMaterializationStartedAt = performance.now();
    let fileMaterializationOutcome: "completed" | "failed" = "completed";
    let fileMaterializationCache: "hit" | "miss" = "miss";
    try {
      const boxInstanceId = sandboxState.resolvedSandbox.established.instanceId;
      const deliveryBox = eagerSandboxIdentity(sandboxState);
      // A successful transfer is durable for this exact filesystem instance.
      // Do not turn later model startup into an integrity scan. If an owner or
      // agent removes the file, it can be restored explicitly through the
      // existing Files MCP using the durable file id carried in model history.
      const alreadyMaterialized = await getMaterializedSandboxFileResources(db, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sandboxGroupId: session.sandboxGroupId,
        expectedEpoch: sandboxState.resolvedSandbox.leaseEpoch,
        instanceId: boxInstanceId,
      });
      const downloadsToMaterialize = filterUnmaterializedSandboxFileDownloads(
        fileResourceDownloads,
        alreadyMaterialized,
      );
      if (downloadsToMaterialize.length === 0) {
        fileMaterializationCache = "hit";
      }
      if (downloadsToMaterialize.length > 0) {
        const materialized = await runWorkspaceMutationForSandbox(
          sandboxState.resolvedSandbox,
          "fileMaterialization",
          async () =>
            await materializeSandboxFileDownloads(
              sandboxState.setupBoxSession as CodemodeTokenWriterSession,
              downloadsToMaterialize,
              {
                sandboxBackend: activeSandboxBackend ?? groupBoxBackend,
                onRuntimeEvent: async (event) => {
                  await eventing.publish!([{ type: event.type, payload: event.payload }], true);
                },
                ...(eventing.toolCancellationFenceRef.current
                  ? {
                      commandRunner:
                        eventing.toolCancellationFenceRef.current.runSandboxCommand.bind(
                          eventing.toolCancellationFenceRef.current,
                        ),
                    }
                  : {}),
              },
            ),
        );
        fileMaterializationFailures = materialized.failures;
        fileMaterializationOutcome = sandboxFileMaterializationOutcome(materialized.failures);
        const failedFileIds = new Set(materialized.failures.map((failure) => failure.fileId));
        const succeededFileIds = downloadsToMaterialize
          .map((download) => download.fileId)
          .filter((fileId) => !failedFileIds.has(fileId));
        deliveredFileDirectories = deliveredSandboxDirectories(
          deliveryBox,
          downloadsToMaterialize,
          failedFileIds,
        );
        if (succeededFileIds.length > 0) {
          await markSandboxFileResourcesMaterialized(db, {
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            sandboxGroupId: session.sandboxGroupId,
            expectedEpoch: sandboxState.resolvedSandbox.leaseEpoch,
            instanceId: boxInstanceId,
            fileIds: succeededFileIds,
          });
        }
      }
      fileDownloadsMaterializedForRun = true;
    } catch (error) {
      fileMaterializationOutcome = "failed";
      throw error;
    } finally {
      recordTurnStartupPhase(observability, {
        phase: "file_materialization",
        provider: turnExecutionPolicy.providerId,
        backend: activeSandboxBackend ?? groupBoxBackend,
        outcome: fileMaterializationOutcome,
        durationSeconds: (performance.now() - fileMaterializationStartedAt) / 1_000,
        count: fileResourceDownloads.length,
        cache: fileMaterializationCache,
      });
    }
  } else {
    recordTurnStartupPhase(observability, {
      phase: "file_materialization",
      provider: turnExecutionPolicy.providerId,
      backend: activeSandboxBackend ?? groupBoxBackend,
      outcome: "completed",
      durationSeconds: 0,
      count: 0,
    });
  }
  const requiredVideoFileIds = new Set(requiredGeneratedVideoFiles.map((file) => file.fileId));
  const failedRequiredVideo = fileMaterializationFailures.find((failure) =>
    requiredVideoFileIds.has(failure.fileId),
  );
  if (failedRequiredVideo) {
    // Retention is already durable. A sandbox copy miss must not fail the
    // turn or replay generation; the File remains retrievable via Files MCP.
    observability.warn("Generated video sandbox materialization deferred", {
      errorClass: "SandboxFileDownloadFailure",
      errorCode: "generated_video_materialization_deferred",
      origin: "worker",
    });
  }
  const unavailableSandboxFilesNote = sandboxFileDownloadFailureNote(fileMaterializationFailures);
  return { fileDownloadsMaterializedForRun, deliveredFileDirectories, unavailableSandboxFilesNote };
}

/** Lifecycle orchestrator: claim → capacity → governance → sandbox → tools → stream. */
export function createRunAgentTurnActivity(services: () => Promise<ActivityServices>) {
  const modelCheckpointMemoryCollector = createModelCheckpointMemoryCollector();
  // The session workflow's goal step, run at a turn's end (finalization).
  const turnEndGoalStep = createTurnEndGoalStep(services);
  // Keep a distinct cooldown for terminal collection. A collection at the
  // final model checkpoint happens while the activity still owns its complete
  // turn graph and must not suppress collection after that graph is released.
  const turnCompletionMemoryCollector = createModelCheckpointMemoryCollector();
  const runAgentTurn = async (
    input: RunAgentTurnInput,
    resolvedServices: ActivityServices,
    activitySpan: ReturnType<ActivityServices["observability"]["startSpan"]>,
    /** Time this activity already spent before the claim (services start). */
    startupMs = 0,
  ): Promise<RunAgentTurnResult> => {
    const {
      settings,
      catalogSourceSettings = settings,
      db,
      bus,
      runtime,
      summarizeContextForCompaction,
      requestWorkerDrain,
      turnFinalizationTimeoutMs,
      turnClaimStallMs = TURN_CLAIM_STALL_MS,
      objectStorage,
      observability,
      wakeSessionWorkflow,
      signalSessionAttemptQuiesced,
      signalCodexCapacityWorkflow,
      entitlements,
      connectionCredentials,
      personalGitHubCredentials,
      startVideoGenerationWorkflow,
      startSessionTitleWorkflow,
      startRigProviderImageRefresh,
      startBackgroundCommandCredentialRenewal,
    } = resolvedServices;
    const activityContext = currentActivityContext();
    const cancellationSignal = activityContext?.cancellationSignal;
    let codexEntitlementPreparation: Promise<number> | undefined;
    // Set once cleanup owns the attempt: a claim abandoned at shutdown that
    // returns later must not start heartbeating again.
    let finalizationStarted = false;
    // Temporal cancellation is not the only way an activity loses ownership:
    // a database attempt fence or workflow abandonment can finalize the logical
    // turn while the SDK cancellation signal remains open. Bind sandbox
    // provisioning to both lifetimes so an uninterruptible, late provider
    // promise cannot resurrect a holder after this activity has finalized.
    const sandboxResumeController = new AbortController();
    const sandboxResumeSignal = cancellationSignal
      ? AbortSignal.any([cancellationSignal, sandboxResumeController.signal])
      : sandboxResumeController.signal;
    const sandboxRotationController = new AbortController();
    const runtimeCancellationSignal = cancellationSignal
      ? AbortSignal.any([cancellationSignal, sandboxRotationController.signal])
      : sandboxRotationController.signal;

    const {
      control,
      attempt,
      billingState,
      sandboxState,
      renewals,
      eventing,
      workspaceRefs,
      providerTurn,
    } = createTurnContext({
      settings,
      cancellationRequestedAt: cancellationSignal?.aborted ? performance.now() : null,
    });
    const noteCancellationRequested = (): void => {
      control.cancellationRequestedAt ??= performance.now();
    };
    cancellationSignal?.addEventListener("abort", noteCancellationRequested, {
      once: true,
    });
    const dispatchId = activityContext?.info.activityId ?? randomUUID();
    const requestIdPrefix = providerRequestIdPrefix({
      turnAttemptId: input.attemptId,
      activityId: dispatchId,
      activityAttempt: activityContext?.info.attempt ?? 1,
    });
    const activityStarted = performance.now();
    const acknowledgeLostAttemptOwnership = (): void => {
      // A stale terminal/recovery settlement can lose either to a benign
      // successor or to Pause/Steer closing this exact attempt. Only the
      // receipt transaction can distinguish those cases after the hard tool
      // fence: allowUninterrupted makes the benign case an event-free no-op.
      control.acknowledgeQuiescence = true;
      noteCancellationRequested();
    };
    const acknowledgeRecoveryQuiescence = (): void => {
      // requestSessionTurnRecovery closed this exact attempt and durably
      // recorded the replacement cause. The activity still owns the physical
      // tool/credential boundary until finally drains it and publishes the
      // exact quiescence receipt; a workflow result alone is never that proof.
      control.acknowledgeQuiescence = true;
      noteCancellationRequested();
    };
    const claimedResult = (
      result: Omit<
        Extract<RunAgentTurnResult, { status: Exclude<RunAgentTurnResult["status"], "unclaimed"> }>,
        "turnId" | "attemptId"
      >,
    ): RunAgentTurnResult => {
      if (!attempt.turnId)
        throw new Error("Claimed activity result produced before turn admission");
      return {
        ...result,
        turnId: attempt.turnId,
        attemptId: input.attemptId,
      } as RunAgentTurnResult;
    };
    // The Connected Machine op observer for this turn: meters every op AND buffers
    // the eventable ones (infra failures + healed recoveries) as machine.op.* session
    // events, drained (awaited) at turn end in the finally below. ONE instance shared
    // by the machine-primary establish + both routing wraps.
    const machineOpObserver = makeMachineOpObserver(
      runtimeMetricsHooksForObservability(observability),
    );
    const sandboxOperationObserver = sandboxOperationMetricObserver(observability);
    // Still required by credential-loss/capacity settlements, whose own
    // recovery transactions fence against worker-death redispatches.
    const setLastInputTokensFenced = async (lastInputTokens: number | null): Promise<void> => {
      if (!attempt.turnId || attempt.executionGeneration <= 0) {
        throw new Error("Turn attempt was not initialized before token accounting");
      }
      if (
        !(await setSessionLastInputTokensForTurnAttempt(db, {
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          turnId: attempt.turnId,
          expectedExecutionGeneration: attempt.executionGeneration,
          expectedAttemptId: input.attemptId,
          lastInputTokens,
        }))
      ) {
        throw new TurnAttemptFencedError("turn attempt was fenced while recording input tokens");
      }
    };
    const codexWorkspaceKey = codexWorkspaceMetricKey(input.workspaceId);
    const leases = createTurnCredentialLeases({
      db,
      observability,
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      codexWorkspaceKey,
      getTurnId: () => attempt.turnId,
      getSessionId: () => input.sessionId,
    });

    const sandboxRuntime = createSandboxTurnRuntime({
      input,
      settings,
      db,
      objectStorage,
      observability,
      cancellationSignal,
      activityContext,
      sandboxRotationController,
      sandboxState,
      eventing,
      attempt,
    });
    const {
      requireResolvedSandboxForMutation,
      runWorkspaceMutationForSandbox,
      stopLeaseHeartbeat,
      flushRuntimeBatcher,
      finalizeTurnOpStreamOps,
    } = sandboxRuntime;

    const media = createTurnMediaArtifacts({
      db,
      objectStorage,
      observability,
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      attemptId: input.attemptId,
      getTurnId: () => attempt.turnId,
      getModelRunSettings: () => eventing.modelRunSettings,
      getPublish: () => eventing.publish,
      toolCancellationFenceRef: eventing.toolCancellationFenceRef,
      getResolvedSandbox: () => sandboxState.resolvedSandbox,
      getSetupBoxSession: () => sandboxState.setupBoxSession,
      getSandboxGroupId: () => sandboxState.sandboxGroupId,
      runWorkspaceMutation: runWorkspaceMutationForSandbox,
    });
    const videoGenerationAcceptancesByCallId = new Map<
      string,
      { operationId: string; requestDigest: string }
    >();
    const requiredGeneratedVideoFiles: Array<{
      operationId: string;
      artifactId: string;
      fileId: string;
      objectKey: string;
      sizeBytes: number;
      sha256: string;
      filename: string;
    }> = [];
    const toolResultStore = new ToolResultStore({
      db,
      objectStorage,
      observability,
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      attemptId: input.attemptId,
      getModelRunSettings: () => eventing.modelRunSettings,
      getSandboxFileDownloadBackend: () => media.sandboxFileDownloadBackend,
      getPublish: () => {
        const current = eventing.publish;
        if (!current) return null;
        return async (events, immediate) =>
          await current(events as Parameters<TurnEventPublisher>[0], immediate);
      },
      toolCancellationFenceRef: eventing.toolCancellationFenceRef,
      getResolvedSandbox: () => sandboxState.resolvedSandbox,
      getSetupBoxSession: () => sandboxState.setupBoxSession,
      getSdkOwnedSandboxSession: () => media.sdkOwnedSandboxSession,
      getSandboxGroupId: () => sandboxState.sandboxGroupId,
      runWorkspaceMutation: runWorkspaceMutationForSandbox,
    });
    const historySink = createTurnHistorySink({
      db,
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      attemptId: input.attemptId,
      media,
      getTurnId: () => attempt.turnId,
      getStream: () => eventing.stream,
      getModelRunSettings: () => eventing.modelRunSettings,
      getExecutionGeneration: () => attempt.executionGeneration,
    });
    const assertRecoveryWindow = () =>
      assertProviderOverloadRecoveryActive({
        failureCode: attempt.providerRecoveryPolicyCode,
        providerRecoveryCount: attempt.providerRecoveryCount,
        recoveryStartedAt: attempt.providerRecoveryStartedAt,
      });
    const activeRoute = new ActiveRouteDispatchBoundary({
      session: () => activeRouteSessionForBoundary(sandboxState),
      isRouteTransition: (error) => sandboxRouteTransitionCode(error) !== null,
    });
    const checkpointBeforeProviderDispatch = async () => {
      assertRecoveryWindow();
      await awaitModelCallAdmission();
      await checkpointHistoryBeforeProviderDispatch(historySink, {
        effectiveSandboxBackend: eventing.modelRunSettings.sandboxBackend,
        routingEnabled: routingEnabled(settings),
        readActiveSandbox: () => readActiveSandbox(db, input.workspaceId, input.sessionId),
        activeRoute,
      });
      assertRecoveryWindow();
    };

    const runClaimedTurn = async (): Promise<RunAgentTurnResult> => {
      // A heartbeat timeout tells the engine this worker is gone. The claim
      // reads and writes the database many times, so under a saturated
      // database it can outlast that timeout on a healthy worker, which then
      // lost the attempt and spent a worker-death redispatch. Heartbeat from
      // the start, as every later phase does; finalization stops it.
      const claimDetails = (eventing.heartbeatDetails ??= {
        phase: "claiming",
        sessionId: input.sessionId,
        opAcks: {},
      });
      eventing.heartbeatTimer ??= startActivityHeartbeat(activityContext, claimDetails);
      // A claim blocked in the database (behind a held row lock, say) would
      // otherwise heartbeat for the activity's whole lifetime. Past a deadline
      // far above slow claims it stops heartbeating, so the engine recovers the
      // attempt as it did before; a claim that still returns heartbeats again,
      // which is how the engine's cancellation reaches it.
      let claimStalled = false;
      const claimStall = setTimeout(
        () => {
          if (finalizationStarted) return;
          claimStalled = true;
          if (eventing.heartbeatTimer) clearInterval(eventing.heartbeatTimer);
          eventing.heartbeatTimer = undefined;
          try {
            observability.error("turn claim stalled; releasing attempt to recovery", {
              surface: "turn_claim",
              outcome: "released",
              correlationId: turnExecutionTelemetryKey(
                input.workspaceId,
                input.sessionId,
                input.attemptId,
              ),
            });
          } catch {
            // Diagnostics never affect the release.
          }
        },
        Math.max(0, turnClaimStallMs - startupMs),
      );
      claimStall.unref?.();
      const claimed = await claimTurnAttempt({
        input,
        settings,
        catalogSourceSettings,
        db,
        bus,
        runtime,
        observability,
        entitlements,
        wakeSessionWorkflow,
        cancellationSignal,
        activityContext,
        dispatchId,
        activityStarted,
        control,
        attempt,
        billingState,
        sandboxState,
        eventing,
        leases,
        media,
        claimedResult,
        acknowledgeLostAttemptOwnership,
        startCodexEntitlementPreparation: (turn) => {
          if (cancellationSignal?.aborted) return;
          codexEntitlementPreparation ??= prepareCoreCodexTurnEntitlements({
            db,
            settings,
            input,
            turn,
            observability,
          });
          // This is a hint. The original placement-stage read remains the
          // authority and retries if this preparation could not finish.
          void codexEntitlementPreparation.catch(() => undefined);
        },
      }).finally(() => {
        clearTimeout(claimStall);
        // Returned or threw after the deadline: heartbeat again, through
        // failure settlement too, until cleanup takes the timer over.
        if (claimStalled && !finalizationStarted) {
          eventing.heartbeatTimer ??= startActivityHeartbeat(activityContext, claimDetails);
        }
      });
      if ("exit" in claimed) return claimed.exit;
      if (!eventing.publish || !eventing.settle) {
        throw new Error("turn eventing was not wired during claim");
      }
      assertRecoveryWindow();
      // Same object, narrowed type: every post-claim phase mutates this exact
      // context, so this must stay an assertion and never become a copy.
      const wiredEventing = eventing as EventingState & {
        publish: NonNullable<EventingState["publish"]>;
        settle: NonNullable<EventingState["settle"]>;
      };
      const {
        turn,
        session,
        installedApiIntegrations,
        capabilityServerCategories,
        credentialSubjectId,
        fileAuthoritySubjectId,
        capabilitySettings: claimedCapabilitySettings,
        codexAppsCoreConnectionId,
        turnExecutionPolicy,
        portableModelSwitchPending,
        trigger,
        humanInputResume,
        interactionInterventionResume,
        attachPendingUpdatesAfterOpenSuffix,
        throwIfWorkerShuttingDown,
        throwIfTurnCancelled,
        opJournal,
        modelUsageDispatchId,
        claimedModelUsageSourceKeys,
        emittedModelUsageSourceKeys,
      } = claimed.ok;
      // A stored session (or a shared-box child inheriting its parent's backend)
      // may name a host backend this deployment does not serve. Refuse it here,
      // against the worker's own settings, before any phase below can build a
      // box, run a clone/setup/Rig/hydration hook or materialize credentials.
      assertTurnSandboxBackendServed(settings, turn.sandboxBackend);
      // EU-ONLY INFERENCE — read the workspace's setting again on every
      // attempt, before any model call: a setting turned on after the claim
      // still applies. Every later phase uses these settings, so resolution,
      // run settings and every client carry the requirement, and this
      // attempt's transport context is bound to it (never widened).
      const capabilitySettings = await settingsWithTurnInferenceResidency({
        db,
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        settings: claimedCapabilitySettings,
      });
      if (!attempt.turnId) {
        throw new Error("Turn id was not initialized");
      }
      const learningActor = {
        kind: "agent" as const,
        sessionId: input.sessionId,
        turnId: attempt.turnId,
        attemptId: input.attemptId,
        executionGeneration: attempt.executionGeneration,
      };
      // Both use the accepted attempt, but neither depends on the other.
      // Finish both before installing the file-access context below.
      const [learningResult, attachmentResult] = await Promise.allSettled([
        measureTurnStartupPhase(
          observability,
          {
            phase: "learning_policy_freeze",
            provider: turnExecutionPolicy.providerId,
            backend: turn.sandboxBackend,
          },
          () =>
            freezeAgentLearningPolicy(db, {
              accountId: input.accountId,
              workspaceId: input.workspaceId,
              actor: learningActor,
            }),
        ),
        measureTurnStartupPhase(
          observability,
          {
            phase: "attachment_authority_projection",
            provider: turnExecutionPolicy.providerId,
            backend: turn.sandboxBackend,
          },
          () =>
            Promise.all([
              getSessionAuthorityProjection(db, input.workspaceId, input.sessionId),
              getSlackPrivateSessionOwnerSubjectId(db, input.workspaceId, input.sessionId),
            ]),
        ),
      ]);
      // Observe both operations before failure handling; the policy write
      // must not outlive this stage if the independent authority read fails.
      if (learningResult.status === "rejected") throw learningResult.reason;
      if (attachmentResult.status === "rejected") throw attachmentResult.reason;
      const learning = learningResult.value;
      const [attachmentAuthority, slackPrivateOwnerSubjectId] = attachmentResult.value;
      if (!attachmentAuthority) throw new Error("Session attachment authority unavailable");
      return await withSessionRlsActorContext(
        {
          sessionAttachmentReadAccess: {
            sessionId: input.sessionId,
            authorityEpoch: attachmentAuthority.authorityEpoch,
            actor: {
              kind: "agent_attempt",
              subjectId: "service:agent-turn",
              callerSessionId: input.sessionId,
              turnId: attempt.turnId,
              attemptId: input.attemptId,
              executionGeneration: attempt.executionGeneration,
            },
          },
          subjectId: "service:agent-turn",
          // The claim and canonical projection above establish this root. Site
          // guests have no initiating human, so their worker reads need the
          // same root-scoped audience as native attempt-authorized tool reads.
          agentRootSessionId: attachmentAuthority.rootSessionId,
          initiatingHumanSubjectId: fileAuthoritySubjectId,
          // A private Slack session is its owner's, like an Only-me session.
          privateFileOwnerSubjectId: agentPrivateFileOwnerSubjectId(
            learning,
            slackPrivateOwnerSubjectId,
          ),
        },
        async () => {
          if (!leases.codex.holderId) {
            throw new Error("Codex lease holder was not initialized");
          }
          const workerPreparationStartedAt = performance.now();

          // Multi-account (P1): resolve the effective Codex account for this turn
          // (session-pin > workspace active) and stamp it on the session so the
          // in-session "Running on:" indicator reflects reality. Emit a switch event
          // when it changed from the prior run's account so the pill flips live.
          // Gated on the codex-billed predicate — non-codex turns never touch this.
          {
            const capacityDeps: CapacityPhaseDeps = {
              codexEntitlementPreparation,
              input,
              settings,
              db,
              bus,
              observability,
              wakeSessionWorkflow,
              signalCodexCapacityWorkflow,
              cancellationSignal,
              dispatchId,
              control,
              attempt,
              billingState,
              eventing: wiredEventing,
              providerTurn,
              leases,
              claimedResult,
              acknowledgeLostAttemptOwnership,
              acknowledgeRecoveryQuiescence,
              setLastInputTokensFenced,
              turn,
              session,
              turnExecutionPolicy,
              trigger,
              codexWorkspaceKey,
            };
            if (claimed.ok.servingAttempt) {
              const servingCapacity = await selectServingTurnCapacity(
                { ...capacityDeps, settings: capabilitySettings },
                claimed.ok.servingAttempt,
              );
              if ("exit" in servingCapacity) return servingCapacity.exit;
            } else {
              const codexCapacity = await selectCodexTurnCapacity(capacityDeps);
              if ("exit" in codexCapacity) return codexCapacity.exit;
              const xaiCapacity = await selectXaiTurnCapacity(capacityDeps);
              if ("exit" in xaiCapacity) return xaiCapacity.exit;
              const antigravityCapacity = await selectAntigravityTurnCapacity(capacityDeps);
              if ("exit" in antigravityCapacity) return antigravityCapacity.exit;
              const claudeCapacity = await selectClaudeTurnCapacity(capacityDeps);
              if ("exit" in claudeCapacity) return claudeCapacity.exit;
            }
          }

          let selectedCapabilitySettings = capabilitySettings;
          let claudeCoreAuthorization: ClaudeCoreRequestAuthorization | null = null;
          const claudeCore = billingState.isClaudeTurn ? providerTurn.claudeSubscriptionCore : null;
          if (claudeCore) {
            // On the shared core the bearer, refresh and request custody come
            // from the core placement; the scope is the accepted model's.
            claudeCoreAuthorization = buildClaudeCoreRequestAuthorization({
              db,
              settings,
              core: claudeCore,
              lease: leases.claude,
              execution: {
                attemptId: input.attemptId,
                executionGeneration: attempt.executionGeneration!,
              },
              upstreamModelIds: claudeSubscriptionUpstreamModelIds(capabilitySettings),
            });
            const token = await claudeCoreAuthorization.getToken();
            // The settings carry the account identity but never the live
            // bearer: every core request gets it from its custody, so a
            // request outside a custody wrapper fails closed upstream.
            selectedCapabilitySettings = withClaudeCoreConnectionCredential(
              capabilitySettings,
              claudeCoreSettingsCredential(token, claudeCore.connectionId),
              { connectionId: claudeCore.connectionId, credentialVersion: token.credentialVersion },
            );
          } else if (billingState.isClaudeTurn) {
            // The legacy Claude runtime is deleted: a Claude turn is placed
            // by the shared core or failed by its route before this point.
            throw new Error("Claude turn was not placed on the shared subscription core");
          }
          const governance = await prepareGovernanceAndModel({
            learningPolicy: learning,
            input,
            db,
            observability,
            runtime,
            objectStorage,
            eventing,
            workspaceRefs,
            media,
            turn,
            session,
            capabilitySettings: selectedCapabilitySettings,
            fileAuthoritySubjectId,
            humanInputResume,
            turnExecutionPolicy,
            chargesOpenGeniCredits: billingState.chargesOpenGeniCredits,
            requiredGeneratedVideoFiles,
            startRigProviderImageRefresh: startRigProviderImageRefresh ?? null,
          });
          if ("exit" in governance) return governance.exit;
          await assertTurnModelConnection(db, providerTurn, {
            workspaceId: input.workspaceId,
            subjectId: turn.initiatingHumanSubjectId ?? "worker:model-access",
            modelId: turnExecutionPolicy.productModelId,
            codexCredentialId: providerTurn.effectiveCodexCredentialId,
          });
          const {
            runtimePreparationStartedAt,
            rigVersion,
            rigName,
            agentHumanInputEnabled,
            codeSearchEnabled,
            workspaceAgentInstructions,
            workspaceAgentIdentity,
            workspaceGovernance,
            personalInstructions,
            structuredWorkspacePolicyActive,
            workspaceCreditModelsAllowed,
            hostedToolsBillCredits,
            recordingMediaRetention,
            workspaceMemory,
            buildCompanyBrainContributionReceiptFor,
            logicalSandboxSettings,
            verifiedRigProviderImageId,
            runSettings,
            resolvedModel,
            modelRouteFallback,
            providerApi,
            nativeImageProviderBinding,
            lazyToolTransport,
            modelInputPolicy,
            supportsImageInput,
            modelHistoryProjector,
            generatedImageHistoryProjector,
            compactionModelHistoryProjector,
            searchRecords,
          } = governance.ok;

          // A codex-subscription turn resolves the bearer for THIS turn's effective
          // codex account (effectiveCodexCredentialId; pin > workspace-active) at
          // model-call time — multi-account P1 means a workspace can hold N accounts,
          // so the bearer is per-account, not per-workspace. codexSubscriptionFetch
          // (on the provider's OpenAI client) reads this AsyncLocalStorage context.
          // Build it once and wrap BOTH the compaction summarizer (a separate model
          // call on the same codex client) and the main run; otherwise the summarizer
          // would hit the codex backend unauthenticated.
          // Read when a request starts: the tools and the sandbox route are settled later in preparation.
          const startupSurface = () => ({
            backend: activeSandboxBackend ?? groupBoxBackend,
            toolCount: turnTools.length,
          });
          const { codexContext } = createCodexRequestContext({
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
          });
          providerTurn.persistentModelTransportHttpOnly =
            turn.metadata?.persistentModelTransportHttpOnly === true;
          const responsesTurn = createResponsesTurn(
            input.sessionId,
            (event) =>
              recordResponsesTransportDiagnostic(
                observability,
                turnExecutionPolicy.providerId,
                event,
              ),
            {
              httpOnly: providerTurn.persistentModelTransportHttpOnly,
              onFallback: async () => {
                providerTurn.persistentModelTransportHttpOnly = true;
                const persisted = await markSessionTurnModelTransportHttpOnly(db, {
                  workspaceId: input.workspaceId,
                  sessionId: input.sessionId,
                  turnId: turn.id,
                  executionGeneration: turn.executionGeneration,
                  attemptId: input.attemptId,
                });
                if (!persisted)
                  throw new TurnAttemptFencedError("Model transport fallback lost turn ownership");
              },
            },
          );
          if (codexContext && runSettings.codexResponsesWebSocketEnabled) {
            // Open this conversation's Responses WebSocket now, so its
            // handshake overlaps the rest of turn preparation instead of
            // delaying the first model response. No model request is sent.
            void withResponsesConversation(responsesTurn, () =>
              codexRequestStorage.run(codexContext, () =>
                warmCodexResponsesWebSocket(resolvedModel?.provider.baseUrl),
              ),
            );
          }
          if (resolvedModel && !codexContext) {
            // The same for OpenAI and Azure OpenAI: the first request of every
            // turn otherwise waits for its own socket handshake.
            void withResponsesConversation(responsesTurn, () =>
              warmOpenAIResponsesWebSocket(
                {
                  provider: resolvedModel.provider,
                  client: resolvedModel.client,
                  upstreamModelId: resolvedModel.configured.upstreamModelId,
                },
                runSettings,
                (reason, error) =>
                  observability[reason === "failed" ? "warn" : "info"](
                    "model socket warm-up skipped",
                    {
                      sessionId: input.sessionId,
                      provider: resolvedModel.provider.id,
                      reason,
                      ...(error instanceof Error ? { error: error.message } : {}),
                    },
                  ),
              ),
            );
          }
          if (
            billingState.isAntigravityTurn !==
            (resolvedModel?.provider.kind === "antigravity-subscription")
          )
            throw new Error("Antigravity subscription route does not match the accepted turn");
          const antigravity = billingState.isAntigravityTurn
            ? antigravityRequestContexts({
                db,
                settings: runSettings,
                core: providerTurn.antigravitySubscriptionCore,
                lease: leases.antigravity,
                execution: {
                  attemptId: input.attemptId,
                  executionGeneration: attempt.executionGeneration!,
                },
                requestIdPrefix,
              })
            : null;
          const { xaiCoreAuthorization } = createXaiCoreAuthorization({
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
          });
          const {
            withProviderRequestContext,
            withSessionTitleProviderRequestContext,
            withCodexRemoteCompaction,
          } = createProviderRequestLanes({
            input,
            db,
            observability,
            providerTurn,
            requestIdPrefix,
            turn,
            claudeCoreAuthorization,
            claudeCore,
            runSettings,
            codexContext,
            responsesTurn,
            antigravity,
            xaiCoreAuthorization,
          });
          // The agent revision in this chat's system prompt, read once so every
          // compaction and the turn itself use the same instructions. The
          // turn's first attempt records it, so retries build the same prompt.
          // The organization agent version this chat runs, frozen for every
          // attempt of the turn (null for every other chat).
          const orgAgentVersion = await readSessionOrgAgentVersion(db, {
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            sessionId: input.sessionId,
            turn: {
              turnId: attempt.turnId!,
              expectedExecutionGeneration: attempt.executionGeneration!,
              expectedAttemptId: input.attemptId,
            },
          });
          const agentPrompt = await readSessionAgentPrompt(db, {
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            sessionId: input.sessionId,
            turn: {
              turnId: attempt.turnId!,
              expectedExecutionGeneration: attempt.executionGeneration!,
              expectedAttemptId: input.attemptId,
            },
          });
          const compactionPrep = await prepareCompaction({
            entitlements,
            input,
            settings: capabilitySettings,
            db,
            bus,
            observability,
            cancellationSignal,
            control,
            attempt,
            billingState,
            eventing: wiredEventing,
            providerTurn,
            leases,
            media,
            claimedResult,
            claimedModelUsageSourceKeys,
            emittedModelUsageSourceKeys,
            modelUsageDispatchId,
            turn,
            session,
            agentPrompt,
            turnExecutionPolicy,
            portableModelSwitchPending,
            resolvedModel,
            modelRouteFallback,
            workspaceAgentInstructions,
            workspaceAgentIdentity,
            structuredWorkspacePolicyActive,
            workspaceMemory,
            lazyToolTransport,
            rigVersion,
            rigName,
            compactionModelHistoryProjector,
            summarizeContextForCompaction,
            withProviderRequestContext,
            withCodexRemoteCompaction,
          });
          if ("exit" in compactionPrep) return compactionPrep.exit;
          const {
            promptCacheKey,
            remotePrefix,
            remoteCompactionRequester,
            publishCompactionLiveEvents,
            publishCompactionOutcomeEvents,
            compactionModeOptions,
            compactionOnlyTurn,
            compactionSummarizerFor,
            settleDeferredSteerAfterCompaction,
          } = compactionPrep.ok;

          const toolPolicy = await prepareTurnToolPolicy({
            input,
            db,
            cancellationSignal,
            turn,
            session,
            fileAuthoritySubjectId,
            capabilitySettings,
            runSettings,
            rigVersion,
          });
          const {
            turnResources: claimedTurnResources,
            runtimeResources: claimedRuntimeResources,
            repositoryRemoval,
            unavailableMcpConnectors,
            turnTools,
            connectionScope,
          } = toolPolicy;

          let knowledgeRecoveryNote: string | undefined;
          try {
            // An already-answered pre-cutover confirmation is human-authorized
            // protocol recovery, independent of new tool selection or learning mode.
            const recovered = await recoverLegacyKnowledgeConfirmations(db, {
              accountId: input.accountId,
              workspaceId: input.workspaceId,
              actor: {
                kind: "agent",
                sessionId: input.sessionId,
                turnId: turn.id,
                attemptId: input.attemptId,
                executionGeneration: attempt.executionGeneration,
              },
            });
            if (
              recovered.receipts.length ||
              recovered.instructionReceipts.length ||
              recovered.unavailable
            ) {
              knowledgeRecoveryNote = `[Opengeni legacy confirmation recovery]\n${JSON.stringify(recovered)}\nThese are publication receipts for the human's earlier answer. Do not call the retired remember tools or duplicate these entries. Unavailable confirmations were not published. Inspect the current Knowledge or instruction review before taking further action.`;
              for (const receipt of recovered.instructionReceipts) {
                await eventing.publish!(
                  [{ type: "instruction.confirmation.recovered", payload: { receipt } }],
                  true,
                );
              }
              for (const receipt of recovered.receipts) {
                await eventing.publish!(
                  [{ type: "knowledge.confirmation.recovered", payload: { receipt } }],
                  true,
                );
              }
            }
          } catch {
            cancellationSignal?.throwIfAborted();
            knowledgeRecoveryNote =
              "[Opengeni confirmation recovery unavailable] Do not assume an earlier remember confirmation was published. Inspect the current Knowledge or instruction review.";
          }
          const knowledgeSourcePreparationNote = knowledgeRecoveryNote;

          const sandboxRoute = await resolveSandboxRoute({
            input,
            turn,
            settings,
            db,
            eventing,
            sandboxState,
            media,
            fileAuthoritySubjectId,
            runSettings,
            logicalSandboxSettings,
          });
          const {
            routingOn,
            activeSandboxBackend,
            machinePrimary,
            groupBoxBackend,
            sandboxCreationBackend,
            effectiveRunCredentialBackend,
          } = sandboxRoute;

          // A bare github.com repository URI (API caller, older session, or an
          // agent-spawned child inheriting its parent's resources) resolves to
          // the workspace's GitHub App binding here, before credential minting
          // and the runtime clone plan derive binding ids from the same resource
          // set. A Connected Machine receives no platform Git credential, so its
          // resources stay exactly as stored. Resolution never fails the turn;
          // an unusable bound repository stays bare and is reported visibly.
          const hasCredentialProvider =
            activeSandboxBackend !== "selfhosted" &&
            // This flag only controls inferred bindings for bare GitHub
            // repositories. No matching resource means no consumer of the
            // provider configuration; actual credential minting keeps its
            // own live provider/authority checks below.
            unboundGitHubRepositoryResources(claimedTurnResources).length > 0 &&
            (
              await waitForTurnOperation(
                getWorkspaceCredentialProvider(db, {
                  accountId: input.accountId,
                  workspaceId: input.workspaceId,
                }),
                cancellationSignal,
                undefined,
              )
            )?.enabled === true;
          const boundResources = await waitForTurnOperation(
            applyTurnGitHubRepositoryBindings({
              db,
              settings: runSettings,
              workspaceId: input.workspaceId,
              sessionId: input.sessionId,
              activeSandboxBackend,
              hasCredentialProvider,
              claimedTurnResources,
              claimedRuntimeResources,
              publish: async (events) => {
                await eventing.publish!(events, true);
              },
              warn: (message, fields) => observability.warn(message, fields),
            }),
            cancellationSignal,
            undefined,
          );
          // An automatically attached (optional) repository that lost its
          // allowlist entry or its GitHub App access since the session started
          // sits this turn out with a warning, before the strict allowlist
          // recheck and token mint below would fail the whole turn for it.
          const {
            turnResources,
            runtimeResources,
            retainsResource: retainsOptionalRepository,
          } = await waitForTurnOperation(
            dropUnavailableOptionalRepositories({
              db,
              ...(cancellationSignal ? { signal: cancellationSignal } : {}),
              settings: runSettings,
              workspaceId: input.workspaceId,
              activeSandboxBackend,
              hostMintsGitCredentials: Boolean(connectionCredentials?.gitCredentials),
              turnResources: boundResources.turnResources,
              runtimeResources: boundResources.runtimeResources,
              publish: async (events) => {
                await eventing.publish!(events, true);
              },
              warn: (message, fields) => observability.warn(message, fields),
            }),
            cancellationSignal,
            undefined,
          );

          const runCredentials = await prepareRunCredentials({
            turnTools,
            localMcpServerIds: installedApiIntegrations.map((integration) => integration.serverId),
            input,
            settings,
            db,
            observability,
            cancellationSignal,
            connectionCredentials,
            personalGitHubCredentials,
            eventing,
            attempt,
            renewals,
            sandboxState,
            sandboxRuntime,
            turn,
            session,
            turnExecutionPolicy,
            fileAuthoritySubjectId,
            runSettings,
            turnResources,
            requiredGeneratedVideoFiles,
            machinePrimary,
            activeSandboxBackend,
            groupBoxBackend,
            sandboxCreationBackend,
            effectiveRunCredentialBackend,
            connectionScope,
            runWorkspaceMutationForSandbox,
          });
          const {
            runCredentialResolver,
            runMcpCredentials,
            establishPolicy,
            initialRunCredentialMaterial,
            runCredentialsNote,
            codemodeAuthority,
            sandboxArtifactRuntime,
            sandboxEnvironment,
            sandboxGitToken,
            sandboxGitTokens,
            sandboxGitCredentialBindings,
            sandboxCodemodeToken,
            sandboxCodemodeTokenExpiresAt,
            transientExecEnvironment,
            initialGitCredentials,
            startRunGitCredentialsMint,
            attachGitCredentialRenewal,
            mintGitCredentialsForAttachedRepository,
            prepareCodemodeTokenSeed,
            attachCodemodeTokenRenewal,
            attachRunCredentialRenewal,
          } = runCredentials;
          // An organization agent's tool servers get their logins (credential
          // provider, the end user's stored login, the chat's headers, or the
          // shared key); one without a login is attached as unavailable.
          const orgAgentLogins = await resolveOrgAgentToolLogins({
            db,
            settings,
            observability,
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            orgAgent: orgAgentVersion,
            endUserSubjectId: orgAgentEndUserSubject(
              session.scopeSubjectId,
              turn.initiatingHumanSubjectId,
            ),
            chat: {
              sessionId: input.sessionId,
              turnStarterSubjectId: turn.initiatingHumanSubjectId,
              turnInitiatorSubjectId: turn.initiator.subjectId,
            },
            mcpServers: runSettings.mcpServers,
            turnTools,
            providerManaged: (serverId) => runMcpCredentials?.has(serverId) ?? false,
            publishUnavailable: async (payload) => {
              await eventing.publish!([{ type: "session.tool_server.unavailable", payload }], true);
            },
          });
          if (orgAgentLogins) {
            runSettings.mcpServers = orgAgentLogins.mcpServers;
            turnTools.splice(0, turnTools.length, ...orgAgentLogins.turnTools);
            unavailableMcpConnectors.connectors.push(...orgAgentLogins.unavailableMcpConnectors);
          }

          await establishTurnSandbox({
            ...sandboxRoute,
            input,
            settings,
            db,
            bus,
            wakeSessionWorkflow,
            objectStorage,
            observability,
            cancellationSignal,
            runtimeCancellationSignal,
            sandboxResumeSignal,
            activityContext,
            opJournal,
            sandboxState,
            eventing,
            attempt,
            turn,
            session,
            fileAuthoritySubjectId,
            capabilitySettings,
            turnExecutionPolicy,
            runSettings,
            logicalSandboxSettings,
            verifiedRigProviderImageId,
            runtimePreparationStartedAt,
            establishPolicy,
            sandboxEnvironment,
            startRunGitCredentialsMint,
            machineOpObserver,
            sandboxOperationObserver,
            sandboxRuntime,
            transientExecEnvironment,
            rigVersion,
            turnResources,
          });

          const { fileResourceDownloads } = await collectSandboxFileDownloads({
            input,
            db,
            objectStorage,
            observability,
            cancellationSignal,
            eventing,
            media,
            requiredGeneratedVideoFiles,
            turn,
            fileAuthoritySubjectId,
            turnExecutionPolicy,
            runSettings,
            activeSandboxBackend,
            groupBoxBackend,
          });
          // Connected vaults (1Password, host) resolve under the acting human;
          // one provider read budget covers every resolver of this attempt.
          const vaultAccess = createAttemptVaultAccess({
            db,
            settings,
            workspaceId: input.workspaceId,
            subjectId: turn.initiatingHumanSubjectId ?? credentialSubjectId ?? null,
            hostVaultProvider: connectionCredentials?.vaultProvider,
            onePasswordVaultProvider: resolvedServices.onePasswordVaultProvider,
            externalVaultProviders: resolvedServices.externalVaultProviders ?? null,
            executionContext: {
              sessionId: input.sessionId,
              turnId: turn.id,
              attemptId: input.attemptId,
            },
          });
          const toolRuntime = await prepareTurnToolRuntime({
            independentSessionTitles: !!startSessionTitleWorkflow,
            learningModes: learning.effective,
            vaultAccess,
            runCredentialRenewals: runCredentialResolver ? renewals : undefined,
            runMcpCredentials,
            input,
            catalogSourceSettings,
            db,
            bus,
            runtime,
            objectStorage,
            observability,
            cancellationSignal,
            eventing,
            attempt,
            sandboxState,
            media,
            toolResultStore,
            turn,
            session,
            fileAuthoritySubjectId,
            capabilitySettings,
            installedApiIntegrations,
            ...(capabilityServerCategories ? { capabilityServerCategories } : {}),
            codexAppsCoreConnectionId,
            turnExecutionPolicy,
            trigger,
            runSettings,
            resolvedModel,
            lazyToolTransport,
            workspaceCreditModelsAllowed,
            hostedToolsBillCredits,
            recordingMediaRetention,
            turnTools,
            unavailableMcpConnectors,
            connectionScope,
            sandboxArtifactRuntime,
            activeSandboxBackend,
            groupBoxBackend,
            routingOn,
            runtimeCancellationSignal,
            credentialSubjectId,
            interactionInterventionResume,
            runWorkspaceMutationForSandbox,
            codeSearchEnabled,
            retainsOptionalRepository,
            throwIfWorkerShuttingDown,
            throwIfTurnCancelled,
          });
          const {
            attemptConnectorActionBindings,
            connectorActionPolicy,
            generateSessionTitleInParallel,
            postToolPreparationStartedAt,
            preparationIndependentToolNames,
            mcpAvailabilityNote,
          } = toolRuntime;

          // A repository a person approves attaching mid-turn is cloned into
          // this turn's sandbox once the attach tool returns.
          let sameTurnAttachAgent: BuildTurnAgentOk["agent"] | null = null;
          const sameTurnRepositoryAttach = createSameTurnRepositoryAttach({
            sessionId: input.sessionId,
            liveResources: () =>
              getSessionResourcesForAuthority(db, input.workspaceId, input.sessionId),
            agent: () => sameTurnAttachAgent,
            sandbox: () => sandboxState.resolvedSandbox,
            startingSandbox: () => {
              const provisioner = sandboxState.turnSandboxProvisioner;
              return provisioner?.hasStarted() ? provisioner.get().catch(() => null) : null;
            },
            setupSession: (sandbox) =>
              (!sandboxState.lazyOwnedSandbox && sandboxState.setupBoxSession) ||
              sandbox.established.session,
            sandboxEnvironment,
            commandFence: () => eventing.toolCancellationFenceRef.current,
            mintGitCredentials: mintGitCredentialsForAttachedRepository,
            attachGitCredentialRenewal,
            runWorkspaceMutationForSandbox,
            publish: async (event) => {
              await eventing.publish?.([{ type: event.type, payload: event.payload }], true);
            },
            warn: (message, fields) => observability.warn(message, fields),
          });
          const builtAgent = await buildTurnAgent({
            toolResultFollowUp: sameTurnRepositoryAttach,
            vaultAccess,
            skillCatalog: toolRuntime.skillCatalog,
            mcpServers: toolRuntime.mcpServers,
            input,
            db,
            bus,
            runtime,
            objectStorage,
            observability,
            cancellationSignal,
            runtimeCancellationSignal,
            eventing,
            attempt,
            sandboxState,
            providerTurn,
            media,
            toolResultStore,
            leases,
            turn,
            session,
            agentPrompt,
            fileAuthoritySubjectId,
            capabilitySettings,
            humanInputResume,
            turnExecutionPolicy,
            runSettings,
            logicalSandboxSettings,
            verifiedRigProviderImageId,
            resolvedModel,
            nativeImageProviderBinding,
            lazyToolTransport,
            modelInputPolicy,
            supportsImageInput,
            agentHumanInputEnabled,
            workspaceAgentInstructions,
            workspaceAgentIdentity,
            workspaceGovernance,
            personalInstructions,
            structuredWorkspacePolicyActive,
            workspaceCreditModelsAllowed,
            hostedToolsBillCredits,
            workspaceMemory,
            rigVersion,
            rigName,
            buildCompanyBrainContributionReceiptFor,
            promptCacheKey,
            runtimeResources,
            // Revoke a removed repository's dedicated token only when
            // Opengeni's own GitHub App minted it, never a token a host
            // credential callback supplied.
            repositoryRemoval: repositoryRemoval
              ? {
                  ...repositoryRemoval,
                  revokeDedicatedGitHubAppTokens: gitTokensMintedByOpengeni(connectionCredentials),
                }
              : null,
            sandboxEnvironment,
            sandboxArtifactRuntime,
            sandboxGitToken,
            sandboxGitTokens,
            sandboxGitCredentialBindings,
            sandboxCodemodeToken,
            fileResourceDownloads,
            attemptConnectorActionBindings,
            connectorActionPolicy,
            trigger,
            preparationIndependentToolNames,
            codeSearchAvailable: toolRuntime.codeSearchAvailable,
            promptToolAvailability: toolRuntime.promptToolAvailability,
            toolRouterInHistory: toolRuntime.toolRouterInHistory,
            toolRouterExpected: toolRuntime.toolRouterExpected,
            firstRequestToolsRevision: toolRuntime.firstRequestToolsRevision,
            repositorySkillReader: toolRuntime.repositorySkillReader,
            videoGenerationAcceptancesByCallId,
            activeSandboxBackend,
            groupBoxBackend,
            deferRepositorySkillIndex: shouldDeferRepositorySkillIndex({
              lazyEnabled: lazyProvisionEnabled(settings),
              machinePrimary,
              groupBoxBackend,
              hasRepositoryResources: turnResources.some(
                (resource) => resource.kind === "repository",
              ),
            }),
            postToolPreparationStartedAt,
            codexContext,
            toolsStepStartedAt: toolRuntime.toolsStepStartedAt,
          });
          const { agent, modelVisibleSkillCatalogText, postAgentPreparationStartedAt } = builtAgent;
          sameTurnAttachAgent = agent;
          // Every model request of this attempt sends the session's prompt
          // epoch: the system prompt and tool texts its live history started
          // with (docs/prompt-epochs.md).
          const promptEpoch = createPromptEpochBinding({
            db,
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            sessionId: input.sessionId,
            turnId: turn.id,
            executionGeneration: turn.executionGeneration,
            attemptId: input.attemptId,
            modelKey: promptEpochModelKey(turnExecutionPolicy),
            sessionInstructions: session.instructions?.trim() ?? "",
            skills: promptEpochSkillVersions(toolRuntime.skillCatalog),
            onError: (error) =>
              observability.warn("Prompt epoch unavailable; sending the request as rendered", {
                sessionId: input.sessionId,
                error: error instanceof Error ? error.message : String(error),
              }),
          });
          // Each chat sharing a managed box uses its own Git credential files.
          if (activeSandboxBackend !== "selfhosted") {
            bindAgentGitCredentialSession(agent, input.sessionId);
          }

          await bindLazySandboxProvisioner({
            ...sandboxRoute,
            input,
            settings,
            db,
            bus,
            wakeSessionWorkflow,
            objectStorage,
            observability,
            cancellationSignal,
            runtimeCancellationSignal,
            sandboxResumeSignal,
            activityContext,
            opJournal,
            sandboxState,
            eventing,
            attempt,
            turn,
            session,
            fileAuthoritySubjectId,
            capabilitySettings,
            turnExecutionPolicy,
            runSettings,
            logicalSandboxSettings,
            verifiedRigProviderImageId,
            runtimePreparationStartedAt,
            establishPolicy,
            sandboxEnvironment,
            startRunGitCredentialsMint,
            machineOpObserver,
            sandboxOperationObserver,
            sandboxRuntime,
            transientExecEnvironment,
            agent,
            attachRunCredentialRenewal,
            attachGitCredentialRenewal,
            attachCodemodeTokenRenewal,
            throwIfWorkerShuttingDown,
            throwIfTurnCancelled,
            initialRunCredentialMaterial,
            sandboxCodemodeToken,
            media,
            connectionScope,
            codemodeAuthority,
            rigVersion,
            turnResources,
          });

          let companyBrainContributionReceiptRecorded = false;
          const recordCompanyBrainContributionReceiptOnce = (): void => {
            if (companyBrainContributionReceiptRecorded) return;
            companyBrainContributionReceiptRecorded = true;
            try {
              const companyBrainContributionReceipt = buildCompanyBrainContributionReceiptFor(
                modelVisibleSkillCatalogText,
              );
              eventing.companyBrainContextContributions = summarizeCompanyBrainContributions(
                companyBrainContributionReceipt,
              );
              recordCompanyBrainContributions(observability, companyBrainContributionReceipt);
              observability.info("model context contribution receipt", {
                attemptId: companyBrainContributionReceipt.attemptId,
                turnId: companyBrainContributionReceipt.turnId,
                contextSelectionReceiptId:
                  companyBrainContributionReceipt.contextSelectionReceiptId,
                sessionRole: companyBrainContributionReceipt.sessionRole,
                memoryPromptMode: companyBrainContributionReceipt.memoryPromptMode,
                instructionPolicySnapshotId:
                  companyBrainContributionReceipt.instructionPolicySnapshotId,
                preferenceSnapshotId: companyBrainContributionReceipt.preferenceSnapshotId,
                companyProfileSnapshotId: companyBrainContributionReceipt.companyProfileSnapshotId,
                contributions: JSON.stringify(companyBrainContributionReceipt.contributions),
              });
            } catch {
              // Observability must never change model execution semantics.
            }
          };
          const postAgentCompaction = await runPostAgentCompaction({
            input,
            settings: capabilitySettings,
            db,
            bus,
            observability,
            cancellationSignal,
            control,
            attempt,
            billingState,
            eventing: wiredEventing,
            providerTurn,
            leases,
            media,
            claimedResult,
            claimedModelUsageSourceKeys,
            emittedModelUsageSourceKeys,
            modelUsageDispatchId,
            turn,
            session,
            agentPrompt,
            turnExecutionPolicy,
            resolvedModel,
            modelRouteFallback,
            workspaceAgentInstructions,
            workspaceAgentIdentity,
            structuredWorkspacePolicyActive,
            workspaceMemory,
            lazyToolTransport,
            rigVersion,
            rigName,
            compactionModelHistoryProjector,
            summarizeContextForCompaction,
            withProviderRequestContext,
            withCodexRemoteCompaction,
            remotePrefix,
            portableModelSwitchPending,
            remoteCompactionRequester,
            publishCompactionLiveEvents,
            publishCompactionOutcomeEvents,
            compactionModeOptions,
            compactionOnlyTurn,
            compactionSummarizerFor,
            settleDeferredSteerAfterCompaction,
            agent,
            promptEpoch,
          });
          if ("exit" in postAgentCompaction) return postAgentCompaction.exit;
          const { compactSummarizer } = postAgentCompaction.ok;

          recordTurnStartupPhase(observability, {
            phase: "post_agent_preparation",
            provider: turnExecutionPolicy.providerId,
            backend: activeSandboxBackend ?? groupBoxBackend,
            outcome: "completed",
            durationSeconds: (performance.now() - postAgentPreparationStartedAt) / 1_000,
          });
          // Platform setup (rig setup, credential hooks, repository clones)
          // needs nothing from file delivery or the model input, so it starts
          // now and the first model stream joins it. When the runtime delivers
          // files itself, setup must wait for the prepared input it annotates.
          const workerDeliversFiles = Boolean(
            sandboxState.resolvedSandbox &&
            sandboxState.setupBoxSession &&
            fileResourceDownloads.length > 0,
          );
          const eagerOwnedSandboxSetup = createEagerOwnedSandboxSetup(
            {
              input,
              attempt,
              db,
              observability,
              runtimeCancellationSignal,
              sandboxState,
              eventing: wiredEventing,
              leases,
              runWorkspaceMutationForSandbox,
              attachGitCredentialRenewal,
              prepareCodemodeTokenSeed,
              attachCodemodeTokenRenewal,
              attachRunCredentialRenewal,
              activeSandboxBackend,
              groupBoxBackend,
              turnExecutionPolicy,
              agent,
              runSettings,
              initialRunCredentialMaterial,
              initialGitCredentials,
              sandboxEnvironment,
              fileResourceDownloads,
            },
            hasEagerOwnedSandboxSetup(sandboxState) &&
              (workerDeliversFiles || fileResourceDownloads.length === 0)
              ? { fileDownloadsMaterialized: workerDeliversFiles }
              : undefined,
          );
          try {
            const {
              fileDownloadsMaterializedForRun,
              deliveredFileDirectories,
              unavailableSandboxFilesNote,
            } = await deliverSandboxFiles({
              input,
              db,
              observability,
              sandboxState,
              eventing,
              runWorkspaceMutationForSandbox,
              requiredGeneratedVideoFiles,
              session,
              turnExecutionPolicy,
              activeSandboxBackend,
              groupBoxBackend,
              fileResourceDownloads,
            });
            return await runTurnStreamAttempt({
              input,
              settings: capabilitySettings,
              db,
              bus,
              runtime,
              objectStorage,
              observability,
              entitlements,
              startVideoGenerationWorkflow,
              startSessionTitleWorkflow,
              sessionTitleExpectedCurrent: { title: session.title, source: session.titleSource },
              cancellationSignal,
              runtimeCancellationSignal,
              activityContext,
              dispatchId,
              control,
              attempt,
              billingState,
              sandboxState,
              eventing: wiredEventing,
              providerTurn,
              leases,
              historySink,
              checkpointBeforeProviderDispatch,
              media,
              claimedResult,
              flushRuntimeBatcher,
              finalizeTurnOpStreamOps,
              runWorkspaceMutationForSandbox,
              throwIfWorkerShuttingDown,
              throwIfTurnCancelled,
              setLastInputTokensFenced,
              attachGitCredentialRenewal,
              prepareCodemodeTokenSeed,
              attachCodemodeTokenRenewal,
              attachRunCredentialRenewal,
              withProviderRequestContext,
              withSessionTitleProviderRequestContext,
              publishCompactionLiveEvents,
              publishCompactionOutcomeEvents,
              recordCompanyBrainContributionReceiptOnce,
              modelCheckpointMemoryCollector,
              claimedModelUsageSourceKeys,
              emittedModelUsageSourceKeys,
              modelUsageDispatchId,
              workerPreparationStartedAt,
              fileDownloadsMaterializedForRun,
              ...(deliveredFileDirectories ? { deliveredFileDirectories } : {}),
              eagerOwnedSandboxSetup,
              unavailableSandboxFilesNote,
              runCredentialsNote,
              mcpAvailabilityNote,
              attendanceNote: attendanceChangeNote(session),
              knowledgeSourcePreparationNote,
              fileAuthoritySubjectId,
              activeSandboxBackend,
              groupBoxBackend,
              ...(session.sandboxSize === "large"
                ? { largeSandboxGroupId: session.sandboxGroupId }
                : {}),
              turnExecutionPolicy,
              turn,
              trigger,
              humanInputResume,
              attachPendingUpdatesAfterOpenSuffix,
              agent,
              promptEpoch,
              resolvedModel,
              modelRouteFallback,
              providerApi,
              runSettings,
              turnTools,
              generateSessionTitleInParallel,
              sessionTitlePrompt: sessionTitlePromptFor(session.initialMessage, turn.prompt),
              sessionTitleInstructions: session.agent?.titleInstructions,
              compactSummarizer,
              settleDeferredSteerAfterCompaction,
              compactionModelHistoryProjector,
              generatedImageHistoryProjector,
              modelHistoryProjector,
              searchRecords,
              compactionModeOptions,
              initialRunCredentialMaterial,
              initialGitCredentials,
              sandboxEnvironment,
              sandboxCodemodeToken,
              sandboxCodemodeTokenExpiresAt,
              fileResourceDownloads,
              runCredentialResolver,
              videoGenerationAcceptancesByCallId,
              ...(toolRuntime.recordingMediaContext
                ? { recordingMediaContext: toolRuntime.recordingMediaContext }
                : {}),
            });
          } finally {
            // Never leave a started setup's workspace admission running past
            // this attempt, including exits before the first model stream.
            await eagerOwnedSandboxSetup.settled();
          }
        },
      );
    };
    try {
      // A worker shutdown hands the attempt off even when the run is parked in
      // a wait that never observes cancellation; see untilWorkerShutdown.
      return await untilWorkerShutdown(cancellationSignal, runClaimedTurn());
    } catch (error) {
      // Stop new external wait mutations before asynchronous failure
      // persistence. Do not drain here: the original failure/cancellation and
      // durable attempt fence retain authority over already-running calls.
      eventing.preparedTools?.inputWaitYield?.closeAdmission();
      return await settleTurnFailure({
        error,
        input,
        settings,
        db,
        bus,
        observability,
        wakeSessionWorkflow,
        signalCodexCapacityWorkflow,
        cancellationSignal,
        sandboxRotationController,
        noteCancellationRequested,
        codexWorkspaceKey,
        control,
        attempt,
        billingState,
        eventing,
        providerTurn,
        leases,
        historySink,
        claimedResult,
        flushRuntimeBatcher,
        acknowledgeLostAttemptOwnership,
        acknowledgeRecoveryQuiescence,
      });
    } finally {
      finalizationStarted = true;
      if (codexEntitlementPreparation) await Promise.allSettled([codexEntitlementPreparation]);
      await finalizeTurnAttempt({
        turnFinalizationTimeoutMs,
        requestWorkerDrain,
        continueGoal: turnEndGoalStep,
        input,
        settings,
        db,
        bus,
        objectStorage,
        observability,
        wakeSessionWorkflow,
        signalSessionAttemptQuiesced,
        signalCodexCapacityWorkflow,
        startBackgroundCommandCredentialRenewal,
        cancellationSignal,
        sandboxResumeController,
        activityContext,
        activityStarted,
        activitySpan,
        dispatchId,
        noteCancellationRequested,
        machineOpObserver,
        leases,
        control,
        attempt,
        sandboxState,
        renewals,
        eventing,
        providerTurn,
        workspaceRefs,
        runWorkspaceMutationForSandbox,
        requireResolvedSandboxForMutation,
        stopLeaseHeartbeat,
        turnCompletionMemoryCollector,
      });
    }
  };
  return async (input: RunAgentTurnInput): Promise<RunAgentTurnResult> => {
    const servicesStartedAt = performance.now();
    // A new worker's first turns wait here while its services start against
    // the database, and the engine's heartbeat timeout already runs.
    const startupHeartbeat = startActivityHeartbeat(currentActivityContext(), {
      phase: "starting",
      sessionId: input.sessionId,
      opAcks: {},
    });
    // The claim's deadline counts from here. Services that never come up stop
    // heartbeating at it too, and the engine recovers the attempt elsewhere.
    const startupStall = setTimeout(() => {
      if (startupHeartbeat) clearInterval(startupHeartbeat);
    }, TURN_CLAIM_STALL_MS);
    startupStall.unref?.();
    let resolvedServices: ActivityServices;
    try {
      resolvedServices = await services();
    } finally {
      clearTimeout(startupStall);
      if (startupHeartbeat) clearInterval(startupHeartbeat);
    }
    const servicesDurationSeconds = (performance.now() - servicesStartedAt) / 1_000;
    const correlationId = turnExecutionTelemetryKey(
      input.workspaceId,
      input.sessionId,
      input.attemptId,
    );
    const span = resolvedServices.observability.startSpan(
      "worker.run_agent_segment",
      {
        "opengeni.trigger_kind": input.trigger.kind,
        correlationId,
      },
      {
        parent: null,
        ...(sampleSegmentDatabaseSpans(input.attemptId)
          ? { childSpanLimit: SEGMENT_DATABASE_CHILD_SPAN_LIMIT }
          : {}),
      },
    );
    try {
      return await withMcpTelemetry(resolvedServices.observability, correlationId, () =>
        withTraceContext(span, () => {
          try {
            recordTurnStartupPhase(resolvedServices.observability, {
              phase: "services_initialization",
              provider: "unresolved",
              backend: "unresolved",
              outcome: "completed",
              durationSeconds: servicesDurationSeconds,
            });
          } catch {
            // Service initialization telemetry never gates a claimed attempt.
          }
          try {
            resolvedServices.observability.info("worker execution started", { correlationId });
          } catch {
            // Correlation diagnostics never affect execution or admission.
          }
          // EU-only inference: model requests are refused until the claim
          // binds this context to the turn's settings.
          return withInferenceResidency(null, () =>
            runAgentTurn(input, resolvedServices, span, servicesDurationSeconds * 1_000),
          );
        }),
      );
    } catch (error) {
      span.end({ error });
      throw error;
    } finally {
      span.end();
    }
  };
}

/**
 * Child (database) spans for a deterministic sample of segments: the same
 * statement names the API's request spans export, so heavy queries map to the
 * worker code path that ran them. Only exported when OTLP is configured.
 */
const SEGMENT_DATABASE_SPAN_SAMPLE_PERCENT = 5;
const SEGMENT_DATABASE_CHILD_SPAN_LIMIT = 2_048;

export function sampleSegmentDatabaseSpans(attemptId: string): boolean {
  const bucket = createHash("sha256").update(attemptId).digest().readUInt16BE(0) % 100;
  return bucket < SEGMENT_DATABASE_SPAN_SAMPLE_PERCENT;
}
