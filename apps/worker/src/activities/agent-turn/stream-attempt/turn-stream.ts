import type { Settings } from "@opengeni/config";
import type {
  ModelCallProcessingResidencyV1,
  SessionEvent,
  SessionTurn,
  TurnExecutionPolicyV1,
} from "@opengeni/contracts";
import type { getHumanInputResumeForEvent, getSessionEvent } from "@opengeni/db";
import type {
  CodemodeTokenWriterSession,
  GitCredentialTokenWriterSession,
  HistoryProviderApi,
  ModelRoute,
  NormalizedRunCredentialMaterial,
  RunCredentialCommandSession,
  SandboxFileDownload,
  SoftSetupFailure,
} from "@opengeni/runtime";
import type { createModelCheckpointMemoryCollector } from "../../../model-checkpoint-memory-collector";
import type { ResumedTurnSandbox } from "../../../sandbox-resume/services";
import type { CompactionSummarizer, maybeCompactContext } from "../../context-compaction";
import type { MintedRunGitCredentials, MintedSandboxCodemodeToken } from "../../environment";
import type { withFirstPartyTools } from "../../goals";
import type { BoundRunCredentialResolver } from "../../run-credentials";
import type { ModelHistoryAttachmentProjector, TurnInputOptions, turnInput } from "../../run-input";
import type { TurnSearchRecords } from "../../search-record-form";
import type { currentActivityContext } from "../../streaming";
import type {
  RunAgentTurnInput,
  RunAgentTurnResult,
  TurnActivityServices as ActivityServices,
} from "../../types";
import type { createTurnCredentialLeases } from "../credential-leases";
import type { createTurnHistorySink } from "../history-sink";
import type { createTurnMediaArtifacts } from "../media-artifacts";
import { type TurnModelRouteFallback, resolvedModelForRoute } from "../model-route-fallback";
import { createSessionTitleModelUsageEventState } from "../model-usage/auxiliary-calls";
import type { CompactionModelUsageEventState, TurnEventPublisher } from "../model-usage/events";
import type { ModelResponseEventState } from "../model-usage/response-estimates";
import { createModelResponseEventState } from "../model-usage/response-terminal";
import { servedRouteProcessingResidency } from "../model-usage/settlement";
import type { DeliveredSandboxDirectories, EagerOwnedSandboxSetup } from "../owned-sandbox-setup";
import type { PromptEpochBinding } from "../prompt-epoch";
import type { StoredWorkReads } from "../turn-start-reads";
import type { WorkspaceMutationOptions } from "../sandbox-runtime";
import type { startParallelSessionTitleGeneration } from "../session-title";
import type { SteerWatch } from "../steer-watch";
import type {
  AttemptIdentityState,
  BillingState,
  ClaimedResult,
  EventingState,
  ProviderTurnState,
  SandboxRuntimeState,
  TurnControlState,
} from "../turn-context";
import { createProvidedSessionMoveTracker, ownedTurnSandboxForAgent } from "../turn-sandbox-access";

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
  /** The files that note names, which are left out of the available ones. */
  unavailableSandboxFileIds: ReadonlySet<string>;
  runCredentialsNote: string | undefined;
  mcpAvailabilityNote: string | undefined;
  /** Turn-scoped note when the chat's attendance differs from how it started. */
  attendanceNote?: string | undefined;
  /** The chat lists the app action tools whether or not it has full access. */
  offersAppActions: boolean;
  /** The agent has `decision_card` this turn. */
  postsDecisionCards: boolean;
  /** Nobody answers during this attempt, whoever sent the turn. */
  unattended: boolean;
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
  storedWorkReads: StoredWorkReads;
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

function initializedTurnId(attempt: TurnStreamAttemptDeps["attempt"]): string {
  if (!attempt.turnId) {
    throw new Error("Turn id was not initialized");
  }
  return attempt.turnId;
}

/** What the model stream of one turn attempt shares between its preparation, its model requests and its settlement. */
export class TurnStream {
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

export function servingProvider(run: TurnStream) {
  const { resolvedModel } = run.deps;
  return (run.servingRoute ?? resolvedModel)?.provider;
}

export function servingProductModelId(run: TurnStream) {
  const { turnExecutionPolicy } = run.deps;
  return run.servingRoute?.configured.id ?? turnExecutionPolicy.productModelId;
}

export function servingProcessingResidency(run: TurnStream) {
  const { settings } = run.deps;
  return run.servingRoute
    ? servedRouteProcessingResidency(settings, run.servingRoute, run.servingRoute.configured.id)
    : run.turnProcessingResidency;
}

export function onModelRoute(run: TurnStream, route: ModelRoute) {
  const { resolvedModel } = run.deps;

  run.servingRoute =
    run.modelRouteFallback && route.providerId !== resolvedModel?.provider.id
      ? resolvedModelForRoute(run.modelRouteFallback, route)
      : null;
}
