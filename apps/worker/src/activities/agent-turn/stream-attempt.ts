import { isAuxiliaryProviderDispatch } from "../auxiliary-provider-dispatch";
import {
  RunItemStreamEvent,
  type RunStreamEvent,
  ToolCallError,
  RunToolCallOutputItem,
} from "@openai/agents-core";
import {
  agentToolCallOutcome,
  agentToolMetricFamily,
  interactionInterventionMetricObserver,
  measureMcpPhase,
  recordAgentToolCall,
  turnExecutionTelemetryKey,
  withMcpCallIdentity,
  type AgentToolMetricFamily,
} from "@opengeni/observability";
import {
  appendSessionHistoryItems,
  countLatestTurnsWithMessagePrefix,
  getSessionTurnHistoryPage,
  getSessionTurnHistoryTail,
  sessionTurnFinalReplyFacts,
  sessionTurnHasFinalReplyNudge,
  getSessionEvent,
  deliverPendingSandboxRestoreNotice,
  getSandboxRecoveryDiscontinuity,
  readSandboxReducedSave,
  readUnseenSandboxStop,
  claimSandboxSizeFallbackNote,
  getHumanInputResumeForEvent,
  getSessionHumanInputRequest,
  getWorkspace,
  listTurnCodemodeApprovals,
  listTurnGitHubGatewayApprovals,
  isGitHubGatewayApprovalId,
  recordUsageEvent,
  registerPendingSessionToolCallInTransaction,
  registerPendingSessionToolCall,
  recordPendingSessionToolCallResultInTransaction,
  type SessionEventMutation,
  attachOpenSuffixToPendingToolCalls,
  isSessionCompactionRequested,
  sessionCompactionRequestTrigger,
  hasPendingSteerForTurn,
  hasPendingTurnAdditionForTurn,
  absorbPendingTurnAdditions,
  nextSessionHistoryPosition,
  persistModelContextSnapshot,
  ModelContextSnapshotContentCache,
  updateSessionTitleWithEvent,
  withDatabaseQueryCancellation,
  approvalReviewTitles,
} from "@opengeni/db";
import { publishDurableSessionEvents } from "@opengeni/events";
import { handOverWaitToSteer } from "./waiting-steer";
import { withRetainedResultRedaction } from "./secret-output-redaction";
import { withAppActionApprovalTitle } from "./app-action-confirmation";
import {
  approvalCallId,
  withApprovalDisplayTitle,
  withApprovalReviewTitle,
} from "./approval-display-title";
import { startSteerWatch, type SteerWatch } from "./steer-watch";
import { logContextCompactionFailure, logContextCompactionRequest } from "./compaction-diagnostics";
import { recordProviderRecoveryOutcome } from "./provider-recovery-metrics";
import {
  AssistantMessagePhaseTracker,
  HostedSearchEvidenceEchoGuard,
  isHostedSearchEvidenceEchoText,
  normalizeModelCallUsage,
  normalizeSdkEvent,
  withMcpToolDisplayMetadata,
  withToolCallFamily,
  extractOpenSuffixFromRunState,
  assertOpenSuffixResumable,
  interruptionKindForCallItem,
  mcpInputRequestOf,
  releaseMcpResultCustomDataFromSdkEvent,
  findCompactionNeededError,
  compactionThresholdTokens,
  findAnthropicRequestSizeError,
  type AnthropicRequestSizeError,
  ANTHROPIC_REQUEST_MAX_BYTES,
  compactionProviderRejection,
  modelResponseClientToolCallCount,
  modelResponseHasProgressUpdate,
  modelResponseHasVisibleText,
  ModelStepHandover,
  isOpeningToolLoadResponse,
  isPreemptedModelResponse,
  preemptedResponseCutOffText,
  type SandboxFileDownload,
  type OpenGeniRuntime,
  type GeneratedSessionTitle,
  type HistoryProviderApi,
  type GitCredentialTokenWriterSession,
  type NormalizedRunCredentialMaterial,
  type RunCredentialCommandSession,
  type CodemodeTokenWriterSession,
  queueSandboxSetupNotice,
  softSetupFailureNotice,
  type SoftSetupFailure,
  TOOL_FAILURE_STOP_GOAL_PAUSE_TURNS,
  readToolFailureHistory,
  seedToolFailureLoopGuard,
  toolFailureStopMessage,
  withoutAppendedCommandCompletions,
  isProviderStreamFailure,
  type ModelRoute,
} from "@opengeni/runtime";
import {
  contextInputBudgetTokens,
  environmentsEncryptionKeyBytes,
  retainedImageWorkspaceQuotaBytes,
  serviceTierForLatencyMode,
  type Settings,
} from "@opengeni/config";
import { maybeCompactContext, settleFailedContextCompactionLandmark } from "../context-compaction";
import {
  isContextCompactionInterruption,
  settleContextCompactionInterruption,
} from "./compaction-interruption";
import { TurnAttemptFencedError } from "../turn-attempt-fenced";
import { type MintedRunGitCredentials, type MintedSandboxCodemodeToken } from "../environment";
import { withFirstPartyTools } from "../goals";
import {
  reducedWorkspaceSaveNote,
  STANDARD_SIZE_SANDBOX_NOTE,
  turnExecutionInterrupted,
  turnInput,
  unseenSandboxStopNote,
} from "../run-input";
import { createRuntimeBatcher, currentActivityContext, nextStreamEvent } from "../streaming";
import type {
  TurnActivityServices as ActivityServices,
  RunAgentTurnInput,
  RunAgentTurnResult,
} from "../types";
import { type ResumedTurnSandbox } from "../../sandbox-resume/services";
import {
  modelCallAccountContext,
  recordModelInputTokens,
} from "../../observability-metrics/model-usage";
import {
  recordBatchFlush,
  recordModelStepPhase,
  StreamTimingMetrics,
  type ModelRequestPreDispatchStage,
} from "../../observability-metrics/streaming";
import { recordContextCompaction } from "../../observability-metrics/compaction";
import {
  recordModelPreparationPhase,
  measureTurnStartupPhase,
  recordTurnStartupPhase,
  recordTurnWorkerPreparationTotal,
} from "../../observability-metrics/turn-startup";
import { turnLifecycleMetricsFor } from "../../observability-metrics/turn-lifecycle";
import { AgentStepTiming } from "./agent-step-timing";
import { compactRetainedScreenshotHistory } from "../retained-screenshots/run-state";
import {
  inlineImagesFromToolResultItem,
  retainedToolImagesEventOutput,
  sdkEventContainsInlineImage,
  typedScreenshotFromSdkEvent,
} from "../retained-screenshots/inline-images";
import {
  retainSessionScreenshot,
  unavailableRetainedSessionImage,
} from "../retained-screenshots/history";
import {
  compactGeneratedImageSdkEvent,
  generatedImageFromSdkEvent,
  isCompletedGeneratedImageSdkEvent,
} from "../generated-images";
import {
  programmaticApproval,
  programmaticApprovalRequests,
  programmaticContinuationNote,
  readCodemodeToolCallCreated,
} from "../programmatic-approvals";
import { githubGatewayApproval, githubGatewayContinuationNote } from "../github-gateway-approvals";
import { CodemodeAttemptDispatcher } from "../codemode-dispatcher";
import type { WorkspaceMutationOptions } from "./sandbox-runtime";
import { createProvidedSessionMoveTracker, ownedTurnSandboxForAgent } from "./turn-sandbox-access";
import { createTurnCredentialLeases } from "./credential-leases";
import { createTurnMediaArtifacts } from "./media-artifacts";
import { createTurnHistorySink } from "./history-sink";
import { requestImageCompactionThreshold } from "./compaction-prep";
import {
  interruptionCallIdsFromPause,
  settleOpenSuffixResumeIfNeeded,
} from "../open-suffix-resume";
import {
  interactionInterventionRequestsForPause,
  recordedInteractionRequestCalls,
  type InteractionPauseCall,
} from "./interaction-pause";
import {
  CONTINUATION_FAILED_GOAL_PAUSED_REASON,
  goalContinuationFailedRationale,
  modelCallProcessingResidency,
  OPEN_SUFFIX_RUN_STATE_BLOB,
  approvalIdentifier,
  encodeContextParts,
  resolveWorkspaceAgentHumanInputEnabled,
  withPublicApprovalFields,
  type RetainedArtifactMetadata,
  type SessionEvent,
  type SessionEventType,
  type SessionTurn,
} from "@opengeni/contracts";
import { createModelCheckpointMemoryCollector } from "../../model-checkpoint-memory-collector";
import {
  createModelCallAdmission,
  createResponseItemBundle,
  followsResponseUsageCommit,
  responseSettlementOverlaps,
  settlesAlongsideResponseItems,
  type ResponseItemBundle,
} from "./model-call-admission";
import { isCoreSourceLifecycleError } from "./subscription-core-capacity";
import {
  placedSubscriptionCore,
  revalidatePlacedSubscriptionCore,
} from "./subscription-core-placed";

import {
  assertWorkspaceHumanInputAllowed,
  stableHumanInputRequestId,
  ensureRunAllowedBetweenModelCalls,
} from "./admission";
import { logProviderStreamFailure } from "./provider-stream-failure";
import { agentRunFailurePayload } from "./errors/failure-payload";
import { assertProviderOverloadRecoveryActive } from "./errors/provider-recovery";
import {
  compactionFailureReason,
  compactionFailureReasonFromError,
  compactionFailureProviderMessage,
  compactionFailureTurnEventPayload,
  modelPreparationFailureEventPayload,
  isCompactionSummaryFailure,
  PostCompactionContinuationEmptyError,
} from "./errors/compaction";
import { safeErrorDiagnostic } from "./errors/diagnostics";
import {
  compactionFirstPreparationEventPayload,
  isProvidedSessionManifestRefusal,
  ProvidedSandboxSessionChangedError,
} from "./errors/sandbox-failures";
import { shouldRecoverCompactionProviderFailure } from "./errors/compaction-recovery";
import { classifyContextWindowOverflowError } from "./errors/provider-errors";
import {
  pendingToolCallFromSdkEvent,
  toolCallProducesRetainableSessionImage,
  retainableBrowserScreenshotToolCall,
  completedToolCallFromSdkEvent,
} from "./history";
import {
  aggregateCreditPolicyRevision,
  modelUsageSourceKey,
  type ModelCallContextSummaryDraft,
} from "./model-usage/identity";
import {
  recordCompletedModelCallBeforeOwnershipFences,
  settleRecordedModelUsage,
  type ResponseItemsCommit,
  emitModelCallUsage,
  recordModelUsageAndDebitCredits,
  servedRouteProcessingResidency,
} from "./model-usage/settlement";
import {
  type CompactionModelUsageEventState,
  TurnEventPublisher,
  publishStartupProgress,
} from "./model-usage/events";
import type { ModelResponseEventState } from "./model-usage/response-estimates";
import {
  createModelResponseEventState,
  modelResponseContextSignal,
  assertModelResponseLatencyMode,
  processModelResponseTerminalEvent,
} from "./model-usage/response-terminal";
import {
  createSessionTitleModelUsageEventState,
  processSessionTitleModelUsageEvent,
} from "./model-usage/auxiliary-calls";
import {
  recordUnsuccessfulModelResponseUsage,
  recordAuthoritativeModelCallFact,
  recordAuthoritativeModelUsageMetrics,
} from "./model-usage/metrics";
import { flushHeldSessionUsageReceipts } from "./session-usage-custody";
import { createPhaseTimer, SLOW_TURN_SETTLEMENT_MS } from "./phase-timer";
import {
  sessionTitleGenerationOptions,
  sessionTitleRoute,
  startParallelSessionTitleGeneration,
} from "./session-title";
import {
  assertAgentStreamNotCancelled,
  assertSuccessfulAgentStreamCompletion,
  requireAgentStreamFinalOutput,
} from "./quiescence";
import {
  goalCompleteReplyMessage,
  goalCompleteReplyDecision,
  inputWaitReply,
  inputWaitReplyMessage,
  inputWaitReplyRefusal,
  latestDurableTurnMessageText,
  isToolFailureStopHistoryItem,
  TOOL_FAILURE_STOP_MESSAGE_ID,
  toolFailureStopHistoryItem,
  toolFailureStopReplyMessage,
} from "./input-wait-reply";
import { turnOperationCancellationFailure, waitForTurnOperation } from "./sandbox-provision";
import {
  createEagerOwnedSandboxSetup,
  type DeliveredSandboxDirectories,
  type EagerOwnedSandboxSetup,
} from "./owned-sandbox-setup";
import { finalReplyNudge, needsFinalReply } from "./final-reply";
import { ProviderAnswerMarkupDeltaFilter } from "@opengeni/contracts/provider-answer-text";

import type { CompactionSummarizer } from "../context-compaction";
import type {
  ModelCallProcessingResidencyV1,
  PromptCacheRequestFingerprint,
  TurnExecutionPolicyV1,
} from "@opengeni/contracts";
import type { BoundRunCredentialResolver } from "../run-credentials";
import type { ModelHistoryAttachmentProjector, TurnInputOptions } from "../run-input";
import type { TurnSearchRecords } from "../search-record-form";
import type {
  AttemptIdentityState,
  BillingState,
  ClaimedResult,
  EventingState,
  ProviderTurnState,
  SandboxRuntimeState,
  TurnControlState,
} from "./turn-context";
import { sdkResponseHasMeaningfulOutput } from "./meaningful-output";
import { subscriptionCoreTurnOf } from "./turn-context";
import type { PromptEpochBinding } from "./prompt-epoch";
import { admitIndependentSessionTitle } from "../independent-session-title";
import {
  resolvedModelForRoute,
  titlePolicyForRoute,
  type TurnModelRouteFallback,
} from "./model-route-fallback";
import {
  requestIdleCompactionAfterCompletedTurn,
  resolveCompactionRequestLabel,
} from "./idle-compaction-request";

export type TurnStreamAttemptDeps = {
  input: RunAgentTurnInput;
  settings: Settings;
  db: ActivityServices["db"];
  bus: ActivityServices["bus"];
  runtime: ActivityServices["runtime"];
  objectStorage: ActivityServices["objectStorage"];
  observability: ActivityServices["observability"];
  entitlements: ActivityServices["entitlements"];
  startVideoGenerationWorkflow: ActivityServices["startVideoGenerationWorkflow"];
  startSessionTitleWorkflow?: ActivityServices["startSessionTitleWorkflow"];
  sessionTitleExpectedCurrent?: { title: string | null; source: "user" | "agent" | null };
  cancellationSignal: AbortSignal | undefined;
  runtimeCancellationSignal: AbortSignal;
  activityContext: ReturnType<typeof currentActivityContext>;
  dispatchId: string;
  control: TurnControlState;
  attempt: AttemptIdentityState;
  billingState: BillingState;
  sandboxState: SandboxRuntimeState;
  eventing: EventingState & {
    publish: TurnEventPublisher;
    settle: NonNullable<EventingState["settle"]>;
  };
  providerTurn: ProviderTurnState;
  leases: ReturnType<typeof createTurnCredentialLeases>;
  historySink: ReturnType<typeof createTurnHistorySink>;
  checkpointBeforeProviderDispatch: () => Promise<void>;
  media: ReturnType<typeof createTurnMediaArtifacts>;
  claimedResult: ClaimedResult;
  flushRuntimeBatcher: () => Promise<void>;
  finalizeTurnOpStreamOps: (toolCallIds?: readonly string[]) => Promise<void>;
  runWorkspaceMutationForSandbox: <T>(
    sandbox: ResumedTurnSandbox,
    operation: string,
    mutation: () => Promise<T>,
    observePhase?: (measurement: {
      phase: "admission" | "provider" | "settlement" | "snapshot_wait";
      outcome: "completed" | "failed";
      durationSeconds: number;
    }) => void,
    options?: WorkspaceMutationOptions,
  ) => Promise<T>;
  throwIfWorkerShuttingDown: () => void;
  throwIfTurnCancelled: () => void;
  setLastInputTokensFenced: (lastInputTokens: number | null) => Promise<void>;
  attachGitCredentialRenewal: (
    tokenSession: GitCredentialTokenWriterSession,
    initial: MintedRunGitCredentials | undefined,
    initialSandbox?: ResumedTurnSandbox,
  ) => Promise<void>;
  attachCodemodeTokenRenewal: (
    tokenSession?: CodemodeTokenWriterSession,
    seeded?: MintedSandboxCodemodeToken,
    initialSandbox?: ResumedTurnSandbox,
  ) => Promise<void>;
  /** Stops Codemode renewal and returns the bearer a managed setup writes next. */
  prepareCodemodeTokenSeed: () => Promise<MintedSandboxCodemodeToken | undefined>;
  /** Resolves to the soft failure when the box's own disk refused the files. */
  attachRunCredentialRenewal: (
    credentialSession: RunCredentialCommandSession,
    initialMaterial: NormalizedRunCredentialMaterial | null,
    initialSandbox?: ResumedTurnSandbox,
  ) => Promise<SoftSetupFailure | null | void>;
  withProviderRequestContext: <T>(fn: () => Promise<T>) => Promise<T>;
  withSessionTitleProviderRequestContext: <T>(fn: () => Promise<T>) => Promise<T>;
  publishCompactionLiveEvents: (events: SessionEvent[]) => Promise<void>;
  publishCompactionOutcomeEvents: (events: SessionEvent[]) => Promise<void>;
  recordCompanyBrainContributionReceiptOnce: () => void;
  modelCheckpointMemoryCollector: ReturnType<typeof createModelCheckpointMemoryCollector>;
  claimedModelUsageSourceKeys: Set<string>;
  emittedModelUsageSourceKeys: Set<string>;
  modelUsageDispatchId: string;
  workerPreparationStartedAt: number;
  fileDownloadsMaterializedForRun: boolean;
  /** File-download directories the worker delivered into the eager box. */
  deliveredFileDirectories?: DeliveredSandboxDirectories;
  /** Eager owned-box platform setup, possibly already started by the worker. */
  eagerOwnedSandboxSetup?: EagerOwnedSandboxSetup;
  unavailableSandboxFilesNote: string | undefined;
  runCredentialsNote: string | undefined;
  mcpAvailabilityNote: string | undefined;
  /** Turn-scoped note when the chat's attendance differs from how it started. */
  attendanceNote?: string | undefined;
  knowledgeSourcePreparationNote?: string | undefined;
  fileAuthoritySubjectId: string | null;
  activeSandboxBackend: Settings["sandboxBackend"] | undefined;
  groupBoxBackend: Settings["sandboxBackend"];
  /** The group of a chat that asked for a large sandbox: its box's size is
   * read to tell the model when the box is standard after all. */
  largeSandboxGroupId?: string;
  turnExecutionPolicy: TurnExecutionPolicyV1;
  turn: Pick<SessionTurn, "initiator" | "initiatorContext" | "resources"> & {
    initiatingHumanSubjectId: string | null;
    id: string;
    executionGeneration: number;
    resumedFromPause?: true | undefined;
    model: string;
    source?: string;
  };
  trigger: NonNullable<Awaited<ReturnType<typeof getSessionEvent>>>;
  humanInputResume: Awaited<ReturnType<typeof getHumanInputResumeForEvent>>;
  attachPendingUpdatesAfterOpenSuffix: () => Promise<boolean>;
  agent: ReturnType<ActivityServices["runtime"]["buildAgent"]>;
  /** The session's prompt epoch (docs/prompt-epochs.md); absent: requests go as rendered. */
  promptEpoch?: PromptEpochBinding;
  resolvedModel: ReturnType<ActivityServices["runtime"]["resolveTurnModel"]>;
  /** The turn's route fallback for an exhausted provider account, if any. */
  modelRouteFallback?: TurnModelRouteFallback | null;
  providerApi: HistoryProviderApi;
  runSettings: Settings;
  turnTools: ReturnType<typeof withFirstPartyTools>;
  generateSessionTitleInParallel: boolean;
  sessionTitlePrompt: string;
  /** The host's `agent.titleInstructions`, if any. */
  sessionTitleInstructions: string | undefined;
  compactSummarizer: CompactionSummarizer;
  settleDeferredSteerAfterCompaction: () => Promise<RunAgentTurnResult | null>;
  compactionModelHistoryProjector: (
    items: Array<Record<string, unknown>>,
  ) => Promise<Array<Record<string, unknown>>>;
  generatedImageHistoryProjector: (
    items: Array<Record<string, unknown>>,
  ) => Promise<Array<Record<string, unknown>>>;
  modelHistoryProjector: ModelHistoryAttachmentProjector;
  /** The turn's hosted web-search record form; turn input settles it. */
  searchRecords: TurnSearchRecords;
  compactionModeOptions: NonNullable<Parameters<typeof maybeCompactContext>[5]>;
  initialRunCredentialMaterial: NormalizedRunCredentialMaterial | null;
  initialGitCredentials: MintedRunGitCredentials | undefined;
  sandboxEnvironment: Record<string, string>;
  sandboxCodemodeToken: string | undefined;
  sandboxCodemodeTokenExpiresAt: Date | string | number | null | undefined;
  fileResourceDownloads: SandboxFileDownload[];
  runCredentialResolver: BoundRunCredentialResolver | null;
  videoGenerationAcceptancesByCallId: Map<string, { operationId: string; requestDigest: string }>;
  /** The turn's recording references and notice; absent when no recording tool is offered. */
  recordingMediaContext?: TurnInputOptions["recordingMediaContext"];
};

export async function attachPendingUpdatesBeforePreparingModelInput(input: {
  shouldAttach: boolean;
  attachPendingUpdates: () => Promise<boolean>;
  prepareModelInput: () => Promise<void>;
}): Promise<boolean> {
  if (input.shouldAttach && !(await input.attachPendingUpdates())) return false;
  await input.prepareModelInput();
  return true;
}

/** History loads faster than this in nearly every turn; only slower loads get a visible phase. */
export const HISTORY_STARTUP_PHASE_VISIBLE_AFTER_MS = 1_000;

type HistoryStartupPhaseEvent = {
  type: "turn.startup.phase.started" | "turn.startup.phase.completed" | "turn.startup.phase.failed";
  payload: { phase: "history"; durationMs?: number };
};

/**
 * Loads the conversation history for the first model request and, when that
 * takes longer than `visibleAfterMs` (for example slow screenshot reads),
 * shows it as the `history` startup phase. A fast load publishes nothing, so
 * the common path adds no event and no timeline row.
 */
export async function prepareHistoryWithStartupPhase(input: {
  publish: (events: HistoryStartupPhaseEvent[]) => Promise<unknown>;
  prepare: () => Promise<void>;
  visibleAfterMs?: number;
}): Promise<void> {
  const startedAt = performance.now();
  const reveal: { published: Promise<unknown> | null } = { published: null };
  const timer = setTimeout(() => {
    reveal.published = input.publish([
      { type: "turn.startup.phase.started", payload: { phase: "history" } },
    ]);
    // Awaited below; this only keeps an early rejection from being unhandled.
    reveal.published.catch(() => undefined);
  }, input.visibleAfterMs ?? HISTORY_STARTUP_PHASE_VISIBLE_AFTER_MS);
  let outcome: "completed" | "failed" = "completed";
  try {
    await input.prepare();
  } catch (error) {
    outcome = "failed";
    throw error;
  } finally {
    clearTimeout(timer);
    if (reveal.published) {
      await reveal.published;
      await input.publish([
        {
          type:
            outcome === "completed" ? "turn.startup.phase.completed" : "turn.startup.phase.failed",
          payload: {
            phase: "history",
            durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
          },
        },
      ]);
    }
  }
}

// Attempts that have settled the recorded usage of their turn's earlier attempts.
const ledgerRecoveredAttempts = new WeakSet<object>();

// The SDK errors its stream instead of returning the batch if one function
// throws. Drain only this response's finalized peers through the same event,
// redaction and fenced receipt path. Only a successful drain rethrows the
// original failure: a lost fence or a failed write must still stop the attempt.
async function* completedPeersBeforeFailure(
  error: ToolCallError,
  pending: ReadonlySet<string>,
  completed: ReadonlySet<string>,
): AsyncGenerator<RunStreamEvent> {
  const items: unknown = Reflect.get(error, Symbol.for("opengeni.toolCall.completedPeers"));
  if (Array.isArray(items)) {
    for (const item of items) {
      if (!(item instanceof RunToolCallOutputItem) || item.rawItem.type !== "function_call_result")
        continue;
      const id = item.rawItem.callId;
      if (pending.has(id) && !completed.has(id)) yield new RunItemStreamEvent("tool_output", item);
    }
  }
  throw error;
}

function initializedTurnId(attempt: TurnStreamAttemptDeps["attempt"]): string {
  if (!attempt.turnId) {
    throw new Error("Turn id was not initialized");
  }
  return attempt.turnId;
}

/** What the model stream of one turn attempt shares between its preparation, its model requests and its settlement. */
class TurnStream {
  readonly deps: TurnStreamAttemptDeps;
  // Build one attempt from canonical history. The provider adapter creates
  // only the temporary wire view required by this turn's selected API;
  // subscription identity never edits or filters durable history.
  readonly activeTurnId: string;
  readonly sessionTitleUsageState: CompactionModelUsageEventState;
  // Where this turn's route processes data, recorded on every call it serves.
  // The title records its own route's residency once that route is chosen.
  readonly turnProcessingResidency: ReturnType<typeof servedRouteProcessingResidency>;
  readonly modelRouteFallback: TurnModelRouteFallback | null;
  // Under a route fallback, the fallback route the latest model request was
  // sent on (null: the turn's own route). A response's usage commits before
  // its tools run and so before the next request is sent, so the response
  // being settled is always the latest request's. Its usage is recorded and
  // priced on that route; the session's chosen model is unchanged.
  servingRoute: NonNullable<TurnStreamAttemptDeps["resolvedModel"]> | null = null;
  titleProcessingResidency: ModelCallProcessingResidencyV1 | null = null;
  parallelSessionTitle: ReturnType<typeof startParallelSessionTitleGeneration> | null = null;
  independentTitleAdmission: Promise<void> | null = null;
  onTitleDispatch: (() => void) | null = null;
  routedTitle: (() => Promise<void>) | null = null;
  parallelSessionTitleFinished = false;
  creditPolicyRevision!: number | undefined;
  titleCreditPolicyRevision!: number | undefined;
  titleUsageModelId: string | null = null;
  // The fallback route the in-process title was served on (null: the title's own route).
  titleServingRoute: NonNullable<TurnStreamAttemptDeps["resolvedModel"]> | null = null;
  runInput: Awaited<ReturnType<typeof turnInput>>["input"] | null = null;
  codemodeContinuationNote!: string | undefined;
  programmaticApprovalAcknowledged = false;
  // Automatic token-threshold compaction across this activity's streams.
  // `declinedAt`: the new-history size (since the newest checkpoint) at which
  // an automatic checkpoint could not shrink the request; the per-request
  // guard then waits for the usual minimum of new history beyond it, instead
  // of asking for the same checkpoint after every step. Cleared by any
  // installed checkpoint. `deferredAtLastCheck`: the newest request at the
  // threshold went out without a checkpoint for lack of new history.
  readonly automaticCompaction = {
    declinedAt: null as number | null,
    deferredAtLastCheck: false,
  };
  // Keep response identity across every stream attempt in this
  // activity. Context compaction retries the same logical dispatch by
  // calling runStreamAttempt again; resetting this state there would reuse
  // the first no-response-ID fallback key and suppress a real model call.
  readonly modelResponseState: ModelResponseEventState;
  // Text of the newest assistant message any stream of this activity completed
  // durably: the reply a wait-ended human turn records on turn.completed.
  latestAssistantMessageText: string | null = null;
  // Waits refused because they would leave a person's message unanswered.
  inputWaitReplyRefusals = 0;
  // Goal completions with a reply refused because sibling results would go unseen.
  goalCompleteReplyRefusals = 0;
  // The accepted wait's verbatim reply was handled once (published, or found
  // to repeat the latest message), across every stream of this activity.
  waitReplyPublished = false;
  workerPreparationTotalRecorded = false;
  toolsExecuted = false;
  finalReplyNudged = false;
  // A Steer reaches every ordinary turn within moments and cuts nothing off.
  // The Steer watch notices it: a model request still generating ends early
  // with what had completed, and long tool waits return their live handles.
  // The turn then reaches its next model-step boundary, where admission hands
  // over before the next request, after the step's tool calls finished.
  // Standalone compaction is maintenance with no model step to yield from.
  readonly yieldsToSteer: boolean;
  steerWatch: SteerWatch | null = null;
  // Set when the stream ended for a Steer, at a step boundary or by cutting
  // the model request short; the stream is then settled as a handover.
  steerHandover = false;
  // Set when the stream ended at a model-step boundary because a message
  // sent with `add_or_send` waits for this turn: it is taken into the history
  // below and the same turn continues. Nothing is cut short for it.
  additionHandover = false;
  // Set when taking additions in found none (they were withdrawn or moved in
  // between): the next model request goes out before additions are read
  // again, so a stale read can never keep the turn from sampling.
  skipNextAdditionRead = false;
  // Set when the stream ended because a model response had no text and no
  // tool call; the turn then gets one reply reminder, never a re-sample loop.
  contentlessResponseHandover = false;
  // Streamed text of a cut-off request that never completed. Never model
  // input; the handover event carries it so the timeline keeps showing it.
  preemptedCutOffText = "";
  readonly providedSessionMoves: ReturnType<typeof createProvidedSessionMoveTracker>;

  constructor(deps: TurnStreamAttemptDeps) {
    const {
      settings,
      attempt,
      sandboxState,
      claimedModelUsageSourceKeys,
      turnExecutionPolicy,
      turn,
      resolvedModel,
    } = deps;
    this.deps = deps;
    this.activeTurnId = initializedTurnId(attempt);
    this.sessionTitleUsageState = createSessionTitleModelUsageEventState(
      claimedModelUsageSourceKeys,
    );
    this.turnProcessingResidency = servedRouteProcessingResidency(
      settings,
      resolvedModel,
      turnExecutionPolicy.productModelId,
    );
    this.modelRouteFallback = deps.modelRouteFallback ?? null;
    this.modelResponseState = createModelResponseEventState(claimedModelUsageSourceKeys);
    this.yieldsToSteer = turn.source !== "compaction";
    this.providedSessionMoves = createProvidedSessionMoveTracker(
      () => ownedTurnSandboxForAgent(sandboxState)?.session,
    );
  }
}

/**
 * Agent-requested human handoffs open in the worker, never through the API
 * intervention route, so they are counted at their durable boundary: the
 * pause or re-freeze that recorded them. A refused request opened nothing.
 */
async function observeOpenedInteractionRequests(
  run: TurnStream,
  calls: readonly InteractionPauseCall[],
) {
  const { input, db, observability } = run.deps;

  if (!calls.some((call) => call.input.operation === "request")) return;
  const observeIntervention = interactionInterventionMetricObserver(observability);
  for (const call of await recordedInteractionRequestCalls(db, {
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    turnId: run.activeTurnId,
    calls,
  })) {
    if (call.input.operation !== "request") continue;
    observeIntervention({ kind: call.input.kind, outcome: "opened" });
  }
}

function servingProvider(run: TurnStream) {
  const { resolvedModel } = run.deps;
  return (run.servingRoute ?? resolvedModel)?.provider;
}

function servingProductModelId(run: TurnStream) {
  const { turnExecutionPolicy } = run.deps;
  return run.servingRoute?.configured.id ?? turnExecutionPolicy.productModelId;
}

function servingProcessingResidency(run: TurnStream) {
  const { settings } = run.deps;
  return run.servingRoute
    ? servedRouteProcessingResidency(settings, run.servingRoute, run.servingRoute.configured.id)
    : run.turnProcessingResidency;
}

function onModelRoute(run: TurnStream, route: ModelRoute) {
  const { resolvedModel } = run.deps;

  run.servingRoute =
    run.modelRouteFallback && route.providerId !== resolvedModel?.provider.id
      ? resolvedModelForRoute(run.modelRouteFallback, route)
      : null;
}

function startRoutedTitle(run: TurnStream) {
  if (!run.routedTitle) return;
  run.independentTitleAdmission = run.routedTitle();
  run.routedTitle = null;
}

async function persistParallelSessionTitle(
  run: TurnStream,
  generated: GeneratedSessionTitle | null,
): Promise<void> {
  const {
    input,
    settings,
    db,
    bus,
    observability,
    billingState,
    eventing,
    providerTurn,
    leases,
    emittedModelUsageSourceKeys,
    modelUsageDispatchId,
    turn,
    resolvedModel,
  } = run.deps;

  if (!generated) {
    // A cancelled title may have received a complete provider response before
    // its result was discarded. Checkpoint only that positive observation;
    // pending or unknown requests keep their replay fence.
    await subscriptionCoreTurnOf(providerTurn)?.titleRequests?.checkpoint();
    return;
  }

  if (generated.usage) {
    await processSessionTitleModelUsageEvent({
      usage: generated.usage,
      creditPolicyRevision: run.titleCreditPolicyRevision,
      state: run.sessionTitleUsageState,
      dispatchId: modelUsageDispatchId,
      settings,
      db,
      observability,
      publish: eventing.publish,
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      turnId: run.activeTurnId,
      turnAttemptId: input.attemptId,
      provider: (run.titleServingRoute ?? resolvedModel)?.provider.id ?? settings.openaiProvider,
      providerApi: (run.titleServingRoute ?? resolvedModel)?.provider.api ?? "responses",
      model:
        run.titleServingRoute?.configured.id ??
        run.titleUsageModelId ??
        resolvedModel?.configured.id ??
        turn.model,
      externallyBilled: billingState.isExternallyBilledTurn,
      chargesOpenGeniCredits: billingState.chargesOpenGeniCredits,
      countsTowardTokenCap: billingState.countsTowardTokenCap,
      ...(billingState.isByokTurn !== undefined ? { byok: billingState.isByokTurn } : {}),
      servingCredentialId: providerTurn.effectiveCodexCredentialId,
      priorSessionCredentialId: providerTurn.priorSessionCodexCredentialId,
      subscriptionConnectionId: subscriptionCoreTurnOf(providerTurn)?.connectionId ?? null,
      emittedSourceKeys: emittedModelUsageSourceKeys,
      renewLease: () => leases.renewServing("model_usage"),
      leaseLost: leases.servingLost,
      leaseLostMessage: "Provider credential lease expired during session title generation",
      // The title's own route; a title whose route was never resolved is
      // unknown, never the turn's residency.
      processingResidency: run.titleServingRoute
        ? servedRouteProcessingResidency(
            settings,
            run.titleServingRoute,
            run.titleServingRoute.configured.id,
          )
        : (run.titleProcessingResidency ?? modelCallProcessingResidency(null)),
    });
  }
  if (!generated.title) {
    await subscriptionCoreTurnOf(providerTurn)?.titleRequests?.checkpoint();
    return;
  }

  try {
    const result = await updateSessionTitleWithEvent(db, {
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      title: generated.title,
      source: "agent",
    });
    await subscriptionCoreTurnOf(providerTurn)?.titleRequests?.checkpoint();
    if (result.events.length > 0) {
      await publishDurableSessionEvents(bus, input.workspaceId, input.sessionId, result.events);
    }
  } catch (error) {
    observability.warn("parallel session title persistence failed", {
      ...safeErrorDiagnostic(error),
      errorClass: "ParallelSessionTitlePersistenceError",
      errorCode: "parallel_session_title_persistence_failed",
      origin: "worker",
    });
  }
}

async function finishParallelSessionTitle(run: TurnStream): Promise<void> {
  // A dispatched request may have ended without ever producing output.
  startRoutedTitle(run);
  await run.independentTitleAdmission;
  if (run.parallelSessionTitleFinished) return;
  run.parallelSessionTitleFinished = true;
  await run.parallelSessionTitle?.finish();
}

async function cancelParallelSessionTitle(run: TurnStream): Promise<void> {
  startRoutedTitle(run);
  await run.independentTitleAdmission;
  if (run.parallelSessionTitleFinished) return;
  run.parallelSessionTitleFinished = true;
  await run.parallelSessionTitle?.cancel();
}

async function prepareRunAttemptInput(run: TurnStream) {
  const {
    input,
    settings,
    db,
    runtime,
    observability,
    historySink,
    media,
    unavailableSandboxFilesNote,
    runCredentialsNote,
    mcpAvailabilityNote,
    attendanceNote,
    knowledgeSourcePreparationNote,
    fileAuthoritySubjectId,
    activeSandboxBackend,
    groupBoxBackend,
    largeSandboxGroupId,
    turnExecutionPolicy,
    turn,
    trigger,
    agent,
    providerApi,
    generatedImageHistoryProjector,
    modelHistoryProjector,
    searchRecords,
    compactionModeOptions,
    recordingMediaContext,
  } = run.deps;

  const historyPreparationStartedAt = performance.now();
  let historyPreparationOutcome: "completed" | "failed" = "completed";
  let preparedHistoryCount: number | null = null;
  try {
    // A permanent recovery fact is repeated as a NEW turn-scoped notice. The
    // existing history stays byte-for-byte intact, including after retries;
    // the durable receipt restores the warning after compaction as well.
    // A verified restore's "restored from an older save" notice whose write
    // failed after the restore is delivered now, once. Never fails a turn.
    await deliverPendingSandboxRestoreNotice(db, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
    }).catch((error: unknown) => {
      // Still pending: a later turn or restore delivers it. The warning
      // itself must never fail the turn either.
      try {
        observability.warn?.("pending restore notice delivery failed", {
          ...safeErrorDiagnostic(error),
          origin: "worker",
        });
      } catch {
        // Diagnostics only.
      }
      return false;
    });
    // The three optional recovery reads are independent: they start
    // together, and the discontinuity read (the only one that can fail the
    // turn) is still awaited first.
    const workspaceRecoveryNoteRead = getSandboxRecoveryDiscontinuity(
      db,
      input.workspaceId,
      input.sessionId,
      "explicit_notice",
    );
    // Repeated each turn while the latest save is a reduced one; a turn
    // never fails because this optional notice could not be read.
    const reducedSaveRead = (async () =>
      await readSandboxReducedSave(db, input.workspaceId, input.sessionId))().catch(() => null);
    // A managed sandbox stopped (or lost) since the model's last output is
    // replaced from its saved /workspace: say so once, before the model
    // relies on anything outside it. Not for compaction maintenance, which
    // writes no model output. Optional: never fails a turn.
    const stopBackend = activeSandboxBackend ?? groupBoxBackend;
    const unseenStopRead =
      stopBackend !== "none" &&
      stopBackend !== "selfhosted" &&
      stopBackend !== "local" &&
      turn.source !== "compaction"
        ? (async () => await readUnseenSandboxStop(db, input.workspaceId, input.sessionId))().catch(
            (error: unknown) => {
              try {
                observability.warn?.("sandbox stop notice read failed", {
                  ...safeErrorDiagnostic(error),
                  origin: "worker",
                });
              } catch {
                // Diagnostics only.
              }
              return null;
            },
          )
        : null;
    // A chat that asked for a large sandbox but whose box is standard (the
    // large size was unavailable when the box was created) is told so once
    // per box; not while it works on a Connected Machine. Optional: never
    // fails a turn.
    const sandboxSizeRead =
      largeSandboxGroupId !== undefined &&
      turn.source !== "compaction" &&
      activeSandboxBackend !== "selfhosted"
        ? claimSandboxSizeFallbackNote(db, {
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            sandboxGroupId: largeSandboxGroupId,
          }).catch(() => false)
        : null;
    const workspaceRecoveryNote = await workspaceRecoveryNoteRead;
    const reducedSave = await reducedSaveRead;
    const workspaceSaveNote = reducedSave ? reducedWorkspaceSaveNote(reducedSave) : undefined;
    const unseenStop = unseenStopRead ? await unseenStopRead : null;
    const sandboxStopNote = unseenStop ? unseenSandboxStopNote(unseenStop) : undefined;
    const sandboxSizeNote =
      sandboxSizeRead && (await sandboxSizeRead) ? STANDARD_SIZE_SANDBOX_NOTE : undefined;
    const prepared = await turnInput(db, runtime, agent, trigger, {
      turnId: run.activeTurnId,
      fileAuthority: {
        accountId: input.accountId,
        subjectId: fileAuthoritySubjectId,
      },
      recovering: turnExecutionInterrupted(turn),
      ...(workspaceRecoveryNote ? { workspaceRecoveryNote } : {}),
      ...(workspaceSaveNote ? { workspaceSaveNote } : {}),
      ...(sandboxStopNote ? { sandboxStopNote } : {}),
      ...(sandboxSizeNote ? { sandboxSizeNote } : {}),
      programmaticApprovalAcknowledged: run.programmaticApprovalAcknowledged,
      ...(run.codemodeContinuationNote
        ? { codemodeContinuationNote: run.codemodeContinuationNote }
        : {}),
      ...(unavailableSandboxFilesNote ? { unavailableSandboxFilesNote } : {}),
      ...(runCredentialsNote ? { runCredentialsNote } : {}),
      ...(mcpAvailabilityNote ? { mcpAvailabilityNote } : {}),
      ...(attendanceNote ? { attendanceNote } : {}),
      ...(knowledgeSourcePreparationNote ? { knowledgeSourcePreparationNote } : {}),
      mountedFileResources: turn.resources.filter((resource) => resource.kind === "file"),
      providerApi,
      ...(compactionModeOptions.isCodexSubscriptionTurn !== true
        ? { omitRemoteCompactionItems: true }
        : {}),
      ...(settings.subscriptionCrossProviderFailoverEnabled &&
      compactionModeOptions.codexCompactionMode === "portable" &&
      turnExecutionPolicy.credentialRestriction === undefined
        ? { servingProviderId: turnExecutionPolicy.providerId }
        : {}),
      projectCanonicalHistory: generatedImageHistoryProjector,
      materializeModelHistory: media.materializeScreenshotHistory,
      projectModelHistory: modelHistoryProjector,
      searchRecords,
      ...(recordingMediaContext ? { recordingMediaContext } : {}),
      onPreparationPhase: (measurement) => {
        recordTurnStartupPhase(observability, {
          phase: `history_${measurement.phase}`,
          provider: turnExecutionPolicy.providerId,
          backend: activeSandboxBackend ?? groupBoxBackend,
          outcome: measurement.outcome,
          durationSeconds: measurement.durationSeconds,
        });
      },
    });
    run.runInput = prepared.input;
    // A retried or resumed attempt keeps the turn's failed tool calls
    // (tool-failure-loop-guard.ts), read back far enough to cover every
    // response the guard still counts. Replayed once per attempt; optional:
    // a failed read, or its warning, only loses the earlier counts.
    await (async () =>
      seedToolFailureLoopGuard(
        agent,
        await readToolFailureHistory(
          async (beforePosition, limit) =>
            await getSessionTurnHistoryPage(db, {
              workspaceId: input.workspaceId,
              sessionId: input.sessionId,
              turnId: run.activeTurnId,
              limit,
              types: ["function_call", "function_call_result"],
              ...(beforePosition === undefined ? {} : { beforePosition }),
            }),
        ),
      ))().catch((error: unknown) => {
      try {
        observability.warn("tool failure history read failed", {
          ...safeErrorDiagnostic(error),
          origin: "worker",
        });
      } catch {
        // Diagnostics only.
      }
    });
    historySink.providerArtifactCandidates = prepared.providerArtifactCandidates;
    historySink.seedHistoryFootprint(prepared.historyFootprint, prepared.historyRecovery);
    if (prepared.historyRecovery) {
      observability.warn("active history exceeds the materialization guard; compacting", {
        sessionId: input.sessionId,
        turnId: run.activeTurnId,
        ...prepared.historyRecovery,
      });
    }
    // Slice index = the length of the model-facing (active) history this turn
    // is seeded from; new items beyond it (the trigger message + this turn's
    // generated items) are the ones to persist. After a compaction this is the
    // short [summary, ...tail] active set, NOT the total row count. The
    // absolute write position is tracked separately (next whole number past
    // the max existing position) because the fractional summary row means
    // total rows no longer equal max(position)+1. Pre-compaction both reduce to
    // the old total-count value, so the common path is unchanged.
    //
    // CRITICAL: seed from the structurally repaired active-row length, not the raw active
    // count. `prepareRunInput` builds `state.history` from
    // `sanitizeHistoryItemsForModel(activeRows)`, so when sanitization drops K
    // rows (a legacy orphan/dangling pair), the in-memory history this turn
    // starts from is K shorter than the raw row count. The reconcile slices the
    // repaired `state.history` off `historySink.persistedHistoryCount`; seeding it from
    // the raw count (K too high) skips K genuinely-new items, and a
    // `function_call` left in that skipped region can later have its
    // `function_call_result` persisted alone — the orphan that 400s on replay
    // and bricks the session (issue-61). The repaired seed is already
    // orphan-free, so it is a stable prefix of the re-sanitized history and the
    // slice begins exactly at the first genuinely-new item.
    // prepareInput already sanitized the exact durable prefix represented
    // by state.history. Carry its count forward instead of loading and
    // retaining the full active transcript a second time beside runInput.
    historySink.seedHistory(prepared.input.input, prepared.persistedHistoryCount);
    preparedHistoryCount = prepared.persistedHistoryCount;
    const historyPositionStartedAt = performance.now();
    let historyPositionOutcome: "completed" | "failed" = "completed";
    try {
      historySink.nextHistoryPosition = await nextSessionHistoryPosition(
        db,
        input.workspaceId,
        input.sessionId,
      );
    } catch (error) {
      historyPositionOutcome = "failed";
      throw error;
    } finally {
      recordTurnStartupPhase(observability, {
        phase: "history_position_load",
        provider: turnExecutionPolicy.providerId,
        backend: activeSandboxBackend ?? groupBoxBackend,
        outcome: historyPositionOutcome,
        durationSeconds: (performance.now() - historyPositionStartedAt) / 1_000,
      });
    }
  } catch (error) {
    historyPreparationOutcome = "failed";
    throw error;
  } finally {
    recordTurnStartupPhase(observability, {
      phase: "history_preparation",
      provider: turnExecutionPolicy.providerId,
      backend: activeSandboxBackend ?? groupBoxBackend,
      outcome: historyPreparationOutcome,
      durationSeconds: (performance.now() - historyPreparationStartedAt) / 1_000,
      count: preparedHistoryCount,
    });
  }
}

async function forceContextCompaction(
  run: TurnStream,
  triggerLabel: "overflow" | "proactive" | "operator",
  recoverySignalTokens: number | null,
  requestSizeError?: AnthropicRequestSizeError | null,
) {
  const {
    input,
    db,
    observability,
    cancellationSignal,
    attempt,
    eventing,
    media,
    publishCompactionOutcomeEvents,
    compactSummarizer,
    compactionModelHistoryProjector,
    compactionModeOptions,
  } = run.deps;

  // "operator" here means the compaction consumes the durable request. Its
  // event and metric label is whoever asked: /compact, or the worker's own
  // idle checkpoint request (proactive). A request that vanished keeps the
  // operator label; the replacement transaction still requires it. The
  // label is display truth only, so a failed read never fails compaction.
  const label =
    triggerLabel === "operator"
      ? await resolveCompactionRequestLabel(() =>
          sessionCompactionRequestTrigger(db, input.workspaceId, input.sessionId),
        )
      : triggerLabel;
  // The idle checkpoint request (labelled proactive) is automatic: it
  // compacts only when enough history is new. The per-request token
  // threshold was already measured that way by the request guard before it
  // asked; stored-size and image triggers, overflow and /compact are not
  // gated.
  const tokenThresholdTrigger = triggerLabel === "operator" && label === "proactive";
  const outcome = await waitForTurnOperation(
    maybeCompactContext(
      db,
      eventing.modelRunSettings,
      {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        turnId: run.activeTurnId,
        executionGeneration: attempt.executionGeneration,
        attemptId: input.attemptId,
      },
      // Never reuse the persisted prior-turn signal for recovery. Proactive
      // guards provide their exact current provider-based signal; provider
      // overflows do not, so their diagnostic signal stays unknown/zero.
      // Forced recovery proves progress separately by comparing the
      // replacement with the current active-history estimate.
      recoverySignalTokens,
      compactSummarizer,
      {
        force: true,
        ...(triggerLabel === "operator" ? { clearRequestedCompaction: true } : {}),
        trigger: label,
        ...(tokenThresholdTrigger ? { tokenThresholdTrigger: true } : {}),
        ...(requestSizeError
          ? {
              requestSizeRecovery: {
                // A proxy may reject below the documented API maximum. The
                // checkpoint uses at most half the rejected payload size.
                maxBytes: Math.min(
                  ANTHROPIC_REQUEST_MAX_BYTES,
                  Math.floor(requestSizeError.requestSize.requestBytes / 2),
                ),
                size: requestSizeError.requestSize,
              },
            }
          : {}),
        materializeHistory: media.materializeScreenshotHistory,
        projectModelInput: compactionModelHistoryProjector,
        ...compactionModeOptions,
      },
    ),
    cancellationSignal,
    undefined,
  );
  if (outcome.events.length > 0) {
    if (outcome.compacted) {
      recordContextCompaction(observability, label);
    }
    await publishCompactionOutcomeEvents(outcome.events);
  }
  return outcome;
}

async function revalidateModelCallAdmission(
  run: TurnStream,
  options: { yieldToSteer?: boolean } = {},
) {
  const {
    input,
    settings,
    db,
    entitlements,
    billingState,
    providerTurn,
    historySink,
    turn,
    resolvedModel,
  } = run.deps;

  // Every model request of the stream yields, including the first one after
  // a claim or recovery: a Steer admitted while the previous attempt was
  // lost, or between claim and the first request, is read before any
  // further inference.
  const checkSteer = options.yieldToSteer === true && run.yieldsToSteer;
  const checkAdditions = checkSteer && !run.skipNextAdditionRead;
  if (checkSteer) run.skipNextAdditionRead = false;
  // The checks are independent, so they run together; this sits on the
  // critical path of every model call. All of them settle before any outcome
  // is reported, and failures surface in the original order (durable
  // history, subscription source, usage, then a pending Steer), so a refusal
  // is the same one the sequential checks would have produced.
  const [history, source, usage, pendingSteer, pendingAddition] = await Promise.allSettled([
    historySink.reconcileConversationTruth({ requireDurable: true }),
    revalidatePlacedSubscriptionCore(db, providerTurn),
    ensureRunAllowedBetweenModelCalls({
      modelId: resolvedModel?.configured.id ?? turn.model,
      settings,
      db,
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      isExternallyBilledTurn: billingState.isExternallyBilledTurn,
      entitlements,
      chargesOpenGeniCredits: billingState.chargesOpenGeniCredits,
      countsTowardTokenCap: billingState.countsTowardTokenCap,
      initiatingHumanSubjectId: turn.initiatingHumanSubjectId,
      sessionId: input.sessionId,
      ...(billingState.isByokTurn ? { byok: true } : {}),
      ...(billingState.isOwnSubscriptionTurn ? { ownSubscription: true } : {}),
      ...(billingState.billingOrigin ? { billingOrigin: billingState.billingOrigin } : {}),
    }),
    checkSteer
      ? hasPendingSteerForTurn(db, {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          turnId: run.activeTurnId,
        })
      : Promise.resolve(false),
    checkAdditions
      ? hasPendingTurnAdditionForTurn(db, {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          turnId: run.activeTurnId,
        })
      : Promise.resolve(false),
  ]);
  if (history.status === "rejected") throw history.reason;
  if (source.status === "rejected") throw source.reason;
  if (usage.status === "rejected") throw usage.reason;
  run.creditPolicyRevision = usage.value;
  if (pendingSteer.status === "rejected") throw pendingSteer.reason;
  // The Steer read ran alongside the slower checks, so the watch may have
  // seen a Steer committed after it. Such a watch is not proof of a
  // withdrawn Steer: read again before re-arming it, or the request would
  // go out unpreemptible and the Steer would wait a whole further step.
  const steerPending =
    pendingSteer.value ||
    (checkSteer &&
      run.steerWatch?.signal().aborted === true &&
      (await hasPendingSteerForTurn(db, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        turnId: run.activeTurnId,
      })));
  if (steerPending) {
    // The request has not left the worker. The SDK finishes the run at
    // this boundary after delivering every event of the completed step.
    run.steerHandover = true;
    throw new ModelStepHandover("steer");
  }
  if (pendingAddition.status === "rejected") throw pendingAddition.reason;
  if (pendingAddition.value) {
    // Same boundary as a Steer, but the turn keeps going: the waiting
    // messages are appended to its history and the next request reads them.
    run.additionHandover = true;
    throw new ModelStepHandover("addition");
  }
  // The watch noticed a Steer that, read again just now, no longer waits
  // (withdrawn, or the automation run that steered was paused). Listen
  // again, or every later request would be cut short at once.
  if (checkSteer && run.steerWatch?.signal().aborted) run.steerWatch.rearm();
}

// The items of the response whose usage is being prepared. They commit
// in the same append as that usage (one write before any tool runs).
type CollectedResponseItems = ResponseItemBundle<
  { type: SessionEventType; payload: unknown },
  SessionEventMutation<"event">
>;

// A response's settlement runs while the consumer reads that response's
// own items (its tool calls above all): it commits the response's usage,
// history and items in one transaction, releases the response's tools,
// then writes the usage ledger alongside them. A result of those tools
// waits only for that commit, so it is recorded while the ledger writes
// finish. Every other event, the stream end and failure handling wait
// for the whole settlement; the producer's next model request already
// waits for it through admission.
type ResponseSettlement = {
  settled: Promise<void>;
  failed: Promise<never>;
  /** The response's usage and items are durable (or the settlement ended). */
  committed: Promise<void>;
};

/** Clears what the previous stream left behind and finishes an earlier attempt's usage, before this stream may ask for a model call. */
async function openStreamAttempt(
  run: TurnStream,
  options: { requireTerminalModelResponse: boolean },
): Promise<void> {
  const {
    input,
    settings,
    db,
    observability,
    runtimeCancellationSignal,
    attempt,
    eventing,
    activeSandboxBackend,
    groupBoxBackend,
    turnExecutionPolicy,
  } = run.deps;

  if (!run.runInput) {
    throw new Error("Run input was not prepared");
  }
  run.steerHandover = false;
  run.additionHandover = false;
  run.contentlessResponseHandover = false;
  // Keep the fence in step with a Steer the watch already noticed.
  eventing.toolCancellationFenceRef.current?.setForegroundWaitYield(
    run.steerWatch?.signal().aborted === true,
  );
  // The previous stream was persisted before compaction; the sink is now
  // seeded from its durable replacement. Do not reconcile the old prefix
  // against that replacement while checking the next stream's admission.
  eventing.stream = undefined;
  // Compaction commits its paid usage and replacement history before this
  // boundary, both during preparation and in-activity recovery. Revalidate
  // the accepted turn's frozen human before another stream can dispatch.
  if (options.requireTerminalModelResponse) await revalidateModelCallAdmission(run);
  // An earlier attempt of this turn may have died after a response's usage
  // committed but before its ledger writes. Finish them (idempotently)
  // before this attempt's first model request can be admitted. A failed
  // read or write is retried at this attempt's next stream boundary.
  // The read runs under the turn's cancellation, which cancels its
  // statement in PostgreSQL: a slow or blocked settlement must never hold a
  // cancelled or draining turn out of sight of its abort.
  if (!ledgerRecoveredAttempts.has(attempt)) {
    try {
      await measureTurnStartupPhase(
        observability,
        {
          phase: "earlier_attempt_usage_settlement",
          provider: turnExecutionPolicy.providerId,
          backend: activeSandboxBackend ?? groupBoxBackend,
        },
        async () =>
          await withDatabaseQueryCancellation(
            db,
            runtimeCancellationSignal,
            async () =>
              await settleRecordedModelUsage(settings, db, {
                workspaceId: input.workspaceId,
                sessionId: input.sessionId,
                turnId: run.activeTurnId,
                excludeAttemptId: input.attemptId,
                observability,
              }),
          ),
      );
      ledgerRecoveredAttempts.add(attempt);
    } catch (error) {
      observability.warn?.("recorded model usage settlement failed before model admission", {
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        attemptId: input.attemptId,
        errorName: error instanceof Error ? error.name : "unknown",
      });
    }
  }
}

/** One model stream of the turn, from its first request to its end, handover or failure. */
class StreamAttempt {
  readonly run: TurnStream;
  compactionHandover!: Error | undefined;
  readonly modelCallAdmission: ReturnType<typeof createModelCallAdmission>;
  readonly responseCreditPolicyRevisions = new Set<number | undefined>();
  readonly responseCountBeforeStream: number;
  // The SDK emits every processed call item for one model response before
  // it emits any result for that response. Keep that response-local batch
  // in memory so an orphan from an older response cannot pin later stable
  // calls. Durable recovery remains call/result based and needs no batch
  // schema or compatibility state.
  currentToolBatchCallIds = new Set<string>();
  // Assigned from callbacks: keep the declared type, not a narrowed `null`.
  openResponseItems = null as CollectedResponseItems | null;
  // The items the SDK reported streamed for a response the consumer has not
  // claimed yet. The claim takes them, whether or not the response had calls.
  streamedResponseItems = null as readonly unknown[] | null;
  // Content-free per-call family + start time for opengeni_agent_tool_calls_total.
  readonly toolCallMetricStarts = new Map<
    string,
    { family: AgentToolMetricFamily; startedAtMs: number }
  >();
  currentToolBatchCompletedCallIds = new Set<string>();
  streamSawPerResponseUsage = false;
  streamBootstrapStartedAt = 0;
  // Deltas learn the phase a provider declares when it announces a message;
  // undeclared messages the SDK runs past (same response asks for tools)
  // are commentary. Every SDK event of this stream is normalized once.
  readonly messagePhases = new AssistantMessagePhaseTracker();
  readonly evidenceEchoGuard = new HostedSearchEvidenceEchoGuard();
  // Streamed text loses the provider's web-search citation handles and link
  // tracking before it is published; completed text loses them where events
  // are written.
  readonly providerAnswerMarkup = new ProviderAnswerMarkupDeltaFilter();
  // Text of the newest assistant message this stream completed durably.
  latestStreamedAssistantText: string | null = null;
  readonly streamProvider: string;
  readonly providerPublishesNativeRequestEvents: boolean;
  // Bounded provider label for the streaming SLIs — the resolved registry
  // provider id (or the built-in OpenAI/Azure provider), never a raw
  // user-supplied model string. Created before the stream starts so the
  // first request's model entry and provider dispatch are observed.
  readonly streamTiming: StreamTimingMetrics;
  // Where each step goes between a response and the next dispatch.
  readonly stepTiming: AgentStepTiming;
  // Wire fingerprint of the latest main request. The next model entry waits
  // for the previous response's settlement, so the response being settled
  // always belongs to the latest dispatched request (as for streamTiming).
  latestPromptCacheRequest: Promise<PromptCacheRequestFingerprint | null> | null = null;
  // Content-free summary of the latest main request, recorded with its
  // response's usage (same pairing as latestPromptCacheRequest).
  latestContextSummary: ModelCallContextSummaryDraft | null = null;
  fallbackProviderRequestStartedAt: number | null = null;
  fallbackProviderRequestLifecycleStartedAt: number | null = null;
  // When the latest request's first event arrived (diagnostics only).
  fallbackProviderFirstByteAt: number | null = null;
  fallbackProviderRequestIsStartup = true;
  readonly ownedEstablished: ReturnType<typeof ownedTurnSandboxForAgent>;
  readonly eagerOwnedSandboxSetup: EagerOwnedSandboxSetup;
  streamBootstrapRecorded = false;
  // The local opening tool load and its search result precede the first
  // provider response; they are not its first byte.
  openingToolLoadInFlight = false;
  responseSettlement: ResponseSettlement | null = null;

  constructor(run: TurnStream) {
    const { settings, observability, runtimeCancellationSignal, sandboxState, resolvedModel } =
      run.deps;
    this.run = run;
    this.modelCallAdmission = createModelCallAdmission({
      signal: runtimeCancellationSignal,
      admit: () => revalidateModelCallAdmission(run, { yieldToSteer: true }),
      observe: (phase, durationSeconds) => {
        recordModelStepPhase(observability, {
          provider: resolvedModel?.provider.id ?? settings.openaiProvider ?? "openai",
          phase,
          durationSeconds,
        });
        // The settlement wait ended; this model entry's admission begins.
        if (phase === "settlement_wait") enterModelRequestStage(this, "admission");
      },
    });
    this.responseCountBeforeStream = run.modelResponseState.responseCount;
    this.streamProvider = resolvedModel?.provider.id ?? settings.openaiProvider ?? "openai";
    this.providerPublishesNativeRequestEvents =
      resolvedModel?.provider.kind === "codex-subscription" ||
      resolvedModel?.provider.kind === "xai-subscription";
    this.streamTiming = new StreamTimingMetrics(observability, {
      provider: this.streamProvider,
    });
    this.stepTiming = new AgentStepTiming(observability);
    this.ownedEstablished = ownedTurnSandboxForAgent(sandboxState);
    this.eagerOwnedSandboxSetup =
      run.deps.eagerOwnedSandboxSetup ?? createEagerOwnedSandboxSetup(run.deps);
  }
}

function closeResponseItems(modelStream: StreamAttempt) {
  modelStream.openResponseItems?.close();
  modelStream.openResponseItems = null;
}

/**
 * The provider a model request event names: the route the request was
 * sent on. Under a route fallback that is the fallback route once the
 * chosen route refused it, the same route its usage is recorded on.
 */
function requestProvider(modelStream: StreamAttempt) {
  return servingProvider(modelStream.run)?.id ?? modelStream.streamProvider;
}

/**
 * A title or other auxiliary request shares the transport but is never the
 * main request's preparation.
 */
function enterModelRequestStage(modelStream: StreamAttempt, stage: ModelRequestPreDispatchStage) {
  if (isAuxiliaryProviderDispatch()) return;
  modelStream.streamTiming.enterPreDispatchStage(stage);
}

async function publishFallbackProviderEvents(
  modelStream: StreamAttempt,
  events: Parameters<TurnEventPublisher>[0],
) {
  const { eventing } = modelStream.run.deps;

  if (!modelStream.fallbackProviderRequestIsStartup && eventing.publishInBackground) {
    // Follow-up lifecycle receipts are observation, not dispatch authority.
    // The existing ordered lane joins them at the next awaited append and
    // at finalization; the history/admission checkpoint still gates fetch.
    eventing.publishInBackground(events);
  } else {
    await eventing.publish!(events);
  }
}

function fallbackProviderCompletionEvents(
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

async function recordFallbackProviderDispatchAtWire(modelStream: StreamAttempt): Promise<void> {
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
    await publishFallbackProviderEvents(modelStream, [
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
    ]);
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

async function runStreamOnce(modelStream: StreamAttempt): ReturnType<OpenGeniRuntime["runStream"]> {
  const {
    input,
    settings,
    db,
    runtime,
    observability,
    runtimeCancellationSignal,
    dispatchId,
    attempt,
    billingState,
    sandboxState,
    eventing,
    providerTurn,
    leases,
    historySink,
    media,
    attachCodemodeTokenRenewal,
    attachRunCredentialRenewal,
    recordCompanyBrainContributionReceiptOnce,
    modelUsageDispatchId,
    workerPreparationStartedAt,
    fileDownloadsMaterializedForRun,
    activeSandboxBackend,
    groupBoxBackend,
    turnExecutionPolicy,
    agent,
    promptEpoch,
    resolvedModel,
    searchRecords,
    initialRunCredentialMaterial,
    sandboxEnvironment,
    sandboxCodemodeToken,
    sandboxCodemodeTokenExpiresAt,
    runCredentialResolver,
  } = modelStream.run.deps;

  // Eager owned sessions must settle the exact platform-setup provider
  // promise before the long model stream starts; otherwise one admission
  // would remain in flight for the entire turn and suppress every
  // heartbeat capture. Lazy setup already runs under the same wrapper in
  // its first-operation provisioner above. The first stream may join a
  // setup the worker started alongside file delivery and input preparation.
  await modelStream.eagerOwnedSandboxSetup.beforeModelStream(
    {
      preparedInput: modelStream.run.runInput!,
      fileDownloadsMaterialized: fileDownloadsMaterializedForRun,
    },
    modelStream.run.deps.deliveredFileDirectories,
  );
  // Conservative request boundary: once control enters runStream, the
  // provider may have accepted work even if no response/event follows.
  // Escaped MCP setup timeouts are automatically recoverable only
  // before this line.
  recordCompanyBrainContributionReceiptOnce();
  if (!eventing.firstModelRequestPreparationRecorded) {
    // The request audit below is an awaited append, so it commits after
    // this receipt without the preparation waiting on it.
    await publishStartupProgress(eventing, [
      {
        type: "turn.startup.phase.started",
        payload: { phase: "model_preparation" },
      },
    ]);
    eventing.firstModelRequestPreparationStartedAt = performance.now();
    eventing.firstModelRequestCheckpointAt = eventing.firstModelRequestPreparationStartedAt;
  }
  const streamInitializationStartedAt = performance.now();
  let streamInitializationOutcome: "completed" | "failed" = "completed";
  try {
    // This histogram describes worker preparation until the first entry
    // into the runtime. Lazy SDK request preparation and the durable
    // model-request audit happen after this boundary and have their own
    // phase metrics. Context-compaction recovery re-enters
    // runStreamAttempt; recording again would fold the prior request and
    // compaction into a bogus second startup sample.
    if (!modelStream.run.workerPreparationTotalRecorded) {
      modelStream.run.workerPreparationTotalRecorded = true;
      recordTurnWorkerPreparationTotal(observability, {
        provider: turnExecutionPolicy.providerId,
        backend: activeSandboxBackend ?? groupBoxBackend,
        outcome: "completed",
        durationSeconds: (performance.now() - workerPreparationStartedAt) / 1_000,
      });
    }
    attempt.modelRequestStarted = true;
    // Consecutive snapshots of this run repeat nearly all their content.
    const modelContextContentCache = new ModelContextSnapshotContentCache();
    modelStream.run.providedSessionMoves.runStarting();
    return await runtime.runStream(agent, modelStream.run.runInput!, eventing.modelRunSettings, {
      onCompactionHandover: (error) => {
        modelStream.compactionHandover = error;
      },
      ...(modelStream.run.modelRouteFallback
        ? {
            modelRouteFallback: modelStream.run.modelRouteFallback.fallback,
            onModelRoute: (route: ModelRoute) => onModelRoute(modelStream.run, route),
          }
        : {}),
      beforeModelRequest: (point) => {
        modelStream.streamTiming.onModelRequestEntry(point);
        modelStream.stepTiming.onModelEntry(point);
        const admitted = modelStream.modelCallAdmission.beforeModelRequest(point);
        // A transport recheck joins the call's admission; only the model
        // entry's own admission ends before the request is built.
        return point === "transport"
          ? admitted
          : admitted.then(() => enterModelRequestStage(modelStream, "request_build"));
      },
      onModelResponse: (event) => {
        modelStream.stepTiming.onModelResponse();
        modelStream.responseCreditPolicyRevisions.add(modelStream.run.creditPolicyRevision);
        return modelStream.modelCallAdmission.onModelResponse(event);
      },
      // The provider bills a failed, incomplete or interrupted response
      // although the request fails: record its usage, or an estimate when
      // it reported none (charging nothing). An interrupted request has no
      // terminal, so the latest request's context summary is still its own.
      onUnsuccessfulModelResponse: async (report) => {
        await recordUnsuccessfulModelResponseUsage({
          report,
          unreportedUsage: {
            calibration: modelStream.run.modelResponseState.unreportedUsage,
            contextParts: modelStream.latestContextSummary?.parts,
          },
          settings,
          db,
          observability,
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          turnId: modelStream.run.activeTurnId,
          turnAttemptId: input.attemptId,
          dispatchId: modelUsageDispatchId,
          provider: servingProvider(modelStream.run)?.id ?? settings.openaiProvider,
          providerApi: servingProvider(modelStream.run)?.api ?? "responses",
          model: servingProductModelId(modelStream.run),
          latencyMode: turnExecutionPolicy.latencyMode,
          externallyBilled: billingState.isExternallyBilledTurn,
          chargesOpenGeniCredits: billingState.chargesOpenGeniCredits,
          ...(billingState.isByokTurn !== undefined ? { byok: billingState.isByokTurn } : {}),
          creditPolicyRevision: modelStream.run.creditPolicyRevision,
          subscriptionConnectionId: subscriptionCoreTurnOf(providerTurn)?.connectionId ?? null,
          processingResidency: servingProcessingResidency(modelStream.run),
        });
      },
      // No tool of a response runs before its calls are durable: the
      // pending-call receipt crash recovery resolves, and the created
      // event. The consumer commits them with the response's usage
      // (see openResponseItems below).
      beforeToolExecution: async (items) => {
        modelStream.stepTiming.onToolGateEnter();
        // The producer may get here before the consumer has read the
        // response's end (the consumer lags while it awaits a write). The
        // claim then picks these items up. Keep them for it even when the
        // response has no calls to wait for: its items only close when
        // they are known, and the next model entry waits for that.
        // An open bundle is this response's: the previous one closed
        // before this response's request was admitted.
        if (modelStream.openResponseItems?.isOpen()) modelStream.openResponseItems.streamed(items);
        else modelStream.streamedResponseItems = items;
        await modelStream.modelCallAdmission.awaitToolCallsDurable(
          items.flatMap((item) => {
            const call = pendingToolCallFromSdkEvent({ type: "run_item_stream_event", item });
            return call ? [call.callId] : [];
          }),
        );
        modelStream.stepTiming.onToolGateRelease();
      },
      onToolCallTiming: (event) => modelStream.stepTiming.onToolCall(event),
      onContentlessModelResponse: () => {
        modelStream.run.contentlessResponseHandover = true;
      },
      ...(modelStream.run.steerWatch
        ? { modelPreemption: () => modelStream.run.steerWatch?.signal() }
        : {}),
      // One resolver per model run: a run after compaction settles the
      // epoch of the new live history.
      ...(promptEpoch ? { promptEpoch: promptEpoch.resolver() } : {}),
      signal: runtimeCancellationSignal,
      sandboxEnvironment,
      // Settled by turn input above; the same for every model call of the run.
      searchRecordForm: searchRecords.form,
      onModelVisibleContext: async (snapshot, capture) => {
        const requestSettings = eventing.modelRunSettings;
        modelStream.latestContextSummary = {
          v: 1,
          windowTokens:
            requestSettings.contextWindowTokens > 0 ? requestSettings.contextWindowTokens : null,
          compactAtTokens: compactionThresholdTokens(requestSettings) || null,
          parts: capture?.contextParts ? encodeContextParts(capture.contextParts) : null,
        };
        await persistModelContextSnapshot(db, {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          turnId: modelStream.run.activeTurnId,
          attemptId: input.attemptId,
          executionGeneration: attempt.executionGeneration,
          snapshot,
          contentCache: modelContextContentCache,
        });
      },
      onRuntimeEvent: async (event) => {
        await leases.renewServing("runtime_event");
        if (leases.servingLost()) {
          throw new Error("Provider credential lease expired during the active turn");
        }
        await eventing.publish!([{ type: event.type, payload: event.payload }], true);
      },
      // P1.2: inject the resumed box NON-OWNED (the SDK never reaps it — the
      // keystone). Absent when the flag is off -> legacy build-and-discard.
      ...(modelStream.ownedEstablished
        ? {
            ownedSandbox: {
              client: modelStream.ownedEstablished.client,
              session: modelStream.ownedEstablished.session,
              ...(sandboxState.resolvedSandbox?.established.sessionState
                ? {
                    sessionState: sandboxState.resolvedSandbox.established.sessionState,
                  }
                : {}),
              // Pin platform setup (hooks + file materialization) to the un-proxied
              // established box — never through the routing proxy, which would
              // re-route those execs onto a machine swapped in mid-turn.
              ...(sandboxState.setupBoxSession
                ? { setupSession: sandboxState.setupBoxSession }
                : {}),
              ...(fileDownloadsMaterializedForRun ? { fileDownloadsMaterialized: true } : {}),
              // Both owned paths execute setup outside runStream: eager just
              // above under its exact admission, lazy in the provisioner.
              deferredSetup: true,
            },
          }
        : {}),
      ...(activeSandboxBackend !== "selfhosted" &&
      sandboxCodemodeToken &&
      sandboxCodemodeTokenExpiresAt &&
      !sandboxState.lazyOwnedSandbox
        ? {
            onCodemodeTokenSessionReady: async (tokenSession: CodemodeTokenWriterSession) => {
              const renewalSession =
                (sandboxState.setupBoxSession as CodemodeTokenWriterSession | null) ?? tokenSession;
              await attachCodemodeTokenRenewal(renewalSession);
            },
          }
        : {}),
      ...(runCredentialResolver
        ? {
            runCredentialSessionId: input.sessionId,
            ...(!sandboxState.lazyOwnedSandbox
              ? {
                  onRunCredentialSessionReady: async (
                    credentialSession: RunCredentialCommandSession,
                  ) => {
                    const pinnedCredentialSession = sandboxState.setupBoxSession
                      ? (sandboxState.setupBoxSession as RunCredentialCommandSession)
                      : credentialSession;
                    const softFailure = await attachRunCredentialRenewal(
                      pinnedCredentialSession,
                      initialRunCredentialMaterial,
                    );
                    // No turn input is left to add to; the notice joins
                    // the next plain-text tool result.
                    if (softFailure) {
                      queueSandboxSetupNotice(agent, softSetupFailureNotice([softFailure]));
                    }
                  },
                }
              : {}),
          }
        : {}),
      ...(eventing.modelRunSettings.sandboxBackend !== "none"
        ? {
            onSandboxSessionReady: async (sandboxSession: CodemodeTokenWriterSession) => {
              media.sdkOwnedSandboxSession = sandboxSession;
              for (const receipt of media.generatedImageReceiptsCreatedThisTurn.values()) {
                await media.materializeGeneratedImageInOwnedSdkSession(receipt, sandboxSession);
              }
            },
          }
        : {}),
      contextCompactionSignal: () =>
        modelResponseContextSignal(
          modelStream.run.modelResponseState,
          modelStream.responseCountBeforeStream,
        ),
      contextCompactionRequested: () =>
        isSessionCompactionRequested(db, input.workspaceId, input.sessionId),
      contextHistoryFootprint: {
        storedFootprint: historySink.historyFootprintCompactionSignal,
        imageThreshold: requestImageCompactionThreshold(
          resolvedModel?.provider,
          eventing.modelRunSettings,
        ),
      },
      contextAutomaticCompaction: {
        declinedAtNewHistoryTokens: () => modelStream.run.automaticCompaction.declinedAt,
        onThresholdChecked: (deferred) => {
          modelStream.run.automaticCompaction.deferredAtLastCheck = deferred;
        },
      },
      onModelPreparationPhase: (measurement) =>
        recordModelPreparationPhase(observability, {
          provider: turnExecutionPolicy.providerId,
          backend: activeSandboxBackend ?? groupBoxBackend,
          measurement,
        }),
      ...(!modelStream.providerPublishesNativeRequestEvents
        ? {
            onModelTransportStarted: () => recordFallbackProviderDispatchAtWire(modelStream),
          }
        : {}),
      onModelTransportDispatched: (clock) => {
        if (isAuxiliaryProviderDispatch()) return;
        modelStream.run.onTitleDispatch?.();
        eventing.preparedTools?.startDeferredPreparation?.();
        modelStream.streamTiming.onProviderDispatch();
        modelStream.stepTiming.onDispatch();
        eventing.initialModelWireDispatch.record(
          { provider: modelStream.streamProvider, dispatchId },
          clock,
        );
      },
      onPromptCacheFingerprint: (fingerprint) => {
        if (isAuxiliaryProviderDispatch()) return;
        modelStream.latestPromptCacheRequest = fingerprint;
      },
      ...(eventing.toolCancellationFenceRef.current
        ? {
            turnToolCancellationFence: eventing.toolCancellationFenceRef.current,
          }
        : {}),
    });
  } catch (error) {
    streamInitializationOutcome = "failed";
    throw error;
  } finally {
    recordTurnStartupPhase(observability, {
      phase: "runtime_stream_initialization",
      provider: turnExecutionPolicy.providerId,
      backend: activeSandboxBackend ?? groupBoxBackend,
      outcome: streamInitializationOutcome,
      durationSeconds: (performance.now() - streamInitializationStartedAt) / 1_000,
    });
  }
}

function recordStreamBootstrap(modelStream: StreamAttempt): void {
  const { observability, activeSandboxBackend, groupBoxBackend, turnExecutionPolicy, turnTools } =
    modelStream.run.deps;

  if (modelStream.streamBootstrapRecorded) return;
  modelStream.streamBootstrapRecorded = true;
  recordTurnStartupPhase(observability, {
    phase: "stream_bootstrap",
    provider: turnExecutionPolicy.providerId,
    backend: activeSandboxBackend ?? groupBoxBackend,
    outcome: "completed",
    durationSeconds: (performance.now() - modelStream.streamBootstrapStartedAt) / 1_000,
    count: turnTools.length,
  });
}

async function settleFallbackProviderFirstByte(modelStream: StreamAttempt): Promise<void> {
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

async function awaitResponseSettlement(modelStream: StreamAttempt) {
  const inFlight = modelStream.responseSettlement;
  if (!inFlight) return;
  await inFlight.settled;
  if (modelStream.responseSettlement === inFlight) modelStream.responseSettlement = null;
}

/** What recording one SDK event has found out so far: its checkpoint, its retained images and the calls it settles. */
class StreamEventRecord {
  readonly modelStream: StreamAttempt;
  stableToolCallIdsToClear: string[] | null = null;
  stableToolHistoryCommitted = false;
  newlyDurableToolCallId: string | null = null;
  completedCurrentToolBatch = false;
  retainedScreenshotMetadata: RetainedArtifactMetadata | null = null;
  normalizedSdkEvents: ReturnType<typeof normalizeSdkEvent> | null = null;
  toolCheckpoint!: SessionEventMutation<"event"> | undefined;
  toolCallCollected = false;

  constructor(modelStream: StreamAttempt) {
    this.modelStream = modelStream;
  }
}

/** Registers a tool call the model asked for, so a lost attempt can still settle it. */
function startToolCall(
  record: StreamEventRecord,
  pendingToolCall: NonNullable<ReturnType<typeof pendingToolCallFromSdkEvent>>,
): void {
  const { input, attempt, eventing, media } = record.modelStream.run.deps;
  record.toolCheckpoint = async (tx, fence) => {
    if (!fence.allowed) {
      throw new TurnAttemptFencedError("turn attempt ended while recording an in-flight tool call");
    }
    const registered = await registerPendingSessionToolCallInTransaction(
      tx,
      {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        turnId: record.modelStream.run.activeTurnId,
        executionGeneration: attempt.executionGeneration,
        attemptId: input.attemptId,
        modelToolOutputTruncationTokens: eventing.modelRunSettings.modelToolOutputTruncationTokens,
        callId: pendingToolCall.callId,
        callType: pendingToolCall.callType,
        callItem: pendingToolCall.callItem as Record<string, unknown>,
      },
      fence,
    );
    if (!registered.accepted) {
      throw new TurnAttemptFencedError("turn attempt ended while recording an in-flight tool call");
    }
    return true;
  };
  record.modelStream.currentToolBatchCallIds.add(pendingToolCall.callId);
  if (toolCallProducesRetainableSessionImage(pendingToolCall.callName)) {
    media.retainedSessionImageCallIds.add(pendingToolCall.callId);
    if (retainableBrowserScreenshotToolCall(pendingToolCall.callName)) {
      media.retainedSessionImageKindsByCallId.set(pendingToolCall.callId, "browser_screenshot");
    }
  }
}

/** Keeps a finished tool call's result and images durable, and notes the call batch it completes. */
async function recordToolResult(
  record: StreamEventRecord,
  durableSdkEvent: unknown,
  completedToolCall: NonNullable<ReturnType<typeof completedToolCallFromSdkEvent>>,
): Promise<void> {
  const {
    input,
    settings,
    db,
    objectStorage,
    attempt,
    eventing,
    media,
    videoGenerationAcceptancesByCallId,
  } = record.modelStream.run.deps;
  record.modelStream.run.toolsExecuted = true;
  const priorReceipts = media.retainedScreenshotReceiptsByCallId.get(completedToolCall.callId);
  record.retainedScreenshotMetadata =
    priorReceipts && !Array.isArray(priorReceipts)
      ? (priorReceipts as RetainedArtifactMetadata)
      : null;
  let toolImageReceipts = Array.isArray(priorReceipts)
    ? (priorReceipts as ReadonlyArray<RetainedArtifactMetadata | null>)
    : null;
  const typedScreenshot = record.retainedScreenshotMetadata
    ? null
    : typedScreenshotFromSdkEvent(durableSdkEvent);
  if (
    !record.retainedScreenshotMetadata &&
    media.retainedSessionImageCallIds.has(completedToolCall.callId) &&
    sdkEventContainsInlineImage(durableSdkEvent) &&
    !typedScreenshot
  ) {
    record.retainedScreenshotMetadata = unavailableRetainedSessionImage({
      sessionId: input.sessionId,
      turnId: record.modelStream.run.activeTurnId,
      attemptId: input.attemptId,
      toolCallId: completedToolCall.callId,
      toolOutputId: completedToolCall.callId,
      reason: "unsupported",
      kind: media.retainedSessionImageKindsByCallId.get(completedToolCall.callId),
    });
    media.retainedScreenshotReceiptsByCallId.set(
      completedToolCall.callId,
      record.retainedScreenshotMetadata,
    );
  }
  if (
    !record.retainedScreenshotMetadata &&
    typedScreenshot &&
    typedScreenshot.callId === completedToolCall.callId &&
    media.retainedSessionImageCallIds.has(completedToolCall.callId)
  ) {
    // Install a compact deterministic fallback before database or
    // object-storage I/O. Unexpected retention failure can then
    // reconcile/serialize without leaking inline bytes.
    record.retainedScreenshotMetadata = unavailableRetainedSessionImage({
      sessionId: input.sessionId,
      turnId: record.modelStream.run.activeTurnId,
      attemptId: input.attemptId,
      toolCallId: typedScreenshot.callId,
      toolOutputId: typedScreenshot.toolOutputId,
      reason: "pending",
      kind: media.retainedSessionImageKindsByCallId.get(completedToolCall.callId),
    });
    media.retainedScreenshotReceiptsByCallId.set(
      completedToolCall.callId,
      record.retainedScreenshotMetadata,
    );
    record.retainedScreenshotMetadata = await retainSessionScreenshot({
      db,
      objectStorage,
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      turnId: record.modelStream.run.activeTurnId,
      attemptId: input.attemptId,
      output: typedScreenshot,
      kind: media.retainedSessionImageKindsByCallId.get(completedToolCall.callId),
      workspaceQuotaBytes: retainedImageWorkspaceQuotaBytes(settings, input.workspaceId),
    });
    media.retainedScreenshotReceiptsByCallId.set(
      completedToolCall.callId,
      record.retainedScreenshotMetadata,
    );
  }
  if (
    !record.retainedScreenshotMetadata &&
    !toolImageReceipts &&
    !media.retainedSessionImageCallIds.has(completedToolCall.callId)
  ) {
    // Any other tool's images (for example an integration's capture)
    // are stored once like screenshots, so history keeps a reference
    // and the timeline can show them. An image that cannot be retained
    // stays inline, exactly as before.
    const images = inlineImagesFromToolResultItem(completedToolCall.resultItem);
    if (images.some((image) => image !== null)) {
      const receipts: Array<RetainedArtifactMetadata | null> = [];
      for (const image of images) {
        // Retention is an optimization here: any failure, expected or
        // not, keeps that image inline as before.
        const receipt = image
          ? await retainSessionScreenshot({
              db,
              objectStorage,
              accountId: input.accountId,
              workspaceId: input.workspaceId,
              sessionId: input.sessionId,
              turnId: record.modelStream.run.activeTurnId,
              attemptId: input.attemptId,
              output: image,
              workspaceQuotaBytes: retainedImageWorkspaceQuotaBytes(settings, input.workspaceId),
            }).catch(() => null)
          : null;
        receipts.push(receipt?.available ? receipt : null);
      }
      if (receipts.some((receipt) => receipt !== null)) {
        toolImageReceipts = receipts;
        media.retainedScreenshotReceiptsByCallId.set(completedToolCall.callId, receipts);
      }
    }
  }
  const retainedToolImages = toolImageReceipts;
  record.normalizedSdkEvents = normalizeSdkEvent(
    durableSdkEvent as RunStreamEvent,
    withRetainedResultRedaction(
      eventing.secretOutputRedaction,
      record.retainedScreenshotMetadata
        ? {
            messagePhases: record.modelStream.messagePhases,
            toolOutputOverride: record.retainedScreenshotMetadata,
            retainedOutputEvidence: record.retainedScreenshotMetadata.available
              ? record.retainedScreenshotMetadata
              : {
                  available: false,
                  reason: record.retainedScreenshotMetadata.reason,
                },
          }
        : retainedToolImages
          ? {
              messagePhases: record.modelStream.messagePhases,
              toolOutputTransform: (output) =>
                retainedToolImagesEventOutput(output, retainedToolImages),
            }
          : eventing.commandCompletionNotices && eventing.commandCompletionNotices.size > 0
            ? {
                // The model reads finished commands after this tool's
                // result; the timeline shows the tool's own output.
                messagePhases: record.modelStream.messagePhases,
                toolOutputTransform: (output) =>
                  withoutAppendedCommandCompletions(
                    output,
                    eventing.commandCompletionNotices ?? new Set(),
                  ),
              }
            : { messagePhases: record.modelStream.messagePhases },
    ),
  );
  const normalizedToolOutput = record.normalizedSdkEvents.find(
    (event) =>
      event.type === "agent.toolCall.output" &&
      (event.payload as { id?: unknown }).id === completedToolCall.callId,
  )?.payload as { output?: unknown } | undefined;
  if (!normalizedToolOutput || !Object.hasOwn(normalizedToolOutput, "output")) {
    throw new Error(
      `Completed SDK tool call ${completedToolCall.callId} produced no durable output projection`,
    );
  }
  const durableResultItem =
    record.retainedScreenshotMetadata || retainedToolImages
      ? (compactRetainedScreenshotHistory(
          [completedToolCall.resultItem],
          media.retainedScreenshotReceiptsByCallId,
        )[0] ?? completedToolCall.resultItem)
      : completedToolCall.resultItem;
  // Keep every parallel result in the attempt ledger until the full
  // call batch has settled. The SDK's computed history is
  // non-monotonic while parallel calls complete (a later call may
  // appear before an earlier persisted pair), so reconciling a
  // partial batch through a scalar watermark can create an orphan.
  record.toolCheckpoint = async (tx, fence) => {
    if (!fence.allowed) {
      throw new TurnAttemptFencedError("turn attempt ended while recording a tool-call result");
    }
    const recorded = await recordPendingSessionToolCallResultInTransaction(
      tx,
      {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        turnId: record.modelStream.run.activeTurnId,
        executionGeneration: attempt.executionGeneration,
        attemptId: input.attemptId,
        callId: completedToolCall.callId,
        modelToolOutputTruncationTokens: eventing.modelRunSettings.modelToolOutputTruncationTokens,
        resultItem: durableResultItem as Record<string, unknown>,
        eventOutput: normalizedToolOutput.output,
        ...(videoGenerationAcceptancesByCallId.has(completedToolCall.callId)
          ? {
              videoGenerationAcceptance: videoGenerationAcceptancesByCallId.get(
                completedToolCall.callId,
              )!,
            }
          : {}),
      },
      fence,
    );
    if (!recorded.accepted) {
      throw new TurnAttemptFencedError("turn attempt ended while recording a tool-call result");
    }
    record.newlyDurableToolCallId = recorded.recorded ? completedToolCall.callId : null;
    return true;
  };
  const belongsToCurrentBatch = record.modelStream.currentToolBatchCallIds.has(
    completedToolCall.callId,
  );
  if (belongsToCurrentBatch) {
    record.modelStream.currentToolBatchCompletedCallIds.add(completedToolCall.callId);
  }
  const currentBatchIsStable =
    belongsToCurrentBatch &&
    record.modelStream.currentToolBatchCallIds.size > 0 &&
    record.modelStream.currentToolBatchCompletedCallIds.size ===
      record.modelStream.currentToolBatchCallIds.size;
  const standaloneStableResult =
    !belongsToCurrentBatch && record.modelStream.currentToolBatchCallIds.size === 0;
  if (currentBatchIsStable || standaloneStableResult) {
    // The final output commits the stable SDK history and retires the
    // complete batch in its existing result/event transaction. Partial
    // parallel batches retain their individual recovery receipts.
    record.stableToolCallIdsToClear = currentBatchIsStable
      ? [...record.modelStream.currentToolBatchCallIds]
      : [completedToolCall.callId];
    record.completedCurrentToolBatch = currentBatchIsStable;
  }
}

/** Publishes the event's timeline entries in order, each with the checkpoint it carries. */
async function publishSdkEvents(
  record: StreamEventRecord,
  responseItems: CollectedResponseItems | null,
  pendingToolCall: ReturnType<typeof pendingToolCallFromSdkEvent>,
  normalized: ReturnType<typeof normalizeSdkEvent>,
): Promise<void> {
  const { input, observability, eventing, historySink, runSettings } = record.modelStream.run.deps;
  // A model-written copy of a search record is never shown as chat text.
  for (const event of record.modelStream.providerAnswerMarkup.filter(
    record.modelStream.evidenceEchoGuard.filter(normalized),
  )) {
    let outputFamily: AgentToolMetricFamily = "other";
    if (event.type === "agent.toolCall.created") {
      const preparedServers = eventing.preparedTools?.mcpServers ?? [];
      // Display metadata and the content-free analytics family are
      // event-copy enrichments only; the executable call is unchanged.
      event.payload = withToolCallFamily(
        preparedServers,
        runSettings.mcpServers,
        withMcpToolDisplayMetadata(preparedServers, event.payload),
      );
      const created = event.payload as {
        id?: unknown;
        name?: unknown;
        toolName?: unknown;
        toolFamily?: unknown;
      };
      if (typeof created.id === "string") {
        const family = agentToolMetricFamily(
          typeof created.toolFamily === "string" ? created.toolFamily : null,
          typeof created.name === "string"
            ? created.name
            : typeof created.toolName === "string"
              ? created.toolName
              : null,
        );
        record.modelStream.toolCallMetricStarts.set(created.id, {
          family,
          startedAtMs: performance.now(),
        });
        // The payload id is the SDK call id: one family per call.
        record.modelStream.stepTiming.noteToolCallFamily(created.id, family);
      }
    }
    if (event.type === "agent.toolCall.output") {
      const id = (event.payload as { id?: unknown }).id;
      const started =
        typeof id === "string" ? record.modelStream.toolCallMetricStarts.get(id) : undefined;
      if (typeof id === "string") record.modelStream.toolCallMetricStarts.delete(id);
      if (started) outputFamily = started.family;
      recordAgentToolCall(observability, {
        family: started?.family ?? "other",
        outcome: agentToolCallOutcome(event.payload),
        ...(started ? { durationMs: performance.now() - started.startedAtMs } : {}),
      });
    }
    record.modelStream.streamTiming.onEvent(event.type);
    const checkpoint =
      event.type === "agent.toolCall.created" || event.type === "agent.toolCall.output"
        ? record.toolCheckpoint
        : undefined;
    if (event.type === "agent.toolCall.output") {
      const batcher = eventing.batcher!;
      // An accepted wait's verbatim reply is made durable before the
      // tool result that follows its acceptance, after the response's
      // own text, so an approval pause or a retried activity cannot lose
      // it. Settlement and later activities then find it as the turn's
      // latest message and do not publish it again.
      // A goal completion's reply is the turn's final output instead:
      // settlement publishes it once, with the turn's completion.
      const gate = eventing.preparedTools?.inputWaitYield;
      const acceptedReply = gate?.finalReply === null ? (gate?.reply ?? null) : null;
      if (acceptedReply !== null && !record.modelStream.run.waitReplyPublished) {
        record.modelStream.run.waitReplyPublished = true;
        const message = inputWaitReplyMessage({
          waitAccepted: true,
          waitReply: acceptedReply,
          latestAssistantMessageText: record.modelStream.run.latestAssistantMessageText,
          attemptId: input.attemptId,
        });
        if (message) {
          await batcher.push({ type: "agent.message.completed", payload: message });
          record.modelStream.run.latestAssistantMessageText = message.text;
        }
      }
      const outputPersistenceStartedAt = performance.now();
      await withMcpCallIdentity((event.payload as { id: string }).id, () =>
        measureMcpPhase("event_persistence", async () => {
          if (checkpoint && record.stableToolCallIdsToClear) {
            await historySink.reconcileConversationTruth({
              requireDurable: true,
              completedToolCallIds: record.stableToolCallIdsToClear,
              persist: async (history) => {
                await batcher.push(event, async (tx, fence) => {
                  if (!(await checkpoint(tx, fence))) return false;
                  return history(tx, fence);
                });
                return true;
              },
            });
            record.stableToolHistoryCommitted = true;
          } else {
            await batcher.push(event, checkpoint);
          }
        }),
      );
      record.modelStream.stepTiming.onOutputPersisted(
        outputFamily,
        performance.now() - outputPersistenceStartedAt,
      );
    } else if (responseItems) {
      // Committed with the response's usage (closed below).
      responseItems.events.push(event);
      if (checkpoint) {
        responseItems.mutations.push(checkpoint);
        if (pendingToolCall) record.toolCallCollected = true;
      }
    } else {
      await eventing.batcher!.push(event, checkpoint);
    }
    if (checkpoint) record.toolCheckpoint = undefined;
    if (event.type === "agent.message.completed") {
      // Completed messages are structural: push returns once durable.
      record.modelStream.latestStreamedAssistantText = (event.payload as { text: string }).text;
      record.modelStream.run.latestAssistantMessageText =
        record.modelStream.latestStreamedAssistantText;
    }
  }
}

/** Makes one settled SDK event durable: the calls it starts, the results it brings and its timeline events. */
async function recordStreamEvent(
  modelStream: StreamAttempt,
  sdkEvent: RunStreamEvent,
  durableSdkEvent: unknown,
  responseItems: CollectedResponseItems | null,
): Promise<void> {
  const {
    input,
    db,
    observability,
    startVideoGenerationWorkflow,
    attempt,
    eventing,
    historySink,
    media,
    finalizeTurnOpStreamOps,
    videoGenerationAcceptancesByCallId,
  } = modelStream.run.deps;

  const record = new StreamEventRecord(modelStream);

  const pendingToolCall = pendingToolCallFromSdkEvent(durableSdkEvent);

  if (pendingToolCall) {
    startToolCall(record, pendingToolCall);
  }
  const completedToolCall = completedToolCallFromSdkEvent(durableSdkEvent);
  if (completedToolCall) {
    await recordToolResult(record, durableSdkEvent, completedToolCall);
  }
  const normalized =
    record.normalizedSdkEvents ??
    normalizeSdkEvent(
      durableSdkEvent as RunStreamEvent,
      withRetainedResultRedaction(
        eventing.secretOutputRedaction,
        record.retainedScreenshotMetadata
          ? {
              messagePhases: modelStream.messagePhases,
              toolOutputOverride: record.retainedScreenshotMetadata,
              retainedOutputEvidence: record.retainedScreenshotMetadata.available
                ? record.retainedScreenshotMetadata
                : {
                    available: false,
                    reason: record.retainedScreenshotMetadata.reason,
                  },
            }
          : { messagePhases: modelStream.messagePhases },
      ),
    );

  await publishSdkEvents(record, responseItems, pendingToolCall, normalized);
  if (record.toolCheckpoint && pendingToolCall) {
    // Internal SDK registration items deliberately have no timeline
    // projection. Preserve their receipt without inventing a UI event.
    const registered = await registerPendingSessionToolCall(db, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      turnId: modelStream.run.activeTurnId,
      executionGeneration: attempt.executionGeneration,
      attemptId: input.attemptId,
      modelToolOutputTruncationTokens: eventing.modelRunSettings.modelToolOutputTruncationTokens,
      callId: pendingToolCall.callId,
      callType: pendingToolCall.callType,
      callItem: pendingToolCall.callItem as Record<string, unknown>,
    });
    if (!registered.accepted)
      throw new TurnAttemptFencedError("turn attempt ended while recording an in-flight tool call");
  }
  // Its receipt and created event are committed: the call may run. A
  // collected call runs once the response's usage commit carries it.
  if (pendingToolCall) {
    if (record.toolCallCollected) responseItems!.callIds.push(pendingToolCall.callId);
    else modelStream.modelCallAdmission.toolCallDurable(pendingToolCall.callId);
  }
  if (responseItems && sdkEvent.type === "run_item_stream_event") responseItems.read(sdkEvent.item);
  const videoAcceptance = completedToolCall
    ? videoGenerationAcceptancesByCallId.get(completedToolCall.callId)
    : undefined;
  if (videoAcceptance && startVideoGenerationWorkflow) {
    try {
      await startVideoGenerationWorkflow({
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        operationId: videoAcceptance.operationId,
      });
    } catch (error) {
      // The accepted operation and its exact output are durable together.
      observability.warn("Video generation workflow start deferred", {
        operationId: videoAcceptance.operationId,
        errorClass: error instanceof Error ? error.name : "UnknownError",
      });
    }
  }
  // Structural tool-output events await their durable append before
  // push returns. The complete result is now retained in the event
  // row and pending-call recovery receipt, so release only our
  // duplicate live SDK marker before a long turn accumulates it.
  releaseMcpResultCustomDataFromSdkEvent(durableSdkEvent);
  if (record.stableToolCallIdsToClear) {
    if (!record.stableToolHistoryCommitted)
      await historySink.reconcileConversationTruth({
        requireDurable: true,
        completedToolCallIds: record.stableToolCallIdsToClear,
      });
    if (record.completedCurrentToolBatch) {
      modelStream.currentToolBatchCallIds = new Set<string>();
      modelStream.currentToolBatchCompletedCallIds = new Set<string>();
    }
    for (const callId of record.stableToolCallIdsToClear) {
      media.retainedSessionImageCallIds.delete(callId);
      media.retainedSessionImageKindsByCallId.delete(callId);
    }
  }
  if (record.newlyDurableToolCallId) {
    // The exact call/result receipt and structural output event are now
    // durable even when parallel SDK history is still non-monotonic.
    // Release only this result owner's completed foreground ops. A
    // missing/duplicate receipt cannot license new output collection;
    // the complete-turn hook remains its later durability boundary.
    await finalizeTurnOpStreamOps([record.newlyDurableToolCallId]);
  }
}

/** Records a finished model response's usage and history, then lets its tools and the next request go ahead. */
async function settleModelResponse(
  modelStream: StreamAttempt,
  sdkEvent: RunStreamEvent,
): Promise<void> {
  const {
    input,
    settings,
    db,
    observability,
    attempt,
    billingState,
    eventing,
    providerTurn,
    leases,
    historySink,
    media,
    setLastInputTokensFenced,
    modelCheckpointMemoryCollector,
    emittedModelUsageSourceKeys,
    modelUsageDispatchId,
    turnExecutionPolicy,
  } = modelStream.run.deps;

  let responseLatencyFailure: unknown;
  try {
    assertModelResponseLatencyMode({
      event: sdkEvent,
      requested: turnExecutionPolicy.latencyMode,
      model: turnExecutionPolicy.productModelId,
      ...(servingProvider(modelStream.run)?.id
        ? { providerId: servingProvider(modelStream.run)!.id }
        : {}),
    });
  } catch (error) {
    responseLatencyFailure = error;
  }
  const responseSettlementStartedAt = performance.now();
  // A terminal response settling alongside its items collects them for
  // its usage commit (see openResponseItems).
  const collectsResponseItems =
    settlesAlongsideResponseItems(sdkEvent) && responseLatencyFailure === undefined;
  let claimedResponseItems = null as CollectedResponseItems | null;
  let markUsageCommitted = () => {};
  const usageCommitted = new Promise<void>((resolve) => {
    markUsageCommitted = resolve;
  });
  const responseProcessing = processModelResponseTerminalEvent({
    creditPolicyRevision: modelStream.run.creditPolicyRevision,
    event: sdkEvent,
    state: modelStream.run.modelResponseState,
    dispatchId: modelUsageDispatchId,
    settings,
    db,
    observability,
    publish: eventing.publish,
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    turnId: modelStream.run.activeTurnId,
    turnAttemptId: input.attemptId,
    provider: servingProvider(modelStream.run)?.id ?? settings.openaiProvider,
    providerApi: servingProvider(modelStream.run)?.api ?? "responses",
    model: servingProductModelId(modelStream.run),
    latencyMode: turnExecutionPolicy.latencyMode,
    metricProvider: modelStream.streamProvider,
    externallyBilled: billingState.isExternallyBilledTurn,
    chargesOpenGeniCredits: billingState.chargesOpenGeniCredits,
    countsTowardTokenCap: billingState.countsTowardTokenCap,
    ...(billingState.isByokTurn !== undefined ? { byok: billingState.isByokTurn } : {}),
    servingCredentialId: providerTurn.effectiveCodexCredentialId,
    priorSessionCredentialId: providerTurn.priorSessionCodexCredentialId,
    subscriptionConnectionId: subscriptionCoreTurnOf(providerTurn)?.connectionId ?? null,
    emittedSourceKeys: emittedModelUsageSourceKeys,
    renewLease: () => leases.renewServing("model_usage"),
    leaseLost: leases.servingLost,
    leaseLostMessage: "Provider credential lease expired during the active turn",
    setLastInputTokens: setLastInputTokensFenced,
    completionEvents: () => fallbackProviderCompletionEvents(modelStream, sdkEvent),
    onCompletionCommitted: () => {
      modelStream.fallbackProviderRequestLifecycleStartedAt = null;
      attempt.providerRecoveryCount = 0;
    },
    onUsageCommitted: () => markUsageCommitted(),
    ...(responseLatencyFailure === undefined
      ? {
          checkpoint: async (persist) => {
            // The response's items commit with its usage (below), so
            // its history items commit there too: a reply is never
            // shown without being in conversation history. The SDK
            // adds them to its history only after this commit.
            const items = claimedResponseItems;
            if (items) await items.closed;
            return await historySink.reconcileConversationTruth({
              requireDurable: true,
              persist,
              responseItems: items?.streamedItems() ?? null,
            });
          },
        }
      : {}),
    contextContributions: eventing.companyBrainContextContributions,
    responseTiming: () => modelStream.streamTiming.completeResponse(),
    contextSummary: () => {
      const summary = modelStream.latestContextSummary;
      modelStream.latestContextSummary = null;
      return summary;
    },
    promptCacheRequest: () => {
      const request = modelStream.latestPromptCacheRequest;
      modelStream.latestPromptCacheRequest = null;
      return request;
    },
    processingResidency: servingProcessingResidency(modelStream.run),
    // A new response starts a new tool-call batch. Reset at the claim,
    // before any of this response's items are read.
    onClaimed: () => {
      modelStream.currentToolBatchCallIds = new Set<string>();
      modelStream.currentToolBatchCompletedCallIds = new Set<string>();
      // Items streamed before this claim belong to this response.
      const streamedBeforeClaim = modelStream.streamedResponseItems;
      modelStream.streamedResponseItems = null;
      if (!collectsResponseItems) return;
      closeResponseItems(modelStream);
      claimedResponseItems = createResponseItemBundle<
        { type: SessionEventType; payload: unknown },
        SessionEventMutation<"event">
      >();
      modelStream.openResponseItems = claimedResponseItems;
      if (streamedBeforeClaim) claimedResponseItems.streamed(streamedBeforeClaim);
      // Start writing the response's streamed text now; its items
      // follow it in the log.
      void eventing.batcher?.flush().catch(() => undefined);
    },
    ...(collectsResponseItems
      ? {
          responseItems: async () => {
            const items = claimedResponseItems;
            if (!items) return null;
            await items.closed;
            await eventing.batcher?.flush();
            const mutations = [...items.mutations];
            return {
              events: [...items.events],
              ...(mutations.length > 0
                ? {
                    mutate: async (tx, fence) => {
                      for (const mutate of mutations) {
                        if (!(await mutate(tx, fence))) return false;
                      }
                      return true;
                    },
                  }
                : {}),
              // Its receipts and created events are committed: the
              // calls may run.
              committed: () => {
                for (const callId of items.callIds)
                  modelStream.modelCallAdmission.toolCallDurable(callId);
              },
            } satisfies ResponseItemsCommit;
          },
        }
      : {}),
  });
  const settledEvent = sdkEvent;
  const settledStream = eventing.stream!;
  // Release once the response's usage, ledger and completion audit are
  // settled. The producer checks fresh admission before its next
  // request; a final response keeps the revision it ran under. The
  // response's history checkpoint finishes after the release: the next
  // request's dispatch checkpoint makes the history durable first.
  let admissionReleased = false;
  const releaseAdmission = () => {
    if (admissionReleased) return;
    admissionReleased = true;
    modelStream.modelCallAdmission.settle(settledEvent);
  };
  const settleResponse = async () => {
    const responseResult = await responseProcessing;
    if (responseResult.status === "processed") {
      await completeResponseSettlement(responseResult);
    }
    releaseAdmission();
  };
  const completeResponseSettlement = async (responseResult: { usageReported: boolean }) => {
    const responseUsageSettledAt = performance.now();
    recordModelStepPhase(observability, {
      provider: modelStream.streamProvider,
      phase: "response_usage",
      durationSeconds: (responseUsageSettledAt - responseSettlementStartedAt) / 1_000,
    });
    if (
      !modelStream.providerPublishesNativeRequestEvents &&
      modelStream.fallbackProviderRequestLifecycleStartedAt !== null
    ) {
      // Usage-bearing responses already committed completion with their
      // response checkpoint. Providers omitting usage retain an audit.
      if (!responseResult.usageReported)
        await publishFallbackProviderEvents(
          modelStream,
          fallbackProviderCompletionEvents(modelStream, settledEvent),
        );
      modelStream.fallbackProviderRequestLifecycleStartedAt = null;
      attempt.providerRecoveryCount = 0;
    }
    if (attempt.providerRecoveryObservation) {
      recordProviderRecoveryOutcome(observability, {
        route: attempt.modelMetricRoute,
        cause: attempt.providerRecoveryObservation.cause,
        outcome: "recovered",
        elapsedMs: Date.now() - attempt.providerRecoveryObservation.startedAt,
      });
      attempt.providerRecoveryObservation = undefined;
    }
    const rawStreamHistory = (settledStream.state as { history?: unknown[] }).history;
    if (Array.isArray(rawStreamHistory)) {
      // The completed image item is normally retained from its own
      // run-item event above. Scan once at the terminal response as
      // a compatibility backstop. Every history checkpoint (including
      // one a tool result may reach before this scan) retains images
      // itself before persisting, so provider bytes are never stored.
      // Never rescan history for every token delta.
      await media.retainNativeGeneratedImagesFromHistory(
        rawStreamHistory as Array<Record<string, unknown>>,
      );
    }
    modelStream.streamSawPerResponseUsage ||= responseResult.usageReported;
    releaseAdmission();
    // The next model request may already be in flight: this checkpoint
    // must never fail the settlement, which would abort that request
    // before its usage is recorded. It is best-effort; the next
    // request's dispatch checkpoint and every turn-ending checkpoint
    // require durable history and retry it.
    await historySink.reconcileConversationTruth().catch((error: unknown) => {
      console.error(
        "response history checkpoint failed; the next durable checkpoint retries it",
        safeErrorDiagnostic(error),
      );
    });
    const responseSettledAt = performance.now();
    recordModelStepPhase(observability, {
      provider: modelStream.streamProvider,
      phase: "response_history",
      durationSeconds: (responseSettledAt - responseUsageSettledAt) / 1_000,
    });
    recordModelStepPhase(observability, {
      provider: modelStream.streamProvider,
      phase: "response_settlement",
      durationSeconds: (responseSettledAt - responseSettlementStartedAt) / 1_000,
    });
    turnLifecycleMetricsFor(observability).progress({ attemptId: input.attemptId });
    modelCheckpointMemoryCollector.schedule(observability);
  };
  if (responseLatencyFailure !== undefined) {
    await responseProcessing;
    throw responseLatencyFailure;
  }
  if (settlesAlongsideResponseItems(sdkEvent)) {
    // The claim and its response-local resets ran synchronously above;
    // the rest settles alongside this response's items.
    const settled = settleResponse();
    const inFlight: ResponseSettlement = {
      settled,
      committed: Promise.race([usageCommitted, settled]),
      failed: settled.then(
        () => {
          if (modelStream.responseSettlement === inFlight) modelStream.responseSettlement = null;
          return new Promise<never>(() => undefined);
        },
        (error: unknown) => {
          // Stop the producer at once: no further tool or model call.
          modelStream.modelCallAdmission.fail(error);
          throw error;
        },
      ),
    };
    void inFlight.failed.catch(() => undefined);
    void inFlight.committed.catch(() => undefined);
    modelStream.responseSettlement = inFlight;
  } else {
    await settleResponse();
  }
}

/** Settles, records and publishes one event the SDK delivered. */
async function handleStreamEvent(
  modelStream: StreamAttempt,
  sdkEvent: RunStreamEvent,
  responseItems: CollectedResponseItems | null,
): Promise<void> {
  const { media } = modelStream.run.deps;
  if (sdkEvent.type === "raw_model_stream_event") {
    modelStream.openingToolLoadInFlight = isOpeningToolLoadResponse(sdkEvent.data);
    // The fallback holds opening events until this route can no longer
    // switch. Start the title alongside the rest of the response.
    if (!modelStream.openingToolLoadInFlight) startRoutedTitle(modelStream.run);
  }
  if (!modelStream.openingToolLoadInFlight) await settleFallbackProviderFirstByte(modelStream);
  const generatedImage = generatedImageFromSdkEvent(sdkEvent);
  if (isCompletedGeneratedImageSdkEvent(sdkEvent) && !generatedImage) {
    throw new Error("Completed native image item could not cross the retained-artifact boundary");
  }
  const generatedImageReceipt = generatedImage
    ? await media.retainNativeGeneratedImage(generatedImage)
    : null;
  await settleModelResponse(modelStream, sdkEvent);
  if (sdkEvent.type === "raw_model_stream_event" && isPreemptedModelResponse(sdkEvent.data)) {
    // A Steer cut this model request short. The SDK either ends the run
    // with the completed text or asks for another step, which admission
    // then hands over; both settle below as a handover.
    modelStream.run.steerHandover = true;
    modelStream.run.preemptedCutOffText += preemptedResponseCutOffText(sdkEvent.data);
  }
  const durableSdkEvent = generatedImageReceipt
    ? compactGeneratedImageSdkEvent(sdkEvent, generatedImageReceipt)
    : sdkEvent;
  await recordStreamEvent(modelStream, sdkEvent, durableSdkEvent, responseItems);
}

/** Waits for the response still settling, then records and publishes that the stream failed. */
async function reportStreamFailure(modelStream: StreamAttempt, error: unknown): Promise<void> {
  const {
    input,
    observability,
    cancellationSignal,
    runtimeCancellationSignal,
    dispatchId,
    attempt,
    billingState,
    eventing,
    activeSandboxBackend,
    groupBoxBackend,
    turnExecutionPolicy,
    turnTools,
  } = modelStream.run.deps;
  // A response still settling commits its usage before any failure is
  // published, with the items read so far; its own failure is the error
  // being handled here. Admission already failed, so none of its tools runs.
  closeResponseItems(modelStream);
  await modelStream.responseSettlement?.settled.catch(() => undefined);
  if (modelStream.fallbackProviderRequestLifecycleStartedAt !== null) {
    const failedAt = performance.now();
    const durationMs = Math.max(
      0,
      failedAt - modelStream.fallbackProviderRequestLifecycleStartedAt,
    );
    // The provider's own stream failed after it started answering and
    // before its terminal response (marked at the provider boundary by
    // observeProviderStream). A Stop, Pause or worker shutdown is ours,
    // never the provider failing.
    if (
      isProviderStreamFailure(error) &&
      !cancellationSignal?.aborted &&
      !runtimeCancellationSignal.aborted &&
      turnOperationCancellationFailure(error) === null
    ) {
      logProviderStreamFailure(observability, {
        correlationId: () =>
          turnExecutionTelemetryKey(input.workspaceId, input.sessionId, input.attemptId),
        provider: servingProvider(modelStream.run)?.id ?? modelStream.streamProvider,
        providerKind: servingProvider(modelStream.run)?.kind,
        model: servingProductModelId(modelStream.run),
        durationMs,
        ...(modelStream.fallbackProviderFirstByteAt !== null
          ? { msAfterFirstByte: Math.max(0, failedAt - modelStream.fallbackProviderFirstByteAt) }
          : {}),
        failureCode: () =>
          agentRunFailurePayload(error, { isCodexTurn: billingState.isCodexTurn }).code,
        error,
      });
    }
    modelStream.fallbackProviderRequestStartedAt = null;
    modelStream.fallbackProviderRequestLifecycleStartedAt = null;
    modelStream.fallbackProviderFirstByteAt = null;
    await publishFallbackProviderEvents(modelStream, [
      {
        type: "agent.model.request",
        occurredAt: new Date(),
        payload: {
          phase: "failed",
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
  if (
    !eventing.firstModelRequestPreparationRecorded &&
    eventing.firstModelRequestPreparationStartedAt !== null &&
    // Compaction needed before the first request is an expected step the
    // in-activity recovery below settles and then reopens; it is not a
    // preparation failure.
    !(findCompactionNeededError(error) && eventing.turnStartedPublished)
  ) {
    eventing.firstModelRequestPreparationRecorded = true;
    const durationMs = Math.max(
      0,
      performance.now() - eventing.firstModelRequestPreparationStartedAt,
    );
    recordTurnStartupPhase(observability, {
      phase: "model_request_preparation",
      provider: turnExecutionPolicy.providerId,
      backend: activeSandboxBackend ?? groupBoxBackend,
      outcome: "failed",
      durationSeconds: durationMs / 1_000,
      count: turnTools.length,
    });
    await eventing.publish!([
      {
        type: "turn.startup.phase.failed",
        payload: modelPreparationFailureEventPayload(error, durationMs),
      },
    ]);
  }
}

/** Records the whole stream's usage when no single response reported its own. */
async function recordAggregateUsage(modelStream: StreamAttempt): Promise<void> {
  const {
    input,
    settings,
    db,
    observability,
    billingState,
    eventing,
    providerTurn,
    leases,
    setLastInputTokensFenced,
    claimedModelUsageSourceKeys,
    emittedModelUsageSourceKeys,
    modelUsageDispatchId,
    turnExecutionPolicy,
  } = modelStream.run.deps;
  if (!modelStream.streamSawPerResponseUsage) {
    const aggregateUsage = eventing.stream!.state.usage;
    const normalizedAggregateUsage = normalizeModelCallUsage(aggregateUsage);
    const aggregatePolicyRevision = aggregateCreditPolicyRevision({
      responseRevisions: modelStream.responseCreditPolicyRevisions,
      lastAdmittedRevision: modelStream.run.creditPolicyRevision,
      chargesOpenGeniCredits: billingState.chargesOpenGeniCredits,
      totalTokens: normalizedAggregateUsage.totalTokens,
    });
    const aggregateInput = normalizedAggregateUsage.telemetry.inputTokens;
    const aggregateSourceKey = modelUsageSourceKey({
      responseId: null,
      dispatchId: modelUsageDispatchId,
      positionalKey: "aggregate",
    });
    if (!claimedModelUsageSourceKeys.has(aggregateSourceKey)) {
      claimedModelUsageSourceKeys.add(aggregateSourceKey);
      // The aggregate frame is only a billing fallback when no terminal
      // response exposed usage. It is not final-request context authority.
      const aggregateAccountCtx = modelCallAccountContext({
        servingCredentialId: providerTurn.effectiveCodexCredentialId,
        priorSessionCredentialId: providerTurn.priorSessionCodexCredentialId,
        isFirstCallOfTurn: true,
      });
      let aggregateAuthoritative = false;
      // The run's latest route (see servingRoute): the aggregate only stands
      // in when no response reported its own usage.
      const aggregateProvider = servingProvider(modelStream.run)?.id ?? settings.openaiProvider;
      const aggregateProviderApi = servingProvider(modelStream.run)?.api ?? "responses";
      const aggregateModel = servingProductModelId(modelStream.run);
      const aggregateProcessingResidency = servingProcessingResidency(modelStream.run);
      await recordCompletedModelCallBeforeOwnershipFences({
        renewLease: () => leases.renewServing("model_usage"),
        leaseLost: leases.servingLost,
        leaseLostMessage: "Provider credential lease expired during the active turn",
        recordUsage: async () => {
          const billing = await recordModelUsageAndDebitCredits(settings, db, {
            creditPolicyRevision: aggregatePolicyRevision,
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            sessionId: input.sessionId,
            turnId: modelStream.run.activeTurnId,
            turnAttemptId: input.attemptId,
            model: aggregateModel,
            externallyBilled: billingState.isExternallyBilledTurn,
            chargesOpenGeniCredits: billingState.chargesOpenGeniCredits,
            countsTowardTokenCap: billingState.countsTowardTokenCap,
            ...(billingState.isByokTurn !== undefined ? { byok: billingState.isByokTurn } : {}),
            usage: aggregateUsage,
            normalizedUsage: normalizedAggregateUsage,
            sourceKey: aggregateSourceKey,
            latencyMode: turnExecutionPolicy.latencyMode,
            observability,
            metricProvider: aggregateProvider,
          });
          aggregateAuthoritative = await emitModelCallUsage({
            observability,
            publish: eventing.publish,
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            sessionId: input.sessionId,
            turnId: modelStream.run.activeTurnId,
            provider: aggregateProvider,
            providerApi: aggregateProviderApi,
            model: aggregateModel,
            purpose: "main",
            sourceKey: aggregateSourceKey,
            usage: { usage: aggregateUsage },
            normalizedUsage: normalizedAggregateUsage,
            ...(billing ? { billingPath: billing.billingPath, billingSnapshot: billing } : {}),
            ...(billing?.upstreamProvider ? { upstreamProvider: billing.upstreamProvider } : {}),
            servingAccountHash: aggregateAccountCtx.servingAccountHash,
            accountChangedFromPrevCall: aggregateAccountCtx.accountChangedFromPrevCall,
            emittedSourceKeys: emittedModelUsageSourceKeys,
            processingResidency: aggregateProcessingResidency,
          });
          if (aggregateAuthoritative && billing) {
            const usageSource = await recordAuthoritativeModelCallFact({
              db,
              observability,
              accountId: input.accountId,
              workspaceId: input.workspaceId,
              sessionId: input.sessionId,
              turnId: modelStream.run.activeTurnId,
              turnAttemptId: input.attemptId,
              sourceKey: aggregateSourceKey,
              provider: aggregateProvider,
              providerApi: aggregateProviderApi,
              model: aggregateModel,
              billing,
              subscriptionConnectionId: subscriptionCoreTurnOf(providerTurn)?.connectionId ?? null,
              contextContributions: eventing.companyBrainContextContributions,
              processingResidency: aggregateProcessingResidency,
            });
            recordAuthoritativeModelUsageMetrics({
              observability,
              settings,
              provider: aggregateProvider,
              model: aggregateModel,
              externallyBilled: billingState.isExternallyBilledTurn,
              billing,
              usageSource,
            });
          }
          if (aggregateAuthoritative && aggregateInput !== null && aggregateInput > 0) {
            recordModelInputTokens(observability, modelStream.streamProvider, aggregateInput);
          }
        },
        recordAttemptSignals: async () => {
          if (!aggregateAuthoritative) return;
          // Stream aggregates can cover multiple requests and therefore
          // cannot identify the final request that compaction must bind.
          // They remain billing/telemetry fallback data only.
          modelStream.run.modelResponseState.contextSignal = null;
          await setLastInputTokensFenced(null);
        },
      });
    }
  }
}

/** Refuses a wait or goal completion that would leave a person's message unanswered. */
function guardWaitReplies(modelStream: StreamAttempt): void {
  const { input, db, eventing, turn } = modelStream.run.deps;
  const stream = eventing.stream!;
  eventing.inputWaitReplyGuard = async (request) => {
    if (request.kind === "goal_complete") {
      const decision = goalCompleteReplyDecision({
        refusalsSoFar: modelStream.run.goalCompleteReplyRefusals,
        toolCallCount: modelResponseClientToolCallCount(
          (stream.state as { _lastTurnResponse?: unknown })._lastTurnResponse,
        ),
      });
      if (typeof decision === "string") modelStream.run.goalCompleteReplyRefusals += 1;
      return decision;
    }
    const refusal = await inputWaitReplyRefusal({
      turn,
      refusalsSoFar: modelStream.run.inputWaitReplyRefusals,
      reply: request.reply,
      hasProgressUpdate: () =>
        modelResponseHasProgressUpdate(
          (stream.state as { _lastTurnResponse?: unknown })._lastTurnResponse,
        ),
      hasVisibleReply: async () =>
        Boolean(modelStream.run.latestAssistantMessageText?.trim()) ||
        modelResponseHasVisibleText(
          (stream.state as { _lastTurnResponse?: unknown })._lastTurnResponse,
        ) ||
        Boolean(
          (
            await latestDurableTurnMessageText(db, {
              workspaceId: input.workspaceId,
              sessionId: input.sessionId,
              turnId: turn.id,
            })
          )?.trim(),
        ),
    });
    if (refusal) modelStream.run.inputWaitReplyRefusals += 1;
    return refusal;
  };
}

/** Ends the turn waiting for a person when tool calls need a decision or an answer. */
async function settlePendingApprovals(
  modelStream: StreamAttempt,
): Promise<RunAgentTurnResult | undefined> {
  const {
    input,
    db,
    bus,
    runtime,
    runtimeCancellationSignal,
    control,
    attempt,
    eventing,
    providerTurn,
    historySink,
    claimedResult,
    finalizeTurnOpStreamOps,
  } = modelStream.run.deps;
  const codemodeWaiting = (
    await listTurnCodemodeApprovals(db, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      turnId: modelStream.run.activeTurnId,
    })
  ).filter((operation) => operation.state === "waiting_for_approval");
  // `gh` and Git requests the personal GitHub gateway held for a decision.
  const githubGatewayPending = (
    await listTurnGitHubGatewayApprovals(db, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      turnId: modelStream.run.activeTurnId,
    })
  )
    .filter((request) => request.status === "pending")
    .map(githubGatewayApproval);
  const programmaticPending = [
    ...codemodeWaiting.map(programmaticApproval),
    ...githubGatewayPending,
  ];
  if (eventing.stream!.interruptions.length > 0 || programmaticPending.length > 0) {
    await eventing.preparedTools?.inputWaitYield?.sealForSettlement(runtimeCancellationSignal);
    await historySink.reconcileConversationTruth({ requireDurable: true });
    const sdkApprovals = runtime.serializeApprovals(eventing.stream!.interruptions);
    const approvals = [...sdkApprovals, ...programmaticPending];
    // What the person is asked: Code Mode calls carry their stored call,
    // while the run state keeps their compact entries above.
    const requestedApprovals = [
      ...sdkApprovals,
      ...(await programmaticApprovalRequests(codemodeWaiting, (operation) =>
        readCodemodeToolCallCreated(db, operation),
      )),
      ...githubGatewayPending,
    ];
    const humanInputInterruptions =
      runtime.serializeHumanInputRequests?.(eventing.stream!.interruptions) ?? [];
    const interactionInterventionInterruptions =
      runtime.serializeInteractionInterventionRequests?.(eventing.stream!.interruptions) ?? [];
    const latestWorkspace = await getWorkspace(db, input.workspaceId);
    if (!latestWorkspace) throw new Error(`Workspace not found: ${input.workspaceId}`);
    assertWorkspaceHumanInputAllowed(
      resolveWorkspaceAgentHumanInputEnabled(latestWorkspace.settings),
      "interruption",
      humanInputInterruptions.length > 0,
    );
    const humanInputRequests = await Promise.all(
      humanInputInterruptions.map(async (interruption) => {
        const id = stableHumanInputRequestId(
          input.sessionId,
          modelStream.run.activeTurnId,
          interruption.toolCallId,
        );
        const existing = await getSessionHumanInputRequest(
          db,
          input.workspaceId,
          input.sessionId,
          id,
        );
        if (existing && existing.status !== "pending") {
          throw new Error(`Settled human-input request ${id} reappeared as an interruption`);
        }
        const expiresAt = existing?.expiresAt
          ? new Date(existing.expiresAt)
          : interruption.input.expiresInSeconds
            ? new Date(Date.now() + interruption.input.expiresInSeconds * 1000)
            : null;
        return {
          id,
          toolCallId: interruption.toolCallId,
          questions: interruption.input.questions,
          allowSkip: interruption.input.allowSkip,
          expiresAt,
          isNew: existing === null,
        };
      }),
    );
    const requestEvents = humanInputRequests
      .filter((request) => request.isNew)
      .map((request) => ({
        type: "session.humanInput.requested" as const,
        payload: {
          request: {
            id: request.id,
            questions: request.questions,
            allowSkip: request.allowSkip,
            expiresAt: request.expiresAt?.toISOString() ?? null,
          },
        },
      }));
    const interactionInterventionRequests = await interactionInterventionRequestsForPause({
      sessionId: input.sessionId,
      turnId: modelStream.run.activeTurnId,
      calls: interactionInterventionInterruptions,
      readTarget: eventing.interactionRequestTargetReader,
    });
    const pendingApprovals = [
      ...approvals,
      ...interactionInterventionInterruptions.map((interruption) => interruption.approval),
    ];
    const suffixMembers = extractOpenSuffixFromRunState(eventing.stream!.state);
    const interruptionCallIds = interruptionCallIdsFromPause({
      humanInputRequests,
      interactionInterventionRequests,
      pendingApprovals: [
        ...sdkApprovals,
        ...interactionInterventionInterruptions.map((interruption) => interruption.approval),
      ],
    });
    assertOpenSuffixResumable(suffixMembers, interruptionCallIds);
    const suffixByCallId = new Map(suffixMembers.map((member) => [member.callId, member]));
    // A call its MCP server paused with a question keeps that question
    // (with the server's state) so a later attempt can retry it answered.
    const mcpInputRequests = new Map<string, Record<string, unknown>>();
    for (const interruption of eventing.stream!.interruptions) {
      const request = mcpInputRequestOf(interruption);
      const callId = approvalIdentifier(interruption);
      if (request && callId) mcpInputRequests.set(callId, request);
    }
    const attached =
      interruptionCallIds.length === 0
        ? { accepted: true }
        : await attachOpenSuffixToPendingToolCalls(db, {
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            sessionId: input.sessionId,
            turnId: modelStream.run.activeTurnId,
            executionGeneration: attempt.executionGeneration,
            attemptId: input.attemptId,
            members: interruptionCallIds.map((callId) => {
              const member = suffixByCallId.get(callId)!;
              return {
                callId,
                interruptionKind: interruptionKindForCallItem(
                  member.callItem as Record<string, unknown>,
                ),
                reasoningItems: member.reasoningItems as Array<Record<string, unknown>>,
                ...(mcpInputRequests.has(callId)
                  ? { mcpInputRequest: mcpInputRequests.get(callId)! }
                  : {}),
              };
            }),
          });
    if (!attached.accepted) {
      return claimedResult({ status: "cancelled" });
    }
    // History plus the exact approval suffix now own the complete response.
    await subscriptionCoreTurnOf(providerTurn)?.requests?.checkpoint();
    await finishParallelSessionTitle(modelStream.run);
    // What each approval's card asks, so the inbox and the phone push say
    // it too. Presentation only; without it they keep the tool's label.
    const reviewTitles = await (async () =>
      await approvalReviewTitles(db, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        turnId: modelStream.run.activeTurnId,
        approvalIds: requestedApprovals.flatMap((approval) => {
          const id = approvalCallId(approval);
          return id ? [id] : [];
        }),
      }))().catch(() => new Map<string, string>());
    // Held task-usage receipts are durable before the attempt waits on a
    // person (the resume may run in another worker process).
    await flushHeldSessionUsageReceipts(db, input.sessionId);
    if (
      !(await eventing.settle!({
        events: [
          ...requestEvents,
          ...(requestedApprovals.length > 0
            ? [
                {
                  type: "session.requiresAction" as const,
                  payload: {
                    approvals: requestedApprovals.map((approval) =>
                      withPublicApprovalFields(
                        withApprovalDisplayTitle(
                          withAppActionApprovalTitle(
                            withApprovalReviewTitle(
                              withMcpToolDisplayMetadata(
                                eventing.preparedTools?.mcpServers ?? [],
                                approval,
                              ),
                              reviewTitles,
                            ),
                            {
                              workspaceId: input.workspaceId,
                              sessionId: input.sessionId,
                              settings: eventing.modelRunSettings,
                              cards: eventing.appActionApprovalCards,
                            },
                          ),
                        ),
                      ),
                    ),
                  },
                },
              ]
            : []),
          {
            type: "session.status.changed",
            payload: { status: "requires_action" },
          },
        ],
        turnStatus: "requires_action",
        sessionStatus: "requires_action",
        activeTurnId: modelStream.run.activeTurnId,
        runState: {
          serializedRunState: OPEN_SUFFIX_RUN_STATE_BLOB,
          pendingApprovals,
          humanInputRequests: humanInputRequests.map(({ isNew: _isNew, ...request }) => request),
          interactionInterventionRequests,
        },
      }))
    ) {
      return claimedResult({ status: "cancelled" });
    }
    await observeOpenedInteractionRequests(modelStream.run, interactionInterventionInterruptions);
    // The interruption and its preceding tool results are now durable.
    await finalizeTurnOpStreamOps();
    // A Steer that was waiting for this turn's next model step would
    // otherwise wait behind the approval or question: it replaces the
    // wait now, as it would if it had arrived after the wait began.
    if (
      await handOverWaitToSteer(db, bus, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        turnId: modelStream.run.activeTurnId,
      })
    ) {
      control.turnMetricOutcome = "cancelled";
      control.activityStatus = "idle";
      return claimedResult({ status: "idle" });
    }
    control.activityStatus = "requires_action";
    return claimedResult({ status: "requires_action" });
  }
  return undefined;
}

/** Ends the turn at this model step so the waiting Steer runs next. */
async function handOverToSteer(
  modelStream: StreamAttempt,
): Promise<RunAgentTurnResult | "resume_after_withdrawn_handover"> {
  const {
    input,
    db,
    observability,
    runtimeCancellationSignal,
    control,
    eventing,
    providerTurn,
    historySink,
    claimedResult,
    finalizeTurnOpStreamOps,
  } = modelStream.run.deps;
  // Model-call admission found a Steer waiting for this turn and ended
  // the stream before the next request left the worker. Every event of
  // the completed step was consumed above. Hand over at this boundary:
  // the turn ends `superseded`, and the Steer runs next on the same,
  // unchanged history.
  // The replacement waits for every step below; a slow handover is
  // logged with where it spent its time.
  const handoverTiming = createPhaseTimer();
  let handoverOutcome = "failed";
  const settled = await (async () => {
    try {
      await historySink.reconcileConversationTruth({ requireDurable: true });
      handoverTiming.mark("reconcileMs");
      await subscriptionCoreTurnOf(providerTurn)?.requests?.checkpoint();
      handoverTiming.mark("checkpointMs");
      await finalizeTurnOpStreamOps();
      handoverTiming.mark("streamOpsMs");
      await finishParallelSessionTitle(modelStream.run);
      handoverTiming.mark("titleMs");
      await flushHeldSessionUsageReceipts(db, input.sessionId);
      handoverTiming.mark("usageReceiptsMs");
      const result = await eventing.settle!({
        events: [
          {
            type: "turn.superseded",
            payload: {
              reason: "steer",
              atModelStep: true,
              ...(modelStream.run.preemptedCutOffText
                ? { cutOffText: modelStream.run.preemptedCutOffText }
                : {}),
            },
          },
          { type: "session.status.changed", payload: { status: "queued" } },
        ],
        turnStatus: "superseded",
        sessionStatus: "queued",
        activeTurnId: null,
        requirePendingSteer: true,
      });
      handoverTiming.mark("settleMs");
      handoverOutcome =
        result === "pending_steer_withdrawn" ? result : result ? "superseded" : "stale";
      return result;
    } finally {
      // Also when a step throws: a slow failed handover still delays the Steer.
      const totalMs = handoverTiming.elapsedMs();
      if (totalMs >= SLOW_TURN_SETTLEMENT_MS) {
        observability.warn("slow Steer handover", {
          sessionId: input.sessionId,
          turnId: modelStream.run.activeTurnId,
          attemptId: input.attemptId,
          outcome: handoverOutcome,
          ...handoverTiming.phases(),
          totalMs,
        });
      }
    }
  })();
  if (settled === "pending_steer_withdrawn") {
    // The Steer was withdrawn or claimed in between. Keep working:
    // rebuild the input from the durable history and resume sampling.
    modelStream.run.preemptedCutOffText = "";
    modelStream.run.steerWatch?.rearm();
    await prepareRunAttemptInput(modelStream.run);
    return "resume_after_withdrawn_handover";
  }
  if (!settled) return claimedResult({ status: "cancelled" });
  await eventing.preparedTools?.inputWaitYield?.sealForSettlement(runtimeCancellationSignal);
  // Metrics group user-directed supersession with cancellation; the
  // durable turn outcome remains the precise `superseded` truth.
  control.turnMetricOutcome = "cancelled";
  control.activityStatus = "idle";
  return claimedResult({ status: "idle" });
}

/** Adds the waiting `add_or_send` messages to the history and continues the same turn. */
async function takeInAdditions(modelStream: StreamAttempt): Promise<"resume_after_turn_addition"> {
  const {
    input,
    db,
    bus,
    observability,
    attempt,
    providerTurn,
    historySink,
    finalizeTurnOpStreamOps,
  } = modelStream.run.deps;
  // Model-call admission found messages sent with `add_or_send` waiting
  // for this turn and ended the stream before the next request left the
  // worker; every event of the completed step was consumed above. Make
  // the step durable as the Steer handover does, then append the messages
  // after it (the cached prefix is unchanged) and continue the same turn.
  // Its approvals, questions and status are untouched.
  await historySink.reconcileConversationTruth({ requireDurable: true });
  await subscriptionCoreTurnOf(providerTurn)?.requests?.checkpoint();
  await finalizeTurnOpStreamOps();
  await flushHeldSessionUsageReceipts(db, input.sessionId);
  const taken = await absorbPendingTurnAdditions(db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    turnId: modelStream.run.activeTurnId,
    executionGeneration: attempt.executionGeneration,
    attemptId: input.attemptId,
  });
  if (taken.fenced) throw new TurnAttemptFencedError("turn ended before adding a message");
  if (taken.absorbed === 0) modelStream.run.skipNextAdditionRead = true;
  // Live readers (the queue, the chat and callers following the message's
  // own turn) learn now that it joined this turn. The events are durable,
  // so a failed publish is caught up by their next read.
  if (bus && taken.eventIds.length > 0) {
    try {
      const events = (
        await Promise.all(
          taken.eventIds.map((eventId) => getSessionEvent(db, input.workspaceId, eventId)),
        )
      ).filter((event): event is SessionEvent => Boolean(event));
      await publishDurableSessionEvents(bus, input.workspaceId, input.sessionId, events);
    } catch (error) {
      observability.warn("turn addition event publish failed", {
        ...safeErrorDiagnostic(error),
        errorClass: "TurnAdditionEventPublishError",
        errorCode: "turn_addition_event_publish_failed",
        origin: "worker",
      });
    }
  }
  await prepareRunAttemptInput(modelStream.run);
  return "resume_after_turn_addition";
}

/** Ends an answered or waiting turn, or asks once more for an answer that is missing. */
async function completeTurn(
  modelStream: StreamAttempt,
): Promise<RunAgentTurnResult | "reply_nudge"> {
  const {
    input,
    settings,
    db,
    observability,
    runtimeCancellationSignal,
    control,
    attempt,
    billingState,
    eventing,
    providerTurn,
    historySink,
    claimedResult,
    finalizeTurnOpStreamOps,
    turn,
  } = modelStream.run.deps;
  // A goal completion that carried a reply ends the turn at the tool
  // boundary like a wait, but that reply is the turn's final answer: it
  // settles exactly like an answered turn, never as a wait.
  // So does a turn the harness stopped because its tool calls kept
  // failing: its notice is the final answer. An active goal keeps going on
  // its paced continuations, and pauses only when this is the
  // TOOL_FAILURE_STOP_GOAL_PAUSE_TURNS-th stopped turn in a row.
  const toolFailureStop =
    eventing.preparedTools?.inputWaitYield?.yielded === true
      ? eventing.preparedTools.inputWaitYield.toolFailureStop
      : null;
  const completionReply = toolFailureStop
    ? toolFailureStopMessage(toolFailureStop, {
        suggestAnotherModel: billingState.isByokTurn === true,
      })
    : eventing.preparedTools?.inputWaitYield?.yielded === true
      ? (eventing.preparedTools.inputWaitYield.finalReply ?? null)
      : null;
  if (toolFailureStop) {
    observability.warn("turn stopped after repeated failing tool calls", {
      sessionId: input.sessionId,
      turnId: modelStream.run.activeTurnId,
      tool: toolFailureStop.toolName,
      rule: toolFailureStop.rule,
      failures: toolFailureStop.failures,
    });
  }
  const pauseGoalForToolFailures =
    toolFailureStop !== null &&
    (await countLatestTurnsWithMessagePrefix(db, {
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      excludeTurnId: modelStream.run.activeTurnId,
      messageIdPrefix: TOOL_FAILURE_STOP_MESSAGE_ID,
      limit: TOOL_FAILURE_STOP_GOAL_PAUSE_TURNS - 1,
      sinceGoalActivated: true,
    }).catch(() => 0)) >=
      TOOL_FAILURE_STOP_GOAL_PAUSE_TURNS - 1;
  const inputWaitYielded =
    eventing.preparedTools?.inputWaitYield?.yielded === true && completionReply === null;
  const streamFinalOutput =
    completionReply ??
    String(requireAgentStreamFinalOutput(eventing.stream!.finalOutput, inputWaitYielded));
  // A copied web-search record is not a reply: treat it as empty so the
  // turn asks for a real answer instead of publishing the copy.
  const suppressedEcho =
    completionReply === null && isHostedSearchEvidenceEchoText(streamFinalOutput);
  const finalOutput = suppressedEcho ? "" : streamFinalOutput;
  const durableReplyFacts =
    !inputWaitYielded && finalOutput.trim().length === 0
      ? await sessionTurnFinalReplyFacts(
          db,
          input.workspaceId,
          input.sessionId,
          modelStream.run.activeTurnId,
        )
      : { toolsExecuted: false, completedGoal: false };
  let emptyFinalReply = false;
  if (
    needsFinalReply({
      output: finalOutput,
      inputWaitYielded:
        inputWaitYielded || eventing.preparedTools?.inputWaitYield?.requested === true,
      interrupted: false, // interruption settlement returned above
      maintenance: turn.source === "compaction",
      toolsExecuted:
        modelStream.run.toolsExecuted ||
        modelStream.run.finalReplyNudged ||
        durableReplyFacts.toolsExecuted,
      completedGoal: durableReplyFacts.completedGoal,
      suppressedEcho,
      contentlessResponse: modelStream.run.contentlessResponseHandover,
    })
  ) {
    await historySink.reconcileConversationTruth({ requireDurable: true });
    await subscriptionCoreTurnOf(providerTurn)?.requests?.checkpoint();
    // Consult retained truth, including inactive compacted rows, so an
    // attempt replacement or compaction cannot spend this bound again.
    if (
      modelStream.run.finalReplyNudged ||
      (await sessionTurnHasFinalReplyNudge(
        db,
        input.workspaceId,
        input.sessionId,
        modelStream.run.activeTurnId,
        finalReplyNudge(modelStream.run.activeTurnId).content[0]!.text,
      ))
    ) {
      // A second empty response is a delivery-quality notice, not failed
      // execution: preserve goal continuation and later machine-input wakes.
      emptyFinalReply = true;
    } else {
      const appended = await appendSessionHistoryItems(db, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        turnId: modelStream.run.activeTurnId,
        expectedExecutionGeneration: attempt.executionGeneration,
        expectedAttemptId: input.attemptId,
        items: [
          {
            position: await nextSessionHistoryPosition(db, input.workspaceId, input.sessionId),
            item: finalReplyNudge(modelStream.run.activeTurnId),
          },
        ],
      });
      if (!appended) throw new TurnAttemptFencedError("turn ended before final reply handoff");
      modelStream.run.finalReplyNudged = true;
      await prepareRunAttemptInput(modelStream.run);
      return "reply_nudge";
    }
  }
  await eventing.preparedTools?.inputWaitYield?.sealForSettlement(runtimeCancellationSignal);
  // The final output is the newest message this stream completed, already
  // durable with its provider identity and phase. A phase-less settlement
  // copy is published only when this stream did not complete that text.
  const finalOutputAlreadyCompleted = modelStream.latestStreamedAssistantText === finalOutput;
  // A wait ends the turn with empty output; a human's message still gets
  // its answer recorded for unread attention and Slack. A wait's own
  // `reply` argument is that answer verbatim, shown as the agent's message.
  const waitReply = eventing.preparedTools?.inputWaitYield?.reply ?? null;
  const waitReplyMessage = inputWaitReplyMessage({
    waitAccepted: inputWaitYielded,
    waitReply,
    latestAssistantMessageText: modelStream.run.latestAssistantMessageText,
    attemptId: input.attemptId,
  });
  const reply = await inputWaitReply({
    inputWaitYielded,
    waitReply,
    turn,
    latestAssistantMessageText: modelStream.run.latestAssistantMessageText,
    readLatestDurableTurnMessage: async () =>
      await latestDurableTurnMessageText(db, {
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        turnId: turn.id,
      }),
  });
  await historySink.reconcileConversationTruth({ requireDurable: true });
  // The harness's notice ends a stopped turn in history too, so the model's
  // next turn sees how this one ended.
  if (toolFailureStop) {
    const [last] = await getSessionTurnHistoryTail(db, {
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      turnId: modelStream.run.activeTurnId,
      limit: 1,
    });
    if (!isToolFailureStopHistoryItem(last, finalOutput)) {
      const appended = await appendSessionHistoryItems(db, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        turnId: modelStream.run.activeTurnId,
        expectedExecutionGeneration: attempt.executionGeneration,
        expectedAttemptId: input.attemptId,
        items: [
          {
            position: await nextSessionHistoryPosition(db, input.workspaceId, input.sessionId),
            item: toolFailureStopHistoryItem(finalOutput),
          },
        ],
      });
      if (!appended) return claimedResult({ status: "cancelled" });
    }
  }
  // Op-stream durability fence: the tool outputs are now durably in the
  // history store (a redispatch would NOT re-execute them), so this
  // turn's settled ops may advance their acked frontier — journal persist
  // then wire final ack (licensing the runner to GC its retained
  // frames). Best-effort: a miss leaves the runner's retention TTL to
  // reap, never fails a completed turn.
  await subscriptionCoreTurnOf(providerTurn)?.requests?.checkpoint();
  await finalizeTurnOpStreamOps();
  await finishParallelSessionTitle(modelStream.run);
  // Every task-usage receipt held after a failed write is durable before
  // the turn completes (a persistent failure enters DB-only recovery).
  await flushHeldSessionUsageReceipts(db, input.sessionId);
  if (
    !(await eventing.settle!({
      events: [
        ...(inputWaitYielded || finalOutputAlreadyCompleted
          ? []
          : [
              {
                type: "agent.message.completed" as const,
                payload:
                  completionReply === null
                    ? { text: finalOutput }
                    : toolFailureStop
                      ? toolFailureStopReplyMessage(finalOutput, input.attemptId)
                      : goalCompleteReplyMessage(finalOutput, input.attemptId),
              },
            ]),
        ...(waitReplyMessage
          ? [{ type: "agent.message.completed" as const, payload: waitReplyMessage }]
          : []),
        {
          type: "turn.completed",
          payload: {
            output: finalOutput,
            ...(reply === null ? {} : { reply }),
            ...(emptyFinalReply ? { emptyFinalReply: true } : {}),
          },
        },
        { type: "session.status.changed", payload: { status: "idle" } },
      ],
      turnStatus: "completed",
      sessionStatus: "idle",
      activeTurnId: null,
      // A live voice call hears the wait's reply from any turn, including
      // one that placed the call: `reply` above is recorded only for a turn
      // that answers a person's message.
      ...(inputWaitYielded && waitReply?.trim() ? { inputWaitReply: waitReply } : {}),
      ...(pauseGoalForToolFailures
        ? {
            allowanceGoalPause: {
              reason: CONTINUATION_FAILED_GOAL_PAUSED_REASON,
              rationale: goalContinuationFailedRationale(
                { error: finalOutput },
                { sessionFailed: false },
              ),
            },
          }
        : {}),
    }))
  ) {
    return claimedResult({ status: "cancelled" });
  }
  control.turnMetricOutcome = "completed";
  await recordUsageEvent(db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    eventType: "agent_run.completed",
    quantity: 1,
    unit: "run",
    sourceResourceType: "session_turn",
    sourceResourceId: modelStream.run.activeTurnId,
    sessionId: input.sessionId,
    turnId: modelStream.run.activeTurnId,
    turnAttemptId: input.attemptId,
    idempotencyKey: `usage:agent_run.completed:${modelStream.run.activeTurnId}`,
  });
  // The turn is durably complete. If it left the session at the automatic
  // threshold, ask for the checkpoint now: this workflow's next work peek
  // claims it as standalone maintenance while the prompt cache is warm,
  // instead of the person's next message waiting for it. Best effort.
  await requestIdleCompactionAfterCompletedTurn({
    db,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    turnId: modelStream.run.activeTurnId,
    enabled: settings.idleContextCompactionEnabled,
    turn: { source: turn.source ?? "", initiatorKind: turn.initiator.kind },
    thresholdTokens: compactionThresholdTokens(eventing.modelRunSettings),
    automaticCompactionDeferred: modelStream.run.automaticCompaction.deferredAtLastCheck,
    logger: observability,
  });
  control.activityStatus = "idle";
  return claimedResult({ status: "idle" });
}

async function runStreamAttempt(
  run: TurnStream,
  options: {
    requireTerminalModelResponse: boolean;
  },
): Promise<
  | RunAgentTurnResult
  | "reply_nudge"
  | "resume_after_withdrawn_handover"
  | "resume_after_turn_addition"
> {
  const {
    observability,
    cancellationSignal,
    runtimeCancellationSignal,
    activityContext,
    billingState,
    eventing,
    leases,
    throwIfWorkerShuttingDown,
    throwIfTurnCancelled,
    withProviderRequestContext,
  } = run.deps;

  await openStreamAttempt(run, options);
  eventing.batcher = null;
  throwIfWorkerShuttingDown();
  throwIfTurnCancelled();
  const modelStream = new StreamAttempt(run);

  eventing.enterModelRequestStage = (stage) => enterModelRequestStage(modelStream, stage);

  if (billingState.isCodexTurn) {
    leases.codex.assertUsable();
  } else if (leases.codex.lost) {
    throw new Error("Codex credential lease expired before the model run");
  }
  if (leases.xai.lost) {
    throw new Error("xAI credential lease expired before the model run");
  }
  if (billingState.isAntigravityTurn) leases.antigravity.assertUsable();
  try {
    eventing.stream = await withProviderRequestContext(() => runStreamOnce(modelStream));
    guardWaitReplies(modelStream);
  } catch (error) {
    modelStream.modelCallAdmission.fail(error);
    modelStream.modelCallAdmission.close();
    throw error;
  }
  eventing.batcher = createRuntimeBatcher<SessionEventMutation<"event">>(
    async (events, mutations = []) => {
      await eventing.publish!(
        events,
        false,
        mutations.length === 0
          ? undefined
          : async (tx, fence) => {
              for (const mutate of mutations) {
                if (!(await mutate(tx, fence))) return false;
              }
              return true;
            },
      );
    },
    {
      onFlush: ({ events, durationSeconds }) =>
        recordBatchFlush(observability, { events, durationSeconds }),
    },
  );

  modelStream.streamBootstrapStartedAt = performance.now();

  const sdkIterator = eventing.stream.toStream()[Symbol.asyncIterator]();
  let iterator: AsyncIterator<RunStreamEvent> = sdkIterator;
  const closeStreamWaitAdmission = eventing.preparedTools?.inputWaitYield?.captureStreamClose();
  let streamDone = false;

  try {
    while (true) {
      const read = nextStreamEvent(iterator, activityContext);
      // A settlement failure ends the attempt now, as when it was awaited
      // inline, rather than after the response's tools finish. The read it
      // abandons may still reject; that rejection is already handled.
      if (modelStream.responseSettlement) void read.catch(() => undefined);
      let next: IteratorResult<RunStreamEvent>;
      try {
        next = await (modelStream.responseSettlement
          ? Promise.race([read, modelStream.responseSettlement.failed])
          : read);
      } catch (error) {
        if (
          iterator !== sdkIterator ||
          !(error instanceof ToolCallError) ||
          error.state !== eventing.stream.state ||
          error !== eventing.stream.error
        ) {
          throw error;
        }
        iterator = completedPeersBeforeFailure(
          error,
          modelStream.currentToolBatchCallIds,
          modelStream.currentToolBatchCompletedCallIds,
        );
        continue;
      }
      recordStreamBootstrap(modelStream);
      if (next.done) {
        closeResponseItems(modelStream);
        await awaitResponseSettlement(modelStream);
        streamDone = true;
        break;
      }
      // An item of the response whose usage is being prepared commits with
      // that usage. Anything else ends the response's items first.
      const sdkEvent = next.value;
      const responseItems =
        modelStream.openResponseItems?.isOpen() && responseSettlementOverlaps(sdkEvent)
          ? modelStream.openResponseItems
          : null;
      if (!responseItems) closeResponseItems(modelStream);
      if (modelStream.responseSettlement && !responseSettlementOverlaps(sdkEvent)) {
        if (followsResponseUsageCommit(sdkEvent)) await modelStream.responseSettlement.committed;
        else await awaitResponseSettlement(modelStream);
      }
      await handleStreamEvent(modelStream, sdkEvent, responseItems);
    }
  } catch (error) {
    modelStream.modelCallAdmission.fail(error);
    // Event processing can fail while SDK completion is still pending.
    // Close this stream before any failure publication; a legitimate
    // compaction retry may start a new, independently fenced generation.
    closeStreamWaitAdmission?.();
    await reportStreamFailure(modelStream, error);
    throw error;
  } finally {
    modelStream.modelCallAdmission.close();
    if (!streamDone) {
      // ReadableStream cancellation synchronously trips the Agents SDK's
      // abort controller, but its returned promise may wait for an
      // uncooperative provider producer. Once this attempt is fenced,
      // awaiting that provider-side cleanup pins the Temporal activity
      // (and therefore Pause) even though every late write is already
      // rejected. Start cancellation and detach only its cleanup wait;
      // the SDK abort signal stops the producer and the durable attempt
      // fence remains the authority for every callback that arrives late.
      void iterator.return?.().catch(() => undefined);
    }
  }
  await assertSuccessfulAgentStreamCompletion({
    batcherFlush: eventing.batcher.flush(),
    stream: eventing.stream,
    temporalCancellationSignal: cancellationSignal,
    runtimeCancellationSignal,
  });
  // SDK handover preserves queued events; only compact once their outputs
  // and receipts have crossed the ordinary durable publication boundary.
  if (modelStream.compactionHandover) throw modelStream.compactionHandover;
  // External Codemode stays reachable until finalization. Close wait
  // admission before any terminal output/history decision, and drain an
  // already-admitted wait before consulting the actual runner-yield latch.
  // Drain trusted receipts before deciding whether an empty stream may need
  // a handoff. Do not terminally seal the attempt until that decision: the
  // one same-turn stream still uses the ordinary input-wait admission gate.
  await eventing.preparedTools?.inputWaitYield?.drainForHandoff(runtimeCancellationSignal);
  if (
    options.requireTerminalModelResponse &&
    !eventing.preparedTools?.inputWaitYield?.yielded &&
    // A handover to a Steer deliberately ends this stream before its
    // first request; it is settled below, not recovered. So does taking in
    // an added message.
    !run.steerHandover &&
    !run.additionHandover &&
    eventing.stream.interruptions.length === 0 &&
    run.modelResponseState.responseCount === modelStream.responseCountBeforeStream
  ) {
    // A fresh post-compaction stream may be returned already cancelled by
    // the SDK/runtime without yielding an event or terminal response. That
    // is not a completed logical turn: accepting finalOutput's undefined ->
    // empty-string fallback would release the queue and start newer user
    // work. Cancellation retains priority; otherwise checkpoint and recover
    // this exact turn from the durable compacted history. An actual runtime
    // wait yield deliberately needs no subsequent provider response.
    throwIfWorkerShuttingDown();
    throwIfTurnCancelled();
    throw new PostCompactionContinuationEmptyError();
  }
  assertAgentStreamNotCancelled(eventing.stream.cancelled);
  await recordAggregateUsage(modelStream);
  const settlePendingApprovalsResult = await settlePendingApprovals(modelStream);
  if (settlePendingApprovalsResult) return settlePendingApprovalsResult;

  if (run.steerHandover) {
    return await handOverToSteer(modelStream);
  }
  if (run.additionHandover) {
    return await takeInAdditions(modelStream);
  }
  return await completeTurn(modelStream);
}

export async function runTurnStreamAttempt(
  deps: TurnStreamAttemptDeps,
): Promise<RunAgentTurnResult> {
  const {
    input,
    settings,
    db,
    bus,
    runtime,
    observability,
    startSessionTitleWorkflow,
    cancellationSignal,
    runtimeCancellationSignal,
    control,
    attempt,
    billingState,
    eventing,
    providerTurn,
    historySink,
    claimedResult,
    flushRuntimeBatcher,
    withSessionTitleProviderRequestContext,
    publishCompactionLiveEvents,
    turnExecutionPolicy,
    turn,
    trigger,
    humanInputResume,
    attachPendingUpdatesAfterOpenSuffix,
    agent,
    resolvedModel,
    runSettings,
    generateSessionTitleInParallel,
    sessionTitlePrompt,
    sessionTitleInstructions,
    settleDeferredSteerAfterCompaction,
  } = deps;

  const run = new TurnStream(deps);

  // Recover committed waits/results before any model dispatch, including crash replacement.
  // A new attempt uses its own signed caller; origin provenance never changes.
  // Join-on-use: lazy MCP preparation is awaited only when stored work must resume.
  const codemodeOperations = await CodemodeAttemptDispatcher.resumeApproved(
    db,
    {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      turnId: run.activeTurnId,
      attemptId: input.attemptId,
      executionGeneration: attempt.executionGeneration,
    },
    `sandbox:${input.attemptId}`,
    trigger.type === "user.approvalDecision"
      ? (trigger.payload as { approvalId: string }).approvalId
      : undefined,
    async () => {
      eventing.preparedTools?.startDeferredPreparation?.();
      await eventing.toolPreparationReady;
      return eventing.codemodeDispatcher;
    },
  );
  const gatewayRequests = await listTurnGitHubGatewayApprovals(db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    turnId: run.activeTurnId,
  });
  run.codemodeContinuationNote =
    [
      programmaticContinuationNote(codemodeOperations),
      githubGatewayContinuationNote(gatewayRequests),
    ]
      .filter((note): note is string => Boolean(note))
      .join("\n\n") || undefined;
  const triggerApprovalId =
    trigger.type === "user.approvalDecision"
      ? (trigger.payload as { approvalId?: unknown }).approvalId
      : undefined;
  run.programmaticApprovalAcknowledged =
    trigger.type === "user.approvalDecision" &&
    (codemodeOperations.some((operation) => operation.operationId === triggerApprovalId) ||
      isGitHubGatewayApprovalId(triggerApprovalId));
  const pendingProgrammaticApprovals = [
    ...codemodeOperations
      .filter((operation) => operation.state === "waiting_for_approval")
      .map(programmaticApproval),
    ...gatewayRequests.filter((request) => request.status === "pending").map(githubGatewayApproval),
  ];
  const requestedProgrammaticApprovals = [
    ...(await programmaticApprovalRequests(codemodeOperations, (operation) =>
      readCodemodeToolCallCreated(db, operation),
    )),
    ...gatewayRequests.filter((request) => request.status === "pending").map(githubGatewayApproval),
  ];
  const openSuffixResume = await settleOpenSuffixResumeIfNeeded({
    additionalApprovals: pendingProgrammaticApprovals,
    additionalApprovalRequests: requestedProgrammaticApprovals,
    db,
    agent,
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    turnId: run.activeTurnId,
    executionGeneration: attempt.executionGeneration,
    attemptId: input.attemptId,
    trigger,
    humanInputResume,
    modelToolOutputTruncationTokens: eventing.modelRunSettings.modelToolOutputTruncationTokens,
    settle: eventing.settle!,
    publish: eventing.publish,
    interactionRequests: {
      build: async (calls) =>
        await interactionInterventionRequestsForPause({
          sessionId: input.sessionId,
          turnId: run.activeTurnId,
          calls,
          readTarget: eventing.interactionRequestTargetReader,
        }),
      recorded: (calls) => observeOpenedInteractionRequests(run, calls),
    },
  });
  if (openSuffixResume.action === "cancelled") {
    return claimedResult({ status: "cancelled" });
  }
  if (openSuffixResume.action === "requires_action") {
    control.activityStatus = "requires_action";
    return claimedResult({ status: "requires_action" });
  }
  if (
    !(await attachPendingUpdatesBeforePreparingModelInput({
      shouldAttach:
        trigger.type === "user.approvalDecision" || trigger.type === "user.humanInputResponse",
      attachPendingUpdates: attachPendingUpdatesAfterOpenSuffix,
      prepareModelInput: () =>
        prepareHistoryWithStartupPhase({
          publish: eventing.publish!,
          prepare: () => prepareRunAttemptInput(run),
        }),
    }))
  ) {
    return claimedResult({ status: "cancelled" });
  }
  // Preparation may have spent the last allowance on a completed summary.
  // Neither the title sidecar nor ordinary inference may dispatch afterward.
  await revalidateModelCallAdmission(run);
  if (
    turn.source !== "compaction" &&
    generateSessionTitleInParallel &&
    runtime.generateSessionTitle &&
    !runtimeCancellationSignal.aborted
  ) {
    run.titleCreditPolicyRevision = run.creditPolicyRevision;
    const turnTitleRoute = sessionTitleRoute({
      resolvedModel,
      modelName: turnExecutionPolicy.upstreamModelId,
      resolveTurnModel: (modelId) => runtime.resolveTurnModel(runSettings, modelId),
    });
    // A title on the turn's own route follows the turn's route fallback: an
    // in-process title moves to the next route when the provider refuses
    // it, and a title admitted to its own workflow runs on the first route
    // not known to be exhausted, under that route's policy. That route is
    // frozen at admission, so wait for the first response on a switchable
    // route: even a route with no previous exhaustion may refuse the request.
    const titleRouteFallback =
      run.modelRouteFallback && turnTitleRoute.usageModelId === null
        ? run.modelRouteFallback
        : null;
    const titleRunsIndependently = Boolean(
      startSessionTitleWorkflow &&
      turnTitleRoute.resolvedModel &&
      environmentsEncryptionKeyBytes(runSettings),
    );
    const independentTitleRoute = async (): Promise<{
      route: typeof turnTitleRoute;
      policy: TurnExecutionPolicyV1;
    }> => {
      if (!titleRouteFallback) return { route: turnTitleRoute, policy: turnExecutionPolicy };
      const preferred = await titleRouteFallback.fallback.preferredRoute({
        signal: runtimeCancellationSignal,
      });
      const routedPolicy = titlePolicyForRoute(runSettings, turnExecutionPolicy, preferred);
      if (!routedPolicy || routedPolicy === turnExecutionPolicy) {
        return { route: turnTitleRoute, policy: turnExecutionPolicy };
      }
      return {
        route: {
          resolvedModel: resolvedModelForRoute(titleRouteFallback, preferred),
          modelName: preferred.upstreamModelId,
          usageModelId: null,
        },
        policy: routedPolicy,
      };
    };
    // The title inherits the turn's speed only where its model offers it (a
    // smaller title model may lack the turn's Ultrafast tier).
    const titleServiceTier = (route: typeof turnTitleRoute) =>
      route.resolvedModel?.configured.capabilities.latencyModes.some(
        (mode) => mode.id === turnExecutionPolicy.latencyMode && mode.runnable,
      )
        ? serviceTierForLatencyMode(turnExecutionPolicy.providerId, turnExecutionPolicy.latencyMode)
        : undefined;
    // The in-process title is sent on the turn's own title route (moving
    // with the turn's fallback when refused); only an independent title is
    // routed ahead of time.
    const titleRoute = turnTitleRoute;
    const serviceTier = titleServiceTier(titleRoute);
    run.titleUsageModelId = titleRoute.usageModelId;
    run.titleProcessingResidency = servedRouteProcessingResidency(
      settings,
      titleRoute.resolvedModel,
      titleRoute.usageModelId ?? turnExecutionPolicy.productModelId,
    );
    if (startSessionTitleWorkflow && titleRunsIndependently) {
      const admit = () =>
        (async () => {
          const { route: admittedRoute, policy: admittedPolicy } = await independentTitleRoute();
          const admittedServiceTier = titleServiceTier(admittedRoute);
          const subscription = placedSubscriptionCore(providerTurn);
          await admitIndependentSessionTitle({
            db,
            settings: runSettings,
            start: startSessionTitleWorkflow,
            observability,
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            sessionId: input.sessionId,
            turnId: run.activeTurnId,
            attemptId: input.attemptId,
            executionGeneration: attempt.executionGeneration!,
            route: admittedRoute,
            policy: admittedPolicy,
            prompt: sessionTitlePrompt,
            titleInstructions: sessionTitleInstructions,
            subscriptionConnectionId: subscription?.core.connectionId ?? null,
            subscriptionProvider: subscription?.provider.id ?? null,
            expectedTitle: run.deps.sessionTitleExpectedCurrent ?? { title: null, source: null },
            creditPolicyRevision: run.titleCreditPolicyRevision,
            externallyBilled: billingState.isExternallyBilledTurn,
            chargesOpenGeniCredits: billingState.chargesOpenGeniCredits,
            countsTowardTokenCap: billingState.countsTowardTokenCap,
            ...(billingState.isByokTurn !== undefined ? { byok: billingState.isByokTurn } : {}),
            ...(admittedServiceTier ? { serviceTier: admittedServiceTier } : {}),
          });
        })().catch((error) => {
          observability.warn("Independent session title admission failed", {
            errorClass: error instanceof Error ? error.name : "UnknownError",
          });
        });
      run.onTitleDispatch = () => {
        run.onTitleDispatch = null;
        if (titleRouteFallback) run.routedTitle = admit;
        else run.independentTitleAdmission = admit();
      };
    } else {
      run.parallelSessionTitle = startParallelSessionTitleGeneration({
        signal: runtimeCancellationSignal,
        onFinish: (generated) => persistParallelSessionTitle(run, generated),
        generate: async (signal) => {
          const generateOn = (titleModel: typeof resolvedModel, modelName: string) =>
            runtime.generateSessionTitle!(
              runSettings,
              sessionTitlePrompt,
              sessionTitleGenerationOptions({
                resolvedModel: titleModel,
                modelName,
                serviceTier,
                titleInstructions: sessionTitleInstructions,
                signal,
              }),
            );
          return await withSessionTitleProviderRequestContext(() =>
            titleRouteFallback
              ? titleRouteFallback.fallback.call(
                  (route) =>
                    generateOn(
                      resolvedModelForRoute(titleRouteFallback, route),
                      route.upstreamModelId,
                    ),
                  (route) => {
                    run.titleServingRoute =
                      route.providerId === resolvedModel?.provider.id
                        ? null
                        : resolvedModelForRoute(titleRouteFallback, route);
                  },
                )
              : generateOn(titleRoute.resolvedModel, titleRoute.modelName),
          );
        },
        onError: (error) => {
          observability.warn("parallel session title generation failed", {
            ...safeErrorDiagnostic(error),
            errorClass: "ParallelSessionTitleGenerationError",
            errorCode: "parallel_session_title_generation_failed",
            origin: "worker",
          });
        },
      });
    }
  }
  try {
    if (run.yieldsToSteer) {
      run.steerWatch = await startSteerWatch({
        db,
        bus,
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        turnId: run.activeTurnId,
        onPending: (pending) =>
          eventing.toolCancellationFenceRef.current?.setForegroundWaitYield(pending),
        onError: (error) =>
          observability.warn("steer watch check failed", {
            sessionId: input.sessionId,
            turnId: run.activeTurnId,
            ...safeErrorDiagnostic(error),
          }),
      });
    }
    let retriedAfterCompaction = false;
    run.finalReplyNudged = await sessionTurnHasFinalReplyNudge(
      db,
      input.workspaceId,
      input.sessionId,
      run.activeTurnId,
      finalReplyNudge(run.activeTurnId).content[0]!.text,
    );
    while (true) {
      try {
        const result = await runStreamAttempt(run, {
          requireTerminalModelResponse: retriedAfterCompaction,
        });
        if (
          result === "reply_nudge" ||
          result === "resume_after_withdrawn_handover" ||
          result === "resume_after_turn_addition"
        ) {
          continue;
        }
        if (retriedAfterCompaction) {
          observability.info("context compaction recovery succeeded after in-activity retry", {
            sessionId: input.sessionId,
            turnId: run.activeTurnId,
          });
        }
        return result;
      } catch (attemptError) {
        // Only a refusal on a real backend other than the first one this
        // attempt reached is a move. Any other refusal is the agent's own
        // conflict with the box and fails the turn as before, so each recovery
        // needs a new move and a fresh attempt never repeats it.
        if (
          isProvidedSessionManifestRefusal(attemptError) &&
          run.providedSessionMoves.movedUnderAttempt()
        ) {
          throw new ProvidedSandboxSessionChangedError(attemptError);
        }
        const requestSizeError = findAnthropicRequestSizeError(attemptError);
        const overflow = classifyContextWindowOverflowError(attemptError);
        const compactionNeeded = findCompactionNeededError(attemptError);
        const recoveryKind = compactionNeeded
          ? compactionNeeded.trigger === "operator"
            ? "operator"
            : "proactive"
          : overflow || requestSizeError
            ? "overflow"
            : null;
        if (!recoveryKind || !eventing.publish || !eventing.turnStartedPublished) {
          throw attemptError;
        }
        await flushRuntimeBatcher();
        await historySink.reconcileConversationTruth({ skipInputOnlyRows: true });
        logContextCompactionRequest(observability, {
          sessionId: input.sessionId,
          turnId: run.activeTurnId,
          reason: recoveryKind,
          compactionNeeded,
          requestSizeError,
        });
        // When compaction is needed before the turn's first model request,
        // preparation is still open. Settle it as an expected transition and
        // reopen it for the retried request, whose real dispatch then records
        // the preparation landmark and its startup sample.
        if (
          !eventing.firstModelRequestPreparationRecorded &&
          eventing.firstModelRequestPreparationStartedAt !== null
        ) {
          const durationMs = performance.now() - eventing.firstModelRequestPreparationStartedAt;
          eventing.firstModelRequestPreparationStartedAt = null;
          eventing.firstModelRequestCheckpointAt = null;
          await eventing.publish([
            {
              type: "turn.startup.phase.failed",
              payload: compactionFirstPreparationEventPayload(durationMs),
            },
          ]);
        }
        let compacted = false;
        let compactionHandled = false;
        let compactionFailureMessage: string | null = null;
        let compactionFailureError: unknown = null;
        let compactionRequestCleared = false;
        // Raised only because the provider-reported request reached the
        // automatic token threshold (not stored size, images or /compact).
        const tokenThreshold =
          recoveryKind === "proactive" &&
          compactionNeeded?.signalSource === "provider" &&
          compactionNeeded.trigger === "threshold";
        try {
          const outcome = await forceContextCompaction(
            run,
            recoveryKind,
            compactionNeeded?.signalTokens ?? null,
            requestSizeError,
          );
          compacted = outcome.compacted;
          if (outcome.compacted) {
            compactionHandled = true;
            run.automaticCompaction.declinedAt = null;
          } else if (
            tokenThreshold &&
            compactionNeeded &&
            compactionNeeded.signalTokens < contextInputBudgetTokens(eventing.modelRunSettings)
          ) {
            // An automatic checkpoint that could not shrink the request (a
            // replacement no smaller than, or the same as, the last one)
            // leaves history as it is. The request still fits the model's
            // real window, so the turn continues; the guard waits for more
            // new history before asking again, and a real provider overflow
            // still compacts through its own recovery.
            compactionHandled = true;
            if (compactionNeeded.newHistoryTokens !== null) {
              run.automaticCompaction.declinedAt = compactionNeeded.newHistoryTokens;
            }
          } else {
            compactionHandled = recoveryKind === "operator" && outcome.requestConsumed;
            if (!compactionHandled) {
              compactionFailureMessage = compactionFailureReason(outcome.reason);
            }
          }
        } catch (compactError) {
          // Transient checkpoint-provider failures recover this same accepted
          // turn through the normal provider/capacity path. They are not an
          // empty summary and must not create a new goal continuation.
          if (
            shouldRecoverCompactionProviderFailure(compactError) ||
            isCoreSourceLifecycleError(compactError)
          )
            throw compactError;
          if (compactError instanceof TurnAttemptFencedError) throw compactError;
          if (isContextCompactionInterruption(compactError, cancellationSignal)) {
            // Graceful worker shutdown (or a control's activity cancellation)
            // aborted the in-flight checkpoint request. That is not a
            // summarization failure: record it truthfully, keep any operator
            // request pending, and let the same-turn recovery path run.
            await settleContextCompactionInterruption(
              db,
              {
                accountId: input.accountId,
                workspaceId: input.workspaceId,
                sessionId: input.sessionId,
                turnId: run.activeTurnId!,
                executionGeneration: attempt.executionGeneration,
                attemptId: input.attemptId,
              },
              { publishLiveEvents: publishCompactionLiveEvents, observability },
            );
            throw compactError;
          }
          const landmark = await settleFailedContextCompactionLandmark(
            db,
            {
              accountId: input.accountId,
              workspaceId: input.workspaceId,
              sessionId: input.sessionId,
              turnId: run.activeTurnId!,
              executionGeneration: attempt.executionGeneration,
              attemptId: input.attemptId,
            },
            {
              clearRequestedCompaction: recoveryKind === "operator",
              publishLiveEvents: publishCompactionLiveEvents,
              providerRejection: compactionProviderRejection(compactError),
              providerMessage: compactionFailureProviderMessage(compactError),
            },
          );
          compactionRequestCleared = landmark.requestConsumed;
          if (!isCompactionSummaryFailure(compactError)) throw compactError;
          await finishParallelSessionTitle(run);
          const deferredSteer = await settleDeferredSteerAfterCompaction();
          if (deferredSteer) return deferredSteer;
          compactionFailureError = compactError;
          compactionFailureMessage = String(compactionFailureReasonFromError(compactError));
          logContextCompactionFailure(observability, {
            sessionId: input.sessionId,
            turnId: run.activeTurnId,
            error: compactError,
          });
        }
        if (!compactionHandled) {
          const errorMessage =
            compactionFailureMessage ??
            "compaction summarization failed: compaction produced no replacement history";
          await finishParallelSessionTitle(run);
          if (
            !(await eventing.settle!({
              events: [
                {
                  type: "turn.failed",
                  payload: compactionFailureTurnEventPayload(compactionFailureError, {
                    error: errorMessage,
                  }),
                },
                {
                  type: "session.status.changed",
                  payload: { status: "idle" },
                },
              ],
              turnStatus: "failed",
              sessionStatus: "idle",
              activeTurnId: null,
              ...(recoveryKind === "operator" && !compactionRequestCleared
                ? { consumeRequestedCompactionFailure: true }
                : {}),
            }))
          ) {
            return claimedResult({ status: "cancelled" });
          }
          control.turnMetricOutcome = "failed";
          control.activityStatus = "idle";
          control.activityError = attemptError;
          // The failed turn settlement already defers ordinary internal
          // updates and makes the delivered goal-continuation receipt
          // terminal. End this workflow run as well: returning plain idle
          // would immediately synthesize another goal continuation against
          // the unchanged active history and repeat the same failed
          // compaction. A new human/API prompt, Steer, or explicitly requested
          // Compact remains a durable explicit wake and may retry; ordinary
          // machine updates stay pending for that actionable wake.
          return claimedResult({ status: "idle", deferredUntilWake: true });
        }
        await finishParallelSessionTitle(run);
        const deferredSteer = await settleDeferredSteerAfterCompaction();
        if (deferredSteer) return deferredSteer;
        if (turn.source === "compaction") {
          await flushHeldSessionUsageReceipts(db, input.sessionId);
          const settled = await eventing.settle!({
            events: [
              {
                type: "turn.completed",
                payload: {
                  maintenance: "context_compaction",
                  result: compacted ? "compacted" : "already_applied",
                },
              },
              { type: "session.status.changed", payload: { status: "idle" } },
            ],
            turnStatus: "completed",
            sessionStatus: "idle",
            activeTurnId: null,
          });
          if (!settled) return claimedResult({ status: "cancelled" });
          control.turnMetricOutcome = "completed";
          control.activityStatus = "idle";
          return claimedResult({ status: "idle" });
        }
        // Codex parity: compaction remains inside the same logical turn and
        // the same activity. Rebuild the model-visible history from the
        // durable replacement and continue the sampling loop; do not create
        // a recovery event, a queue row, a fake user message, or a sandbox.
        retriedAfterCompaction = true;
        observability.info("context compaction recovery retrying turn after compaction", {
          sessionId: input.sessionId,
          turnId: run.activeTurnId,
          reason: recoveryKind,
          compacted,
        });
        await prepareRunAttemptInput(run);
      }
    }
  } catch (error) {
    // A lifecycle disconnect or quarantine fences the next request, not the
    // already admitted title stream. Join and persist its bounded response
    // before recovery.
    if (isCoreSourceLifecycleError(error)) await finishParallelSessionTitle(run);
    throw error;
  } finally {
    run.steerWatch?.close();
    await cancelParallelSessionTitle(run);
  }
}
