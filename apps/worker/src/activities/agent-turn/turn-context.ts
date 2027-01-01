import type { WithdrawEarlierRunCredentials } from "./earlier-run-credentials";
import type { RewriteRunFilesOnReplacement } from "./replaced-sandbox-run-files";
import type { TurnHeartbeatDetails } from "../../op-journal";
import type { AppActionApprovalCard } from "./app-action-confirmation";
import type { Settings } from "@opengeni/config";
import type { CodexUsageHeaderSnapshot } from "@opengeni/codex";
import type {
  AppendEventInput,
  ApplySessionTurnSettlementInput,
  SubscriptionCoreTurnIdentity,
  SessionEventMutation,
} from "@opengeni/db";
import type {
  BillingOrigin,
  CodexCredentialPolicySnapshotV1,
  ModelContextContributionSummary,
  SessionStatus,
} from "@opengeni/contracts";
import type {
  EstablishedSandboxSession,
  InputWaitGuardResult,
  InputWaitRequest,
  InteractionRequestTargetReader,
  OpenGeniRuntime,
  RunCredentialCommandSession,
  SelfhostedSession,
  TurnToolCancellationFence,
} from "@opengeni/runtime";
import type { XaiSubscriptionRequestContext } from "@opengeni/xai-subscription";
import type { CodemodeAttemptDispatcher } from "../codemode-dispatcher";
import type { AttemptSecretOutputRedaction } from "./secret-output-redaction";
import type { CodemodeTokenRenewalController } from "../codemode-token-renewal";
import type { GitCredentialRenewalController } from "../git-credential-renewal";
import type { RunCredentialRenewalController } from "../run-credential-renewal";
import type { BackgroundCloudIdentityMaterial } from "../run-credentials";
import type { SessionLiveEvents } from "../session-live-events";
import type { createRuntimeBatcher } from "../streaming";
import { createTurnHeartbeat, type TurnHeartbeat } from "../turn-heartbeat";
import type { ClaimedTurnEnd, RunAgentTurnResult } from "../types";
import type { ModelRequestPreDispatchStage } from "../../observability-metrics/streaming";
import type { TurnOutcome, TurnRecoveryCause } from "../../observability-metrics/turn-lifecycle";
import type { ResumedTurnSandbox, TurnSandboxLeaseHolderId } from "../../sandbox-resume/services";
import type { WarmWorkspaceSnapshotPromise } from "../../sandbox-resume/workspace-snapshot";
import type { TurnBackgroundEventPublisher, TurnEventPublisher } from "./model-usage/events";
import type { TurnSandboxProvisioner } from "./sandbox-provision";
import { InitialModelWireDispatchClock } from "./model-wire-dispatch";

/** Stamps the claimed turn/attempt ids onto a phase's own outcome. */
export type ClaimedResult = (result: ClaimedTurnEnd) => RunAgentTurnResult;

export type TurnSettleInput = {
  events: Array<Omit<AppendEventInput, "producerId" | "producerSeq" | "turnId">>;
  turnStatus:
    | "queued"
    | "running"
    | "completed"
    | "failed"
    | "cancelled"
    | "superseded"
    | "requires_action";
  sessionStatus: SessionStatus;
  activeTurnId: string | null;
  /** Why the provider refused the failed attempt; see `ApplySessionTurnSettlementInput`. */
  providerRefusal?: ApplySessionTurnSettlementInput["providerRefusal"];
  suppressGoalContinuation?: boolean;
  allowanceGoalPause?: ApplySessionTurnSettlementInput["allowanceGoalPause"];
  consumeRequestedCompactionFailure?: boolean;
  /** Drop a pending `proactive` compaction request with this settlement. */
  dropProactiveCompactionRequest?: boolean;
  runState?: ApplySessionTurnSettlementInput["runState"];
  notStartedToolCallIds?: readonly string[];
  /** The accepted `wait_for_input` call's verbatim reply; see `ApplySessionTurnSettlementInput`. */
  inputWaitReply?: string | null;
};

/**
 * Durable turn settlement. `false` means this attempt lost ownership. With
 * `requirePendingSteer`, `"pending_steer_withdrawn"` means the precondition
 * failed under the session lock and nothing was written.
 */
export type TurnSettleFn = {
  (
    input: TurnSettleInput & { requirePendingSteer: true },
  ): Promise<boolean | "pending_steer_withdrawn">;
  (input: TurnSettleInput): Promise<boolean>;
};

export type TurnControlState = {
  cancellationRequestedAt: number | null;
  activityStatus: RunAgentTurnResult["status"] | "unknown";
  turnMetricOutcome: TurnOutcome | null;
  /** Set with turnMetricOutcome "recovering"; labels opengeni_turn_recoveries_total. */
  turnRecoveryCause?: TurnRecoveryCause;
  turnFailureOrigin?: import("@opengeni/observability").FailureOrigin;
  /** See TurnFailureOriginControl.customerToolServerFailure. */
  customerToolServerFailure?: boolean;
  activityError: unknown;
  acknowledgeQuiescence: boolean;
};

export type AttemptIdentityState = {
  turnId: string | undefined;
  dispatchId: string;
  triggerEventId: string | undefined;
  executionGeneration: number;
  providerRecoveryCount: number;
  /** Durable recovery policy reason; never inferred from display wording. */
  providerRecoveryPolicyCode?: string | undefined;
  providerRecoveryStartedAt?: number | undefined;
  /** When the turn's current wait on Opengeni's own dependencies began, if it is in one. */
  dependencyWaitStartedAt?: number | undefined;
  providerRecoveryObservation?:
    | import("./provider-recovery-metrics").ProviderRecoveryObservation
    | undefined;
  modelMetricRoute?: { provider: string; model: string };
  /** Public display labels of the accepted model route, for recovery copy only. */
  modelRoutePresentation?: { model: string; modelLabel: string; providerLabel: string };
  /** The sandbox capacity line place the turn held when this attempt was claimed. */
  sandboxCapacityWait?: import("@opengeni/db").SandboxCapacityWait | undefined;
  /** The subscription release line ticket that released this turn, when one did. */
  subscriptionCapacityRelease?: import("@opengeni/db").SubscriptionCapacityRelease | undefined;
  /** The stored shared-core lease-busy chain this turn's previous attempt recorded. */
  subscriptionLeaseBusy?: { startedAt: number; executionGeneration: number } | undefined;
  modelRequestStarted: boolean;
  redispatchesAtDispatch: number;
  // Held for same-turn recovery: an approval-decision rerun must re-enter
  // through the suffix/history resume path, never through a swapped trigger.
  triggerType: string | null;
};

export type BillingState = {
  isCodexTurn: boolean;
  isXaiTurn: boolean;
  isAntigravityTurn: boolean;
  isCursorTurn: boolean;
  isClaudeTurn: boolean;
  isExternallyBilledTurn: boolean;
  chargesOpenGeniCredits: boolean;
  countsTowardTokenCap: boolean;
  /** The turn's frozen funding origin: API work spends credits only. */
  billingOrigin?: BillingOrigin;
  /** Served by the person's own API key: pays the platform fee. */
  isByokTurn?: boolean;
  /** Served by the person's own subscription: no fee, needs a paid plan. */
  isOwnSubscriptionTurn?: boolean;
};

export type SandboxRuntimeState = {
  resolvedSandbox: ResumedTurnSandbox | null;
  attemptWritersDrained: boolean;
  /** The command fence the attempt writer drain cancelled and quiesced. Set
   * together with `attemptWritersDrained`; a cancelled fence also refuses
   * every later command, so a workspace mutation that writes only through it
   * can no longer write once this is set. */
  drainedCommandFence: TurnToolCancellationFence | null;
  /** Whether the writer drain covers every in-process workspace mutation still
   * pending, so the turn's quiesced release will settle its own
   * outcome-unknown admissions (`pendingMutationsCoveredByWriterDrain`). */
  writerDrainCoversInternalMutations?: () => boolean;
  lateSandboxesAwaitingWriterDrain: Set<ResumedTurnSandbox>;
  machinePrimarySession: SelfhostedSession | null;
  lazyOwnedSandbox: EstablishedSandboxSession | null;
  firstModelPreparationNestedSandboxMs: number;
  firstModelPreparationNestedSandboxPhases: Array<{
    phase: "admission" | "provider" | "settlement" | "snapshot_wait";
    outcome: "completed" | "failed";
    durationSeconds: number;
  }>;
  turnSandboxProvisioner: TurnSandboxProvisioner<ResumedTurnSandbox> | null;
  resumeManagedGroupBox: (() => Promise<ResumedTurnSandbox>) | null;
  /** Physical resumeBoxForTurn promises still running for this attempt; the
   * finalizer joins them so a cancelled establish completes its own cleanup. */
  inFlightSandboxResumes: Set<Promise<unknown>>;
  prefetchedManagedBox: Promise<ResumedTurnSandbox> | null;
  prefetchedManagedBoxResult: ResumedTurnSandbox | null;
  setupBoxSession: unknown;
  sandboxHolderId: TurnSandboxLeaseHolderId | null;
  sandboxGroupId: string | null;
  leaseHeartbeatTimer: ReturnType<typeof setInterval> | undefined;
  rotationPreemptionInFlight: Promise<void> | null;
  deadlineRotationRequested: boolean;
  snapshotInFlight: WarmWorkspaceSnapshotPromise["settled"] | null;
  firstProviderRequestStarted: boolean;
  turnEndCaptureInProgress: boolean;
  // Backend label for canonical startup milestones. Null until the route
  // resolves, so milestones recorded before then fall back to the turn's own
  // recorded backend and later ones report the effective route.
  startupMilestoneBackend: Settings["sandboxBackend"] | null;
  /**
   * Removes the run credential files an earlier turn left in a box, before
   * this turn runs anything there. Set for a turn without credentials of its
   * own (see earlier-run-credentials.ts).
   */
  withdrawEarlierRunCredentials?: WithdrawEarlierRunCredentials;
  /**
   * Gives a box restored from a whole-machine image this turn's own files, in
   * place of those the image brought back, and publishes the box once they are
   * there (see replaced-sandbox-run-files.ts).
   */
  rewriteRunFilesOnReplacement?: RewriteRunFilesOnReplacement;
  /** Renewals that hold `previous` write through `session` from now on. */
  runFilesFollowSession?: (previous: unknown, session: object) => void;
};

export type RenewalState = {
  /** Secret-only local state; closed on every attempt finalization path. */
  runMcpCredentials?: { close(): void };
  gitCredentialRenewals: GitCredentialRenewalController[];
  gitCredentialRenewalClosed: boolean;
  runCredentialRenewal: RunCredentialRenewalController | null;
  runCredentialRenewalClosed: boolean;
  /** Outcome of the most recent renewal attempt, for on-demand refresh reporting. */
  runCredentialRenewalOutcome: "completed" | "auth_needed" | "error" | null;
  runCredentialSession: RunCredentialCommandSession | null;
  /**
   * The latest renewable cloud identity files, which the session's
   * background commands keep after the turn. Unset without cloud identities.
   */
  backgroundCloudIdentities?: (() => BackgroundCloudIdentityMaterial | null) | null;
  codemodeTokenRenewal: CodemodeTokenRenewalController | null;
  codemodeTokenRenewalClosed: boolean;
  publishedRunCredentialNotices: Set<string>;
};

export type EventingState = {
  heartbeatDetails: TurnHeartbeatDetails | null;
  /** The activity's one heartbeat, from services start through cleanup. */
  heartbeat: TurnHeartbeat;
  /** The session's live events, shared by the turn's listeners. */
  liveEvents: SessionLiveEvents | null;
  batcher: ReturnType<typeof createRuntimeBatcher<SessionEventMutation<"event">>> | null;
  preparedTools: Awaited<ReturnType<OpenGeniRuntime["prepareTools"]>> | null;
  toolPreparationReady: Promise<void> | null;
  toolPreparationClosing: boolean;
  codemodeDispatcher: CodemodeAttemptDispatcher | null;
  /**
   * Hides saved secret values in this attempt's tool results; shared by the
   * attempt's resolvers, its tools and finished-command delivery.
   */
  secretOutputRedaction: AttemptSecretOutputRedaction | null;
  toolCancellationFenceRef: { current: TurnToolCancellationFence | null };
  publish: TurnEventPublisher | null;
  /** Startup progress receipts that nothing awaits; ordered before later appends. */
  publishInBackground: TurnBackgroundEventPublisher | null;
  /** Settles once every background receipt issued so far has finished; never rejects. */
  backgroundEventsSettled: (() => Promise<void>) | null;
  settle: TurnSettleFn | null;
  turnStartedPublished: boolean;
  stream: Awaited<ReturnType<OpenGeniRuntime["runStream"]>> | undefined;
  /** Set by the stream attempt: refuses a wait that would leave a person unanswered. */
  inputWaitReplyGuard: ((request: InputWaitRequest) => Promise<InputWaitGuardResult>) | null;
  /** Reads the target an interaction_request_human pause names, as it is now. */
  interactionRequestTargetReader: InteractionRequestTargetReader | null;
  /** Sends emails a person approved after their turn went on; absent where none can wait. */
  sendApprovedEmails?: (() => Promise<boolean>) | undefined;
  modelRunSettings: Settings;
  firstModelRequestPreparationStartedAt: number | null;
  firstModelRequestPreparationRecorded: boolean;
  firstModelRequestCheckpointAt: number | null;
  /**
   * Set by the stream attempt: the model request now in preparation entered
   * a pre-dispatch stage. Provider transports report their stages here.
   */
  enterModelRequestStage: ((stage: ModelRequestPreDispatchStage) => void) | null;
  initialModelWireDispatch: InitialModelWireDispatchClock;
  companyBrainContextContributions: readonly ModelContextContributionSummary[] | null;
  /** Skill ids in this turn's frozen, model-visible Skill index; telemetry only. */
  modelVisibleSkillIds: ReadonlySet<string> | null;
  /**
   * The question and facts each app-action approval of this attempt shows,
   * by call id, as its review saved them: the pending approval event says the
   * same.
   */
  appActionApprovalCards: Map<string, AppActionApprovalCard>;
  /**
   * Finished-command text appended to tool results for the model and not yet
   * matched to its result event; the timeline shows each tool's own output.
   * Absent means nothing was appended.
   */
  commandCompletionNotices?: Set<string> | undefined;
};

/** Rig telemetry: set once the session loads; empty string for a rig-less
 * turn. Read by the activity span's finally block. */
export type WorkspaceRefState = {
  rigId: string;
  rigVersionId: string;
};

/** A chat turn placed by the shared subscription core, for any provider. */
export type SubscriptionCoreTurn = {
  identity: SubscriptionCoreTurnIdentity;
  connectionId: string;
  /** Refresh generation of the connection when it was placed. */
  placedRefreshGeneration: number;
  /**
   * Refresh generation of the credential the latest request carried, when
   * the provider's resolver reports it (Codex keeps its own field).
   */
  credentialVersion?: number;
  personal: boolean;
  /**
   * Accepted product model for per-model entitlement or refusal checks.
   */
  productModelId?: string;
  requests?: import("./subscription-core-requests").CoreSubscriptionRequests;
  titleRequests?: import("./subscription-core-requests").CoreSubscriptionRequests;
  /**
   * The turn's quota observations from its responses (usage headers), when
   * the provider reports them per response (Claude). `settled` joins every
   * write so far and is true when one ended a stored exhaustion.
   */
  quota?: { settled(): Promise<boolean> };
  /**
   * Starts loading the credential of the request being admitted, so that it
   * is ready when the admission is; that request takes it (a failure too).
   * Resolves once the load has ended, never with its failure.
   */
  loadNextCredential?: () => Promise<void>;
};

/** A Codex chat turn running on the shared subscription core (M3 name). */
export type CodexSubscriptionCoreTurn = SubscriptionCoreTurn;

export type ProviderTurnState = {
  /** Survives step progress and is persisted on recovery, never inherited by another turn. */
  persistentModelTransportHttpOnly?: boolean;
  // The Codex account this turn runs on (pin > workspace active), resolved once
  // a codex-billed turn is confirmed and threaded into the token resolver.
  effectiveCodexCredentialId: string | null;
  /** Exact row version returned by the resolver for the latest provider request. */
  effectiveCodexCredentialVersion: number | null;
  /** Frozen alternate-account ceiling observed by the fenced allocator. */
  codexCredentialFailoverLimit: number;
  /**
   * Accepted product model id (`codex/<slug>`) the Codex allocator filtered
   * for. Failure settlement scopes plan entitlement and failover to it.
   */
  codexProductModelId?: string | null;
  /** Accepted Codex allocator policy captured with the first durable lease. */
  codexPolicySnapshot: CodexCredentialPolicySnapshotV1 | null;
  /**
   * Set only when this Codex turn was placed by the shared subscription core
   * (the account's Codex cutover is enabled). `effectiveCodexCredentialId` is
   * then a core connection id: legacy Codex tables must never receive it.
   */
  codexSubscriptionCore: CodexSubscriptionCoreTurn | null;
  /** Epoch ms of the latest Codex model call that produced a response. */
  lastCodexResponseCompletedAt?: number | null;
  effectiveClaudeCredentialId: string | null;
  /**
   * Set only when this Claude turn was placed by the shared subscription core
   * (the organization's Claude cutover committed and is enabled).
   * `effectiveClaudeCredentialId` is then a core connection id: legacy Claude
   * tables must never receive it.
   */
  claudeSubscriptionCore: SubscriptionCoreTurn | null;
  effectiveXaiCredentialId: string | null;
  xaiRequestContext: XaiSubscriptionRequestContext | null;
  /**
   * Set when this SuperGrok turn was placed by the shared subscription core,
   * the only SuperGrok path. `effectiveXaiCredentialId` is then its core
   * connection id.
   */
  xaiSubscriptionCore: SubscriptionCoreTurn | null;
  antigravitySubscriptionCore: SubscriptionCoreTurn | null;
  cursorSubscriptionCore: SubscriptionCoreTurn | null;
  // The latest usage-header snapshot scraped for free off this turn's
  // `/codex/responses` responses (a turn issues many model calls; latest wins).
  // Flushed ONCE into the P2 usage cache for the serving account in the turn
  // finalizer — cheaper than a /wham/usage poll AND it self-heals P3 rotation
  // (the proactive + 429 rankers read these exact columns). null ⇒ nothing
  // scraped. Lives on the turn context so the finalizer sees it; the sink is
  // wired into codexContext.onUsageHeaders by the orchestrator.
  latestCodexUsage: CodexUsageHeaderSnapshot | null;
  lastCodexRequestOpaqueArtifacts: readonly string[];
};

export type TurnContext = {
  control: TurnControlState;
  attempt: AttemptIdentityState;
  billingState: BillingState;
  sandboxState: SandboxRuntimeState;
  renewals: RenewalState;
  eventing: EventingState;
  workspaceRefs: WorkspaceRefState;
  providerTurn: ProviderTurnState;
};

export function createTurnContext(input: {
  settings: Settings;
  cancellationRequestedAt: number | null;
  heartbeat?: TurnHeartbeat;
  liveEvents?: SessionLiveEvents;
}): TurnContext {
  return {
    control: {
      cancellationRequestedAt: input.cancellationRequestedAt,
      activityStatus: "unknown",
      turnMetricOutcome: null,
      activityError: undefined,
      acknowledgeQuiescence: false,
    },
    attempt: {
      turnId: undefined,
      dispatchId: "",
      triggerEventId: undefined,
      executionGeneration: 0,
      providerRecoveryCount: 0,
      modelRequestStarted: false,
      redispatchesAtDispatch: 0,
      triggerType: null,
    },
    billingState: {
      isCodexTurn: false,
      isXaiTurn: false,
      isAntigravityTurn: false,
      isCursorTurn: false,
      isClaudeTurn: false,
      isExternallyBilledTurn: false,
      chargesOpenGeniCredits: true,
      countsTowardTokenCap: true,
      billingOrigin: "app",
    },
    sandboxState: {
      resolvedSandbox: null,
      attemptWritersDrained: false,
      drainedCommandFence: null,
      lateSandboxesAwaitingWriterDrain: new Set(),
      machinePrimarySession: null,
      lazyOwnedSandbox: null,
      firstModelPreparationNestedSandboxMs: 0,
      firstModelPreparationNestedSandboxPhases: [],
      turnSandboxProvisioner: null,
      resumeManagedGroupBox: null,
      inFlightSandboxResumes: new Set(),
      prefetchedManagedBox: null,
      prefetchedManagedBoxResult: null,
      setupBoxSession: null,
      sandboxHolderId: null,
      sandboxGroupId: null,
      leaseHeartbeatTimer: undefined,
      rotationPreemptionInFlight: null,
      deadlineRotationRequested: false,
      snapshotInFlight: null,
      firstProviderRequestStarted: false,
      turnEndCaptureInProgress: false,
      startupMilestoneBackend: null,
    },
    renewals: {
      gitCredentialRenewals: [],
      gitCredentialRenewalClosed: false,
      runCredentialRenewal: null,
      runCredentialRenewalOutcome: null,
      runCredentialRenewalClosed: false,
      runCredentialSession: null,
      codemodeTokenRenewal: null,
      codemodeTokenRenewalClosed: false,
      publishedRunCredentialNotices: new Set(),
    },
    eventing: {
      heartbeatDetails: null,
      heartbeat: input.heartbeat ?? createTurnHeartbeat(null),
      liveEvents: input.liveEvents ?? null,
      batcher: null,
      preparedTools: null,
      toolPreparationReady: null,
      toolPreparationClosing: false,
      codemodeDispatcher: null,
      secretOutputRedaction: null,
      toolCancellationFenceRef: { current: null },
      publish: null,
      publishInBackground: null,
      backgroundEventsSettled: null,
      settle: null,
      turnStartedPublished: false,
      stream: undefined,
      inputWaitReplyGuard: null,
      interactionRequestTargetReader: null,
      modelRunSettings: input.settings,
      firstModelRequestPreparationStartedAt: null,
      firstModelRequestPreparationRecorded: false,
      firstModelRequestCheckpointAt: null,
      enterModelRequestStage: null,
      initialModelWireDispatch: new InitialModelWireDispatchClock(),
      companyBrainContextContributions: null,
      modelVisibleSkillIds: null,
      appActionApprovalCards: new Map(),
      commandCompletionNotices: new Set(),
    },
    workspaceRefs: {
      rigId: "",
      rigVersionId: "",
    },
    providerTurn: {
      effectiveCodexCredentialId: null,
      effectiveCodexCredentialVersion: null,
      codexCredentialFailoverLimit: 1,
      codexPolicySnapshot: null,
      codexSubscriptionCore: null,
      lastCodexResponseCompletedAt: null,
      effectiveClaudeCredentialId: null,
      claudeSubscriptionCore: null,
      effectiveXaiCredentialId: null,
      xaiRequestContext: null,
      xaiSubscriptionCore: null,
      antigravitySubscriptionCore: null,
      cursorSubscriptionCore: null,
      latestCodexUsage: null,
      lastCodexRequestOpaqueArtifacts: [],
    },
  };
}

/** The turn's shared-core placement, whichever provider placed it (at most one does). */
export function subscriptionCoreTurnOf(
  providerTurn: SubscriptionCorePlacedFields,
): SubscriptionCoreTurn | null {
  return (
    providerTurn.codexSubscriptionCore ??
    providerTurn.xaiSubscriptionCore ??
    providerTurn.antigravitySubscriptionCore ??
    providerTurn.cursorSubscriptionCore ??
    providerTurn.claudeSubscriptionCore ??
    null
  );
}

/** The provider fields that can hold a turn's shared-core placement. */
export type SubscriptionCorePlacedFields = Pick<
  ProviderTurnState,
  "codexSubscriptionCore" | "xaiSubscriptionCore"
> &
  Partial<
    Pick<
      ProviderTurnState,
      "claudeSubscriptionCore" | "antigravitySubscriptionCore" | "cursorSubscriptionCore"
    >
  >;
