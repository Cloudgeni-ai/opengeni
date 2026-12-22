import { prepareAgentChatCreate } from "../agent-chats";
import {
  hidesCreditUsage,
  noteCreditUsageAudience,
  stripCreditUsageForRelayedBrowsers,
} from "../http/credit-usage-audience";
import {
  prewarmSessionCreateResponseReads,
  readSessionResponsePair,
} from "./session-response-reads";
import { sessionChatResponse, type SessionChatResponse } from "./session-chat-response";
import { AZURE_LIVE_MODEL_ID, buildSessionAzureLiveBroker } from "../azure-live";
import { buildSessionOpenAiLiveBroker, prepareSessionOpenAiLiveConnection } from "../openai-live";
import { INSTANT_CONNECT_RATE_LIMIT, observeInstantConnect } from "../gpt-live-instant-connect";
import { createConnectionRateLimiter } from "../mcp/connection-rate-limit";
import { getRetainedProviderCommand } from "@opengeni/db/retained-provider-commands";
import {
  externalActorContinuationForAuthorization,
  assertGoalResumeAllowed,
  GoalResumeBlockedError,
  turnAppActionGrant,
  MissingPermissionRefusal,
  OrgAgentSessionCreateError,
} from "@opengeni/core";
import { UnsupportedLatencyModeError, withCurrentSandboxBackend } from "@opengeni/config";
import {
  searchSessionMessagesForSubject,
  SessionMessageSearchCursorError,
  withDatabaseQueryCancellation,
} from "@opengeni/db";
import { listWorkspaceBackgroundCommandsForSubject } from "@opengeni/db";
import { isVaultError, vaultErrorFromDatabase } from "@opengeni/db";
import { GoalStoppedWithFailedChatError } from "@opengeni/db";
import { listSessionEventSlices } from "@opengeni/db/session-event-slices";
import * as sessionPreviewSchema from "@opengeni/db/schema";
import { and, eq, sql } from "drizzle-orm";
import { SessionMessageSearchRequest, sessionAgentFieldNamesOrgAgent } from "@opengeni/contracts";
import {
  GitHubRepositoryUnavailableError,
  ModelPolicyRefusedError,
  ModelUnavailableError,
  SessionTargetMachineOfflineError,
} from "@opengeni/contracts";
import {
  ContinueAfterCapabilitySetupRequest,
  GOAL_SESSION_FAILED_RATIONALE,
  goalStoppedWithFailedChat,
  connectionCardNoticeKey,
} from "@opengeni/contracts";
import {
  connectionCardWithdrawals,
  type ConnectionCardWithdrawalKey,
} from "../connection-card-withdrawals";
import type { ContinueAfterCapabilitySetupResponse } from "@opengeni/contracts";
import {
  enqueueCapabilitySetupContinuation,
  getConnectionMetadata,
  getProviderConnectionHomeWorkspace,
  latestConnectionAuthNotice,
  latestCapabilityAuthNotice,
  appendSessionEventsIfLatestAuthCard,
  listAttachedBrowserDevices,
  listInboxItems,
} from "@opengeni/db";
import {
  buildCapabilityCatalog,
  CONNECTED_MACHINE_CAPABILITY_ID,
  integrationDefinitionIdFromCapabilityId,
} from "@opengeni/core";
import { attachedBrowserViewer } from "../attached-browser-viewer";
import { integrationDefinitionSetupItem } from "../mcp/integration-definition-capabilities";
import { capabilitySetupReadiness } from "../capability-setup-readiness";
import {
  marketplacePluginCapabilityItem,
  PLUGIN_CAPABILITY_ID_PREFIX,
} from "../integrations/marketplace-plugin-catalog";
import {
  SITE_FRAME_HEADER,
  siteFrameBodyRefusal,
  withoutFileResources,
} from "@opengeni/contracts/site-session-http";
import {
  requireWorkspace,
  sessionScheduleTargets,
  type SessionScheduleTargets,
  currentSiteViewerRlsContext,
  nestedPostgresSqlState,
} from "@opengeni/db";
import {
  currentSiteSessionOrigin,
  scheduledTaskViewerSubjectForGrant,
  withSiteSessionOrigin,
} from "@opengeni/core";
import {
  freezeSessionRealtimeConnectionAccounts,
  managedSessionGroupBackend,
  readSessionDetails,
  SessionDetailsCache,
  sessionDetailsContextUnpaired,
} from "@opengeni/core";
import {
  createRealtimeVoiceBilling,
  RealtimeVoiceUnavailableError,
  TranscriptionBillingRefusedError,
} from "@opengeni/core";
import type { CreditDebitAttribution, SessionForkPointRefusal } from "@opengeni/db";
import type {
  LineageNodeWithoutSkills,
  SessionListWithoutSkillsResponse,
  SessionWithoutSkills,
} from "@opengeni/db";
import { requireUsableSessionAvatar } from "./session-avatar";
import { creditDebitAttributionForGrant } from "../access-grant-rls";
import { transcriptionBillingRefusal } from "../transcription/billing-refusal";
import { isNativeIosRequest, purchaseRefusalMessage } from "../http/native-purchase-presentation";
import {
  resolveSiteSessionOrigin,
  siteViewConversationContext,
  withOptionalSiteCommandOrigin,
} from "../site-session-origin";
import { SandboxRecoveryRequest } from "@opengeni/contracts";
import { getManagedHumanSandboxRecovery, consentManagedHumanSandboxRecovery } from "@opengeni/core";
import { SandboxRecoveryConflictError } from "@opengeni/db";
import { codexAccountJson } from "./codex";
import {
  deliverSubscriptionCoreCodexWake,
  getSubscriptionCoreSessionCodexAccounts,
  pinSubscriptionCoreSessionCodexAccount,
} from "@opengeni/db";
import {
  loadCodexSessionPointerProjection,
  type CodexSessionPointerProjection,
} from "../codex-session-pointers";
import {
  getSessionToolEventBindings,
  getToolActionReview,
  getToolReviewDetailsPage,
} from "@opengeni/db";
import {
  AcknowledgeStreamRequest,
  ApplySessionGoalRevisionRequest,
  ListSessionGoalRevisionsQuery,
  RejectSessionGoalRevisionRequest,
  RollbackSessionGoalRevisionRequest,
  ActivateCodexRealtimeConnectionRequest,
  AttachViewerRequest,
  BeginSessionRealtimeRequest,
  ClearSessionContextRequest,
  CodexRealtimeWebrtcRequest,
  PrepareSessionRealtimeConnectionRequest,
  SessionRealtimeWebsocketRequest,
  ClientSessionEvent,
  CompactSessionContextRequest,
  CreateSessionRequest,
  DeleteSessionQueueItemRequest,
  EditSessionQueueItemRequest,
  EndSessionRealtimeRequest,
  FsDeleteRequest,
  FsListBatchRequest,
  FsListRequest,
  FsMkdirRequest,
  FsMoveRequest,
  FsReadRequest,
  FsWriteRequest,
  ForkSessionRequest,
  HumanInputRequestStatus,
  GitDiffRequest,
  GitReadBatchRequest,
  GitLogRequest,
  GitShowRequest,
  GitStatusRequest,
  MoveSessionQueueItemRequest,
  PtyCloseRequest,
  PtyOpenRequest,
  PtyResizeRequest,
  PtyWriteRequest,
  PublishSandboxFileArtifactRequest,
  RenewSessionRealtimeRequest,
  SyncSessionRealtimeLedgerRequest,
  SessionCodexAccountPinRequest,
  SessionControlRequest,
  SessionRetryRequest,
  SESSION_EVENT_RAW_DELTA_TYPES,
  SESSION_EVENT_BOOKKEEPING_STEP_TYPES,
  SESSION_EVENT_CONVERSATION_FILTER_HEADER,
  SESSION_EVENT_CONVERSATION_FILTER_VERSION,
  SessionEventPayloadMode,
  SessionEventReadDirection,
  SessionEventReadMode,
  SessionEventLatestClass,
  SessionEventResultMode,
  SessionScopeSubjectId,
  SessionEventSemanticClass,
  SessionEventType,
  SessionMcpServerId,
  SaveNewSessionDraftRequest,
  compactSessionEventResult,
  sessionEventLatestClassToSemanticClass,
  SaveComposerDraftRequest,
  SubmitComposerDraftRequest,
  SteerSessionQueueItemRequest,
  SteerSessionMessageRequest,
  TerminalExecRequest,
  UpdateSessionChannelRequest,
  UpdateSessionAttentionRequest,
  UpdateSessionArchiveRequest,
  UpdateSessionRetentionRequest,
  UpdateSessionUnattendedRequest,
  SetSessionUsageLimitRequest,
  UpdateSessionPinRequest,
  UpdateSessionGoalRequest,
  UpdateSessionMcpApprovalPolicyRequest,
  UpdateSessionRequest,
  UpdateSessionVisibilityRequest,
  SetSessionModelSettingsRequest,
  type SetSessionModelSettingsResponse,
  SessionVisibility,
  UpdateSessionToolPolicyRequest,
  UpdateSessionAgentRequest,
  UpdateSessionSkillsRequest,
  RemoveSessionResourcesRequest,
  AgentConfigError,
  ViewerHeartbeatRequest,
  WORKSPACE_CONTROL_ACTOR_MAX_BYTES,
  WORK_CLAIM_CANONICAL_KEY_MAX_BYTES,
  WORK_CLAIM_DISCOVERY_LIMIT,
  WORK_CLAIM_NAMESPACE_MAX_BYTES,
  WORK_DISCOVERY_QUERY_MAX_CHARS,
  WORK_DISCOVERY_RECENT_HOURS_MAX,
  WorkClaimSubjectFilter as WorkClaimSubjectFilterSchema,
  WorkClaimSubjectType,
  normalizeWorkClaimCanonicalKey,
  normalizeWorkClaimNamespace,
  workspaceControlUtf8Bytes,
  type AccessGrant,
  type AttachViewerResponse,
  type SandboxBackend,
  type LineageNode,
  type Session,
  type SessionStatus,
  type WorkClaimSubjectFilter,
  type SessionGoalRevision,
  type AgentTopologyPageResponse,
  type ErrorCode,
  type SessionAuthorizationOperation,
  type SessionQueueSnapshot,
  type TerminalPtyExitedPayload,
  type TerminalPtyOutputDeltaPayload,
  type TerminalPtyStartedPayload,
  type VaultApiError,
  VAULT_ERROR_HTTP_STATUS,
} from "@opengeni/contracts";
import {
  realtimeModelCapabilities,
  resolveOpenAiLiveModel,
  streamTokenDegraded,
} from "@opengeni/config";
import {
  recordAuditEvent,
  acceptSessionApprovalDecision,
  SessionApprovalAnswerError,
  acceptSessionHumanInputResponse,
  clearSessionGoal,
  clearSessionContext,
  getOpenPtySession,
  getEnrollment,
  getLiveEnrollmentConnection,
  getRetainedProcess,
  getSandbox,
  getSession,
  readActiveSandbox,
  deleteSessionTreeIfQuiescent,
  getSessionEvent,
  getSessionForSubject,
  getSessionGoal,
  getLatestSessionModelContext,
  getSessionHumanInputRequest,
  getSessionGoalWithContinuation,
  getSessionGoalRevision,
  getSessionQueueSnapshot,
  getStreamAcknowledgment,
  insertPtySession,
  listSessionEventConversationBookkeeping,
  listSessionEventPage,
  listSessionHumanInputRequests,
  listSessionGoalRevisionPage,
  listSessionGoalRevisions,
  rejectSessionGoalRevisionWithEvent,
  listSessionIdsInGroup,
  countAllSessionsInGroup,
  listSessionDiscoverySummaries,
  listSessionDiscoveryAncestorPaths,
  listSessionsForSubject,
  listSessionEntriesForSubject,
  getLatestStartedSessionTurn,
  listSessionTurns,
  projectEffectiveControlForRelatedAccess,
  projectSessionForRelatedAccess,
  recordStreamAcknowledgment,
  requestSessionCompaction,
  setSessionChannel,
  ChannelNotFoundError,
  SessionAgentNotFoundError,
  getAgent,
  SessionAgentRequiresPrivateChatError,
  ChannelAudienceMismatchError,
  setSessionAttention,
  setSessionPin,
  SessionAttentionVersionConflictError,
  SessionArchiveBlockedError,
  SessionArchiveBusyError,
  SessionArchiveFinalError,
  SessionArchiveRestoreRootError,
  SessionPinVersionConflictError,
  SessionArchivedPinError,
  SessionArchivePersonalWorkspaceError,
  SessionPinAccessError,
  SessionListAccessError,
  SessionListCursorError,
  SessionListCursorExpiredError,
  SESSION_LIST_MAX_SESSION_IDS,
  decodeSessionListCursor,
  revokeViewer,
  setSessionGoalStatusWithEvent,
  upsertSessionGoalWithEvent,
  updatePtySessionActivity,
  QueueCommandConflictError,
  PersonalSessionInitiatorRequiredError,
  beginSessionRealtimeInTransaction,
  activateSessionRealtimeConnectionInTransaction,
  claimSessionRealtimeConnectionInTransaction,
  completeSessionRealtimeConnectionInTransaction,
  endSessionRealtimeInTransaction,
  failSessionRealtimeConnectionInTransaction,
  NewSessionDraftConflictError,
  SessionCommandIdempotencyError,
  SessionModelSettingsMismatchError,
  SessionControlConflictError,
  StopNeedsConfirmationError,
  SessionRealtimeConflictError,
  SessionToolPolicyVersionConflictError,
  SessionContextBusyError,
  SessionCreateConnectionSelectionUnavailableError,
  workspaceControlRequestLockTimeoutMs,
  SessionTenancyAccessError,
  SessionTenancyConflictError,
  SessionTenancyInvalidRequestError,
  SessionTenancyNotActivatedError,
  SessionVisibilityWorkConflictError,
  HumanInputResponseValidationError,
  SkillHumanResponseError,
  latestWorkspaceCapture,
  sessionLatestWorkspaceCapture,
  renewSessionRealtimeInTransaction,
  syncSessionRealtimeLedgerInTransaction,
  setSessionKeepLive,
  withWorkspaceSessionActivityRls,
  withWorkspaceRls,
  workspaceCaptureAtRevision,
  type AppendEventInput,
  type SandboxOpenPtySessionRow,
  type SandboxPtyProcessIdentity,
  type SandboxRetainedProcess,
  type Database,
  type SessionDiscoveryCursor,
  type SessionDiscoveryOrderBy,
  type SessionDiscoveryAncestor,
} from "@opengeni/db";
import {
  backgroundCommandActivityForSessions,
  listSessionBackgroundCommands,
  requestSessionBackgroundCommandCancellation,
} from "@opengeni/db/session-background-commands";
import {
  appendAndPublishEvents,
  boundSessionEventHttpPage,
  coalesceSessionEventDeltasWithCoverage,
  publishDurableSessionEvents,
} from "@opengeni/events";
import {
  createRealtimeWebsocketConnection,
  RealtimeWebsocketBrokerError,
  realtimeWebsocketProvider,
} from "../realtime-websocket";
import {
  prepareExternalLinkTurnAdmission,
  externalContinuationCommitAuthorizer,
} from "@opengeni/core";
import { z, ZodError } from "zod";
import {
  runConcurrentChannelAReads,
  withChannelA,
  withChannelARead,
  type ChannelAContext,
  type ChannelAHandle,
  type ChannelAOperation,
} from "../sandbox/channel-a";
import {
  connectedCommandStopRpc,
  deliverConnectedCommandStop,
} from "../sandbox/command-completion";
import {
  NatsControlRpc,
  negotiateCapabilities,
  negotiateSelfhostedCapabilities,
  resolveConnectedMachineWorkspaceRoot,
  selectBackend,
  SelfhostedSession,
  usesAgentTransport,
} from "@opengeni/runtime/sandbox";
import { InferenceRegionRestrictedError } from "@opengeni/runtime/model-call";
import type { Context, Hono, MiddlewareHandler } from "hono";
import { requireAiProcessingConsent } from "./ai-processing-consent";
import { HTTPException } from "hono/http-exception";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import {
  getManagedAuthRequestActorEpoch,
  hasPermission,
  requireAccessGrant,
  requireAccessGrantAuthorization,
  requireFreshAccessGrant,
  rotateSessionMcpCredentialsForRequest,
  hasVerifiedOwningUserAuthorization,
  requirePermission,
  requireSessionAuthorization,
  withSessionAuthorizationReadReuse,
  requireSessionAuthorizationListScope,
  resolveWorkspaceCatalogSettings,
  withResolvedSessionAuthorization,
  SESSION_AUTHORIZATION_DEFAULT_REAUTHORIZE_MS,
  SessionAuthorizationDeniedError,
  SessionAuthorizationUnavailableError,
  SessionTenancyManagedHumanRequiredError,
  SessionTenancyPersistenceOutcomeUnknownError,
  type AccessGrantAuthorization,
  type ResolvedSessionAuthorization,
} from "@opengeni/core";
import type { ApiRouteDeps } from "@opengeni/core";
import { SessionRetryConflictError } from "@opengeni/db";
import { reauthorizeSiteSessionRequest } from "../site-publishing/session-request-authority";
import {
  attachViewer,
  detachViewer,
  heartbeatSessionViewer,
  mintDesktopStream,
  mintTerminalStream,
  readGroupLease,
  resolveActiveDesktopTransport,
  viewerHeartbeatIntervalMs,
  viewerIdleDrainMs,
  viewerInteractionAgeFor,
  type DesktopStreamMint,
  type TerminalStreamMint,
  type ViewerServices,
} from "../sandbox/viewer";
import {
  buildSessionCodexRealtimeBroker,
  CodexRealtimeBrokerError,
  codexRealtimeFailureLogAttributes,
} from "../codex-realtime";
import {
  acceptSessionUserMessage,
  validateSessionMcpCredentialUpdates,
  controlHumanSessionWorkstream,
  archiveHumanSessionWorkstream,
  retryFailedSession,
  createSessionForRequest,
  deleteHumanQueuePrompt,
  editHumanQueuePrompt,
  getActorNewSessionDraft,
  resolveMemberExecutionDefault,
  getManagedHumanSessionCreateCapabilities,
  getHumanComposerDraft,
  forkManagedHumanSession,
  moveHumanQueuePrompt,
  readSessionLineage,
  saveHumanComposerDraft,
  saveActorNewSessionDraft,
  SessionSpawnDeniedError,
  sessionSpawnDenialEnvelope,
  steerHumanQueuePrompt,
  submitComposerDraftForRequest,
  updateSessionMcpApprovalPolicy,
  updateManagedHumanSessionVisibility,
  previewManagedHumanSessionVisibilityChange,
  updateSessionToolPolicy,
  updateSessionAgent,
  updateSessionSkills,
  removeSessionResources,
  updateSessionProfile,
  setSessionRetention,
  setSessionModel,
  setSessionUnattended,
  workflowIdForSession,
  sessionWithEffectiveToolPolicy,
  resolveSessionToolPolicy,
  workspaceSessionEffectiveToolsContext,
  workspaceSessionToolPolicyContext,
  relayConfigFromSettings,
  getSessionUsageLimitForAccess,
  SessionUsageLimitHttpError,
  sessionUsageLimitForRead,
  setSessionUsageLimitForAccess,
} from "@opengeni/core";
import {
  assertSessionExists,
  boundedLimit,
  requireSessionSequence,
  SESSION_SEQUENCE_HEADER,
} from "../http/common";
import { isAgentActingAsPerson } from "../http/acting-person";
import {
  humanSecretWriteContext,
  canSavePrivateSecretAnswer,
  isSignedInSecretAnswerer,
  prepareSecretAnswers,
  projectSecretAnswerTargets,
  splitSecretAnswers,
} from "../secret-answers";
import { browserSseDeliveryOptions, sseSessionStream } from "../http/sse";
import {
  serveWorkspaceCapture,
  serveWorkspaceCaptureFile,
  WorkspaceCaptureManifestCache,
} from "./workspace-capture";
import {
  publishSandboxFileArtifact,
  SANDBOX_FILE_PUBLISH_WAIT_MS,
} from "../sandbox-file-artifacts";
import { ApiHttpError, approvalForbiddenHttpError } from "../http/api-error";
import { observeWorkDiscovery, summarizeWorkDiscoveryRows } from "../work-discovery-observability";
import { recordAcceptedApiAdmission } from "../admission-trace";
import { parseRequestBody, parseRequestJson, parseRequestQuery } from "../http/request-body";
import { allSettledInOrder } from "../http/settled-in-order";
import { declareRejectionReason } from "../http/rejection-telemetry";
import { liveStreamSignal } from "../http/server-drain";
import { withoutRequestIdleTimeout } from "../http/request-idle-timeout";
import { measureSessionCreatePhase } from "../session-create-observability";
import { errorMessage } from "@opengeni/contracts/values";

type SessionRouteDeps = ApiRouteDeps & Pick<ViewerServices, "establishSandboxSession">;

/** One immediate stop attempt; a sleeping compute sandbox wakes within it. */
const BACKGROUND_COMMAND_STOP_DELIVERY_TIMEOUT_MS = 5_000;
/** How long after a chat began waiting a card found already done still continues its agent. */
const ALREADY_DONE_CONTINUE_WINDOW_MS = 24 * 60 * 60 * 1000;
/** The chat still waits on the card: its next view sends the request again. */
function alreadyDoneSettleRetryError(): ApiHttpError {
  return new ApiHttpError(503, {
    code: "upstream_unavailable",
    message: "The chat's wait could not be cleared. Try again.",
    retryable: true,
  });
}
/** Readers without schedule authority see no schedule relationship at all. */
const NO_SESSION_SCHEDULE_TARGETS: SessionScheduleTargets = {
  scheduled: new Set<string>(),
  upcoming: new Set<string>(),
  waitingForEvents: new Set<string>(),
  waits: null,
};

/**
 * The automations posting into these sessions, for a reader allowed to run
 * schedules and control chats; wait details cover what that person can see.
 */
async function sessionScheduleTargetsForGrant(
  db: ApiRouteDeps["db"],
  grant: AccessGrant,
  workspaceId: string,
  sessionIds: string[],
): Promise<SessionScheduleTargets> {
  if (
    !hasPermission(grant.permissions, "scheduled_tasks:run") ||
    !hasPermission(grant.permissions, "sessions:control")
  ) {
    return NO_SESSION_SCHEDULE_TARGETS;
  }
  return await sessionScheduleTargets(db, workspaceId, sessionIds, {
    viewer: async () => await scheduledTaskViewerSubjectForGrant(db, grant),
  });
}

/** What the session list and header show about the automations posting into a chat. */
function sessionAutomationFacts(targets: SessionScheduleTargets, sessionId: string) {
  return {
    hasSchedules: targets.scheduled.has(sessionId),
    hasUpcomingSchedules: targets.upcoming.has(sessionId),
    waitingForEvents: targets.waitingForEvents.has(sessionId),
    ...(targets.waits ? { automationWait: targets.waits.get(sessionId) ?? null } : {}),
  };
}
const VIEWER_LIFECYCLE_PERMISSIONS = ["stream:view", "terminal:attach", "files:write"] as const;

/**
 * Bounded responder kind recorded on a child's requires-action resolution
 * notice for its parent: a key principal is `api`, a signed agent attempt is
 * `agent_attempt`, and every other HTTP caller is a human. Never a subject id.
 */
function childRequiresActionRespondedByKindForGrant(
  grant: Pick<AccessGrant, "principalKind">,
): "human" | "api" | "agent_attempt" | "system" {
  if (grant.principalKind === "api_key" || grant.principalKind === "configured_key") return "api";
  if (grant.principalKind === "agent_attempt") return "agent_attempt";
  if (grant.principalKind === "service") return "system";
  return "human";
}

function requireViewerLifecyclePermission(grant: AccessGrant): void {
  if (
    VIEWER_LIFECYCLE_PERMISSIONS.some((permission) => hasPermission(grant.permissions, permission))
  ) {
    return;
  }
  throw new MissingPermissionRefusal("stream:view", {
    message: "You don't have permission to watch or use this chat's computer.",
  });
}

const PARTIAL_DETAILS_TTL_MS = 2_000;

const ptyIdentity = (pty: SandboxOpenPtySessionRow): SandboxPtyProcessIdentity => ({
  leaseId: pty.leaseId,
  sandboxGroupId: pty.sandboxGroupId,
  retainedProcessId: pty.retainedProcessId,
  openAdmissionId: pty.openAdmissionId,
  execSessionId: pty.execSessionId,
  leaseEpoch: pty.leaseEpoch,
  providerBackend: pty.providerBackend,
  providerInstanceId: pty.providerInstanceId,
  routeKind: pty.routeKind,
  routeTargetId: pty.routeTargetId,
  routeEpoch: pty.routeEpoch,
});

const drainOpenedPty = async (handle: ChannelAHandle, execSessionId: number): Promise<void> => {
  let chars = "\u0004";
  while (handle.routingSession.hasRetainedProcess(execSessionId)) {
    await handle.routingSession.writeStdinForProcessControl({
      sessionId: execSessionId,
      chars,
      yieldTimeMs: 250,
      maxOutputTokens: 128,
    });
    chars = "";
  }
};

const failPtyPersistenceAndDrain = (persistenceError: unknown, drainError: unknown): never => {
  throw new AggregateError(
    [persistenceError, drainError],
    "PTY persistence failed and the exact opened process could not be drained",
    { cause: drainError },
  );
};

const projectQueueSnapshot = (
  snapshot: SessionQueueSnapshot,
  sessionId: string,
  access: "target" | "root",
): SessionQueueSnapshot => ({
  ...snapshot,
  effectiveControl: projectEffectiveControlForRelatedAccess(
    snapshot.effectiveControl,
    sessionId,
    access,
  ),
});

/** The notices a finished card may have opened, by every name its continuation knows. */
function connectionCardNoticeKeys(
  payload: ContinueAfterCapabilitySetupRequest,
  target: { capabilityId: string; endpointUrl?: string | undefined },
  askedScopes: readonly string[],
): ConnectionCardWithdrawalKey[] {
  const keys = new Map<string, boolean>();
  if ("connectionId" in payload) {
    // The account works again, and holds the access this card asked for:
    // other chats' cards for the same reconnect or the same access are done.
    keys.set(
      connectionCardNoticeKey({ providerDomain: "", connectionId: payload.connectionId }),
      true,
    );
    if (askedScopes.length)
      keys.set(
        connectionCardNoticeKey({
          providerDomain: "",
          connectionId: payload.connectionId,
          reason: "insufficient_scope",
          scopes: askedScopes,
        }),
        true,
      );
  } else
    keys.set(
      connectionCardNoticeKey({ providerDomain: "", capability: { id: target.capabilityId } }),
      false,
    );
  if (target.endpointUrl)
    keys.set(
      connectionCardNoticeKey({
        providerDomain: "",
        setupRequest: { endpointUrl: target.endpointUrl },
      }),
      false,
    );
  return [...keys].map(([key, accountWide]) => ({ key, accountWide }));
}

// ══════════════════════ Channel-A structured services (P4.4) ══════════════
//
// FileSystem (list/read/write/delete) + Git (status/diff/log/show) + Terminal
// (exec + interactive PTY), all served API-DIRECT: each route does
//   requireAccessGrant BEFORE Zod parse  ->  resume the box by id in-process
//   (cold->warming CAS + viewer holder)  ->  SandboxChannelAService method
//   ->  inline JSON  ->  release holder + drop handle.
// NO Temporal, NO worker RPC, NO NATS round-trip — reads never ride the bus
// (which would corrupt SSE gap-fill). The notifications (fs.changed/git.changed
// /terminal.pty.*) ride A1 via appendAndPublishEvents. Gated behind
// sandboxOwnershipEnabled (the lease is dormant otherwise). Explicit
// HTTPException(400/404/409) — never a raw ZodError -> 500.

// FS uses files:read for reads, files:write for mutations; Git is read-only
// (rides files:read); Terminal exec + PTY ride terminal:attach.

type ChannelARouteCtx = ChannelAContext & {
  grant: AccessGrant;
  waitSignal: AbortSignal;
  operation: ChannelAOperation;
};

async function parseChannelABody<Schema extends z.ZodType>(
  c: Context,
  schema: Schema,
): Promise<z.output<Schema>> {
  const raw = await c.req.json().catch(() => undefined);
  return parseRequestBody(schema, raw ?? {}, { status: 400, message: "invalid request body" });
}

/** State and helpers that several of the route groups below share. */
function createSessionRouteHelpers(deps: SessionRouteDeps) {
  const { settings, db, bus, workflowClient, objectStorage } = deps;
  const channelAServices = {
    db,
    settings,
    bus,
    objectStorage,
    observability: deps.observability,
    // Read at call time: route-only compositions (tests) have no workflow client.
    wakeSessionWorkflow: (input: Parameters<typeof workflowClient.wakeSessionWorkflow>[0]) =>
      workflowClient.wakeSessionWorkflow(input),
  };

  const requestSessionAuthorization = new WeakMap<Request, ResolvedSessionAuthorization>();

  const relatedSessionAccessFor = (c: Context): "target" | "root" =>
    requestSessionAuthorization.get(c.req.raw)?.relatedSessionAccess ?? "root";

  // ── API-direct stream capabilities + viewer attach (P1.4) ─────────────────
  //
  // All IN-PROCESS: capability negotiation reads the descriptor + the group
  // lease (liveness/epoch); viewer attach acquires a holder on the group lease
  // and (when cold) spins the box up via resume-by-id — NO worker, NO Temporal.
  // Gated behind sandboxOwnershipEnabled (the lease is inert with the flag off).
  //
  // ROUTE DISCIPLINE: requireAccessGrant BEFORE any Zod parse; explicit
  // HTTPException(400) on a parse failure (never a raw ZodError → 500);
  // HTTPException(409) on an epoch fence.

  function assertOwnershipEnabled(): void {
    if (!settings.sandboxOwnershipEnabled) {
      // The viewer-holder lifecycle rides the sandbox lease, which is dormant
      // until the flag flips per-environment. A 404 (not 403) keeps the route
      // invisible while disabled — it does not exist for this deployment yet.
      throw new HTTPException(404, {
        message: "sandbox ownership is not enabled for this deployment",
      });
    }
  }

  // Shared preamble: grant BEFORE parse, ownership gate, session lookup. Returns
  // the resolved context the channel-a seam needs (session narrowed non-null).
  async function channelAPreamble(
    c: Context,
    permission: "files:read" | "files:write" | "terminal:attach",
    operation: ChannelAOperation,
  ): Promise<ChannelARouteCtx> {
    const workspaceId = c.req.param("workspaceId") ?? "";
    const grant = await requireAccessGrant(c, deps, workspaceId, permission);
    assertOwnershipEnabled();
    const sessionId = c.req.param("sessionId") ?? "";
    const session = await getSession(db, workspaceId, sessionId);
    if (!session) {
      throw new HTTPException(404, { message: "session not found" });
    }
    return {
      grant,
      accountId: grant.accountId,
      workspaceId,
      // A session stored on a removed backend (OpenSandbox) is served on the
      // backend it runs on now.
      session: withCurrentSandboxBackend(settings, session),
      subjectId: grant.subjectId,
      waitSignal: c.req.raw.signal,
      operation,
    };
  }

  return {
    channelAServices,
    requestSessionAuthorization,
    relatedSessionAccessFor,
    assertOwnershipEnabled,
    channelAPreamble,
  };
}

type SessionRouteHelpers = ReturnType<typeof createSessionRouteHelpers>;

function registerSessionAccessMiddleware(
  app: Hono,
  deps: SessionRouteDeps,
  helpers: SessionRouteHelpers,
): void {
  const { requestSessionAuthorization } = helpers;
  // Every deployment has one fail-closed authorization seam for every HTTP
  // session surface. The core boundary always enforces durable Opengeni-owned
  // private-session rules; an embedding host port can add narrower policy.
  // Register it before the routes so a newly added path cannot accidentally
  // inherit workspace access without an explicit operation classification. The
  // long-lived event stream performs its own initial check and bounded
  // reauthorization below.
  const resolveSessionHttp: MiddlewareHandler = async (c, next) => {
    const workspaceId = c.req.param("workspaceId") ?? "";
    const sessionId = c.req.param("sessionId") ?? "";
    // Reject malformed route identifiers before the authorization resolver
    // reaches UUID-typed persistence queries. Besides avoiding a needless DB
    // round trip, this preserves the session surface's non-enumerating 404
    // contract instead of leaking a driver-level 500.
    if (!z.string().uuid().safeParse(sessionId).success) {
      throw new HTTPException(404, { message: "session not found" });
    }
    const operation = sessionAuthorizationOperationForHttp(
      c.req.method,
      new URL(c.req.url).pathname,
      sessionId,
    );
    if (operation === "session.stream.read") {
      await next();
      return;
    }
    if (!operation) {
      throw sessionAuthorizationHttpError(new SessionAuthorizationUnavailableError());
    }
    if (operation === "session.visibility.write" || operation === "session.fork.create") {
      // These product mutations perform their target-free managed-cookie,
      // permission, and activation gates inside core before resolving the
      // target exactly once. Visibility changes remain owner-only; a shared
      // source may be forked by any currently authorized workspace member.
      // Running the generic middleware here would both create a pre-gate
      // existence oracle and double-call the host.
      await next();
      return;
    }
    const grant = await requireAccessGrant(
      c,
      deps,
      workspaceId,
      operation === "session.model.write" ? "sessions:control" : undefined,
    );
    if (operation === "session.model.write" && grant.principalKind === "agent_attempt") {
      throw new ApiHttpError(403, {
        code: "forbidden",
        message: "This route does not accept agent attempt credentials.",
        retryable: false,
      });
    }
    try {
      const authorization = await requireSessionAuthorization(deps, grant, {
        sessionId,
        operation,
        surface: "http",
      });
      if (authorization) requestSessionAuthorization.set(c.req.raw, authorization);
      if (authorization) {
        await withResolvedSessionAuthorization(authorization, next);
        return;
      }
    } catch (error) {
      throw sessionAuthorizationHttpError(error);
    }
    await next();
  };

  const authorizeSessionHttp: MiddlewareHandler = async (c, next) => {
    // Reuse only facts for a bounded HTTP read; the host still decides each
    // operation. Streams reauthorize over time and writers must read live facts.
    if (c.req.method === "GET" && !c.req.path.endsWith("/events/stream")) {
      return await withSessionAuthorizationReadReuse(() => resolveSessionHttp(c, next));
    }
    return await resolveSessionHttp(c, next);
  };

  app.use("/v1/workspaces/:workspaceId/sessions/:sessionId/*", authorizeSessionHttp);

  // Turn usage is the product server's billing data, never a relayed browser's.
  for (const route of ["events", "events/stream", "turns"]) {
    app.use(
      `/v1/workspaces/:workspaceId/sessions/:sessionId/${route}`,
      stripCreditUsageForRelayedBrowsers,
    );
  }
}

function registerSessionCollectionRoutes(app: Hono, deps: SessionRouteDeps): void {
  const { settings, db, objectStorage } = deps;
  app.get("/v1/workspaces/:workspaceId/session-tenancy/capabilities", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const authorization = await requireAccessGrantAuthorization(
      c,
      deps,
      workspaceId,
      "sessions:create",
    );
    return c.json(await getManagedHumanSessionCreateCapabilities(deps, authorization, workspaceId));
  });

  app.post("/v1/workspaces/:workspaceId/sessions", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const authorization = await measureSessionCreatePhase(deps.observability, "authorization", () =>
      requireAccessGrantAuthorization(c, deps, workspaceId, "sessions:create"),
    );
    const grant = authorization.grant;
    let payload: unknown;
    try {
      payload = await measureSessionCreatePhase(deps.observability, "body_read", () =>
        c.req.json(),
      );
    } catch {
      return c.json(
        {
          code: "INVALID_SESSION_CREATE_REQUEST",
          message: "Invalid session create request: request body must contain valid JSON",
        },
        422,
      );
    }
    // A realtime shell admits no turn; the realtime entry points gate provider use separately.
    const intent = payload as { initialMessage?: unknown; goal?: unknown } | null;
    if (typeof intent?.initialMessage === "string" || intent?.goal != null) {
      await requireAiProcessingConsent(c, deps);
    }
    let session: Session;
    try {
      const requestedProfile = CreateSessionRequest.parse(
        withoutOrgAgentFieldsForPreflight(payload),
      ).profile;
      // only a person present in the app or the host's server sets a
      // task usage limit; an agent acting for a person cannot, even null.
      if (
        (payload as { usageLimitMicros?: unknown }).usageLimitMicros !== undefined &&
        isAgentActingAsPerson(c)
      ) {
        throw new SessionUsageLimitHttpError(
          403,
          "session_usage_limit_forbidden",
          "Only a person or the application's server can set a task usage limit.",
        );
      }
      const origin = await measureSessionCreatePhase(deps.observability, "site_origin", () =>
        resolveSiteSessionOrigin(
          db,
          grant,
          c.req.header("x-opengeni-site-id"),
          c.req.header("x-opengeni-site-version"),
          // A frame without a published Site (inline HTML, a preview) is
          // recorded as that frame, so its later requests reach this session.
          {
            marker: c.req.header("x-opengeni-site-frame"),
            frameId: c.req.header("x-opengeni-site-frame-id"),
          },
        ),
      );
      // Site provenance binds the private audience, not the agent's tools or
      // capabilities. Ordinary session creation resolves the viewer's settings.
      const siteOrigin = origin ?? currentSiteSessionOrigin();
      if (siteOrigin && currentSiteViewerRlsContext()?.siteId !== siteOrigin.siteId) {
        // The console's own Site view (this request names the Site's id and
        // version without a frame marker; Site code is always marked)
        // attaches the person's files to the first message, as it does to
        // every later one. Site code still may not, and neither does an
        // origin carried over from elsewhere in the request.
        const consoleSiteView =
          Boolean(origin?.siteId) && c.req.header(SITE_FRAME_HEADER) === undefined;
        const refused = siteFrameBodyRefusal(
          "sessions.create",
          "/sessions",
          consoleSiteView ? withoutFileResources(payload) : payload,
        );
        if (refused)
          return c.json(
            {
              code: "SITE_SESSION_TOOLS_FORBIDDEN",
              message: "This session field must be set in the console, not by an app page",
              details: { code: "site_frame_field_forbidden", field: refused },
            },
            403,
          );
        // Ordinary Site viewers use native Only-me ownership. An agent preview
        // inherits its parent's native visibility; the Site audience binding
        // additionally restricts that execution to the parent's real owner.
        if (grant.principalKind !== "agent_attempt")
          (payload as Record<string, unknown>).visibility = "private";
        // Started beside the Site in the console's Site view (its id and
        // version without a frame marker: not Site code, which the bridge
        // always marks), by someone who may publish it: the first message
        // says which Site "the Site" is. Later messages carry the console's
        // own context. Server-authored; the caller's context was refused above.
        if (
          siteOrigin.siteId &&
          c.req.header(SITE_FRAME_HEADER) === undefined &&
          hasPermission(grant.permissions, "artifacts:publish", grant.permissionMode) &&
          typeof (payload as { initialMessage?: unknown }).initialMessage === "string"
        ) {
          const context = await siteViewConversationContext(db, grant, siteOrigin);
          if (context) (payload as Record<string, unknown>).modelContext = context;
        }
      }
      // A chat with an Only me agent is Only me unless the caller chose;
      // choosing shared is refused when the chat is bound.
      await defaultAgentChatVisibility(deps, grant, workspaceId, payload);
      // Checked before anything is created: an avatar the chat could not show
      // refuses the request instead of leaving a half-made chat.
      if (requestedProfile?.avatar) {
        await requireUsableSessionAvatar(deps, grant, requestedProfile.avatar, {
          sharedWithWorkspace: (payload as { visibility?: unknown }).visibility !== "private",
        });
      }
      const agentChat = await prepareAgentChatCreate(deps, grant, workspaceId, payload);
      // The response reads after the commit use more pooled connections at
      // once than the create does. Ask for them now, so they open while the
      // create runs instead of holding the response. Only a hint: it writes
      // nothing, decides nothing and cannot fail the request.
      await measureSessionCreatePhase(deps.observability, "connection_prewarm", () =>
        prewarmSessionCreateResponseReads(db, acceptsCompactSessionResponse(c)),
      );
      const create = () =>
        createSessionForRequest(deps, grant, workspaceId, payload, authorization, agentChat);
      session = await measureSessionCreatePhase(deps.observability, "core_create", () =>
        origin ? withSiteSessionOrigin(origin, create) : create(),
      );
    } catch (error) {
      return sessionCreateErrorResponse(c, error);
    }
    // A creator may exempt its new session from the idle-session archive (a
    // persistent agent, for example). Creation committed; this only marks it.
    if ((payload as { keepLive?: unknown }).keepLive === true) {
      const kept = await setSessionKeepLive(db, {
        workspaceId,
        sessionId: session.id,
        keepLive: true,
      });
      if (kept.status === "updated") session = { ...session, retention: kept.retention };
    }
    // The requested name, description and avatar, written as the person's own
    // (a user title stays pinned over automatic titling). Creation committed;
    // a failure here leaves an ordinary chat that can still be renamed.
    const profile = (payload as { profile?: CreateSessionRequest["profile"] }).profile;
    if (profile && (profile.title || profile.description || profile.avatar)) {
      try {
        const updated = await updateSessionProfile(
          deps,
          grant,
          session.id,
          {
            title: profile.title,
            description: profile.description ?? undefined,
            avatar: profile.avatar,
          },
          "user",
        );
        session = {
          ...session,
          title: updated.title,
          titleSource: profile.title ? "user" : session.titleSource,
          description: updated.description,
          avatar: updated.avatar,
        };
      } catch (error) {
        deps.observability?.warn("session create profile write failed", {
          sessionId: session.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    // Creation committed. Independent response reads may overlap on a pool;
    // keep policy failures outside the create-rejection boundary.
    const [response, usageLimit] = await readSessionResponsePair(
      db,
      () =>
        measureSessionCreatePhase(deps.observability, "response_projection", () =>
          withEffectivePolicy(
            deps,
            workspaceId,
            grant.subjectId,
            session,
            compactSessionResponse(c),
          ),
        ),
      () =>
        (payload as { usageLimitMicros?: unknown }).usageLimitMicros !== undefined
          ? sessionUsageLimitForRead(db, session, { subjectId: grant.subjectId })
          : Promise.resolve(undefined),
    );
    return c.json(usageLimit ? { ...response, usageLimit } : response, 202);
  });

  app.get("/v1/workspaces/:workspaceId/new-session-draft", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const authorization = await requireAccessGrantAuthorization(
      c,
      deps,
      workspaceId,
      "sessions:read",
    );
    const grant = authorization.grant;
    const catalog = await resolveWorkspaceCatalogSettings(db, settings, {
      accountId: grant.accountId,
      workspaceId,
    });
    const [draft, memberDefault] = await Promise.all([
      getActorNewSessionDraft(
        { settings: catalog.settings, db },
        grant,
        workspaceId,
        authorization,
      ),
      resolveMemberExecutionDefault(db, settings, {
        accountId: grant.accountId,
        workspaceId,
        subjectId: grant.subjectId,
      }),
    ]);
    // A fresh form starts on the caller's own default when it is usable now.
    // Without one the draft keeps its usual shape and the form follows the
    // workspace default.
    return c.json(
      memberDefault.usable && memberDefault.target
        ? { ...draft, memberDefaultExecutionTarget: memberDefault.target }
        : draft,
    );
  });

  app.put("/v1/workspaces/:workspaceId/new-session-draft", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const authorization = await requireAccessGrantAuthorization(
      c,
      deps,
      workspaceId,
      "sessions:create",
    );
    const grant = authorization.grant;
    let payload: unknown;
    try {
      payload = await c.req.json();
    } catch {
      return c.json(
        {
          code: "INVALID_NEW_SESSION_DRAFT_REQUEST",
          message: "Invalid new-session draft request: request body must contain valid JSON",
        },
        422,
      );
    }
    try {
      SaveNewSessionDraftRequest.parse(payload);
      const catalog = await resolveWorkspaceCatalogSettings(db, settings, {
        accountId: grant.accountId,
        workspaceId,
      });
      return c.json(
        await saveActorNewSessionDraft(
          { settings: catalog.settings, db, objectStorage },
          grant,
          workspaceId,
          payload,
          authorization.canonicalManagedHumanSession,
          authorization,
        ),
      );
    } catch (error) {
      if (error instanceof NewSessionDraftConflictError) {
        return c.json(
          {
            code: "NEW_SESSION_DRAFT_CONFLICT",
            message: error.message,
            currentRevision: error.currentRevision,
          },
          409,
        );
      }
      if (error instanceof ZodError) {
        return c.json(
          {
            code: "INVALID_NEW_SESSION_DRAFT_REQUEST",
            message: `Invalid new-session draft request: ${zodErrorFields(error)} failed schema validation`,
          },
          422,
        );
      }
      throw error;
    }
  });

  app.get("/v1/workspaces/:workspaceId/session-message-search", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const authorization = await requireAccessGrantAuthorization(
      c,
      deps,
      workspaceId,
      "sessions:read",
    );
    const grant = authorization.grant;
    // A single-session filter is not authority: both searches use the complete
    // live host/agent list scope, plus ordinary private/archive/RLS boundaries.
    let authorizationScope;
    try {
      authorizationScope = await requireSessionAuthorizationListScope(deps, grant, "http");
    } catch (error) {
      throw sessionAuthorizationHttpError(error);
    }
    const raw = c.req.query();
    const parsed = parseRequestQuery(
      SessionMessageSearchRequest,
      {
        ...raw,
        ...(raw.limit !== undefined ? { limit: Number(raw.limit) } : {}),
        ...(raw.recentSessions !== undefined ? { recentSessions: Number(raw.recentSessions) } : {}),
      },
      { status: 400, message: "Invalid session message search request" },
    );
    try {
      return c.json(
        await searchSessionMessagesForSubject(
          db,
          workspaceId,
          parsed,
          {
            subjectId: grant.subjectId,
            ...(authorizationScope ? { authorizationScope } : {}),
            personalWorkspaceOwnerException: hasVerifiedOwningUserAuthorization(authorization),
          },
          { signal: c.req.raw.signal },
        ),
      );
    } catch (error) {
      if (error instanceof SessionListAccessError)
        throw new HTTPException(403, { message: error.message, cause: error });
      if (error instanceof SessionMessageSearchCursorError)
        throw new HTTPException(400, { message: error.message });
      // Clients are told to cancel superseded searches, so an abort here is a
      // routine client disconnect, never a server failure. Match the existing
      // client-gone convention (mcp/request-abort.ts): 499 with an empty body,
      // which a departed client never reads and monitors never count as 5xx.
      if (c.req.raw.signal.aborted || (error instanceof Error && error.name === "AbortError"))
        return new Response(null, { status: 499 });
      throw error;
    }
  });

  app.get("/v1/workspaces/:workspaceId/sessions", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    // First-use authorization may admit a member. Do not cancel that write.
    const authorization = await requireAccessGrantAuthorization(
      c,
      deps,
      workspaceId,
      "sessions:read",
    );
    const signal = c.req.raw.signal;
    const readSessionList = async () => {
      const grant = authorization.grant;
      let authorizationScope;
      try {
        authorizationScope = await requireSessionAuthorizationListScope(deps, grant, "http");
      } catch (error) {
        throw sessionAuthorizationHttpError(error);
      }
      // Console-only command projection shares chat discovery authorization; it
      // neither adds a command lifecycle nor changes ordinary session responses.
      if (c.req.query("view") === "running_commands") {
        const cursor = c.req.query("cursor");
        if (cursor !== undefined && !z.string().uuid().safeParse(cursor).success)
          throw new HTTPException(400, { message: "Invalid running command cursor" });
        try {
          return c.json(
            await listWorkspaceBackgroundCommandsForSubject(
              db,
              workspaceId,
              {
                subjectId: grant.subjectId,
                ...(authorizationScope ? { authorizationScope } : {}),
                personalWorkspaceOwnerException: hasVerifiedOwningUserAuthorization(authorization),
              },
              cursor,
            ),
          );
        } catch (error) {
          if (error instanceof SessionListAccessError)
            throw new HTTPException(403, { message: error.message, cause: error });
          throw error;
        }
      }
      const pageView = c.req.query("view") === "page";
      const query = sessionListQuery(c.req.query(), pageView);
      const projection = c.req.query("projection");
      if (projection !== undefined && projection !== "summary")
        throw new HTTPException(400, { message: 'projection must be "summary"' });
      if (projection && !pageView)
        throw new HTTPException(400, { message: 'summary projection requires view="page"' });
      const summary = projection === "summary";
      let page:
        | SessionListWithoutSkillsResponse
        | Awaited<ReturnType<typeof listSessionEntriesForSubject>>;
      try {
        const listOptions: Parameters<typeof listSessionsForSubject>[2] = {
          subjectId: grant.subjectId,
          limit: boundedLimit(query.limit),
          materializeSnapshot: pageView,
          ...(query.cursor ? { cursor: query.cursor } : {}),
          ...(query.search ? { search: query.search } : {}),
          ...(query.pinsOnly ? { pinsOnly: true } : {}),
          ...(query.includeTotals ? { includeTotals: true } : {}),
          ...(query.needsYouOnly ? { needsYouOnly: true } : {}),
          ...(query.contentArchivedOnly ? { contentArchivedOnly: true } : {}),
          ...(query.mineOnly ? { mineOnly: true } : {}),
          ...(query.includePinned === false ? { includePinned: false } : {}),
          ...(query.archivedOnly ? { archivedOnly: true } : {}),
          ...(query.sortBy ? { sortBy: query.sortBy } : {}),
          ...(query.archiveStatus ? { archiveStatus: query.archiveStatus } : {}),
          ...(query.parentSessionId !== undefined
            ? { parentSessionId: query.parentSessionId }
            : {}),
          ...(query.channelId !== undefined ? { channelId: query.channelId } : {}),
          ...(query.originSiteId ? { originSiteId: query.originSiteId } : {}),
          ...(query.siteAccessId ? { siteAccessId: query.siteAccessId } : {}),
          ...(query.siteConversations ? { siteConversations: query.siteConversations } : {}),
          ...(query.scheduledRuns ? { scheduledRuns: query.scheduledRuns } : {}),
          ...(query.scheduledTaskId !== undefined
            ? { scheduledTaskId: query.scheduledTaskId }
            : {}),
          ...(query.createdBy ? { createdBy: query.createdBy } : {}),
          ...(query.updatedFrom ? { updatedFrom: query.updatedFrom } : {}),
          ...(query.updatedBefore ? { updatedBefore: query.updatedBefore } : {}),
          ...(query.createdFrom ? { createdFrom: query.createdFrom } : {}),
          ...(query.createdBefore ? { createdBefore: query.createdBefore } : {}),
          ...(query.scopeSubjectId ? { scopeSubjectId: query.scopeSubjectId } : {}),
          ...(query.sessionIds ? { sessionIds: query.sessionIds } : {}),
          ...(authorizationScope ? { authorizationScope } : {}),
          // A managed human's own personal workspace has no membership row, so
          // the list's removal fence must fall back to the organization-membership
          // pointer, only with verified native or external owning-user provenance.
          personalWorkspaceOwnerException: hasVerifiedOwningUserAuthorization(authorization),
        };
        // A compact response never carries Skill folders, so its read leaves them unread.
        page = summary
          ? await listSessionEntriesForSubject(db, workspaceId, listOptions)
          : await listSessionsForSubject(
              db,
              workspaceId,
              listOptions,
              acceptsCompactSessionResponse(c) ? "omit" : "read",
            );
      } catch (error) {
        if (error instanceof SessionListAccessError) {
          throw new HTTPException(403, { message: error.message, cause: error });
        }
        if (error instanceof SessionListCursorExpiredError) {
          // The caller's short-lived snapshot is no longer usable. Keep this
          // distinct from auth, network, and validation failures so clients can
          // rebase a retained continuation exactly once instead of retrying the
          // expired cursor forever.
          throw new HTTPException(410, { message: error.message });
        }
        if (error instanceof SessionListCursorError) {
          throw new HTTPException(400, { message: error.message });
        }
        throw error;
      }
      // The page body carries this fact directly. Preserve the historical array
      // body for older clients while still making its older-pin omission visible
      // to raw HTTP consumers without changing that response shape.
      c.header("x-opengeni-pinned-truncated", page.pinnedTruncated === true ? "true" : "false");
      const pageSessionIds = [...page.pinned, ...page.sessions].map((session) => session.id);
      // The decorations read independent facts about the same page, so they run
      // together instead of adding one database round trip after another. The
      // compact projection carries no execution configuration to decorate.
      const policyRead =
        "projection" in page
          ? null
          : loadEffectivePolicyContext(
              deps,
              workspaceId,
              grant.subjectId,
              [...page.pinned, ...page.sessions],
              acceptsCompactSessionResponse(c),
            );
      // Its failure is reported below, after the reads before it, as before.
      void policyRead?.catch(() => undefined);
      const [commandActivity, scheduleTargets] = await allSettledInOrder([
        backgroundCommandActivityForSessions(db, {
          accountId: grant.accountId,
          workspaceId,
          sessionIds: pageSessionIds,
        }),
        sessionScheduleTargetsForGrant(db, grant, workspaceId, pageSessionIds),
      ] as const);
      if ("projection" in page) {
        const decorateEntry = (session: (typeof page.sessions)[number]) => ({
          ...session,
          ...sessionAutomationFacts(scheduleTargets, session.id),
          ...(commandActivity.has(session.id)
            ? { backgroundCommandActivity: commandActivity.get(session.id)! }
            : {}),
        });
        return c.json({
          ...page,
          ...(query.hasPageFilters ? { filtersApplied: true as const } : {}),
          ...(query.originSiteId ? { originSiteId: query.originSiteId } : {}),
          ...(query.scheduledTaskId !== undefined
            ? { scheduledTaskId: query.scheduledTaskId }
            : {}),
          pinned: page.pinned.map(decorateEntry),
          ...(query.siteAccessId ? { siteAccessId: query.siteAccessId } : {}),
          sessions: page.sessions.map(decorateEntry),
        });
      }
      // The response varies by Accept from the point the policy read used to start.
      compactSessionResponse(c);
      const policy = await policyRead;
      if (!policy) throw new Error("Session list policy context was not loaded");
      const decorate = (session: SessionWithoutSkills): SessionChatResponse => {
        const activity = commandActivity.get(session.id);
        const decorated = {
          ...session,
          ...sessionAutomationFacts(scheduleTargets, session.id),
          ...(activity ? { backgroundCommandActivity: activity } : {}),
        };
        return sessionResponse(decorated, policy);
      };
      if (pageView) {
        return c.json({
          ...page,
          ...(query.hasPageFilters ? { filtersApplied: true as const } : {}),
          ...(query.originSiteId ? { originSiteId: query.originSiteId } : {}),
          ...(query.scheduledTaskId !== undefined
            ? { scheduledTaskId: query.scheduledTaskId }
            : {}),
          pinned: page.pinned.map(decorate),
          ...(query.siteAccessId ? { siteAccessId: query.siteAccessId } : {}),
          sessions: page.sessions.map(decorate),
        });
      }
      // Same-major compatibility: listSessions() has historically returned an
      // array. Preserve that wire shape while adding personal pin metadata/order;
      // cursor consumers opt into the additive page view. A query flag rather
      // than a /sessions/page path is deliberate: an older API safely ignores it
      // and returns its historical array instead of treating "page" as a UUID.
      return c.json([...page.pinned, ...page.sessions].map(decorate));
    };
    try {
      signal.throwIfAborted();
      // PostgreSQL joins its protocol cancel before returning the transaction
      // connection to the pool.
      const response = await withDatabaseQueryCancellation(db, signal, readSessionList);
      return signal.aborted ? new Response(null, { status: 499 }) : response;
    } catch (error) {
      // A superseded search is a client disconnect, not a server failure.
      if (signal.aborted) return new Response(null, { status: 499 });
      throw error;
    }
  });

  app.get("/v1/workspaces/:workspaceId/agent-topology", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:read");
    let authorizationScope;
    try {
      authorizationScope = await requireSessionAuthorizationListScope(deps, grant, "http");
    } catch (error) {
      throw sessionAuthorizationHttpError(error);
    }
    const query = agentTopologyQuery(c.req.query());
    const startedAtMs = performance.now();
    const mode = query.subject ? "subject" : query.query ? "query" : "browse";
    const metricAuthorizationScope = authorizationScope?.kind === "scoped" ? "scoped" : "workspace";
    try {
      const orderBy: SessionDiscoveryOrderBy =
        query.query || query.subject ? "relevance" : "updatedAt";
      const page = await listSessionDiscoverySummaries(db, workspaceId, {
        limit: query.limit,
        orderBy,
        subjectId: grant.subjectId,
        ...(query.cursor ? { cursor: query.cursor } : {}),
        ...(query.parentSessionId !== undefined ? { parentSessionId: query.parentSessionId } : {}),
        ...(query.rootSessionId ? { rootSessionId: query.rootSessionId } : {}),
        ...(query.query ? { query: query.query } : {}),
        ...(query.statuses ? { statuses: query.statuses } : {}),
        activeOnly: query.activeOnly,
        ...(query.recentHours !== undefined ? { recentHours: query.recentHours } : {}),
        ...(query.subject ? { subject: query.subject } : {}),
        ...(query.claimLimit !== undefined ? { claimLimit: query.claimLimit } : {}),
        includeWorkDiscovery: true,
        ...(authorizationScope ? { authorizationScope } : {}),
      });
      const ancestorPaths =
        query.query || query.subject
          ? await listSessionDiscoveryAncestorPaths(
              db,
              workspaceId,
              page.sessions.map((session) => session.id),
              authorizationScope ?? undefined,
              grant.subjectId,
            )
          : new Map<string, SessionDiscoveryAncestor[]>();
      const sessions: AgentTopologyPageResponse["sessions"] = page.sessions.map((session) => {
        const blocker = session.effectiveControl.primaryBlocker;
        return {
          id: session.id,
          title: session.title,
          titleTruncated:
            session.titleOriginalChars !== null &&
            session.titleOriginalChars > Array.from(session.title ?? "").length,
          parentSessionId: session.parentSessionId,
          rootSessionId: session.rootSessionId,
          nestedAgentDepth: session.nestedAgentDepth,
          ancestorPath: (ancestorPaths.get(session.id) ?? []).map((ancestor) => ({
            id: ancestor.id,
            title: ancestor.title,
            titleTruncated:
              ancestor.titleOriginalChars !== null &&
              ancestor.titleOriginalChars > Array.from(ancestor.title ?? "").length,
          })),
          status: session.status,
          goal: session.goal
            ? {
                status: session.goal.status,
                summary: session.goal.text,
                summaryTruncated:
                  session.goal.textOriginalChars > Array.from(session.goal.text).length,
              }
            : null,
          pause: {
            state: session.effectiveControl.state,
            additionalBlockerCount: session.effectiveControl.additionalBlockerCount,
            source: blocker
              ? {
                  kind: blocker.kind,
                  ...(blocker.sessionId ? { sessionId: blocker.sessionId } : {}),
                  displayName: blocker.displayName,
                  displayNameTruncated:
                    blocker.displayNameOriginalChars > Array.from(blocker.displayName).length,
                }
              : null,
          },
          children: session.treeStats,
          relatedWork: session.workDiscovery,
          createdAt: session.createdAt,
          updatedAt: session.updatedAt,
        };
      });
      const response = {
        sessions,
        total: page.total,
        hasMore: page.hasMore,
        humanAdvisoriesEnabled: true,
        nextCursor: page.nextCursor
          ? encodeAgentTopologyCursor({
              cursor: page.nextCursor,
              parentSessionId: query.parentSessionId === undefined ? "all" : query.parentSessionId,
              rootSessionId: query.rootSessionId ?? null,
              query: query.query ?? null,
              statuses: query.statuses ?? [],
              activeOnly: query.activeOnly,
              recentHours: query.recentHours ?? null,
              subject: query.subject ?? null,
              claimLimit: query.claimLimit ?? null,
            })
          : null,
      } satisfies AgentTopologyPageResponse;
      observeWorkDiscovery(deps.observability, {
        surface: "agent_topology",
        mode,
        outcome: sessions.length === 0 ? "empty" : "ok",
        authorizationScope: metricAuthorizationScope,
        durationMs: performance.now() - startedAtMs,
        responseBytes: Buffer.byteLength(JSON.stringify(response), "utf8"),
        ...summarizeWorkDiscoveryRows(sessions),
      });
      return c.json(response);
    } catch (error) {
      observeWorkDiscovery(deps.observability, {
        surface: "agent_topology",
        mode,
        outcome: "error",
        authorizationScope: metricAuthorizationScope,
        durationMs: performance.now() - startedAtMs,
        responseBytes: 0,
        resultCount: 0,
        overlapCount: 0,
        matchCounts: {},
      });
      throw error;
    }
  });
}

function registerToolEventRoutes(app: Hono, deps: SessionRouteDeps): void {
  const { db } = deps;
  // Server-to-server companion to the event read, never a browser route.
  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/tool-event-bindings", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const auth = await requireAccessGrantAuthorization(c, deps, workspaceId, "sessions:read");
    if (!isToolPresentationRead(c, auth)) throw new HTTPException(404, { message: "Not found" });
    const input = parseRequestBody(
      z
        .object({
          eventIds: z.array(z.string().uuid()).min(1).max(64),
          connections: z
            .array(
              z
                .object({ serverId: z.string().min(1).max(256), connectionId: z.string().uuid() })
                .strict(),
            )
            .min(1)
            .max(128),
        })
        .strict(),
      await c.req.json().catch(() => null),
      { status: 400, message: "Invalid event selection" },
    );
    c.header("Cache-Control", "private, no-store");
    return c.json(
      await getSessionToolEventBindings(db, {
        ...input,
        accountId: auth.grant.accountId,
        workspaceId,
        sessionId: c.req.param("sessionId"),
      }),
    );
  });

  app.get("/v1/workspaces/:workspaceId/sessions/:sessionId/tool-reviews/:approvalId", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const auth = await requireAccessGrantAuthorization(c, deps, workspaceId, "sessions:read");
    const { grant } = auth;
    const input = {
      expectedTurnId: presentationReviewTurnId(c, auth),
      accountId: grant.accountId,
      workspaceId,
      sessionId: c.req.param("sessionId"),
      approvalId: c.req.param("approvalId"),
    };
    const review = await getToolActionReview(db, { ...input, viewerSubjectId: grant.subjectId });
    if (!review) throw new HTTPException(404, { message: "Review not found" });
    c.header("Cache-Control", "private, no-store");
    return c.json(review);
  });

  app.get(
    "/v1/workspaces/:workspaceId/sessions/:sessionId/tool-reviews/:approvalId/details",
    async (c) => {
      const workspaceId = c.req.param("workspaceId");
      const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:read");
      const query = parseRequestQuery(
        z.object({
          actionDigest: z.string().regex(/^[0-9a-f]{64}$/),
          path: z.string().max(2048).default(""),
          offset: z.coerce.number().int().min(0).max(4_194_304).default(0),
        }),
        c.req.query(),
        { status: 400, message: "Invalid review page" },
      );
      const input = {
        accountId: grant.accountId,
        workspaceId,
        sessionId: c.req.param("sessionId"),
        approvalId: c.req.param("approvalId"),
        ...query,
      };
      const page = await getToolReviewDetailsPage(db, input);
      if (!page) throw new HTTPException(404, { message: "Review details unavailable" });
      c.header("Cache-Control", "private, no-store");
      return c.json(page);
    },
  );
}

function registerSessionDetailRoutes(
  app: Hono,
  deps: SessionRouteDeps,
  helpers: SessionRouteHelpers,
): void {
  const { settings, db, bus } = deps;
  const { relatedSessionAccessFor } = helpers;
  const sessionDetailsCache = new SessionDetailsCache();

  app.get("/v1/workspaces/:workspaceId/sessions/:sessionId", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:read");
    const sessionId = c.req.param("sessionId");
    if (!z.string().uuid().safeParse(sessionId).success) {
      throw new HTTPException(404, { message: "session not found" });
    }
    // A compact response never carries Skill folders, so its read leaves them unread.
    const session = await getSessionForSubject(
      db,
      workspaceId,
      sessionId,
      grant.subjectId,
      relatedSessionAccessFor(c),
      acceptsCompactSessionResponse(c) ? "omit" : "read",
    );
    if (!session) {
      throw new HTTPException(404, { message: "session not found" });
    }
    // Independent reads of the already-authorized session: the effective
    // policy context depends only on the session row, not on the activity or
    // schedule annotations, so all three are read concurrently.
    const [[activity, scheduleTargets, policy], usageLimit] = await readSessionResponsePair(
      db,
      () =>
        Promise.all([
          backgroundCommandActivityForSessions(db, {
            accountId: grant.accountId,
            workspaceId,
            sessionIds: [sessionId],
          }),
          sessionScheduleTargetsForGrant(db, grant, workspaceId, [sessionId]),
          loadEffectivePolicyContext(
            deps,
            workspaceId,
            grant.subjectId,
            [session],
            compactSessionResponse(c),
          ),
        ]),
      () => sessionUsageLimitForRead(db, session, { subjectId: grant.subjectId }),
    );
    return c.json(
      sessionResponse(
        {
          ...session,
          ...(usageLimit ? { usageLimit } : {}),
          ...sessionAutomationFacts(scheduleTargets, sessionId),
          ...(activity.get(sessionId)
            ? { backgroundCommandActivity: activity.get(sessionId) }
            : {}),
        },
        policy,
      ),
    );
  });

  app.get("/v1/workspaces/:workspaceId/sessions/:sessionId/configuration", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:control");
    const sessionId = c.req.param("sessionId");
    if (!z.string().uuid().safeParse(sessionId).success) {
      throw new HTTPException(404, { message: "session not found" });
    }
    const session = await getSessionForSubject(
      db,
      workspaceId,
      sessionId,
      grant.subjectId,
      relatedSessionAccessFor(c),
    );
    if (!session) throw new HTTPException(404, { message: "session not found" });
    const policy = await loadEffectivePolicyContext(
      deps,
      workspaceId,
      grant.subjectId,
      [session],
      false,
    );
    c.header("Cache-Control", "private, no-store");
    return c.json(sessionResponse(session, policy));
  });

  app.get("/v1/workspaces/:workspaceId/sessions/:sessionId/model-context", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:read");
    const sessionId = c.req.param("sessionId");
    if (!z.string().uuid().safeParse(sessionId).success) {
      throw new HTTPException(404, { message: "session not found" });
    }
    const session = await getSessionForSubject(
      db,
      workspaceId,
      sessionId,
      grant.subjectId,
      relatedSessionAccessFor(c),
    );
    if (!session) {
      throw new HTTPException(404, { message: "session not found" });
    }
    return c.json(
      await getLatestSessionModelContext(db, {
        accountId: grant.accountId,
        workspaceId,
        sessionId,
      }),
    );
  });

  // The chat's Details panel: a cheap summary from stored data, no model calls.
  app.get("/v1/workspaces/:workspaceId/sessions/:sessionId/details", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:read");
    const sessionId = c.req.param("sessionId");
    if (!z.string().uuid().safeParse(sessionId).success) {
      throw new HTTPException(404, { message: "session not found" });
    }
    const session = await getSessionForSubject(
      db,
      workspaceId,
      sessionId,
      grant.subjectId,
      relatedSessionAccessFor(c),
      "omit",
    );
    if (!session) {
      throw new HTTPException(404, { message: "session not found" });
    }
    c.header("Cache-Control", "private, no-store");
    const input = {
      accountId: grant.accountId,
      workspaceId,
      subjectId: grant.subjectId,
      session,
    };
    const cacheKey = sessionDetailsCache.key(input);
    const cached = sessionDetailsCache.get(cacheKey);
    if (cached) return c.json(cached);
    let complete = true;
    const details = await readSessionDetails(deps, input, (part, error) => {
      complete = false;
      deps.observability?.warn("session details part unavailable", {
        part,
        error: error instanceof Error ? error.message : String(error),
      });
    });
    // A part that failed, or a context whose summary has not landed yet, is
    // retried soon, without every panel open rerunning all parts.
    sessionDetailsCache.set(
      cacheKey,
      details,
      complete && !sessionDetailsContextUnpaired(details) ? undefined : PARTIAL_DETAILS_TTL_MS,
    );
    return c.json(details);
  });

  app.get("/v1/workspaces/:workspaceId/sessions/:sessionId/background-commands", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const sessionId = c.req.param("sessionId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:read");
    const commands = await listSessionBackgroundCommands(db, {
      accountId: grant.accountId,
      workspaceId,
      sessionId,
      activeOnly: true,
    });
    return c.json({ commands });
  });

  app.delete(
    "/v1/workspaces/:workspaceId/sessions/:sessionId/background-commands/:commandId",
    async (c) => {
      const workspaceId = c.req.param("workspaceId");
      const sessionId = c.req.param("sessionId");
      const commandId = c.req.param("commandId");
      if (!z.string().uuid().safeParse(commandId).success) {
        throw new HTTPException(404, { message: "background command not found" });
      }
      const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:control");
      const result = await requestSessionBackgroundCommandCancellation(db, {
        accountId: grant.accountId,
        workspaceId,
        sessionId,
        commandId,
        subjectId: grant.subjectId,
      });
      if (!result.command) {
        throw new HTTPException(404, { message: "background command not found" });
      }
      const { stopTarget, ...body } = result;
      if (stopTarget) {
        // Deliver the cancellation now rather than on the next reconciliation
        // pass. The runner's pushed exit settles the command; when this
        // delivery fails, the reconciler delivers it on its next pass.
        const budgetMs = Math.min(
          settings.sandboxSelfhostedControlTimeoutMs,
          BACKGROUND_COMMAND_STOP_DELIVERY_TIMEOUT_MS,
        );
        const delivery = await deliverConnectedCommandStop(
          connectedCommandStopRpc({
            db,
            settings,
            connect: async () => bus.getRequestConnection(),
            budgetMs,
          }),
          stopTarget,
          budgetMs,
        );
        if (!delivery.delivered) {
          deps.observability?.warn("background command stop delivery deferred", {
            commandId,
            error: delivery.error,
          });
        }
      }
      return c.json(body);
    },
  );
}

function registerSessionConfigurationRoutes(app: Hono, deps: SessionRouteDeps): void {
  app.put("/v1/workspaces/:workspaceId/sessions/:sessionId/model-settings", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const sessionId = c.req.param("sessionId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:control");
    const parsed = SetSessionModelSettingsRequest.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      throw new ApiHttpError(400, {
        code: "validation_failed",
        message: "Invalid session model settings request.",
        retryable: false,
        details: { fields: zodErrorFields(parsed.error) },
      });
    }
    try {
      const result = await setSessionModel(deps, grant, sessionId, parsed.data, "http");
      return c.json<SetSessionModelSettingsResponse>({
        sessionId,
        model: result.model,
        reasoningEffort: result.reasoningEffort,
        latencyMode: result.latencyMode,
        effectiveFrom: result.effectiveFrom,
        releasedCapacityWaitTurnId: result.releasedCapacityWaitTurnId,
      });
    } catch (error) {
      if (error instanceof SessionModelSettingsMismatchError) {
        throw new ApiHttpError(409, {
          code: "conflict",
          message: error.message,
          retryable: false,
          details: { reason: "model_settings_mismatch", current: error.current },
        });
      }
      if (error instanceof SessionCommandIdempotencyError) {
        throw new ApiHttpError(409, {
          code: "idempotency_conflict",
          message: error.message,
          retryable: false,
        });
      }
      if (error instanceof HTTPException && error.status === 422) {
        throw new ApiHttpError(400, {
          code: "validation_failed",
          message: error.message,
          retryable: false,
        });
      }
      throw error;
    }
  });

  app.put("/v1/workspaces/:workspaceId/sessions/:sessionId/visibility", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const sessionId = c.req.param("sessionId");
    const authorization = await requireAccessGrantAuthorization(c, deps, workspaceId);
    const parsed = UpdateSessionVisibilityRequest.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      throw new ApiHttpError(422, {
        code: "validation_failed",
        message: "Invalid session visibility request.",
        retryable: false,
        details: { fields: zodErrorFields(parsed.error) },
      });
    }
    try {
      return c.json(
        await updateManagedHumanSessionVisibility(
          deps,
          authorization,
          workspaceId,
          sessionId,
          parsed.data,
          "http",
        ),
      );
    } catch (error) {
      throw sessionTenancyHttpError(error);
    }
  });

  app.get("/v1/workspaces/:workspaceId/sessions/:sessionId/visibility/preview", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const sessionId = c.req.param("sessionId");
    const authorization = await requireAccessGrantAuthorization(c, deps, workspaceId);
    const target = SessionVisibility.safeParse(c.req.query("visibility"));
    if (!target.success) {
      throw new ApiHttpError(422, {
        code: "validation_failed",
        message: "Invalid session visibility preview request.",
        retryable: false,
        details: { fields: zodErrorFields(target.error) },
      });
    }
    try {
      return c.json(
        await previewManagedHumanSessionVisibilityChange(
          deps,
          authorization,
          workspaceId,
          sessionId,
          target.data,
          "http",
        ),
      );
    } catch (error) {
      throw sessionTenancyHttpError(error);
    }
  });

  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/forks", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const sessionId = c.req.param("sessionId");
    const authorization = await requireAccessGrantAuthorization(c, deps, workspaceId);
    const parsed = ForkSessionRequest.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      throw new ApiHttpError(422, {
        code: "validation_failed",
        message: "Invalid session fork request.",
        retryable: false,
        details: { fields: zodErrorFields(parsed.error) },
      });
    }
    try {
      const response = await forkManagedHumanSession(
        deps,
        authorization,
        workspaceId,
        sessionId,
        parsed.data,
        "http",
      );
      return c.json(response, response.replay ? 200 : 201);
    } catch (error) {
      throw sessionTenancyHttpError(error);
    }
  });
}

function registerRealtimeRoutes(app: Hono, deps: SessionRouteDeps): void {
  const { settings, db, bus, workflowClient } = deps;
  const realtimeVoiceBilling = createRealtimeVoiceBilling({ db, settings });

  /** Per-user budget for preparing call connections (eager, so bounded). */
  const instantConnectRateLimit = createConnectionRateLimiter(INSTANT_CONNECT_RATE_LIMIT);

  /** Credit refusal / unavailable deployment voice as an HTTP response, else null. */
  const realtimeVoiceRefusalResponse = async (
    c: Context,
    error: unknown,
  ): Promise<Response | null> => {
    if (error instanceof TranscriptionBillingRefusedError) {
      return transcriptionBillingRefusal(c, error, "live voice", await isNativeIosRequest(c, deps));
    }
    if (error instanceof InferenceRegionRestrictedError) {
      return c.json(
        {
          error: {
            status: 422,
            code: error.code,
            message: error.message,
            retryable: false,
          },
        },
        422,
      );
    }
    if (error instanceof RealtimeVoiceUnavailableError) {
      return c.json(
        {
          error: {
            status: 409,
            code: "realtime_voice_unavailable",
            message: error.message,
            retryable: false,
            details: { reason: error.code },
          },
        },
        409,
      );
    }
    return null;
  };

  /**
   * Bill every started minute observed so far for a deployment-funded call.
   * Owner attribution only when the caller is the voice owner. A settlement
   * failure is logged and retried idempotently on the next heartbeat.
   */
  const settleRealtimeVoice = async (input: {
    grant: { subjectId: string };
    attribution: CreditDebitAttribution;
    workspaceId: string;
    sessionId: string;
    realtimeId: string;
  }) => {
    try {
      return await realtimeVoiceBilling.settle({
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        realtimeId: input.realtimeId,
        callerSubjectId: input.grant.subjectId,
        attribution: input.attribution,
      });
    } catch (error) {
      console.error("realtime voice settlement failed", {
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        realtimeId: input.realtimeId,
        error: errorMessage(error),
      });
      return null;
    }
  };

  const publishRealtimeMutation = async (
    accountId: string,
    workspaceId: string,
    sessionId: string,
    result: {
      eventIds: string[];
      workflowWakeRevision: number | null;
    },
  ): Promise<void> => {
    const events = (
      await Promise.all(result.eventIds.map((eventId) => getSessionEvent(db, workspaceId, eventId)))
    ).filter((event) => event !== null);
    await publishDurableSessionEvents(bus, workspaceId, sessionId, events);
    if (result.workflowWakeRevision !== null) {
      await workflowClient.wakeSessionWorkflow({
        accountId,
        workspaceId,
        sessionId,
        workflowId: workflowIdForSession(sessionId),
        wakeRevision: result.workflowWakeRevision,
      });
    }
  };

  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/realtime", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const sessionId = c.req.param("sessionId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:control");
    await requireAiProcessingConsent(c, deps);
    if (!z.string().uuid().safeParse(sessionId).success) {
      throw new HTTPException(400, { message: "invalid session id" });
    }
    const parsed = parseRequestBody(
      BeginSessionRealtimeRequest,
      await c.req.json().catch(() => null),
      { status: 400, message: "invalid session realtime request" },
    );
    try {
      await realtimeVoiceBilling.admit({
        accountId: grant.accountId,
        workspaceId,
        model: parsed.model,
        attribution: creditDebitAttributionForGrant(grant),
      });
    } catch (error) {
      const refused = await realtimeVoiceRefusalResponse(c, error);
      if (refused) return refused;
      throw error;
    }
    try {
      const result = await withWorkspaceSessionActivityRls(db, workspaceId, async (scopedDb) => {
        const accounts = await freezeSessionRealtimeConnectionAccounts({
          db: scopedDb as unknown as Database,
          settings,
          grant,
          workspaceId,
          sessionId,
        });
        return beginSessionRealtimeInTransaction(scopedDb, {
          accountId: grant.accountId,
          workspaceId,
          sessionId,
          ownerSubjectId: grant.subjectId,
          ...parsed,
          ...accounts,
        });
      });
      await publishRealtimeMutation(grant.accountId, workspaceId, sessionId, result);
      c.header("cache-control", "private, no-store");
      return c.json({ mode: result.mode, replay: result.replay }, result.replay ? 200 : 201);
    } catch (error) {
      throw sessionRealtimeHttpError(error);
    }
  });

  app.patch(
    "/v1/workspaces/:workspaceId/sessions/:sessionId/realtime/:realtimeId/heartbeat",
    async (c) => {
      const workspaceId = c.req.param("workspaceId");
      const sessionId = c.req.param("sessionId");
      const realtimeId = c.req.param("realtimeId");
      const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:control");
      if (
        !z.string().uuid().safeParse(sessionId).success ||
        !z.string().uuid().safeParse(realtimeId).success
      ) {
        throw new HTTPException(400, {
          message: "invalid realtime lifecycle id",
        });
      }
      const parsed = parseRequestBody(
        RenewSessionRealtimeRequest,
        await c.req.json().catch(() => null),
        { status: 400, message: "invalid realtime heartbeat request" },
      );
      try {
        // Settle observed minutes before renewing; out of credits keeps the
        // current lease so the call drains and ends instead of running free.
        const settlement = await settleRealtimeVoice({
          grant,
          attribution: creditDebitAttributionForGrant(grant),
          workspaceId,
          sessionId,
          realtimeId,
        });
        const stop = settlement?.stop ?? null;
        const result = await withWorkspaceSessionActivityRls(db, workspaceId, async (scopedDb) =>
          renewSessionRealtimeInTransaction(scopedDb, {
            workspaceId,
            sessionId,
            realtimeId,
            ownerSubjectId: grant.subjectId,
            ...parsed,
            extendLease: stop === null,
          }),
        );
        await publishRealtimeMutation(grant.accountId, workspaceId, sessionId, result);
        c.header("cache-control", "private, no-store");
        return c.json({
          mode: result.mode,
          replay: result.replay,
          ...(stop && result.mode.state === "active"
            ? {
                stop: {
                  code: stop.code,
                  message: purchaseRefusalMessage(
                    stop.code,
                    stop.message,
                    "live voice",
                    await isNativeIosRequest(c, deps),
                  ),
                },
              }
            : {}),
        });
      } catch (error) {
        throw sessionRealtimeHttpError(error);
      }
    },
  );

  app.delete("/v1/workspaces/:workspaceId/sessions/:sessionId/realtime/:realtimeId", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const sessionId = c.req.param("sessionId");
    const realtimeId = c.req.param("realtimeId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:control");
    if (
      !z.string().uuid().safeParse(sessionId).success ||
      !z.string().uuid().safeParse(realtimeId).success
    ) {
      throw new HTTPException(400, {
        message: "invalid realtime lifecycle id",
      });
    }
    const parsed = parseRequestBody(
      EndSessionRealtimeRequest,
      await c.req.json().catch(() => null),
      { status: 400, message: "invalid realtime end request" },
    );
    try {
      const result = await withWorkspaceSessionActivityRls(db, workspaceId, async (scopedDb) =>
        endSessionRealtimeInTransaction(scopedDb, {
          workspaceId,
          sessionId,
          realtimeId,
          ownerSubjectId: grant.subjectId,
          ownerSubjectLabel: grant.subjectLabel ?? null,
          ...parsed,
        }),
      );
      await publishRealtimeMutation(grant.accountId, workspaceId, sessionId, result);
      await settleRealtimeVoice({
        grant,
        attribution: creditDebitAttributionForGrant(grant),
        workspaceId,
        sessionId,
        realtimeId,
      });
      c.header("cache-control", "private, no-store");
      return c.json({ mode: result.mode, replay: result.replay });
    } catch (error) {
      throw sessionRealtimeHttpError(error);
    }
  });

  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/realtime/webrtc", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const sessionId = c.req.param("sessionId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:control");
    await requireAiProcessingConsent(c, deps);
    if (!z.string().uuid().safeParse(sessionId).success) {
      throw new HTTPException(404, { message: "session not found" });
    }
    const parsed = parseRequestBody(
      CodexRealtimeWebrtcRequest,
      await c.req.json().catch(() => null),
      { status: 422, message: "invalid Codex realtime WebRTC request" },
    );

    c.header("cache-control", "private, no-store");
    try {
      const {
        realtimeId,
        operationId,
        browserInstanceId,
        ownerKey,
        expectedVersion,
        expectedConnectionEpoch,
        rotate,
        browserActivation,
        // Deprecated: the voice's instructions come from the session, never the client.
        instructions: _clientInstructions,
        ...providerRequest
      } = parsed;
      const claim = await withWorkspaceRls(db, workspaceId, async (scopedDb) =>
        scopedDb.transaction(async (tx) => {
          const claimed = await claimSessionRealtimeConnectionInTransaction(
            tx as unknown as Database,
            {
              workspaceId,
              sessionId,
              realtimeId,
              operationId,
              ownerSubjectId: grant.subjectId,
              browserInstanceId,
              ownerKey,
              expectedVersion,
              expectedConnectionEpoch,
              rotate,
              promotionMode: browserActivation === "required" ? "staged" : "legacy",
            },
          );
          if (realtimeModelCapabilities(claimed.mode.model).transport !== "webrtc") {
            throw new CodexRealtimeBrokerError(
              "invalid_request",
              "This voice model does not use WebRTC negotiation",
            );
          }
          return claimed;
        }),
      );
      if (claim.replay) {
        if (
          (claim.connection.state !== "ready" && claim.connection.state !== "active") ||
          !claim.connection.sdpAnswer
        ) {
          throw new SessionRealtimeConflictError(
            "REALTIME_CONNECTION_STATE_CHANGED",
            "Realtime connection operation cannot be replayed; rotate with a new operation",
          );
        }
        const legacyActivation =
          browserActivation !== "required" && claim.connection.state === "ready"
            ? await withWorkspaceRls(db, workspaceId, async (scopedDb) =>
                scopedDb.transaction(async (tx) =>
                  activateSessionRealtimeConnectionInTransaction(tx as unknown as Database, {
                    workspaceId,
                    sessionId,
                    realtimeId,
                    connectionId: claim.connection.id,
                    operationId,
                    ownerSubjectId: grant.subjectId,
                    browserInstanceId,
                    ownerKey,
                    expectedVersion,
                    expectedConnectionEpoch,
                    connectionEpoch: claim.connection.connectionEpoch,
                  }),
                ),
              )
            : null;
        return c.json({
          sdp: claim.connection.sdpAnswer,
          version: "v3" as const,
          model: claim.mode.model,
          connectionId: claim.connection.id,
          connectionEpoch: claim.connection.connectionEpoch,
          startupFenceSequence: claim.connection.startupFenceSequence,
          modeVersion: legacyActivation?.mode.version ?? claim.modeVersion,
          replay: true,
        });
      }
      try {
        await realtimeVoiceBilling.admit({
          accountId: grant.accountId,
          workspaceId,
          model: claim.mode.model,
          attribution: creditDebitAttributionForGrant(grant),
        });
      } catch (error) {
        const refused = await realtimeVoiceRefusalResponse(c, error);
        await withWorkspaceRls(db, workspaceId, async (scopedDb) =>
          scopedDb.transaction(async (tx) =>
            failSessionRealtimeConnectionInTransaction(tx as unknown as Database, {
              workspaceId,
              sessionId,
              realtimeId,
              connectionId: claim.connection.id,
              operationId,
              connectionEpoch: claim.connection.connectionEpoch,
              failureCode:
                error instanceof InferenceRegionRestrictedError ? error.code : "billing_refused",
            }),
          ),
        ).catch(() => undefined);
        if (!refused) throw error;
        return refused;
      }
      const broker = resolveOpenAiLiveModel(claim.mode.model)
        ? buildSessionOpenAiLiveBroker(
            db,
            settings,
            { accountId: grant.accountId, workspaceId, sessionId, subjectId: grant.subjectId },
            claim.mode.model,
            deps.codexFetch,
            { onTicket: (outcome) => observeInstantConnect(deps.observability, outcome) },
          )
        : claim.mode.model === AZURE_LIVE_MODEL_ID
          ? buildSessionAzureLiveBroker(
              db,
              settings,
              { accountId: grant.accountId, workspaceId, sessionId },
              deps.codexFetch,
            )
          : buildSessionCodexRealtimeBroker(
              db,
              settings,
              { accountId: grant.accountId, workspaceId, sessionId },
              deps.codexFetch,
              {
                onTiming: (realtimeSetupPhase, durationMs) =>
                  deps.observability?.info("Realtime setup phase completed", {
                    realtimeSetupPhase,
                    durationMs: Math.round(durationMs),
                  }),
                onConnectionRefused: (refusal) =>
                  deps.observability?.warn(
                    "Realtime WebRTC connection refused; trying the next connected subscription",
                    codexRealtimeFailureLogAttributes(refusal),
                  ),
              },
            );
      try {
        if (
          providerRequest.dataChannelId !== undefined &&
          !resolveOpenAiLiveModel(claim.mode.model)
        ) {
          // Only GPT-Live on the OpenAI API takes a pre-negotiated data
          // channel (its broker decides per region).
          throw new CodexRealtimeBrokerError(
            "invalid_request",
            "This voice model does not take a pre-negotiated data channel",
          );
        }
        const answer = await broker({
          request: providerRequest,
          signal: c.req.raw.signal,
        });
        const completed = await withWorkspaceRls(db, workspaceId, async (scopedDb) =>
          scopedDb.transaction(async (tx) =>
            completeSessionRealtimeConnectionInTransaction(tx as unknown as Database, {
              workspaceId,
              sessionId,
              realtimeId,
              connectionId: claim.connection.id,
              operationId,
              connectionEpoch: claim.connection.connectionEpoch,
              sdpAnswer: answer.sdp,
            }),
          ),
        );
        const legacyActivation =
          browserActivation !== "required"
            ? await withWorkspaceRls(db, workspaceId, async (scopedDb) =>
                scopedDb.transaction(async (tx) =>
                  activateSessionRealtimeConnectionInTransaction(tx as unknown as Database, {
                    workspaceId,
                    sessionId,
                    realtimeId,
                    connectionId: completed.connection.id,
                    operationId,
                    ownerSubjectId: grant.subjectId,
                    browserInstanceId,
                    ownerKey,
                    expectedVersion,
                    expectedConnectionEpoch,
                    connectionEpoch: completed.connection.connectionEpoch,
                  }),
                ),
              )
            : null;
        await settleRealtimeVoice({
          grant,
          attribution: creditDebitAttributionForGrant(grant),
          workspaceId,
          sessionId,
          realtimeId,
        });
        return c.json({
          ...answer,
          connectionId: completed.connection.id,
          connectionEpoch: completed.connection.connectionEpoch,
          startupFenceSequence: completed.connection.startupFenceSequence,
          modeVersion: legacyActivation?.mode.version ?? claim.modeVersion,
          replay: false,
        });
      } catch (error) {
        if (error instanceof CodexRealtimeBrokerError) {
          await withWorkspaceRls(db, workspaceId, async (scopedDb) =>
            scopedDb.transaction(async (tx) =>
              failSessionRealtimeConnectionInTransaction(tx as unknown as Database, {
                workspaceId,
                sessionId,
                realtimeId,
                connectionId: claim.connection.id,
                operationId,
                connectionEpoch: claim.connection.connectionEpoch,
                failureCode: error.reason,
              }),
            ),
          ).catch(() => undefined);
        }
        throw error;
      }
    } catch (error) {
      if (error instanceof SessionRealtimeConflictError) {
        throw sessionRealtimeHttpError(error);
      }
      if (!(error instanceof CodexRealtimeBrokerError)) throw error;
      const failure = codexRealtimeHttpFailure(error);
      deps.observability?.warn(
        "Realtime WebRTC negotiation rejected",
        codexRealtimeFailureLogAttributes(error),
      );
      return c.json(
        {
          error: {
            status: failure.status,
            code: failure.code,
            message: error.message,
            retryable: failure.retryable,
            details: {
              reason: error.reason,
              ...(error.providerStatus === null ? {} : { providerStatus: error.providerStatus }),
            },
          },
        },
        failure.status,
      );
    }
  });

  /**
   * Prepare (or refresh) a WebRTC connection for a call the caller is likely
   * to start (OpenAI Instant Connect), so starting it makes no provider
   * request. Nothing starts, is recorded or billed here: the provider's answer
   * stays sealed in the returned ticket until the call starts with it as
   * `connectionTicket`. Admission is checked now only so a call that would be
   * refused prepares nothing.
   */
  app.post(
    "/v1/workspaces/:workspaceId/sessions/:sessionId/realtime/webrtc/connections",
    async (c) => {
      const workspaceId = c.req.param("workspaceId");
      const sessionId = c.req.param("sessionId");
      const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:control");
      await requireAiProcessingConsent(c, deps);
      if (!z.string().uuid().safeParse(sessionId).success) {
        throw new HTTPException(404, { message: "session not found" });
      }
      const parsed = parseRequestBody(
        PrepareSessionRealtimeConnectionRequest,
        await c.req.json().catch(() => null),
        { status: 422, message: "invalid realtime connection request" },
      );
      c.header("cache-control", "private, no-store");
      const retryAfterSeconds = instantConnectRateLimit.admit(
        `${grant.accountId}:${grant.subjectId}`,
      );
      if (retryAfterSeconds > 0) {
        observeInstantConnect(deps.observability, "rate_limited");
        c.header("retry-after", String(retryAfterSeconds));
        return c.json(
          {
            error: {
              status: 429,
              code: "rate_limited",
              message: "Too many call connections prepared; try again shortly",
              retryable: true,
              details: { retryAfterSeconds },
            },
          },
          429,
        );
      }
      try {
        await realtimeVoiceBilling.admit({
          accountId: grant.accountId,
          workspaceId,
          model: parsed.model,
          attribution: creditDebitAttributionForGrant(grant),
        });
      } catch (error) {
        const refused = await realtimeVoiceRefusalResponse(c, error);
        if (refused) return refused;
        throw error;
      }
      try {
        if (!resolveOpenAiLiveModel(parsed.model)) {
          throw new CodexRealtimeBrokerError(
            "invalid_request",
            "This voice model cannot prepare a connection in advance",
          );
        }
        const prepared = await prepareSessionOpenAiLiveConnection(
          db,
          settings,
          { accountId: grant.accountId, workspaceId, sessionId, subjectId: grant.subjectId },
          {
            model: parsed.model,
            sdp: parsed.sdp,
            dataChannelId: parsed.dataChannelId,
            ticket: parsed.ticket,
            signal: c.req.raw.signal,
            ...(deps.codexFetch ? { fetch: deps.codexFetch } : {}),
          },
        );
        observeInstantConnect(deps.observability, parsed.ticket ? "refreshed" : "prepared");
        return c.json({ ticket: prepared.ticket, expiresAt: prepared.expiresAt.toISOString() });
      } catch (error) {
        if (!(error instanceof CodexRealtimeBrokerError)) throw error;
        observeInstantConnect(deps.observability, "failed");
        const failure = codexRealtimeHttpFailure(error);
        deps.observability?.warn(
          "Realtime WebRTC connection preparation rejected",
          codexRealtimeFailureLogAttributes(error),
        );
        return c.json(
          {
            error: {
              status: failure.status,
              code: failure.code,
              message: error.message,
              retryable: failure.retryable,
              details: {
                reason: error.reason,
                ...(error.providerStatus === null ? {} : { providerStatus: error.providerStatus }),
              },
            },
          },
          failure.status,
        );
      }
    },
  );

  /**
   * Open (or rotate) the provider WebSocket of an active realtime mode: claim
   * the connection, admit billing, mint the provider client secret, and record
   * the connection before the browser opens the socket itself. One handler
   * serves every WebSocket provider; the older per-provider paths stay as
   * aliases for clients loaded before the unified path existed.
   */
  const negotiateRealtimeWebsocket = async (c: Context) => {
    const workspaceId = c.req.param("workspaceId") ?? "";
    const sessionId = c.req.param("sessionId") ?? "";
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:control");
    await requireAiProcessingConsent(c, deps);
    if (!z.string().uuid().safeParse(sessionId).success) {
      throw new HTTPException(404, { message: "session not found" });
    }
    const parsed = parseRequestBody(
      SessionRealtimeWebsocketRequest,
      await c.req.json().catch(() => null),
      { status: 422, message: "invalid realtime WebSocket request" },
    );
    c.header("cache-control", "private, no-store");
    const {
      realtimeId,
      operationId,
      browserInstanceId,
      ownerKey,
      expectedVersion,
      expectedConnectionEpoch,
      rotate,
      language,
      voiceSettings,
    } = parsed;
    let claim: Awaited<ReturnType<typeof claimSessionRealtimeConnectionInTransaction>> | null =
      null;
    let provider: ReturnType<typeof realtimeWebsocketProvider> = null;
    let connectionCompleted = false;
    try {
      claim = await withWorkspaceRls(db, workspaceId, async (scopedDb) =>
        scopedDb.transaction(async (tx) =>
          claimSessionRealtimeConnectionInTransaction(tx as unknown as Database, {
            workspaceId,
            sessionId,
            realtimeId,
            operationId,
            ownerSubjectId: grant.subjectId,
            browserInstanceId,
            ownerKey,
            expectedVersion,
            expectedConnectionEpoch,
            rotate,
            promotionMode: "staged",
          }),
        ),
      );
      if (claim.replay) {
        throw new SessionRealtimeConflictError(
          "REALTIME_CONNECTION_STATE_CHANGED",
          "Realtime client secrets are single-use; reconnect with a new operation",
        );
      }
      provider = realtimeWebsocketProvider(claim.mode.model);
      if (!provider) {
        throw new RealtimeWebsocketBrokerError(
          "model_unavailable",
          "This voice model does not use a WebSocket connection",
        );
      }
      await realtimeVoiceBilling.admit({
        accountId: grant.accountId,
        workspaceId,
        model: claim.mode.model,
        attribution: creditDebitAttributionForGrant(grant),
      });
      const connection = await createRealtimeWebsocketConnection({
        db,
        settings,
        accountId: grant.accountId,
        workspaceId,
        sessionId,
        model: claim.mode.model,
        language,
        voiceSettings,
        fetchImpls: {
          "ai-gateway": deps.codexFetch,
          supergrok: deps.xaiFetch,
          elevenlabs: deps.codexFetch,
        },
      });
      const claimed = claim;
      const completed = await withWorkspaceRls(db, workspaceId, async (scopedDb) =>
        scopedDb.transaction(async (tx) =>
          completeSessionRealtimeConnectionInTransaction(tx as unknown as Database, {
            workspaceId,
            sessionId,
            realtimeId,
            connectionId: claimed.connection.id,
            operationId,
            connectionEpoch: claimed.connection.connectionEpoch,
            sdpAnswer: `${connection.provider}-client-secret-minted`,
          }),
        ),
      );
      connectionCompleted = true;
      // Finish the first-minute settlement before returning the usable connection.
      // A heartbeat may never arrive; do not detach this debit from the request.
      await settleRealtimeVoice({
        grant,
        attribution: creditDebitAttributionForGrant(grant),
        workspaceId,
        sessionId,
        realtimeId,
      });
      const { provider: _provider, ...answer } = connection;
      return c.json({
        ...answer,
        connectionId: completed.connection.id,
        connectionEpoch: completed.connection.connectionEpoch,
        startupFenceSequence: completed.connection.startupFenceSequence,
        modeVersion: claimed.modeVersion,
        // The prior conversation travels in the provider's instructions;
        // clients from earlier releases still read this list.
        initialItems: [],
        replay: false as const,
      });
    } catch (error) {
      if (claim !== null && !claim.replay && !connectionCompleted) {
        const claimed = claim;
        await withWorkspaceRls(db, workspaceId, async (scopedDb) =>
          scopedDb.transaction(async (tx) =>
            failSessionRealtimeConnectionInTransaction(tx as unknown as Database, {
              workspaceId,
              sessionId,
              realtimeId,
              connectionId: claimed.connection.id,
              operationId,
              connectionEpoch: claimed.connection.connectionEpoch,
              failureCode:
                error instanceof RealtimeWebsocketBrokerError
                  ? error.code
                  : error instanceof InferenceRegionRestrictedError
                    ? error.code
                    : error instanceof TranscriptionBillingRefusedError ||
                        error instanceof RealtimeVoiceUnavailableError
                      ? "billing_refused"
                      : `${provider?.id ?? "websocket"}_error`,
            }),
          ),
        ).catch(() => undefined);
      }
      const refused = await realtimeVoiceRefusalResponse(c, error);
      if (refused) return refused;
      if (error instanceof SessionRealtimeConflictError) throw sessionRealtimeHttpError(error);
      if (!(error instanceof RealtimeWebsocketBrokerError)) throw error;
      const status =
        error.code === "credential_unavailable" || error.code === "voice_unavailable" ? 409 : 502;
      return c.json(
        {
          error: {
            status,
            code: `${provider?.errorCodePrefix ?? "REALTIME"}_${error.code.toUpperCase()}`,
            message: error.message,
            retryable: error.code === "provider_error",
            // The provider-neutral reason, which clients word in their own language.
            details: { reason: error.code },
          },
        },
        status,
      );
    }
  };

  app.post(
    "/v1/workspaces/:workspaceId/sessions/:sessionId/realtime/websocket",
    negotiateRealtimeWebsocket,
  );

  app.post(
    "/v1/workspaces/:workspaceId/sessions/:sessionId/realtime/gateway",
    negotiateRealtimeWebsocket,
  );

  app.post(
    "/v1/workspaces/:workspaceId/sessions/:sessionId/realtime/supergrok",
    negotiateRealtimeWebsocket,
  );

  app.post(
    "/v1/workspaces/:workspaceId/sessions/:sessionId/realtime/:realtimeId/connections/:connectionId/activate",
    async (c) => {
      const workspaceId = c.req.param("workspaceId");
      const sessionId = c.req.param("sessionId");
      const realtimeId = c.req.param("realtimeId");
      const connectionId = c.req.param("connectionId");
      const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:control");
      await requireAiProcessingConsent(c, deps);
      if (
        !z.string().uuid().safeParse(sessionId).success ||
        !z.string().uuid().safeParse(realtimeId).success ||
        !z.string().uuid().safeParse(connectionId).success
      ) {
        throw new HTTPException(400, {
          message: "invalid realtime connection id",
        });
      }
      const parsed = parseRequestBody(
        ActivateCodexRealtimeConnectionRequest,
        await c.req.json().catch(() => null),
        { status: 422, message: "invalid realtime connection activation" },
      );
      try {
        const result = await withWorkspaceRls(db, workspaceId, async (scopedDb) =>
          scopedDb.transaction(async (tx) =>
            activateSessionRealtimeConnectionInTransaction(tx as unknown as Database, {
              workspaceId,
              sessionId,
              realtimeId,
              connectionId,
              ownerSubjectId: grant.subjectId,
              ...parsed,
            }),
          ),
        );
        c.header("cache-control", "private, no-store");
        return c.json({ mode: result.mode, replay: result.replay });
      } catch (error) {
        throw sessionRealtimeHttpError(error);
      }
    },
  );

  app.post(
    "/v1/workspaces/:workspaceId/sessions/:sessionId/realtime/:realtimeId/sync",
    async (c) => {
      const workspaceId = c.req.param("workspaceId");
      const sessionId = c.req.param("sessionId");
      const realtimeId = c.req.param("realtimeId");
      const authorization = await requireAccessGrantAuthorization(
        c,
        deps,
        workspaceId,
        "sessions:control",
      );
      const grant = authorization.grant;
      await requireAiProcessingConsent(c, deps);
      // Sync only reads membership. Use the shared fence throughout, including
      // linked delegation: a provisioning read would lock the member row before
      // the session, while a personal machine claim checks it after the session.
      const membership = { membershipFence: "shared" } as const;
      const beforeCommit = externalContinuationCommitAuthorizer(authorization, membership);
      const captureLinked = prepareExternalLinkTurnAdmission(authorization, membership);
      if (
        !z.string().uuid().safeParse(sessionId).success ||
        !z.string().uuid().safeParse(realtimeId).success
      ) {
        throw new HTTPException(400, { message: "invalid realtime ledger id" });
      }
      const parsed = parseRequestBody(
        SyncSessionRealtimeLedgerRequest,
        await c.req.json().catch(() => null),
        { status: 422, message: "invalid realtime ledger sync request" },
      );
      try {
        const result = await withWorkspaceSessionActivityRls(
          db,
          workspaceId,
          async (scopedDb) => {
            // Acquire origin authority before inference/session locks. A deferred
            // realtime session has no initial worker turn; capture its exact
            // linked actor when the ledger actually admits ordinary agent work.
            await beforeCommit?.(scopedDb as unknown as Database);
            return syncSessionRealtimeLedgerInTransaction(
              scopedDb,
              {
                workspaceId,
                sessionId,
                realtimeId,
                ownerSubjectId: grant.subjectId,
                ownerSubjectLabel: grant.subjectLabel ?? null,
                ...parsed,
                controlLockTimeoutMs: workspaceControlRequestLockTimeoutMs(),
              },
              captureLinked
                ? {
                    afterDelegationAdmission: async ({ turnId }) =>
                      captureLinked(scopedDb as unknown as Database, sessionId, turnId),
                  }
                : {},
            );
          },
          undefined,
          // External reauthorization takes the organization-membership lock,
          // which precedes the tenancy fence and the canonical session prefix.
          beforeCommit ? membership.membershipFence : false,
        );
        await publishRealtimeMutation(grant.accountId, workspaceId, sessionId, result);
        c.header("cache-control", "private, no-store");
        return c.json({ accepted: result.accepted, outbound: result.outbound });
      } catch (error) {
        throw sessionRealtimeHttpError(error);
      }
    },
  );
}

function registerSessionStateRoutes(
  app: Hono,
  deps: SessionRouteDeps,
  helpers: SessionRouteHelpers,
): void {
  const { db } = deps;
  const { relatedSessionAccessFor } = helpers;
  // Personal pin only: this is organization state for the authenticated member,
  // not a mutation of the shared session. It deliberately requires read access
  // (not session control) and returns 404 for a foreign/inaccessible session.
  app.put("/v1/workspaces/:workspaceId/sessions/:sessionId/pin", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const authorization = await requireAccessGrantAuthorization(
      c,
      deps,
      workspaceId,
      "sessions:read",
    );
    const grant = authorization.grant;
    const sessionId = c.req.param("sessionId");
    if (!z.string().uuid().safeParse(sessionId).success) {
      throw new HTTPException(404, { message: "session not found" });
    }
    const parsed = parseRequestBody(UpdateSessionPinRequest, await c.req.json().catch(() => null), {
      status: 400,
      message: "invalid session pin request",
    });
    try {
      const session = await setSessionPin(db, {
        workspaceId,
        subjectId: grant.subjectId,
        sessionId,
        // Same owner-only personal-workspace fallback as the list above.
        personalWorkspaceOwnerException: hasVerifiedOwningUserAuthorization(authorization),
        ...parsed,
      });
      if (!session) {
        throw new HTTPException(404, { message: "session not found" });
      }
      return c.json(
        await withEffectivePolicy(
          deps,
          workspaceId,
          grant.subjectId,
          projectSessionForRelatedAccess(session, relatedSessionAccessFor(c)),
          compactSessionResponse(c),
        ),
      );
    } catch (error) {
      if (error instanceof SessionPinAccessError) {
        throw new HTTPException(403, { message: error.message, cause: error });
      }
      if (error instanceof SessionPinVersionConflictError) {
        return c.json(
          {
            message: "session pin changed in another client",
            current: error.current,
          },
          409,
        );
      }
      if (error instanceof SessionArchivedPinError) {
        return c.json({ message: error.message, code: error.code }, 409);
      }
      throw error;
    }
  });

  // Personal follow-up state. Session reads stay side-effect free; clients use
  // this explicit mutation after a deliberate read/unread action. The managed
  // web console treats an exact foreground chat event frontier as that action,
  // while the actively-working label remains independent of acknowledgment.
  app.put("/v1/workspaces/:workspaceId/sessions/:sessionId/attention", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const authorization = await requireAccessGrantAuthorization(
      c,
      deps,
      workspaceId,
      "sessions:read",
    );
    const grant = authorization.grant;
    const sessionId = c.req.param("sessionId");
    if (!z.string().uuid().safeParse(sessionId).success) {
      throw new HTTPException(404, { message: "session not found" });
    }
    const parsed = parseRequestBody(
      UpdateSessionAttentionRequest,
      await c.req.json().catch(() => null),
      { status: 400, message: "invalid session attention request" },
    );
    try {
      const session = await setSessionAttention(db, {
        workspaceId,
        subjectId: grant.subjectId,
        sessionId,
        personalWorkspaceOwnerException: hasVerifiedOwningUserAuthorization(authorization),
        ...parsed,
      });
      if (!session) throw new HTTPException(404, { message: "session not found" });
      return c.json(
        await withEffectivePolicy(
          deps,
          workspaceId,
          grant.subjectId,
          projectSessionForRelatedAccess(session, relatedSessionAccessFor(c)),
          compactSessionResponse(c),
        ),
      );
    } catch (error) {
      if (error instanceof SessionPinAccessError) {
        throw new HTTPException(403, { message: error.message, cause: error });
      }
      if (error instanceof SessionAttentionVersionConflictError) {
        return c.json(
          {
            message: "session attention changed in another client",
            current: error.current,
          },
          409,
        );
      }
      throw error;
    }
  });

  // Archive a chat for everyone, or bring it back with archived: false (an
  // exact undo within the short window; later, stored content is restored in
  // the background). Archive refuses while a sub-chat is in use unless the
  // caller confirms it. mode, confirmPause, expectedVersion and clientEventId
  // are accepted for older clients and ignored.
  app.put("/v1/workspaces/:workspaceId/sessions/:sessionId/archive", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const authorization = await requireAccessGrantAuthorization(
      c,
      deps,
      workspaceId,
      "sessions:control",
    );
    const grant = authorization.grant;
    const sessionId = c.req.param("sessionId");
    const parsed = parseRequestBody(
      UpdateSessionArchiveRequest,
      await c.req.json().catch(() => null),
      { status: 400, message: "invalid session archive request" },
    );
    try {
      const result = await archiveHumanSessionWorkstream(
        deps,
        {
          accountId: grant.accountId,
          workspaceId,
          subjectId: grant.subjectId,
          sessionId,
          authorizationSurface: "http",
        },
        {
          archived: parsed.archived,
          ...(parsed.confirmActiveSubChats
            ? { confirmActiveSubChats: parsed.confirmActiveSubChats }
            : {}),
          personalWorkspaceOwnerException: hasVerifiedOwningUserAuthorization(authorization),
        },
      );
      if (!result) throw new HTTPException(404, { message: "session not found" });
      const session = await getSessionForSubject(
        db,
        workspaceId,
        sessionId,
        grant.subjectId,
        relatedSessionAccessFor(c),
      );
      if (!session) throw new HTTPException(404, { message: "session not found" });
      return c.json(
        await withEffectivePolicy(
          deps,
          workspaceId,
          grant.subjectId,
          projectSessionForRelatedAccess(session, relatedSessionAccessFor(c)),
          compactSessionResponse(c),
        ),
      );
    } catch (error) {
      if (error instanceof SessionArchivePersonalWorkspaceError) {
        throw new HTTPException(403, { message: error.message, cause: error });
      }
      if (error instanceof SessionArchiveBlockedError) {
        declareRejectionReason(c.req.raw, error.code);
        return c.json({ code: error.code, message: error.message, blockers: error.blockers }, 409);
      }
      if (error instanceof SessionArchiveFinalError || error instanceof SessionArchiveBusyError) {
        declareRejectionReason(c.req.raw, error.code);
        return c.json({ code: error.code, message: error.message }, 409);
      }
      if (error instanceof SessionArchiveRestoreRootError) {
        declareRejectionReason(c.req.raw, error.code);
        return c.json(
          { code: error.code, message: error.message, rootSessionId: error.rootSessionId },
          409,
        );
      }
      return commandConflictResponse(c, error);
    }
  });

  app.get("/v1/workspaces/:workspaceId/sessions/:sessionId/lineage", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:read");
    const observedSequence = await requireSessionSequence(
      db,
      workspaceId,
      c.req.param("sessionId"),
    );
    // A compact response never carries Skill folders, so its read leaves them unread.
    const lineage = await readSessionLineage(
      deps,
      grant,
      c.req.param("sessionId"),
      acceptsCompactSessionResponse(c) ? "omit" : "read",
    );
    const sessionIds = [
      c.req.param("sessionId"),
      ...lineage.ancestors.map((session) => session.id),
    ];
    const lineageSessions: SessionWithoutSkills[] = [...lineage.ancestors];
    const collect = (nodes: LineageNodeWithoutSkills[]) => {
      for (const node of nodes) {
        sessionIds.push(node.session.id);
        lineageSessions.push(node.session);
        collect(node.children);
      }
    };
    collect(lineage.children);
    // Independent reads about the same sessions run together; a failure is
    // still reported in the order they used to run.
    const policyRead = loadEffectivePolicyContext(
      deps,
      workspaceId,
      grant.subjectId,
      lineageSessions,
      acceptsCompactSessionResponse(c),
    );
    void policyRead.catch(() => undefined);
    const targets = await sessionScheduleTargetsForGrant(db, grant, workspaceId, sessionIds);
    const decorateNodes = (nodes: ChatLineageNode[]): ChatLineageNode[] =>
      nodes.map((node) => ({
        ...node,
        session: {
          ...node.session,
          ...sessionAutomationFacts(targets, node.session.id),
        },
        children: decorateNodes(node.children),
      }));
    compactSessionResponse(c);
    const policy = await policyRead;
    c.header(SESSION_SEQUENCE_HEADER, String(observedSequence));
    return c.json({
      ...lineage,
      sessionHasSchedules: targets.scheduled.has(c.req.param("sessionId")),
      sessionHasUpcomingSchedules: targets.upcoming.has(c.req.param("sessionId")),
      sessionWaitingForEvents: targets.waitingForEvents.has(c.req.param("sessionId")),
      ...(targets.waits
        ? { sessionAutomationWait: targets.waits.get(c.req.param("sessionId")) ?? null }
        : {}),
      ancestors: lineage.ancestors.map((session) =>
        sessionResponse(
          {
            ...session,
            ...sessionAutomationFacts(targets, session.id),
          },
          policy,
        ),
      ),
      children: decorateNodes(mapLineageNodes(lineage.children, policy)),
    });
  });
}

function registerSessionPolicyRoutes(
  app: Hono,
  deps: SessionRouteDeps,
  helpers: SessionRouteHelpers,
): void {
  const { db, bus } = deps;
  const { relatedSessionAccessFor } = helpers;
  app.get("/v1/workspaces/:workspaceId/sessions/:sessionId/codex-accounts", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    await requireAccessGrant(c, deps, workspaceId, "sessions:read");
    const grant = await requireAccessGrant(c, deps, workspaceId, "workspace:read");
    // authorizeSessionHttp has already enforced private-session and agent scope.
    const projection = await getSubscriptionCoreSessionCodexAccounts(db, {
      accountId: grant.accountId,
      workspaceId,
      sessionId: c.req.param("sessionId"),
      // A turn on the viewer's own personal connection shows it to them.
      viewerSubjectId: grant.subjectId,
    });
    if (!projection) throw new HTTPException(404, { message: "session not found" });
    const activeAccountId = projection.rotation?.activeCredentialId ?? null;
    return c.json({
      accounts: projection.accounts.map((account) => codexAccountJson(account)),
      activeAccountId,
      settings: {
        rotationEnabled: projection.rotation?.rotationEnabled ?? false,
        rotationStrategy: "sharded",
        activeCredentialId: activeAccountId,
      },
      currentSelection: projection.currentSelection,
      currentAccount: projection.currentAccount
        ? codexAccountJson(projection.currentAccount)
        : null,
      pinnedAccountId: projection.pinnedAccountId,
      lastAccountId: projection.lastAccountId,
    });
  });

  // Pin (or unpin) the session's Codex account. body { target: "auto" | "<id>" }:
  // "auto" clears only the Codex pin (shared-core automatic selection); a
  // uuid pins the session to that specific account. Overrides a capacity-blocked
  // turn; a running attempt keeps its account. 404 when the session or the target
  // account id isn't in the workspace.
  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/codex-account", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:control");
    const sessionId = c.req.param("sessionId");
    const { target } = await parseRequestJson(c, SessionCodexAccountPinRequest, {
      status: 400,
      message: 'target is required ("auto" or an account id)',
    });
    if (!deps.sessionAuthorization) {
      try {
        await requireSessionAuthorization(deps, grant, {
          sessionId,
          operation: "session.model_account.write",
          surface: "http",
        });
      } catch (error) {
        throw sessionAuthorizationHttpError(error);
      }
    }
    const pinned = target === "auto" ? null : target;

    const core = await pinSubscriptionCoreSessionCodexAccount(db, {
      accountId: grant.accountId,
      workspaceId,
      sessionId,
      connectionId: pinned,
      subjectId: grant.subjectId,
    });
    if (!core.result.changed) {
      throw new HTTPException(404, { message: "session or codex account not found" });
    }
    await deliverSubscriptionCoreCodexWake(db, core.wake);
    await publishDurableSessionEvents(bus, workspaceId, sessionId, core.result.events);
    return c.json({
      pinned: target === "auto" ? "auto" : target,
      appliedTo: core.result.appliedTo,
    });
  });

  // Re-file the session into a workspace channel (rail organization only;
  // null = back to the unfiled inbox). Shared, workspace-visible state, so it
  // requires sessions:control like rename. Returns the refreshed session.
  app.put("/v1/workspaces/:workspaceId/sessions/:sessionId/channel", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:control");
    const sessionId = c.req.param("sessionId");
    await assertSessionExists(db, workspaceId, sessionId);
    await requireSessionAuthorization(deps, grant, {
      sessionId,
      operation: "session.control",
      surface: "http",
    });
    const payload = await parseRequestJson(c, UpdateSessionChannelRequest);
    try {
      const updated = await setSessionChannel(db, {
        workspaceId,
        sessionId,
        channelId: payload.channelId,
      });
      if (!updated) {
        throw new HTTPException(404, { message: "session not found" });
      }
    } catch (error) {
      if (error instanceof ChannelNotFoundError || error instanceof ChannelAudienceMismatchError) {
        throw new HTTPException(422, { message: error.message });
      }
      throw error;
    }
    const session = await getSessionForSubject(
      db,
      workspaceId,
      sessionId,
      grant.subjectId,
      relatedSessionAccessFor(c),
    );
    if (!session) {
      throw new HTTPException(404, { message: "session not found" });
    }
    return c.json(
      await withEffectivePolicy(
        deps,
        workspaceId,
        grant.subjectId,
        session,
        compactSessionResponse(c),
      ),
    );
  });

  // Manual rename and description/avatar edit. A user-set title is permanent:
  // the db write is unconditional (source='user'), so it always pins the
  // session over later automatic agent titles. Returns the refreshed session,
  // mirroring GET detail.
  app.patch("/v1/workspaces/:workspaceId/sessions/:sessionId", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:control");
    const sessionId = c.req.param("sessionId");
    await assertSessionExists(db, workspaceId, sessionId);
    const payload = await parseRequestJson(c, UpdateSessionRequest);
    await requireUsableSessionAvatar(deps, grant, payload.avatar, {
      sessionId,
    });
    const titleUpdate = await updateSessionProfile(
      deps,
      grant,
      sessionId,
      {
        title: payload.title,
        description: payload.description,
        avatar: payload.avatar,
      },
      "user",
    );
    // A session-returning member route must preserve the caller's private pin
    // projection. Returning the generic mapSession() default here would reset a
    // pinned React consumer to false/version 0 after a harmless rename.
    const session = await getSessionForSubject(
      db,
      workspaceId,
      sessionId,
      grant.subjectId,
      titleUpdate.relatedSessionAccess,
    );
    if (!session) {
      throw new HTTPException(404, { message: "session not found" });
    }
    return c.json(
      await withEffectivePolicy(
        deps,
        workspaceId,
        grant.subjectId,
        session,
        compactSessionResponse(c),
      ),
    );
  });

  // Workspace-wide keep-live exemption from the idle-session archive. Distinct
  // from the personal rail archive above; archived sessions are read-only.
  app.put("/v1/workspaces/:workspaceId/sessions/:sessionId/retention", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:control");
    const sessionId = c.req.param("sessionId");
    const payload = await parseRequestJson(c, UpdateSessionRetentionRequest);
    const { result, relatedSessionAccess } = await setSessionRetention(
      deps,
      grant,
      sessionId,
      payload.keepLive,
    );
    if (result.status === "not_found") {
      throw new HTTPException(404, { message: "session not found" });
    }
    if (result.status === "archived") {
      return c.json(
        {
          code: "SESSION_ARCHIVED_READ_ONLY",
          message:
            "This session is already archived, so its keep-live setting can no longer change.",
        },
        409,
      );
    }
    const session = await getSessionForSubject(
      db,
      workspaceId,
      sessionId,
      grant.subjectId,
      relatedSessionAccess,
    );
    if (!session) throw new HTTPException(404, { message: "session not found" });
    return c.json(
      await withEffectivePolicy(
        deps,
        workspaceId,
        grant.subjectId,
        session,
        compactSessionResponse(c),
      ),
    );
  });

  // "Work without me": turn a chat's unattended mode on or off from its next
  // turn. An explicit choice that a person's later message does not change.
  app.put("/v1/workspaces/:workspaceId/sessions/:sessionId/unattended", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:control");
    const sessionId = c.req.param("sessionId");
    const payload = await parseRequestJson(c, UpdateSessionUnattendedRequest);
    const { result, relatedSessionAccess } = await setSessionUnattended(
      deps,
      grant,
      sessionId,
      payload.unattended,
    );
    if (result.status === "not_found") {
      throw new HTTPException(404, { message: "session not found" });
    }
    if (result.status === "archived") {
      return c.json(
        {
          code: "SESSION_ARCHIVED_READ_ONLY",
          message: "This session is archived, so whether it runs unattended can no longer change.",
        },
        409,
      );
    }
    const session = await getSessionForSubject(
      db,
      workspaceId,
      sessionId,
      grant.subjectId,
      relatedSessionAccess,
    );
    if (!session) throw new HTTPException(404, { message: "session not found" });
    return c.json(
      await withEffectivePolicy(
        deps,
        workspaceId,
        grant.subjectId,
        session,
        compactSessionResponse(c),
      ),
    );
  });

  // Per-task usage limit. Reads follow session read access; a child
  // returns its root's shared state. Writes are compare-and-set on the ROOT
  // by a person in the app or the host's server key only, never an agent
  // (including one acting for a person), and never wake or resume work.
  app.get("/v1/workspaces/:workspaceId/sessions/:sessionId/usage-limit", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const sessionId = c.req.param("sessionId");
    if (!z.string().uuid().safeParse(sessionId).success) {
      throw new HTTPException(404, { message: "session not found" });
    }
    const authorization = await requireAccessGrantAuthorization(
      c,
      deps,
      workspaceId,
      "sessions:read",
    );
    return c.json(await getSessionUsageLimitForAccess(deps, authorization, sessionId));
  });

  app.put("/v1/workspaces/:workspaceId/sessions/:sessionId/usage-limit", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const sessionId = c.req.param("sessionId");
    if (!z.string().uuid().safeParse(sessionId).success) {
      throw new HTTPException(404, { message: "session not found" });
    }
    // Checked first: an agent acting for a person (connected agent, admin
    // access, personal API key) is refused whatever access it holds.
    if (isAgentActingAsPerson(c)) {
      throw new SessionUsageLimitHttpError(
        403,
        "session_usage_limit_forbidden",
        "Only a person or the application's server can change a task usage limit.",
      );
    }
    const authorization = await requireAccessGrantAuthorization(
      c,
      deps,
      workspaceId,
      "sessions:control",
    );
    const payload = await parseRequestJson(c, SetSessionUsageLimitRequest);
    return c.json(
      await setSessionUsageLimitForAccess(deps, authorization, sessionId, payload, c.req.raw),
    );
  });

  app.delete("/v1/workspaces/:workspaceId/sessions/:sessionId", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:control");
    const deleted = await deleteSessionTreeIfQuiescent(db, {
      workspaceId,
      subjectId: grant.subjectId,
      sessionId: c.req.param("sessionId"),
      controlLockTimeoutMs: workspaceControlRequestLockTimeoutMs(),
    });
    switch (deleted.status) {
      case "deleted":
        return c.json({ deletedSessionCount: deleted.deletedSessionCount });
      case "not_found":
        throw new HTTPException(404, { message: "session not found" });
      case "not_root":
        throw new ApiHttpError(409, {
          code: "conflict",
          message: "Delete the chat this one belongs to; sub-chats are removed with it.",
          retryable: false,
          outcomeUnknown: false,
          details: { code: "session_delete_not_root" },
        });
      case "active_sessions":
        throw new ApiHttpError(409, {
          code: "conflict",
          message:
            "This chat is still running. Stop it, then delete it once its current turn has finished.",
          retryable: true,
          outcomeUnknown: false,
          details: { code: "session_delete_active_sessions" },
        });
      case "active_video_generations":
        throw new ApiHttpError(409, {
          code: "conflict",
          message: "Wait for this chat's video generations to finish before deleting it.",
          retryable: false,
          outcomeUnknown: false,
          details: { code: "session_delete_active_video_generations" },
        });
      case "active_background_commands":
        throw new ApiHttpError(409, {
          code: "conflict",
          message: "Stop this chat's background commands before deleting it.",
          retryable: false,
          outcomeUnknown: false,
          details: { code: "session_delete_active_background_commands" },
        });
      case "live_sandboxes":
        throw new ApiHttpError(409, {
          code: "conflict",
          message:
            "This chat's computer is still shutting down. Try deleting it again in a moment.",
          retryable: true,
          outcomeUnknown: false,
          details: { code: "session_delete_live_sandboxes" },
        });
      case "externally_referenced":
        throw new ApiHttpError(409, {
          code: "conflict",
          message:
            "This chat has saved workspace outputs or forks that depend on it. Archive it instead.",
          retryable: false,
          outcomeUnknown: false,
          details: { code: "session_delete_externally_referenced" },
        });
    }
  });

  app.patch(
    "/v1/workspaces/:workspaceId/sessions/:sessionId/mcp-servers/:serverId/approval-policy",
    async (c) => {
      const workspaceId = c.req.param("workspaceId");
      const authorization = await requireAccessGrantAuthorization(
        c,
        deps,
        workspaceId,
        "sessions:control",
      );
      const grant = authorization.grant;
      const sessionId = c.req.param("sessionId");
      const parsedServerId = SessionMcpServerId.safeParse(c.req.param("serverId"));
      const rawPayload = await c.req.json().catch(() => null);
      if (!parsedServerId.success) {
        throw new HTTPException(400, {
          message: "invalid MCP approval-policy request",
        });
      }
      const payload = parseRequestBody(UpdateSessionMcpApprovalPolicyRequest, rawPayload, {
        status: 400,
        message: "invalid MCP approval-policy request",
      });
      await assertSessionExists(db, workspaceId, sessionId);
      try {
        return c.json(
          await updateSessionMcpApprovalPolicy(
            deps,
            grant,
            sessionId,
            parsedServerId.data,
            payload.requireApproval,
            authorization,
          ),
        );
      } catch (error) {
        if (error instanceof OrgAgentSessionCreateError) {
          // An organization agent's "Ask first": `details.code` names the reason.
          return c.json(
            { code: "forbidden", message: error.message, details: { code: error.code } },
            error.httpStatus,
          );
        }
        throw error;
      }
    },
  );

  app.put("/v1/workspaces/:workspaceId/sessions/:sessionId/tool-policy", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const authorization = await requireAccessGrantAuthorization(
      c,
      deps,
      workspaceId,
      "sessions:control",
    );
    const { grant } = authorization;
    const sessionId = c.req.param("sessionId");
    const payload = parseRequestBody(
      UpdateSessionToolPolicyRequest,
      await c.req.json().catch(() => null),
    );
    try {
      const session = await updateSessionToolPolicy(deps, grant, sessionId, payload, authorization);
      return c.json(
        await withEffectivePolicy(
          deps,
          workspaceId,
          grant.subjectId,
          session,
          compactSessionResponse(c),
        ),
      );
    } catch (error) {
      if (error instanceof SessionToolPolicyVersionConflictError) {
        return c.json(
          {
            code: error.code,
            message: error.message,
            currentVersion: error.currentVersion,
          },
          409,
        );
      }
      throw error;
    }
  });
}

function registerCapabilityContinuationRoutes(
  app: Hono,
  deps: SessionRouteDeps,
  helpers: SessionRouteHelpers,
): void {
  const { settings, db, bus, workflowClient } = deps;
  const { relatedSessionAccessFor } = helpers;
  // The person finished setup from a capability card the agent posted. Wake
  // the agent once per card so it continues the request that needed it,
  // unless the person already wrote since the card or the capability is not
  // usable in this chat yet. Every skip is a normal 200 outcome.
  /**
   * What a continuation for a reconnected account names, or null while the
   * account is not active with the access its latest card asked for.
   */
  async function reconnectedAccountContinuationTarget(
    workspaceId: string,
    sessionId: string,
    connectionId: string,
    grant: { subjectId: string; accountId: string },
  ): Promise<
    | {
        capabilityId: string;
        capabilityName: string;
        toolsVerified: false;
        connectionId: string;
        /** The more access the card asked for, which the account now holds. */
        askedScopes: string[];
        /** The card the account's readiness was checked against. */
        cardEventId: string;
      }
    | "no_card"
    | null
  > {
    const card = await latestConnectionAuthNotice(db, { workspaceId, sessionId, connectionId });
    if (!card) return "no_card";
    // A personal account may live in the workspace it was first added in.
    const home =
      (await getProviderConnectionHomeWorkspace(
        db,
        workspaceId,
        connectionId,
        grant.subjectId,
      ).catch(() => null)) ?? workspaceId;
    const connection = await getConnectionMetadata(db, home, connectionId, grant.subjectId);
    if (!connection || connection.status !== "active") return null;
    const asked = Array.isArray(card.payload.scopes)
      ? card.payload.scopes.filter((scope): scope is string => typeof scope === "string")
      : [];
    if (
      card.payload.reason === "insufficient_scope" &&
      !asked.every((scope) => connection.grantedScopes.includes(scope))
    )
      return null;
    const serverId =
      typeof card.payload.canonicalServerId === "string"
        ? card.payload.canonicalServerId
        : typeof card.payload.serverId === "string"
          ? card.payload.serverId
          : connection.providerDomain;
    const catalog = await buildCapabilityCatalog({
      db,
      workspaceId,
      settings,
      subjectId: grant.subjectId,
      accountId: grant.accountId,
    }).catch(() => null);
    const item = catalog?.items.find((entry) => entry.tools.some((tool) => tool.id === serverId));
    return {
      capabilityId: item?.id ?? serverId,
      capabilityName: item?.name ?? connection.providerDomain,
      toolsVerified: false,
      connectionId,
      askedScopes: card.payload.reason === "insufficient_scope" ? asked : [],
      cardEventId: card.id,
    };
  }

  /** Whether the person has a Chrome linked to this workspace that the agent can use. */
  async function personHasLinkedChrome(grant: AccessGrant, workspaceId: string): Promise<boolean> {
    const devices = await listAttachedBrowserDevices(db, {
      ...(await attachedBrowserViewer(deps, grant, workspaceId)),
      includeDisconnected: false,
    }).catch(() => null);
    return (
      devices?.devices.some(
        (device) => device.state === "connected" && device.capabilities.debuggerAttachment,
      ) ?? false
    );
  }

  /**
   * Withdraw a finished card's open notices in this chat and the person's
   * others. A key naming one account reaches the person's chats anywhere; a
   * capability or server is set up per workspace, so its key stays in this one.
   */
  async function withdrawConnectionCardNotices(
    person: { accountId: string; subjectId: string },
    workspaceId: string,
    sessionId: string,
    keys: readonly ConnectionCardWithdrawalKey[],
  ): Promise<void> {
    const sessions = connectionCardWithdrawals(
      { workspaceId, sessionId },
      keys,
      await listInboxItems(db, person),
    );
    for (const [id, entry] of sessions) {
      await appendAndPublishEvents(
        db,
        bus,
        entry.workspaceId,
        id,
        [...entry.keys].map((key) => ({
          type: "session.notification.withdrawn" as const,
          payload: { key },
        })),
      ).catch(() => undefined);
    }
  }

  app.post(
    "/v1/workspaces/:workspaceId/sessions/:sessionId/capability-continuations",
    async (c) => {
      const workspaceId = c.req.param("workspaceId");
      const sessionId = c.req.param("sessionId");
      // Stands in for the person's own "done": only that person, present in a
      // client, may send it; never an agent.
      if (isAgentActingAsPerson(c)) {
        throw new ApiHttpError(403, {
          code: "forbidden",
          message: "Only the person who finished setup can continue the request.",
          retryable: false,
        });
      }
      const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:control");
      if (grant.principalKind === "agent_attempt") {
        throw new ApiHttpError(403, {
          code: "forbidden",
          message: "Only the person who finished setup can continue the request.",
          retryable: false,
        });
      }
      const payload = await parseRequestJson(c, ContinueAfterCapabilitySetupRequest);
      const alreadyDone = payload.alreadyDone === true;
      const session = await getSessionForSubject(
        db,
        workspaceId,
        sessionId,
        grant.subjectId,
        relatedSessionAccessFor(c),
      );
      if (!session) throw new HTTPException(404, { message: "session not found" });
      // Nothing waits on the person here: a card that found its setup done
      // has nothing to settle, so answer before reading the catalog.
      if (alreadyDone && !session.awaitingConnectionSince)
        return c.json({
          outcome: "not_needed",
          reason: "not_waiting",
        } satisfies ContinueAfterCapabilitySetupResponse);
      if ("capabilityId" in payload && payload.capabilityId === CONNECTED_MACHINE_CAPABILITY_ID) {
        // The Chrome card continues through its own message. Once the
        // person's Chrome is linked, this chat no longer waits on them for it,
        // whatever the agent does next. Only this chat: a machine card
        // elsewhere has the same key and may still need a computer.
        // Chrome and computer requests share that key, so clear it only while
        // the chat's latest machine request is the Chrome one; a newer
        // computer request keeps waiting until a computer is allowed.
        const latest = await latestCapabilityAuthNotice(db, {
          workspaceId,
          sessionId,
          capabilityId: CONNECTED_MACHINE_CAPABILITY_ID,
        }).catch(() => null);
        // Only the person whose turn asked for their Chrome (the chat's
        // creator when no person started that turn) can clear it, and only
        // while the chat still waits on the person for a machine.
        const machineKey = connectionCardNoticeKey({
          providerDomain: "",
          capability: { id: CONNECTED_MACHINE_CAPABILITY_ID },
        });
        if (
          latest?.payload.purpose === "chrome" &&
          latest.awaitingConnectionKeys.includes(machineKey) &&
          latest.askedBySubjectId === grant.subjectId &&
          (await personHasLinkedChrome(grant, workspaceId))
        ) {
          await appendAndPublishEvents(db, bus, workspaceId, sessionId, [
            {
              type: "session.notification.withdrawn" as const,
              payload: { key: machineKey },
            },
          ]);
        }
        return c.json({
          outcome: "not_needed",
          reason: "not_applicable",
        } satisfies ContinueAfterCapabilitySetupResponse);
      }
      let askedScopes: string[] = [];
      // For an account's card, the card its readiness was checked against.
      let readinessCardId: string | null = null;
      let target: {
        capabilityId: string;
        capabilityName: string;
        toolsVerified: boolean;
        connectionId?: string;
        endpointUrl?: string;
      };
      if ("connectionId" in payload) {
        // A connected account's own card: the person reconnected it or gave it
        // more access. Continue once the account is active and holds what the
        // card asked for; otherwise the next tool call would only stop again.
        const ready = await reconnectedAccountContinuationTarget(
          workspaceId,
          sessionId,
          payload.connectionId,
          grant,
        );
        if (!ready) {
          return c.json({
            outcome: "not_needed",
            reason: "not_ready",
          } satisfies ContinueAfterCapabilitySetupResponse);
        }
        if (ready === "no_card") {
          return c.json({
            outcome: "not_needed",
            reason: "no_card",
          } satisfies ContinueAfterCapabilitySetupResponse);
        }
        const { askedScopes: readyScopes, cardEventId, ...readyTarget } = ready;
        askedScopes = readyScopes;
        readinessCardId = cardEventId;
        target = readyTarget;
      } else {
        // A reviewed integration's card stands for the person's own connected
        // instances of it, which the workspace catalog does not list.
        const integration = integrationDefinitionIdFromCapabilityId(payload.capabilityId) !== null;
        // A plugin's card stands for its installation in this workspace.
        const plugin = payload.capabilityId.startsWith(PLUGIN_CAPABILITY_ID_PREFIX);
        const [item, withPolicy] = await Promise.all([
          integration
            ? integrationDefinitionSetupItem(
                db,
                settings,
                workspaceId,
                grant.subjectId,
                payload.capabilityId,
              )
            : plugin
              ? marketplacePluginCapabilityItem(db, workspaceId, payload.capabilityId, settings)
              : buildCapabilityCatalog({
                  db,
                  workspaceId,
                  settings,
                  subjectId: grant.subjectId,
                  accountId: grant.accountId,
                }).then((catalog) =>
                  catalog.items.find((entry) => entry.id === payload.capabilityId),
                ),
          withEffectivePolicy(
            deps,
            workspaceId,
            grant.subjectId,
            session,
            compactSessionResponse(c),
          ),
        ]);
        const readiness = capabilitySetupReadiness(payload.capabilityId, item, withPolicy);
        if (!item || (readiness !== "ready" && readiness !== "assumed_ready")) {
          return c.json({
            outcome: "not_needed",
            reason: readiness === "not_applicable" ? "not_applicable" : "not_ready",
          } satisfies ContinueAfterCapabilitySetupResponse);
        }
        target = {
          capabilityId: item.id,
          capabilityName: item.name,
          toolsVerified: readiness === "ready",
          // A server the agent asked to add was carded before it existed.
          ...("endpointUrl" in item && item.kind === "mcp" && item.endpointUrl
            ? { endpointUrl: item.endpointUrl }
            : {}),
        };
      }
      const noticeKeys = connectionCardNoticeKeys(payload, target, askedScopes);
      // When the card a found-done view settles was posted, and which it is.
      let cardPostedAt: string | null = null;
      let matchedCard: Parameters<typeof appendSessionEventsIfLatestAuthCard>[3] | null = null;
      if (alreadyDone) {
        // The card found setup already done when it loaded: finished in another
        // window, on another device, or after the card was closed. Settle it
        // only while this chat still waits on it, and only for the person it
        // asked; anyone else viewing a shared chat leaves it as it is. A failed
        // lookup answers as an error, which the card retries on its next view.
        const card = await latestCapabilityAuthNotice(db, {
          workspaceId,
          sessionId,
          capabilityId: target.capabilityId,
          ...(target.endpointUrl ? { endpointUrl: target.endpointUrl } : {}),
          ...("connectionId" in payload ? { connectionId: payload.connectionId } : {}),
        });
        // A newer card for the account landed after its readiness was
        // checked (it may ask for more access): check again on the next view.
        if (card && readinessCardId !== null && card.id !== readinessCardId)
          return c.json({
            outcome: "not_needed",
            reason: "not_ready",
          } satisfies ContinueAfterCapabilitySetupResponse);
        // The card's own notice, by the key it opened (a reconnect card for
        // a capability is keyed by the capability, an account's by the account).
        const cardCapabilityId = (card?.payload.capability as { id?: unknown } | undefined)?.id;
        if (card) {
          const ownKey = connectionCardNoticeKey({
            ...(card.payload as Omit<
              Parameters<typeof connectionCardNoticeKey>[0],
              "providerDomain"
            >),
            providerDomain:
              typeof card.payload.providerDomain === "string" ? card.payload.providerDomain : "",
          });
          if (!noticeKeys.some((entry) => entry.key === ownKey))
            noticeKeys.push({ key: ownKey, accountWide: false });
        }
        if (!card || !noticeKeys.some((entry) => card.awaitingConnectionKeys.includes(entry.key)))
          return c.json({
            outcome: "not_needed",
            reason: "no_card",
          } satisfies ContinueAfterCapabilitySetupResponse);
        if (card.askedBySubjectId !== grant.subjectId)
          return c.json({
            outcome: "not_needed",
            reason: "not_requester",
          } satisfies ContinueAfterCapabilitySetupResponse);
        cardPostedAt = card.occurredAt;
        matchedCard = {
          eventId: card.id,
          capabilityId: target.capabilityId,
          ...(target.endpointUrl ? { endpointUrl: target.endpointUrl } : {}),
          ...("connectionId" in payload ? { connectionId: payload.connectionId } : {}),
          // An account's card keyed by a capability clears that key only
          // while no newer card for the capability (another account) uses it.
          ...("connectionId" in payload && typeof cardCapabilityId === "string"
            ? { ownCapabilityId: cardCapabilityId }
            : {}),
        };
      }
      // The card is done: it no longer needs the person, here or in another
      // chat that asked for the same account, whatever the agent does next.
      // A card that found it already done settles its own chat only, and
      // only after the agent's continuation is durably queued: a failure
      // before then leaves the wait in place for the next view to retry.
      if (!alreadyDone)
        await withdrawConnectionCardNotices(
          { accountId: grant.accountId, subjectId: grant.subjectId },
          workspaceId,
          sessionId,
          noticeKeys,
        ).catch(() => undefined);
      // True once this chat no longer waits on the card; false when clearing
      // failed, which the route reports as retryable so the next view retries.
      // Cleared only while the matched card is still the chat's latest for
      // it: a newer card asking for the same thing keeps its own wait.
      const settleThisChat = async () => {
        if (!matchedCard) return true;
        try {
          const events = await appendSessionEventsIfLatestAuthCard(
            db,
            workspaceId,
            sessionId,
            matchedCard,
            noticeKeys.map((entry) => ({
              type: "session.notification.withdrawn" as const,
              payload: { key: entry.key },
            })),
          );
          await publishDurableSessionEvents(bus, workspaceId, sessionId, events).catch(
            () => undefined,
          );
          return true;
        } catch {
          return false;
        }
      };
      // A card older than a day is only cleared: opening an old chat never
      // starts its agent on a task the person has likely moved on from. The
      // card's own age counts, not the chat's oldest wait.
      if (cardPostedAt && Date.now() - Date.parse(cardPostedAt) > ALREADY_DONE_CONTINUE_WINDOW_MS) {
        if (!(await settleThisChat())) throw alreadyDoneSettleRetryError();
        return c.json({
          outcome: "not_needed",
          reason: "not_waiting",
        } satisfies ContinueAfterCapabilitySetupResponse);
      }
      const result = await enqueueCapabilitySetupContinuation(db, {
        accountId: grant.accountId,
        workspaceId,
        sessionId,
        ...target,
        requesterSubjectId: grant.subjectId,
        // Only the card checked above: a newer one is checked on the next view.
        ...(matchedCard ? { cardEventId: matchedCard.eventId } : {}),
      });
      // A newer card replaced the matched one: nothing was queued or cleared,
      // and the card asks again (its readiness is checked then).
      if (result.outcome === "not_needed" && result.reason === "not_ready")
        return c.json({
          outcome: "not_needed",
          reason: "not_ready",
        } satisfies ContinueAfterCapabilitySetupResponse);
      // Queued, already queued or not needed: this card's wait is settled
      // either way. The continuation is deduped per card, so a retry after a
      // failed withdrawal queues nothing new; the wake below still runs.
      const settled = alreadyDone ? await settleThisChat() : true;
      if (result.outcome === "not_needed") {
        if (!settled) throw alreadyDoneSettleRetryError();
        return c.json({
          outcome: "not_needed",
          reason: result.reason,
        } satisfies ContinueAfterCapabilitySetupResponse);
      }
      if (result.events.length > 0) {
        await publishDurableSessionEvents(bus, workspaceId, sessionId, result.events);
      }
      if (result.shouldWake && result.workflowWakeRevision !== null) {
        await workflowClient.wakeSessionWorkflow({
          accountId: grant.accountId,
          workspaceId,
          sessionId,
          workflowId: result.temporalWorkflowId ?? workflowIdForSession(sessionId),
          wakeRevision: result.workflowWakeRevision,
        });
      }
      if (!settled) throw alreadyDoneSettleRetryError();
      return c.json({
        outcome: result.outcome,
        updateId: result.update.id,
      } satisfies ContinueAfterCapabilitySetupResponse);
    },
  );
}

function registerSessionAgentRoutes(app: Hono, deps: SessionRouteDeps): void {
  // Replace the session's agent configuration (capabilities, identity,
  // instructions alias, renderer). Shares the tool-policy version CAS and
  // applies from the next attempt.
  app.put("/v1/workspaces/:workspaceId/sessions/:sessionId/agent", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:control");
    const sessionId = c.req.param("sessionId");
    const payload = parseRequestBody(
      UpdateSessionAgentRequest,
      await c.req.json().catch(() => null),
    );
    try {
      const session = await updateSessionAgent(deps, grant, sessionId, payload);
      return c.json(
        await withEffectivePolicy(
          deps,
          workspaceId,
          grant.subjectId,
          session,
          compactSessionResponse(c),
        ),
      );
    } catch (error) {
      if (error instanceof SessionToolPolicyVersionConflictError) {
        return c.json(
          {
            code: error.code,
            message: error.message,
            currentVersion: error.currentVersion,
          },
          409,
        );
      }
      throw error;
    }
  });

  // Replace the Skills the session carries itself. Shares the tool-policy
  // version CAS and applies from the next attempt.
  app.put("/v1/workspaces/:workspaceId/sessions/:sessionId/skills", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:control");
    const sessionId = c.req.param("sessionId");
    const payload = parseRequestBody(
      UpdateSessionSkillsRequest,
      await c.req.json().catch(() => null),
    );
    try {
      const session = await updateSessionSkills(deps, grant, sessionId, payload);
      return c.json(
        await withEffectivePolicy(
          deps,
          workspaceId,
          grant.subjectId,
          session,
          compactSessionResponse(c),
        ),
      );
    } catch (error) {
      if (error instanceof SessionToolPolicyVersionConflictError) {
        return c.json(
          {
            code: error.code,
            message: error.message,
            currentVersion: error.currentVersion,
          },
          409,
        );
      }
      throw error;
    }
  });

  // Remove attached repositories from the session and its child sessions.
  // Access ends on the next Git or GitHub call; the next turn removes the
  // repository folders from the sandbox.
  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/resources/remove", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:control");
    const sessionId = c.req.param("sessionId");
    const payload = parseRequestBody(
      RemoveSessionResourcesRequest,
      await c.req.json().catch(() => null),
    );
    const session = await removeSessionResources(deps, grant, sessionId, payload);
    return c.json(
      await withEffectivePolicy(
        deps,
        workspaceId,
        grant.subjectId,
        session,
        compactSessionResponse(c),
      ),
    );
  });
}

function registerSessionGoalRoutes(app: Hono, deps: SessionRouteDeps): void {
  const { db, bus, workflowClient } = deps;
  app.get("/v1/workspaces/:workspaceId/sessions/:sessionId/goal", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    await requireAccessGrant(c, deps, workspaceId, "sessions:read");
    const sessionId = c.req.param("sessionId");
    const observedSequence = await requireSessionSequence(db, workspaceId, sessionId);
    const goal = await getSessionGoalWithContinuation(db, workspaceId, sessionId);
    c.header(SESSION_SEQUENCE_HEADER, String(observedSequence));
    if (!goal) {
      // `?absent=null` opts in to a successful `null` for a goal-less session,
      // so a browser polling a fresh chat logs no failed request. Without it
      // the original 404 contract is unchanged for existing clients.
      if (c.req.query("absent") === "null") {
        return c.json(null);
      }
      throw new HTTPException(404, { message: "session goal not found" });
    }
    return c.json(goal);
  });

  app.get("/v1/workspaces/:workspaceId/sessions/:sessionId/goal/revisions", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    await requireAccessGrant(c, deps, workspaceId, "sessions:read");
    const sessionId = c.req.param("sessionId");
    await assertSessionExists(db, workspaceId, sessionId);
    return c.json(await listSessionGoalRevisions(db, workspaceId, sessionId));
  });

  app.get("/v1/workspaces/:workspaceId/sessions/:sessionId/goal/revisions/page", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    await requireAccessGrant(c, deps, workspaceId, "sessions:read");
    const sessionId = c.req.param("sessionId");
    await assertSessionExists(db, workspaceId, sessionId);
    const parsedQuery = parseRequestQuery(
      ListSessionGoalRevisionsQuery,
      {
        limit: c.req.query("limit"),
        before: c.req.query("before"),
      },
      { status: 400, message: "invalid goal revision page query" },
    );
    const query = parsedQuery;
    try {
      return c.json(
        await listSessionGoalRevisionPage(db, workspaceId, sessionId, {
          limit: query.limit,
          ...(query.before ? { before: query.before } : {}),
        }),
      );
    } catch (error) {
      if (error instanceof SessionControlConflictError) {
        throw new HTTPException(409, { message: error.message, cause: error });
      }
      throw error;
    }
  });

  app.post(
    "/v1/workspaces/:workspaceId/sessions/:sessionId/goal/revisions/:revisionId/apply",
    async (c) => {
      const workspaceId = c.req.param("workspaceId");
      const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:control");
      const sessionId = c.req.param("sessionId");
      await assertSessionExists(db, workspaceId, sessionId);
      const payload = await parseRequestJson(c, ApplySessionGoalRevisionRequest);
      await requireAiProcessingConsent(c, deps);
      const revision = await getSessionGoalRevision(
        db,
        workspaceId,
        sessionId,
        c.req.param("revisionId"),
      );
      if (!revision || revision.disposition !== "proposed") {
        throw new HTTPException(404, {
          message: "goal rewrite proposal not found",
        });
      }
      if (!goalProposalMatchesExpectedRevision(revision, payload.expectedObjectiveRevision)) {
        throw new HTTPException(409, {
          message: `goal proposal was based on objective revision ${revision.baseObjectiveRevision}; requested fence ${payload.expectedObjectiveRevision} cannot apply it`,
        });
      }
      try {
        const { goal, workflowWakeRevision, events } = await upsertSessionGoalWithEvent(db, {
          accountId: grant.accountId,
          workspaceId,
          sessionId,
          text: revision.text,
          successCriteria: revision.successCriteria,
          rootConstraints: revision.rootConstraints,
          mutationPolicy: revision.mutationPolicy,
          expectedObjectiveRevision: payload.expectedObjectiveRevision,
          expectedGoalId: revision.goalId,
          changeKind: revision.changeKind,
          changeRationale: payload.rationale ?? `Applied goal proposal ${revision.id}`,
          sourceProposalId: revision.id,
          createdBy: "api",
          actor: "api",
        });
        await publishDurableSessionEvents(bus, workspaceId, sessionId, events);
        if (workflowWakeRevision !== null) {
          await workflowClient.wakeSessionWorkflow({
            accountId: grant.accountId,
            workspaceId,
            sessionId,
            workflowId: workflowIdForSession(sessionId),
            wakeRevision: workflowWakeRevision,
          });
        }
        return c.json((await getSessionGoalWithContinuation(db, workspaceId, sessionId)) ?? goal);
      } catch (error) {
        if (error instanceof SessionControlConflictError) {
          throw new HTTPException(409, {
            message: error.message,
            cause: error,
          });
        }
        throw error;
      }
    },
  );

  app.post(
    "/v1/workspaces/:workspaceId/sessions/:sessionId/goal/revisions/:revisionId/reject",
    async (c) => {
      const workspaceId = c.req.param("workspaceId");
      const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:control");
      const sessionId = c.req.param("sessionId");
      await assertSessionExists(db, workspaceId, sessionId);
      const payload = await parseRequestJson(c, RejectSessionGoalRevisionRequest);
      try {
        const result = await rejectSessionGoalRevisionWithEvent(db, {
          accountId: grant.accountId,
          workspaceId,
          sessionId,
          revisionId: c.req.param("revisionId"),
          expectedObjectiveRevision: payload.expectedObjectiveRevision,
          rationale: payload.rationale,
        });
        await publishDurableSessionEvents(bus, workspaceId, sessionId, result.events);
        return c.json({ revision: result.revision, replay: result.replay });
      } catch (error) {
        if (error instanceof SessionControlConflictError) {
          throw new HTTPException(409, { message: error.message, cause: error });
        }
        throw error;
      }
    },
  );

  app.post(
    "/v1/workspaces/:workspaceId/sessions/:sessionId/goal/revisions/:revisionId/rollback",
    async (c) => {
      const workspaceId = c.req.param("workspaceId");
      const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:control");
      const sessionId = c.req.param("sessionId");
      await assertSessionExists(db, workspaceId, sessionId);
      const payload = await parseRequestJson(c, RollbackSessionGoalRevisionRequest);
      await requireAiProcessingConsent(c, deps);
      const revision = await getSessionGoalRevision(
        db,
        workspaceId,
        sessionId,
        c.req.param("revisionId"),
      );
      if (!revision || revision.disposition !== "applied") {
        throw new HTTPException(404, { message: "applied goal revision not found" });
      }
      try {
        const { goal, workflowWakeRevision, events } = await upsertSessionGoalWithEvent(db, {
          accountId: grant.accountId,
          workspaceId,
          sessionId,
          text: revision.text,
          successCriteria: revision.successCriteria,
          rootConstraints: revision.rootConstraints,
          mutationPolicy: revision.mutationPolicy,
          expectedObjectiveRevision: payload.expectedObjectiveRevision,
          expectedGoalId: revision.goalId,
          changeKind: "replacement",
          changeRationale: payload.rationale,
          rollbackOfRevisionId: revision.id,
          createdBy: "api",
          actor: "api",
        });
        await publishDurableSessionEvents(bus, workspaceId, sessionId, events);
        if (workflowWakeRevision !== null) {
          await workflowClient.wakeSessionWorkflow({
            accountId: grant.accountId,
            workspaceId,
            sessionId,
            workflowId: workflowIdForSession(sessionId),
            wakeRevision: workflowWakeRevision,
          });
        }
        return c.json((await getSessionGoalWithContinuation(db, workspaceId, sessionId)) ?? goal);
      } catch (error) {
        if (error instanceof SessionControlConflictError) {
          throw new HTTPException(409, { message: error.message, cause: error });
        }
        throw error;
      }
    },
  );

  app.patch("/v1/workspaces/:workspaceId/sessions/:sessionId/goal", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:control");
    const sessionId = c.req.param("sessionId");
    await assertSessionExists(db, workspaceId, sessionId);
    const payload = await parseRequestJson(c, UpdateSessionGoalRequest);
    if (!("status" in payload) || payload.status === "active") {
      await requireAiProcessingConsent(c, deps);
    }
    const existing = await getSessionGoal(db, workspaceId, sessionId);
    if (!existing) {
      throw new HTTPException(404, { message: "session goal not found" });
    }
    if (!("status" in payload)) {
      try {
        const { goal, workflowWakeRevision, events } = await upsertSessionGoalWithEvent(db, {
          accountId: grant.accountId,
          workspaceId,
          sessionId,
          text: payload.text,
          successCriteria:
            payload.successCriteria !== undefined
              ? payload.successCriteria
              : existing.successCriteria,
          rootConstraints:
            payload.rootConstraints !== undefined
              ? payload.rootConstraints
              : existing.rootConstraints,
          maxAutoContinuations: existing.maxAutoContinuations,
          mutationPolicy: payload.mutationPolicy ?? existing.mutationPolicy,
          expectedObjectiveRevision: payload.expectedObjectiveRevision,
          changeKind: "replacement",
          changeRationale: payload.rationale,
          createdBy: "api",
          actor: "api",
        });
        if (events.length > 0) {
          await bus.publish(workspaceId, sessionId, events);
        }
        if (workflowWakeRevision !== null) {
          await workflowClient.wakeSessionWorkflow({
            accountId: grant.accountId,
            workspaceId,
            sessionId,
            workflowId: workflowIdForSession(sessionId),
            wakeRevision: workflowWakeRevision,
          });
        }
        return c.json((await getSessionGoalWithContinuation(db, workspaceId, sessionId)) ?? goal);
      } catch (error) {
        if (error instanceof SessionControlConflictError) {
          throw new HTTPException(409, {
            message: error.message,
            cause: error,
          });
        }
        throw error;
      }
    }
    if (existing.status === "completed") {
      throw new HTTPException(409, {
        message: "session goal is completed; set a new goal instead",
      });
    }
    if (payload.status === "paused") {
      const { goal, events } = await setSessionGoalStatusWithEvent(db, workspaceId, sessionId, {
        status: "paused",
        ...(payload.rationale ? { rationale: payload.rationale } : {}),
        pausedReason: "api",
        event: {
          type: "goal.paused",
          actor: "api",
          reason: "api",
          ...(payload.rationale ? { rationale: payload.rationale } : {}),
        },
      });
      if (events.length > 0) {
        await bus.publish(workspaceId, sessionId, events);
      }
      return c.json((await getSessionGoalWithContinuation(db, workspaceId, sessionId)) ?? goal);
    }
    // Resume: only valid from paused; resets counters and re-arms the loop.
    // A goal whose chat a failure stopped (an active one reads as paused)
    // continues only when a message revives the chat.
    if (
      goalStoppedWithFailedChat(existing, (await getSession(db, workspaceId, sessionId))?.status)
    ) {
      throw new HTTPException(409, { message: GOAL_SESSION_FAILED_RATIONALE });
    }
    if (existing.status !== "paused") {
      throw new HTTPException(409, {
        message: `session goal is ${existing.status}; only paused goals can be resumed`,
      });
    }
    const { goal, changed, workflowWakeRevision, events } = await setSessionGoalStatusWithEvent(
      db,
      workspaceId,
      sessionId,
      {
        status: "active",
        beforeResume: (tx, session, causalTurn) =>
          assertGoalResumeAllowed({ ...deps, db: tx }, session, causalTurn).catch(
            (error: unknown) => {
              if (error instanceof GoalResumeBlockedError) {
                throw new HTTPException(422, { message: error.message, cause: error });
              }
              throw error;
            },
          ),
        event: { type: "goal.resumed", actor: "api" },
      },
    ).catch((error: unknown) => {
      // A failure stopped the chat after the check above: same answer.
      if (error instanceof GoalStoppedWithFailedChatError) {
        throw new HTTPException(409, { message: error.message, cause: error });
      }
      throw error;
    });
    // `changed` guards the racing-PATCH case: both requests can pass the
    // status pre-check, but only the transition winner emits and wakes.
    if (changed) {
      if (events.length > 0) {
        await bus.publish(workspaceId, sessionId, events);
      }
      // signalWithStart restarts an eligible idle workflow so the durable goal
      // revision is evaluated. A closed workspace/session gate keeps the
      // revision inert until that gate's own Resume mutation commits its wake.
      if (workflowWakeRevision !== null) {
        await workflowClient.wakeSessionWorkflow({
          accountId: grant.accountId,
          workspaceId,
          sessionId,
          workflowId: workflowIdForSession(sessionId),
          wakeRevision: workflowWakeRevision,
        });
      }
    }
    return c.json((await getSessionGoalWithContinuation(db, workspaceId, sessionId)) ?? goal);
  });

  app.delete("/v1/workspaces/:workspaceId/sessions/:sessionId/goal", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:control");
    const sessionId = c.req.param("sessionId");
    await assertSessionExists(db, workspaceId, sessionId);
    const { event } = await clearSessionGoal(db, workspaceId, sessionId, {
      actor: grant.principalKind === "agent_attempt" ? "agent" : "api",
    }).catch((error: unknown) => {
      if (error instanceof SessionControlConflictError) {
        throw new HTTPException(409, { message: error.message, cause: error });
      }
      throw error;
    });
    if (event) {
      try {
        await bus.publish(workspaceId, sessionId, [event]);
      } catch {
        console.warn("[api] cleared-goal live publish failed; durable event reconciles on replay", {
          errorClass: "EventPublishOperationError",
          errorCode: "cleared_goal_live_publish_failed",
          origin: "api",
        });
      }
    }
    return c.body(null, 204);
  });
}

function registerSessionContextRoutes(app: Hono, deps: SessionRouteDeps): void {
  const { db, bus, workflowClient } = deps;
  // Operator context controls (slash-command palette: /clear, /compact). These
  // are session/operator actions — NOT a structured channel to the agent. Both
  // require sessions:control.

  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/context/clear", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:control");
    const sessionId = c.req.param("sessionId");
    await assertSessionExists(db, workspaceId, sessionId);
    // Explicit confirm on the wire (literal true) — an empty/accidental POST
    // cannot wipe context. Mirrors the client-side confirm affordance. A
    // missing/false confirm is a client error (400), not a server fault.
    parseRequestBody(ClearSessionContextRequest, await c.req.json().catch(() => ({})), {
      status: 400,
      message: "context clear requires an explicit { confirm: true }",
    });
    // The database checks this under workspace/session locks so a turn cannot
    // start between an API precheck and the history rewrite.
    const result = await clearSessionContext(db, {
      accountId: grant.accountId,
      workspaceId,
      sessionId,
    }).catch((error: unknown) => {
      if (error instanceof SessionContextBusyError) {
        throw new HTTPException(409, { message: error.message });
      }
      throw error;
    });
    await appendAndPublishEvents(db, bus, workspaceId, sessionId, [
      {
        type: "session.context.cleared",
        payload: {
          clearedBy: "api",
          supersededItems: result.supersededItems,
          markerPosition: result.markerPosition,
        },
      },
    ]);
    return c.body(null, 204);
  });

  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/context/compact", async (c) => {
    await requireAiProcessingConsent(c, deps);
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:control");
    const sessionId = c.req.param("sessionId");
    await assertSessionExists(db, workspaceId, sessionId);
    parseRequestBody(CompactSessionContextRequest, (await c.req.json().catch(() => ({}))) ?? {});
    // /compact sets one durable request. The worker clears it only in the same
    // fenced transaction that installs replacement history, so failed or stale
    // attempts cannot lose the request.
    const requested = await requestSessionCompaction(db, workspaceId, sessionId);
    await workflowClient.wakeSessionWorkflow({
      accountId: grant.accountId,
      workspaceId,
      sessionId,
      workflowId: requested.temporalWorkflowId,
      wakeRevision: requested.wakeRevision,
    });
    return c.json({
      status: "pending",
      message: "Compaction will run at the next safe boundary.",
    });
  });
}

function registerSessionEventReadRoutes(app: Hono, deps: SessionRouteDeps): void {
  const { db, bus } = deps;
  app.get("/v1/workspaces/:workspaceId/sessions/:sessionId/events", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:read");
    noteCreditUsageAudience(c, grant);
    const sessionId = c.req.param("sessionId");
    await assertSessionExists(db, workspaceId, sessionId);
    const rawAfter = c.req.query("after");
    const rawBefore = c.req.query("before");
    const after = eventSequence(rawAfter, 0);
    const before = optionalEventSequence(rawBefore);
    const compact = compactEvents(c.req.query("compact"));
    const explicitReplay = rawAfter !== undefined || rawBefore !== undefined || compact;
    const mode = eventEnumValue(
      c.req.query("mode"),
      SessionEventReadMode,
      "mode",
      explicitReplay ? "forensic" : "monitoring",
    );
    const latestRequested = eventEnumValue(
      c.req.query("latest"),
      SessionEventLatestClass,
      "latest",
      undefined,
    );
    const latestClass =
      latestRequested === undefined
        ? undefined
        : sessionEventLatestClassToSemanticClass(latestRequested);
    const resultMode = eventEnumValue(
      c.req.query("resultMode") ?? c.req.query("result"),
      SessionEventResultMode,
      "resultMode",
      "events",
    );
    if (resultMode === "compact" && latestClass === undefined) {
      throw new HTTPException(400, {
        message: "resultMode=compact requires latest",
      });
    }
    if (
      latestClass &&
      ["includeTypes", "excludeTypes", "includeClasses", "excludeClasses"].some(
        (name) => c.req.query(name) !== undefined,
      )
    ) {
      throw new HTTPException(400, {
        message: "latest cannot be combined with event filters",
      });
    }
    const direction = latestClass
      ? "before"
      : eventEnumValue(
          c.req.query("direction"),
          SessionEventReadDirection,
          "direction",
          before !== undefined
            ? "before"
            : rawAfter !== undefined
              ? "after"
              : mode === "monitoring"
                ? "before"
                : "after",
        );
    const payloadMode = eventEnumValue(
      c.req.query("payloadMode"),
      SessionEventPayloadMode,
      "payloadMode",
      mode === "monitoring" ? "summary" : "full",
    );
    const includeTypes = eventEnumList(
      c.req.query("includeTypes"),
      SessionEventType,
      "includeTypes",
    );
    const excludeTypes = eventEnumList(
      c.req.query("excludeTypes"),
      SessionEventType,
      "excludeTypes",
    );
    const includeClasses = eventEnumList(
      c.req.query("includeClasses"),
      SessionEventSemanticClass,
      "includeClasses",
    );
    const excludeClasses = eventEnumList(
      c.req.query("excludeClasses"),
      SessionEventSemanticClass,
      "excludeClasses",
    );
    // Conversation-first readers exclude step events but keep presented tool
    // calls (images, published files, Skill changes). Turnless step rows (PTY
    // and background command output) stay excluded; the sandbox dock reads
    // them with includeTypes when it opens. Unknown values are ignored
    // so older and newer clients degrade to the plain type filter.
    const retainPresentedToolCalls = c.req.query("presentedToolCalls") === "include";
    // Step readers ask for large tool outputs as bounded previews and read one
    // row's exact output when the reader needs it. Full payload pages only;
    // older servers ignore the option and return exact outputs.
    const toolOutputPreview =
      c.req.query("toolOutputs") === "preview" &&
      payloadMode === "full" &&
      resultMode !== "compact";
    const limit = latestClass
      ? 1
      : eventListLimit(
          c.req.query("limit"),
          compact ? 5000 : mode === "monitoring" ? 250 : 2000,
          mode === "monitoring" ? 40 : 500,
        );
    const dbPayloadMode = resultMode === "compact" ? ("full" as const) : payloadMode;
    const retainsPresented =
      retainPresentedToolCalls &&
      !latestClass &&
      !!excludeTypes?.includes("agent.toolCall.created");
    // A conversation read that also excludes turn bookkeeping keeps the rows
    // its startup phases draw and those of turns without other steps.
    const keepsBookkeeping =
      retainsPresented &&
      !includeTypes?.length &&
      !includeClasses?.length &&
      !excludeClasses?.length &&
      SESSION_EVENT_BOOKKEEPING_STEP_TYPES.every((type) => excludeTypes!.includes(type));
    const readPage = async () => {
      const dbPage = await listSessionEventPage(db, workspaceId, sessionId, {
        after,
        ...(before !== undefined ? { before } : {}),
        limit,
        direction,
        payloadMode: dbPayloadMode,
        includeTypes,
        excludeTypes,
        includeClasses: latestClass ? [latestClass] : includeClasses,
        excludeClasses,
        ...(retainPresentedToolCalls && !latestClass ? { retainPresentedToolCalls: true } : {}),
        ...(toolOutputPreview && !latestClass ? { toolOutputPreview: true } : {}),
        ...(mode === "monitoring" ? { defaultExcludeTypes: SESSION_EVENT_RAW_DELTA_TYPES } : {}),
        ...(latestClass ? { authoritativeLatest: true } : {}),
      });
      const bookkeeping = keepsBookkeeping
        ? await conversationBookkeeping(db, workspaceId, sessionId, dbPage, {
            after,
            before,
            direction,
            payloadMode: dbPayloadMode,
          })
        : [];
      return { dbPage, bookkeeping };
    };
    // Once the caller has gone, nobody reads this page: cancel its PostgreSQL
    // statements (the driver joins the protocol cancel before the connection
    // returns to the pool) and answer 499 with an empty body, as the session
    // list does for a superseded request.
    const signal = c.req.raw.signal;
    let read: Awaited<ReturnType<typeof readPage>>;
    try {
      signal.throwIfAborted();
      read = await withDatabaseQueryCancellation(db, signal, readPage);
    } catch (error) {
      if (signal.aborted) return new Response(null, { status: 499 });
      throw error;
    }
    if (signal.aborted) return new Response(null, { status: 499 });
    const { dbPage, bookkeeping } = read;
    const events =
      bookkeeping.length > 0 ? mergeBySequence(dbPage.events, bookkeeping) : dbPage.events;
    if (resultMode === "compact") {
      const event = events[0];
      c.header("X-OpenGeni-Event-Result-Mode", "compact");
      c.header("X-OpenGeni-Event-Result", event ? "found" : "not_found");
      c.header("X-OpenGeni-Event-Mode", mode);
      c.header("X-OpenGeni-Event-Direction", direction);
      c.header("X-OpenGeni-Payload-Mode", "full");
      c.header("X-OpenGeni-Forensic-Exact", "false");
      if (!event) return c.json(null, 200);
      const result = compactSessionEventResult(
        event,
        latestClass!,
        dbPage.coveredSequence ?? {
          first: event.sequence,
          last: event.sequence,
        },
      );
      c.header("X-OpenGeni-Covered-First", String(result.coveredSequence.first));
      c.header("X-OpenGeni-Covered-Last", String(result.coveredSequence.last));
      return c.json(result);
    }
    const compactProjection = compact ? coalesceSessionEventDeltasWithCoverage(events) : null;
    const projected = compactProjection?.events ?? events;
    const forensicExact =
      !compact && mode === "forensic" && payloadMode === "full" && dbPage.fullPayloadsExact;
    const page = boundSessionEventHttpPage(projected, {
      direction,
      eventProjection: payloadMode === "full" ? "exact" : "bounded",
      ...(compactProjection
        ? { coveredThroughBySequence: compactProjection.coveredThroughBySequence }
        : {}),
    });
    const hasMore = dbPage.hasMore || page.truncated;
    c.header("X-OpenGeni-Page-Bytes", String(page.bytes));
    // One oversized exact event is admitted alone; never advertise a maximum
    // smaller than the response we actually deliver.
    c.header("X-OpenGeni-Page-Max-Bytes", String(Math.max(1024 * 1024, page.bytes)));
    c.header("X-OpenGeni-Page-Truncated", String(hasMore));
    c.header("X-OpenGeni-Has-More", String(hasMore));
    c.header("X-OpenGeni-Event-Mode", mode);
    c.header("X-OpenGeni-Event-Direction", direction);
    c.header("X-OpenGeni-Payload-Mode", payloadMode);
    if (toolOutputPreview && !latestClass) c.header("X-OpenGeni-Tool-Outputs", "preview");
    c.header("X-OpenGeni-Forensic-Exact", String(forensicExact));
    // Tells a conversation-first reader this server applies presentedToolCalls
    // (an older one ignores it and drops presented tool calls).
    if (retainPresentedToolCalls && !latestClass) {
      c.header(
        SESSION_EVENT_CONVERSATION_FILTER_HEADER,
        String(SESSION_EVENT_CONVERSATION_FILTER_VERSION),
      );
    }
    const coveredFirst = page.events[0]?.sequence;
    const coveredLastEvent = page.events.at(-1);
    const coveredLast =
      coveredLastEvent === undefined
        ? undefined
        : (compactProjection?.coveredThroughBySequence.get(coveredLastEvent.sequence) ??
          coveredLastEvent.sequence);
    if (coveredFirst !== undefined) c.header("X-OpenGeni-Covered-First", String(coveredFirst));
    if (coveredLast !== undefined) c.header("X-OpenGeni-Covered-Last", String(coveredLast));
    const truncatedBy = page.truncated ? "http_bytes" : dbPage.truncatedBy;
    if (truncatedBy) c.header("X-OpenGeni-Truncated-By", truncatedBy);
    if (page.nextSequence !== null) {
      c.header(
        direction === "before" ? "X-OpenGeni-Next-Before" : "X-OpenGeni-Next-After",
        String(page.nextSequence),
      );
    }
    return c.json(page.events);
  });

  // Selected search hit only: never use the audit event projection here, even
  // in summary mode (it can contain modelContext or truncate visible text).
  app.get(
    "/v1/workspaces/:workspaceId/sessions/:sessionId/events/:eventId/message-preview",
    async (c) => {
      const workspaceId = c.req.param("workspaceId");
      await requireAccessGrant(c, deps, workspaceId, "sessions:read");
      const sessionId = c.req.param("sessionId");
      await assertSessionExists(db, workspaceId, sessionId);
      const eventId = c.req.param("eventId");
      const rawSequence = c.req.query("sequence");
      const sequence = Number(rawSequence);
      if (
        !z.string().uuid().safeParse(eventId).success ||
        rawSequence === undefined ||
        !/^\d+$/.test(rawSequence) ||
        !Number.isSafeInteger(sequence) ||
        sequence < 1 ||
        sequence > 2_147_483_647
      )
        throw new HTTPException(400, { message: "Invalid message preview reference" });

      const notFound = () => new HTTPException(404, { message: "message not found" });
      const maxUnits = 12_000;
      const eventTable = sessionPreviewSchema.sessionEvents;
      // The slice helper supports structured result views too. Check only the
      // JSON scalar *kind* before calling it; never fetch a structured text value.
      const candidates = await withWorkspaceRls(db, workspaceId, (tx) =>
        tx
          .select({ kind: sql<string | null>`jsonb_typeof(${eventTable.payload}->'text')` })
          .from(eventTable)
          .where(
            and(
              eq(eventTable.workspaceId, workspaceId),
              eq(eventTable.sessionId, sessionId),
              eq(eventTable.id, eventId),
              eq(eventTable.sequence, sequence),
              sql`${eventTable.type} in ('user.message', 'agent.message.completed')`,
            ),
          )
          .limit(1),
      );
      if (candidates[0]?.kind !== "string") throw notFound();
      const read = (offset: number) =>
        listSessionEventSlices(db, workspaceId, sessionId, {
          sourceSequence: sequence,
          sourceOffset: offset,
          after: sequence - 1,
          before: sequence + 1,
          includeTypes: ["user.message", "agent.message.completed"],
          view: "conversation",
        });
      const first = await read(0);
      const event = first.events[0];
      const slice = first.slices?.[sequence];
      // Includes the slice reader's duplicate, late and unclaimed-prompt gates.
      if (!event || event.id !== eventId || event.sequence !== sequence || !slice || slice.omitted)
        throw notFound();
      if (slice.total > maxUnits) return c.json({ status: "unavailable" as const });

      let text = slice.text;
      let offset = slice.unit === "utf16" ? slice.text.length : Array.from(slice.text).length;
      if (text.length > maxUnits) return c.json({ status: "unavailable" as const });
      while (offset < slice.total) {
        if (offset === 0) throw notFound();
        const next = await read(offset);
        const part = next.slices?.[sequence];
        if (
          next.events[0]?.id !== eventId ||
          !part ||
          part.omitted ||
          part.unit !== slice.unit ||
          part.total !== slice.total ||
          part.offset !== offset
        )
          throw notFound();
        text += part.text;
        offset += slice.unit === "utf16" ? part.text.length : Array.from(part.text).length;
        if (text.length > maxUnits) return c.json({ status: "unavailable" as const });
      }
      return c.json({ status: "available" as const, text });
    },
  );

  app.get("/v1/workspaces/:workspaceId/sessions/:sessionId/events/stream", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:read");
    noteCreditUsageAudience(c, grant);
    const sessionId = c.req.param("sessionId");
    let authorization;
    try {
      authorization = await requireSessionAuthorization(deps, grant, {
        sessionId,
        operation: "session.stream.read",
        surface: "stream",
      });
    } catch (error) {
      throw sessionAuthorizationHttpError(error);
    }
    await assertSessionExists(db, workspaceId, sessionId);
    const after = Number(c.req.query("after") ?? c.req.header("Last-Event-ID") ?? 0);
    return sseSessionStream(
      db,
      bus,
      workspaceId,
      sessionId,
      Number.isFinite(after) ? after : 0,
      liveStreamSignal(c),
      {
        ...browserSseDeliveryOptions(c.req.query("transport")),
        observability: deps.observability,
        actorEpoch: getManagedAuthRequestActorEpoch(c.req.raw) ?? undefined,
        reauthorizeAfterMs:
          c.req.header("x-opengeni-site-frame") === "1"
            ? 2_000
            : (authorization?.reauthorizeAfterMs ?? SESSION_AUTHORIZATION_DEFAULT_REAUTHORIZE_MS),
        reauthorize: async () => {
          await reauthorizeSiteSessionRequest(c.req.raw);
          const freshGrant = await requireFreshAccessGrant(c, deps, workspaceId, "sessions:read");
          await requireSessionAuthorization(deps, freshGrant, {
            sessionId,
            operation: "session.stream.read",
            surface: "stream",
          });
        },
      },
    );
  });

  app.get("/v1/workspaces/:workspaceId/sessions/:sessionId/turns", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:read");
    noteCreditUsageAudience(c, grant);
    const sessionId = c.req.param("sessionId");
    await assertSessionExists(db, workspaceId, sessionId);
    // Exact turn that most recently emitted durable `turn.started` — the same
    // boundary goal continuations use for inherited model/effort. Queued-only
    // or preflight-rejected turns are deliberately excluded.
    if (c.req.query("latestStarted") === "1" || c.req.query("latestStarted") === "true") {
      const latest = await getLatestStartedSessionTurn(db, workspaceId, sessionId);
      return c.json(latest ? [latest] : []);
    }
    return c.json(
      await listSessionTurns(db, workspaceId, sessionId, boundedLimit(c.req.query("limit"))),
    );
  });
}

function registerSessionQueueRoutes(
  app: Hono,
  deps: SessionRouteDeps,
  helpers: SessionRouteHelpers,
): void {
  const { db } = deps;
  const { relatedSessionAccessFor } = helpers;
  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/mcp-credentials/rotate", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const authorization = await requireAccessGrantAuthorization(
      c,
      deps,
      workspaceId,
      "sessions:control",
    );
    const payload = await c.req.json().catch(() => null);
    c.header("cache-control", "private, no-store");
    return c.json(
      await rotateSessionMcpCredentialsForRequest(
        deps,
        authorization,
        c.req.param("sessionId"),
        payload,
        (tx) => requireFreshAccessGrant(c, { ...deps, db: tx }, workspaceId, "sessions:control"),
      ),
    );
  });

  app.get("/v1/workspaces/:workspaceId/sessions/:sessionId/queue", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    await requireAccessGrant(c, deps, workspaceId, "sessions:read");
    const sessionId = c.req.param("sessionId");
    const observedSequence = await requireSessionSequence(db, workspaceId, sessionId);
    const snapshot = await getSessionQueueSnapshot(db, workspaceId, sessionId);
    if (!snapshot) throw new HTTPException(404, { message: "session not found" });
    c.header(SESSION_SEQUENCE_HEADER, String(observedSequence));
    return c.json(projectQueueSnapshot(snapshot, sessionId, relatedSessionAccessFor(c)));
  });

  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/queue/:turnId/move", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:control");
    const sessionId = c.req.param("sessionId");
    await assertSessionExists(db, workspaceId, sessionId);
    const payload = await parseRequestJson(c, MoveSessionQueueItemRequest);
    try {
      const response = await moveHumanQueuePrompt(
        deps,
        {
          accountId: grant.accountId,
          workspaceId,
          sessionId,
          subjectId: grant.subjectId,
        },
        c.req.param("turnId"),
        payload,
      );
      return c.json({
        ...response,
        snapshot: projectQueueSnapshot(response.snapshot, sessionId, relatedSessionAccessFor(c)),
      });
    } catch (error) {
      return commandConflictResponse(c, error);
    }
  });

  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/queue/:turnId/edit", async (c) => {
    await requireAiProcessingConsent(c, deps);
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:control");
    const sessionId = c.req.param("sessionId");
    await assertSessionExists(db, workspaceId, sessionId);
    const payload = await parseRequestJson(c, EditSessionQueueItemRequest);
    try {
      const response = await editHumanQueuePrompt(
        deps,
        {
          accountId: grant.accountId,
          workspaceId,
          sessionId,
          subjectId: grant.subjectId,
        },
        c.req.param("turnId"),
        payload,
      );
      return c.json({
        ...response,
        snapshot: projectQueueSnapshot(response.snapshot, sessionId, relatedSessionAccessFor(c)),
      });
    } catch (error) {
      return commandConflictResponse(c, error);
    }
  });

  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/queue/:turnId/steer", async (c) => {
    await requireAiProcessingConsent(c, deps);
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:control");
    const sessionId = c.req.param("sessionId");
    await assertSessionExists(db, workspaceId, sessionId);
    const payload = await parseRequestJson(c, SteerSessionQueueItemRequest);
    try {
      const response = await steerHumanQueuePrompt(
        deps,
        {
          accountId: grant.accountId,
          workspaceId,
          sessionId,
          subjectId: grant.subjectId,
        },
        c.req.param("turnId"),
        payload,
      );
      return c.json({
        ...response,
        snapshot: projectQueueSnapshot(response.snapshot, sessionId, relatedSessionAccessFor(c)),
      });
    } catch (error) {
      return commandConflictResponse(c, error);
    }
  });

  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/queue/:turnId/delete", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:control");
    const sessionId = c.req.param("sessionId");
    await assertSessionExists(db, workspaceId, sessionId);
    const payload = await parseRequestJson(c, DeleteSessionQueueItemRequest);
    try {
      const response = await deleteHumanQueuePrompt(
        deps,
        {
          accountId: grant.accountId,
          workspaceId,
          sessionId,
          subjectId: grant.subjectId,
        },
        c.req.param("turnId"),
        payload,
      );
      return c.json({
        ...response,
        snapshot: projectQueueSnapshot(response.snapshot, sessionId, relatedSessionAccessFor(c)),
      });
    } catch (error) {
      return commandConflictResponse(c, error);
    }
  });

  app.get("/v1/workspaces/:workspaceId/sessions/:sessionId/composer-draft", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:read");
    const sessionId = c.req.param("sessionId");
    return c.json(
      await getHumanComposerDraft(deps, {
        accountId: grant.accountId,
        workspaceId,
        sessionId,
        subjectId: grant.subjectId,
      }),
    );
  });

  app.put("/v1/workspaces/:workspaceId/sessions/:sessionId/composer-draft", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:control");
    const sessionId = c.req.param("sessionId");
    const payload = await parseRequestJson(c, SaveComposerDraftRequest);
    try {
      return c.json(
        await saveHumanComposerDraft(
          deps,
          {
            accountId: grant.accountId,
            workspaceId,
            sessionId,
            subjectId: grant.subjectId,
          },
          payload,
        ),
      );
    } catch (error) {
      return commandConflictResponse(c, error);
    }
  });
}

function registerSandboxRecoveryRoutes(
  app: Hono,
  deps: SessionRouteDeps,
  helpers: SessionRouteHelpers,
): void {
  const { db } = deps;
  const { channelAServices } = helpers;
  app.get("/v1/workspaces/:workspaceId/sessions/:sessionId/sandbox-recovery", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const authorization = await requireAccessGrantAuthorization(c, deps, workspaceId);
    try {
      return c.json(
        await getManagedHumanSandboxRecovery(
          deps,
          authorization,
          workspaceId,
          c.req.param("sessionId"),
        ),
      );
    } catch (error) {
      throw sessionTenancyHttpError(error);
    }
  });

  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/sandbox-recovery", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const sessionId = c.req.param("sessionId");
    const authorization = await requireAccessGrantAuthorization(c, deps, workspaceId);
    const parsed = parseRequestBody(SandboxRecoveryRequest, await c.req.json().catch(() => null), {
      status: 400,
      message: "invalid checkpoint consent",
    });
    let consentCommitted = false;
    try {
      const receipt = await consentManagedHumanSandboxRecovery(
        deps,
        authorization,
        workspaceId,
        sessionId,
        parsed,
      );
      consentCommitted = true;
      const projection = await getManagedHumanSandboxRecovery(
        deps,
        authorization,
        workspaceId,
        sessionId,
      );
      if (
        ("action" in parsed && receipt.outcome === "accepted") ||
        (projection.operationId === receipt.operationId && projection.status === "consent_accepted")
      ) {
        // Establish/verify only. No failed-turn Retry, Send, tool callback or
        // command replay. The ordinary cold->warming election owns creation.
        const session = await getSession(db, workspaceId, sessionId);
        if (session) {
          try {
            await withChannelARead(
              channelAServices,
              {
                accountId: authorization.grant.accountId,
                workspaceId,
                session,
                subjectId: authorization.grant.subjectId,
                grant: authorization.grant,
              },
              async () => undefined,
            );
          } catch {
            // Consent committed. Never turn a provider failure into a false
            // rejection of consent or leak native provider bindings/messages.
          }
        }
      }
      return c.json({
        ...receipt,
        recovery: await getManagedHumanSandboxRecovery(deps, authorization, workspaceId, sessionId),
      });
    } catch (error) {
      if (consentCommitted) {
        // A later authorization/read failure cannot revoke the committed
        // receipt. Return no session state, checkpoint or provider details.
        return c.json(
          {
            code: "upstream_unavailable",
            message:
              "Recovery status could not be confirmed. Check status without resubmitting consent.",
            outcomeUnknown: true,
            retryable: false,
          },
          503,
        );
      }
      if (error instanceof SandboxRecoveryConflictError)
        return c.json({ code: error.code, message: error.message }, 409);
      if (error instanceof SessionCommandIdempotencyError) return commandConflictResponse(c, error);
      throw sessionTenancyHttpError(error);
    }
  });
}

function registerSessionCommandRoutes(
  app: Hono,
  deps: SessionRouteDeps,
  helpers: SessionRouteHelpers,
): void {
  const { settings, db, bus, workflowClient } = deps;
  const { relatedSessionAccessFor } = helpers;
  const withSiteCommandOrigin = <T>(c: Context, grant: AccessGrant, run: () => Promise<T>) =>
    withOptionalSiteCommandOrigin(
      db,
      grant,
      c.req.header("x-opengeni-site-id"),
      c.req.header("x-opengeni-site-version"),
      run,
    );

  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/retry", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:control");
    await requireAiProcessingConsent(c, deps);
    const parsed = parseRequestBody(SessionRetryRequest, await c.req.json().catch(() => null), {
      status: 400,
      message: "invalid session retry request",
    });
    try {
      return c.json(
        await retryFailedSession(deps, grant, workspaceId, c.req.param("sessionId"), parsed),
      );
    } catch (error) {
      if (error instanceof SessionRetryConflictError)
        return c.json({ code: error.code, message: error.message }, 409);
      return commandConflictResponse(c, error);
    }
  });

  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/control", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:control");
    if (workspaceControlUtf8Bytes(grant.subjectId) > WORKSPACE_CONTROL_ACTOR_MAX_BYTES) {
      throw new HTTPException(400, {
        message: "workspace-control actor is too large",
      });
    }
    const sessionId = c.req.param("sessionId");
    const parsed = parseRequestBody(SessionControlRequest, await c.req.json().catch(() => null), {
      status: 400,
      message: "invalid session control request",
    });
    if (parsed.action === "resume") await requireAiProcessingConsent(c, deps);
    try {
      const response = await controlHumanSessionWorkstream(
        deps,
        {
          accountId: grant.accountId,
          workspaceId,
          sessionId,
          subjectId: grant.subjectId,
        },
        parsed,
      );
      return c.json({
        ...response,
        effectiveControl: projectEffectiveControlForRelatedAccess(
          response.effectiveControl,
          sessionId,
          relatedSessionAccessFor(c),
        ),
      });
    } catch (error) {
      return commandConflictResponse(c, error);
    }
  });

  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/steer", async (c) => {
    await requireAiProcessingConsent(c, deps);
    const workspaceId = c.req.param("workspaceId");
    const authorization = await requireAccessGrantAuthorization(
      c,
      deps,
      workspaceId,
      "sessions:control",
    );
    const grant = authorization.grant;
    const sessionId = c.req.param("sessionId");
    await assertSessionExists(db, workspaceId, sessionId);
    const payload = parseRequestBody(
      SteerSessionMessageRequest,
      await c.req.json().catch(() => null),
      { status: 422, message: "invalid steer request" },
    );
    let result: Awaited<ReturnType<typeof acceptSessionUserMessage>>;
    try {
      result = await withSiteCommandOrigin(c, grant, () =>
        acceptSessionUserMessage(deps, grant, workspaceId, sessionId, {
          text: payload.text,
          annotations: payload.annotations,
          modelContext: payload.modelContext ?? null,
          timeZone: payload.timeZone ?? null,
          dictationRecordingIds: payload.dictationRecordingIds ?? null,
          resources: payload.resources,
          model: payload.model ?? null,
          reasoningEffort: payload.reasoningEffort ?? null,
          latencyMode: payload.latencyMode ?? null,
          mcpCredentialUpdates: payload.mcpCredentialUpdates ?? [],
          connectionAccounts: payload.connectionAccounts,
          ...(payload.personalResourceAttachment
            ? { personalResourceAttachment: payload.personalResourceAttachment }
            : {}),
          authorization,
          // `steer_or_send` is resolved atomically with turn state inside
          // the prompt transaction.
          delivery: payload.delivery ?? "steer",
          origin: "human",
          ...(payload.controlEtag !== undefined ? { controlEtag: payload.controlEtag } : {}),
          ...(payload.expectedDraftRevision !== undefined
            ? { expectedDraftRevision: payload.expectedDraftRevision }
            : {}),
          ...(payload.clientEventId ? { clientEventId: payload.clientEventId } : {}),
        }),
      );
    } catch (error) {
      // Core re-checks Steer authority for `steer` and `steer_or_send`; a
      // refusal reads as "session not found", like the HTTP gate's.
      if (
        error instanceof SessionAuthorizationDeniedError ||
        error instanceof SessionAuthorizationUnavailableError
      ) {
        throw sessionAuthorizationHttpError(error);
      }
      return commandConflictResponse(c, error);
    }
    recordAcceptedApiAdmission(deps.observability, result);
    return c.json(result, 202);
  });

  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/composer-draft/submit", async (c) => {
    await requireAiProcessingConsent(c, deps);
    const workspaceId = c.req.param("workspaceId");
    const authorization = await requireAccessGrantAuthorization(
      c,
      deps,
      workspaceId,
      "sessions:control",
    );
    const grant = authorization.grant;
    const sessionId = c.req.param("sessionId");
    await assertSessionExists(db, workspaceId, sessionId);
    const payload = parseRequestBody(
      SubmitComposerDraftRequest,
      await c.req.json().catch(() => null),
    );
    let result: Awaited<ReturnType<typeof submitComposerDraftForRequest>>;
    try {
      result = await withSiteCommandOrigin(c, grant, () =>
        submitComposerDraftForRequest(deps, grant, workspaceId, sessionId, payload, {
          authorization,
        }),
      );
    } catch (error) {
      return commandConflictResponse(c, error);
    }
    recordAcceptedApiAdmission(deps.observability, result);
    return c.json(result, 202);
  });

  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/events", async (c) => {
    await requireAiProcessingConsent(c, deps);
    const workspaceId = c.req.param("workspaceId");
    const authorization = await requireAccessGrantAuthorization(
      c,
      deps,
      workspaceId,
      "sessions:control",
    );
    const grant = authorization.grant;
    const sessionId = c.req.param("sessionId");
    const event = parseRequestBody(ClientSessionEvent, await c.req.json().catch(() => null), {
      status: 422,
      message: "invalid session event",
    });
    const refinedOperation =
      event.type === "user.approvalDecision"
        ? "session.approval.write"
        : event.type === "user.humanInputResponse"
          ? "session.human_input.write"
          : null;
    if (refinedOperation) {
      try {
        await requireSessionAuthorization(deps, grant, {
          sessionId,
          operation: refinedOperation,
          surface: "http",
        });
      } catch (error) {
        throw sessionAuthorizationHttpError(error);
      }
    }
    if (event.type === "user.message") {
      let result: Awaited<ReturnType<typeof acceptSessionUserMessage>>;
      try {
        result = await withSiteCommandOrigin(c, grant, () =>
          acceptSessionUserMessage(deps, grant, workspaceId, sessionId, {
            text: event.payload.text,
            annotations: event.payload.annotations,
            modelContext: event.payload.modelContext ?? null,
            timeZone: event.payload.timeZone ?? null,
            dictationRecordingIds: event.payload.dictationRecordingIds ?? null,
            resources: event.payload.resources ?? [],
            model: event.payload.model ?? null,
            reasoningEffort: event.payload.reasoningEffort ?? null,
            latencyMode: event.payload.latencyMode ?? null,
            mcpCredentialUpdates: event.payload.mcpCredentialUpdates ?? [],
            connectionAccounts: event.payload.connectionAccounts,
            ...(event.payload.personalResourceAttachment
              ? { personalResourceAttachment: event.payload.personalResourceAttachment }
              : {}),
            authorization,
            ...(event.payload.controlEtag !== undefined
              ? { controlEtag: event.payload.controlEtag }
              : {}),
            ...(event.payload.expectedDraftRevision !== undefined
              ? { expectedDraftRevision: event.payload.expectedDraftRevision }
              : {}),
            ...(event.clientEventId ? { clientEventId: event.clientEventId } : {}),
          }),
        );
      } catch (error) {
        return commandConflictResponse(c, error);
      }
      recordAcceptedApiAdmission(deps.observability, result);
      return c.json(result.accepted, 202);
    }

    // Responses use the same header-only validation, permission and encryption
    // boundary as Send/Steer. Persistence belongs to the response transaction,
    // never a separate rotation that could commit without accepting the reply.
    const updates = event.payload.mcpCredentialUpdates ?? [];
    let mcpCredentialUpdates = [] as ReturnType<typeof validateSessionMcpCredentialUpdates>;
    if (updates.length) {
      const session = await getSession(db, workspaceId, sessionId);
      if (!session) throw new HTTPException(404, { message: "session not found" });
      mcpCredentialUpdates = validateSessionMcpCredentialUpdates({
        settings,
        grant,
        session,
        updates,
      });
    }

    if (event.type === "user.approvalDecision") {
      const { mcpCredentialUpdates: _writeOnlyCredentials, ...payload } = event.payload;
      let accepted;
      try {
        accepted = await acceptSessionApprovalDecision(db, {
          accountId: grant.accountId,
          workspaceId,
          sessionId,
          subjectId: grant.subjectId,
          respondedByKind: childRequiresActionRespondedByKindForGrant(grant),
          // The same rule that decides whether a message may confirm app-action
          // changes: the app's own sign-in, or an embed the deployment opted in.
          // A key, chat integration or other token with this identity can't.
          decidedBySignedInPerson:
            turnAppActionGrant({
              grant,
              authorization,
              delegatedSignInChangesEnabled:
                settings.delegatedSignInAppActionChangesEnabled === true,
              // Only `changes` is read here; nothing is frozen.
              workspaceSettings: false,
            })?.changes === "confirm",
          payload,
          mcpCredentialUpdates,
          clientEventId: event.clientEventId ?? null,
        });
      } catch (error) {
        if (error instanceof Error && error.message.startsWith("Unknown session MCP server")) {
          throw new HTTPException(422, { message: error.message });
        }
        if (error instanceof SessionApprovalAnswerError) {
          throw new HTTPException(422, { message: error.message });
        }
        const forbidden = approvalForbiddenHttpError(error);
        if (forbidden) throw forbidden;
        throw error;
      }
      if (accepted.action === "conflict") {
        // A still-undecided approval is never refused while the session
        // resumes; what is left is a decision that cannot change anything.
        throw new HTTPException(409, { message: accepted.message });
      }
      await publishDurableSessionEvents(bus, workspaceId, sessionId, accepted.events);
      const workflowId = workflowIdForSession(sessionId);
      await workflowClient.signalApprovalDecision({
        accountId: grant.accountId,
        workspaceId,
        sessionId,
        eventId: accepted.event.id,
        workflowId,
        workflowWakeRevision: accepted.workflowWakeRevision,
      });
      return c.json(accepted.event, 202);
    }

    if (event.type === "user.humanInputResponse") {
      // Secret values are write-only: split them off before anything else sees
      // the response, generate/encrypt them, and let the accept transaction
      // write them to vaults. The stored response and event get references.
      const { response, secretAnswers: rawSecretAnswers } = splitSecretAnswers(
        event.payload.response,
        event.payload.secretAnswers,
      );
      let accepted;
      try {
        const secretAnswers = prepareSecretAnswers(settings, rawSecretAnswers, "human");
        accepted = await acceptSessionHumanInputResponse(db, {
          accountId: grant.accountId,
          workspaceId,
          sessionId,
          requestId: event.payload.requestId,
          response,
          ...(secretAnswers.length
            ? {
                secretAnswers,
                privateSecretAnswerAuthorized: canSavePrivateSecretAnswer(authorization),
                secretWriteContext: humanSecretWriteContext({
                  accountId: grant.accountId,
                  workspaceId,
                  subjectId: grant.subjectId,
                }),
              }
            : {}),
          respondedBy: grant.subjectId,
          canonicalHumanSession: isSignedInSecretAnswerer(authorization),
          // An agent or personal key acting as the person is not the person
          // for a secret approval card.
          personSignedIn:
            authorization.canonicalManagedHumanSession || authorization.canonicalLocalHumanSession,
          respondedByKind: childRequiresActionRespondedByKindForGrant(grant),
          clientEventId: event.clientEventId ?? null,
          mcpCredentialUpdates,
        });
      } catch (error) {
        if (error instanceof Error && error.message.startsWith("Unknown session MCP server")) {
          throw new HTTPException(422, { message: error.message });
        }
        if (error instanceof SkillHumanResponseError) {
          throw new HTTPException(
            error.code === "conflict" ? 409 : error.code === "forbidden" ? 403 : 422,
            {
              message: error.message,
            },
          );
        }
        if (error instanceof HumanInputResponseValidationError) {
          throw new HTTPException(
            error.code === "HUMAN_AUTH_REQUIRED"
              ? 403
              : error.code === "SKIP_NOT_ALLOWED"
                ? 409
                : 422,
            {
              message: error.message,
            },
          );
        }
        const vaultError = isVaultError(error) ? error : vaultErrorFromDatabase(error);
        if (vaultError) {
          const body: VaultApiError = {
            error: vaultError.code,
            message: vaultError.message,
            ...(vaultError.details ? { details: vaultError.details } : {}),
          };
          return c.json(body, VAULT_ERROR_HTTP_STATUS[vaultError.code] as ContentfulStatusCode);
        }
        throw error;
      }
      if (accepted.action === "not_found") {
        throw new HTTPException(404, {
          message: "human-input request not found",
        });
      }
      await publishDurableSessionEvents(bus, workspaceId, sessionId, accepted.events);
      if (accepted.workflowWakeRevision !== null) {
        await workflowClient.signalApprovalDecision({
          accountId: grant.accountId,
          workspaceId,
          sessionId,
          eventId: accepted.events[0]?.id ?? event.payload.requestId,
          workflowId: workflowIdForSession(sessionId),
          workflowWakeRevision: accepted.workflowWakeRevision,
        });
      }
      if (accepted.action === "conflict") {
        throw new HTTPException(409, {
          message: "human-input request is not currently actionable",
        });
      }
      return c.json(accepted.event, accepted.action === "completed" ? 200 : 202);
    }
  });
}

function registerHumanInputRoutes(app: Hono, deps: SessionRouteDeps): void {
  const { db } = deps;
  app.get("/v1/workspaces/:workspaceId/sessions/:sessionId/human-input-requests", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const authorization = await requireAccessGrantAuthorization(
      c,
      deps,
      workspaceId,
      "sessions:read",
    );
    const sessionId = c.req.param("sessionId");
    const observedSequence = await requireSessionSequence(db, workspaceId, sessionId);
    const rawStatus = c.req.query("status");
    const status = rawStatus ? HumanInputRequestStatus.safeParse(rawStatus) : null;
    if (status && !status.success) {
      throw new HTTPException(400, {
        message: "invalid human-input request status",
      });
    }
    const requests = await listSessionHumanInputRequests(db, workspaceId, sessionId, {
      ...(status?.success ? { status: status.data } : {}),
    });
    c.header(SESSION_SEQUENCE_HEADER, String(observedSequence));
    return c.json({ requests: await projectSecretAnswerTargets(db, authorization, requests) });
  });

  app.get(
    "/v1/workspaces/:workspaceId/sessions/:sessionId/human-input-requests/:requestId",
    async (c) => {
      const workspaceId = c.req.param("workspaceId");
      const authorization = await requireAccessGrantAuthorization(
        c,
        deps,
        workspaceId,
        "sessions:read",
      );
      const sessionId = c.req.param("sessionId");
      const request = await getSessionHumanInputRequest(
        db,
        workspaceId,
        sessionId,
        c.req.param("requestId"),
      );
      if (!request)
        throw new HTTPException(404, {
          message: "human-input request not found",
        });
      const [projected] = await projectSecretAnswerTargets(db, authorization, [request]);
      return c.json(projected!);
    },
  );
}

function registerViewerRoutes(
  app: Hono,
  deps: SessionRouteDeps,
  helpers: SessionRouteHelpers,
): void {
  const { settings, db, bus, objectStorage } = deps;
  const { relatedSessionAccessFor, assertOwnershipEnabled } = helpers;
  const viewerServices: ViewerServices = {
    db,
    settings,
    bus,
    objectStorage,
    ...(deps.establishSandboxSession
      ? { establishSandboxSession: deps.establishSandboxSession }
      : {}),
  };

  // Resolve the shared-exposure disclosure for a session's group: `shared` when
  // the group has >1 session (addendum E.1), and the OTHER sessions' ids ONLY
  // (never their conversation/metadata; the query selects only id — stress g).
  // `shared` counts every member, including Only-me sessions the caller cannot
  // read, because sharing is a property of the box; the ids stay actor-scoped.
  async function resolveSharedExposure(
    workspaceId: string,
    session: { id: string; sandboxGroupId: string },
  ): Promise<{ shared: boolean; sharedSessionIds: string[] }> {
    const [ids, memberCount] = await Promise.all([
      listSessionIdsInGroup(db, workspaceId, session.sandboxGroupId),
      countAllSessionsInGroup(db, workspaceId, session.sandboxGroupId),
    ]);
    const others = ids.filter((id) => id !== session.id);
    return { shared: memberCount > 1 || others.length > 0, sharedSessionIds: others };
  }

  // GET .../stream-capabilities — the capability-negotiation read. Returns the
  // SessionCapabilities doc (descriptor + lease liveness/epoch + os + the
  // shared-exposure disclosure + the calling principal's acknowledgment state),
  // API-direct. It is a pure descriptor read: every URL/token stays null until an
  // exact, permission-checked POST /viewers grant mints it just in time.
  app.get("/v1/workspaces/:workspaceId/sessions/:sessionId/stream-capabilities", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:read");
    assertOwnershipEnabled();
    const sessionId = c.req.param("sessionId");
    const storedSession = await getSession(db, workspaceId, sessionId);
    if (!storedSession) {
      throw new HTTPException(404, { message: "session not found" });
    }
    // A session stored on a removed backend (OpenSandbox) reports the backend
    // it runs on now.
    const session = withCurrentSandboxBackend(settings, storedSession);
    // Capability truth follows the ACTIVE placement, not the session's managed
    // home lease. A connected machine has no Modal group lease; treating that
    // absence as `cold` makes the client suppress the very viewer attach that
    // would mint its relay terminal/desktop cells. Resolve the active target once
    // and use the selfhosted liveness probe when it is a connected machine.
    const activeSandbox = session.activeSandboxId
      ? await getSandbox(
          db,
          { accountId: grant.accountId, workspaceId, subjectId: grant.subjectId },
          session.activeSandboxId,
        )
      : null;
    const selfhostedActive = activeSandbox?.kind === "selfhosted";
    const lease = await readGroupLease(
      { db, settings },
      { workspaceId, sandboxGroupId: session.sandboxGroupId },
    );
    const { shared, sharedSessionIds } = await resolveSharedExposure(workspaceId, session);
    const visibleSharedSessionIds = relatedSessionAccessFor(c) === "root" ? sharedSessionIds : [];
    // Per-principal acknowledgment: A acknowledging does not consent for B. The
    // Surface consent state so the UI can decide whether an explicit desktop
    // grant may be requested. This descriptor read never mints a credential; the
    // POST /viewers grant below re-checks both consent bits and stream:view.
    const ack = await getStreamAcknowledgment(db, {
      workspaceId,
      sandboxGroupId: session.sandboxGroupId,
      subjectId: grant.subjectId,
    });
    const acknowledged = ack
      ? ack.acknowledgedUnredacted && (!shared || ack.acknowledgedShared)
      : false;

    // This GET is deliberately descriptor-only: no provider resume, display/ttyd
    // startup, port exposure, or short-lived bearer mint. Besides enforcing least
    // privilege, that keeps the 120-second stream credentials from aging before a
    // user opens their surface. POST /viewers is the sole credential grant.
    const commonNegotiation = {
      sessionId,
      desktopEnabled: settings.sandboxDesktopEnabled,
      // Human take-control: when the desktop is available + this policy is on
      // (default), the cell is mode "interactive" — the noVNC viewer drives :0
      // (x11vnc runs without -viewonly). Off → mode "read-only" (client disables
      // take-control). Agent interaction uses managed ComputerSession tools.
      desktopInteractive: settings.sandboxDesktopInteractive,
      // Graceful degrade when scoped stream credentials cannot be minted.
      streamTokenSecretAvailable: !streamTokenDegraded(settings),
      desktopAcknowledged: acknowledged,
      shared,
      sharedSessionIds: visibleSharedSessionIds,
      terminalEnabled: settings.sandboxTerminalEnabled,
    } as const;

    let capabilities;
    if (selfhostedActive && activeSandbox.enrollmentId) {
      const [enrollment, liveConnection] = await Promise.all([
        getEnrollment(db, grant, activeSandbox.enrollmentId),
        getLiveEnrollmentConnection(db, grant, activeSandbox.enrollmentId),
      ]);
      const reportedWorkspaceRoot = liveConnection?.workspaceRoot ?? enrollment?.workspaceRoot;
      const effectiveWorkspaceRoot = reportedWorkspaceRoot
        ? resolveConnectedMachineWorkspaceRoot(reportedWorkspaceRoot, session.workingDir)
        : null;
      let probeResponded = false;
      if (liveConnection?.connectionInstanceId) {
        const machine = new SelfhostedSession({
          workspaceId: activeSandbox.workspaceId,
          agentId: liveConnection.id,
          connectionInstanceId: liveConnection.connectionInstanceId,
          // Capability negotiation only pings, so a pre-root agent may still
          // report upgrade guidance without exposing a false filesystem root.
          workspaceRoot: effectiveWorkspaceRoot ?? liveConnection.workspaceRoot ?? "/",
          controlRpc: new NatsControlRpc(async () => bus.getRequestConnection()),
          relay: relayConfigFromSettings(settings),
          epoch: session.activeEpoch,
          timeoutMs: settings.sandboxSelfhostedControlTimeoutMs,
        });
        try {
          probeResponded = await machine.ping();
        } catch {
          probeResponded = false;
        }
      }
      capabilities = await negotiateSelfhostedCapabilities({
        ...commonNegotiation,
        os: enrollment?.os ?? session.sandboxOs,
        leaseEpoch: session.activeEpoch,
        enrollment:
          enrollment && effectiveWorkspaceRoot
            ? { ...enrollment, workspaceRoot: effectiveWorkspaceRoot }
            : enrollment,
        probeResponded,
      });
    } else {
      capabilities = negotiateCapabilities({
        ...commonNegotiation,
        backend: session.sandboxBackend as SandboxBackend,
        os: session.sandboxOs,
        liveness: lease?.liveness ?? "cold",
        leaseEpoch: lease?.leaseEpoch ?? 0,
        workspaceGeneration: lease?.workspaceGeneration ?? null,
        archiveGeneration: lease?.archiveGeneration ?? null,
        archiveComplete: lease?.archiveComplete ?? false,
      });
    }

    const repositoryRoots = [
      ...new Set(
        session.resources.flatMap((resource) =>
          resource.kind === "repository" && typeof resource.mountPath === "string"
            ? [resource.mountPath.replace(/^\/+|\/+$/g, "")]
            : [],
        ),
      ),
    ].filter(Boolean);

    // SWAP-CASE desktop transport (BOTH directions): negotiateCapabilities keyed on
    // the HOME backend, but the pixel plane actually runs on the ACTIVE sandbox — and
    // the two backends use DIFFERENT wire transports. The advertised transport MUST
    // match where mintDesktopStream routed the pixels (relay IFF the active sandbox is
    // a selfhosted machine), or the client picks the wrong renderer and the socket
    // closes before it opens:
    //   • modal-HOME swapped ONTO a selfhosted machine: negotiate says vnc-ws, but the
    //     machine's desktop is the RELAY framebuffer (PNG-per-frame) → flip to
    //     relay-frames/frames. (#171)
    //   • selfhosted-HOME swapped AWAY to the cloud group box (activeSandboxId=null OR a
    //     non-selfhosted active sandbox): negotiate says relay-frames (home=selfhosted),
    //     but there is NO relay producer on the Modal box → the client hangs on a dead
    //     relay socket ("desktop stream closed before it opened"). Flip to the Modal
    //     noVNC/RFB tunnel (vnc-ws/novnc). This is the mirror of #171 and the missing
    //     half that this fixes.
    // The single invariant: advertise relay-frames IFF (activeSandboxId set AND the
    // active sandbox kind is "selfhosted") — EXACTLY mintDesktopStream's routing. When
    // the desktop is available we set the transport from the ACTIVE sandbox in one
    // place (resolveActiveDesktopTransport), covering BOTH swap directions.
    let responseCapabilities = {
      ...capabilities,
      FileSystem: {
        ...capabilities.FileSystem,
        root: selfhostedActive
          ? capabilities.FileSystem.root
          : selectBackend(
              (activeSandbox?.kind === "modal"
                ? "modal"
                : session.sandboxBackend === "selfhosted" &&
                    settings.sandboxBackend !== "selfhosted" &&
                    settings.sandboxBackend !== "none"
                  ? settings.sandboxBackend
                  : session.sandboxBackend) as SandboxBackend,
            ).workspaceRoot,
      },
      Git: {
        ...capabilities.Git,
        repos: capabilities.Git.available ? repositoryRoots : [],
      },
    };
    if (capabilities.DesktopStream.transport !== null) {
      // A compute group box serves its agent's relay framebuffer, like a
      // Connected Machine; a Modal swap target keeps noVNC.
      const computeGroupActive =
        activeSandbox === null &&
        managedSessionGroupBackend(settings.sandboxBackend, session.sandboxBackend) === "compute";
      const wire = resolveActiveDesktopTransport(
        selfhostedActive || computeGroupActive,
        settings.sandboxDesktopInteractive !== false,
      );
      responseCapabilities = {
        ...responseCapabilities,
        DesktopStream: { ...capabilities.DesktopStream, ...wire },
      };
    }
    if (selfhostedActive) {
      const currentPointer = await readActiveSandbox(db, workspaceId, sessionId);
      if (
        !currentPointer ||
        currentPointer.activeSandboxId !== session.activeSandboxId ||
        currentPointer.activeEpoch !== session.activeEpoch ||
        currentPointer.workingDir !== session.workingDir
      ) {
        throw new ApiHttpError(409, {
          code: "conflict",
          message: "sandbox route changed while capabilities were being negotiated; retry",
          retryable: true,
        });
      }
    }
    return c.json(responseCapabilities);
  });

  // POST .../stream-capabilities/acknowledge — record the calling principal's
  // acknowledgment of the un-redacted pixel plane (and, when shared, the
  // shared-exposure disclosure). Reuses the acknowledgment machinery — gated on
  // stream:acknowledge, no new permission. Until this is recorded the
  // desktop-stream (viewer attach) path returns 409 (P3.2 consent gate).
  app.post(
    "/v1/workspaces/:workspaceId/sessions/:sessionId/stream-capabilities/acknowledge",
    async (c) => {
      const workspaceId = c.req.param("workspaceId");
      const grant = await requireAccessGrant(c, deps, workspaceId, "stream:acknowledge");
      assertOwnershipEnabled();
      const sessionId = c.req.param("sessionId");
      const session = await getSession(db, workspaceId, sessionId);
      if (!session) {
        throw new HTTPException(404, { message: "session not found" });
      }
      const parsed = parseRequestBody(
        AcknowledgeStreamRequest,
        await c.req.json().catch(() => ({})),
        { status: 400, message: "invalid stream acknowledgment request" },
      );
      const recorded = await recordStreamAcknowledgment(db, {
        accountId: grant.accountId,
        workspaceId,
        sandboxGroupId: session.sandboxGroupId,
        subjectId: grant.subjectId,
        acknowledgeUnredacted: parsed.acknowledgeUnredacted,
        acknowledgeShared: parsed.acknowledgeShared,
      });
      return c.json({
        acknowledged: recorded.acknowledgedUnredacted,
        acknowledgedShared: recorded.acknowledgedShared,
      });
    },
  );

  // POST .../viewers — acquire a viewer holder on the desktop-stream (un-redacted
  // pixel) path. Gated on stream:view (strictly broader than sessions:read: the
  // pixel plane is un-redacted). THE CONSENT GATE: until the calling principal
  // has acknowledged the un-redacted plane this returns 409
  // stream_acknowledgment_required; when the box is shared and the shared-exposure
  // disclosure is not acknowledged it returns 409 shared_acknowledgment_required.
  // Only after consent does it acquire the holder (spinning the box up in-process
  // when cold).
  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/viewers", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    // Authenticate and bind the workspace before parsing. The requested plane
    // determines the narrower permission below: terminal-only holders must not
    // require the strictly broader un-redacted Desktop permission.
    const grant = await requireAccessGrant(c, deps, workspaceId);
    assertOwnershipEnabled();
    const sessionId = c.req.param("sessionId");
    const session = await getSession(db, workspaceId, sessionId);
    if (!session) {
      throw new HTTPException(404, { message: "session not found" });
    }
    const parsed = parseRequestBody(AttachViewerRequest, await c.req.json().catch(() => ({})), {
      status: 400,
      message: "invalid viewer attach request",
    });
    // Resolve exact requested planes before authorization. Empty and
    // `desktop:false` v1 bodies remain terminal-only during rolling upgrades;
    // either new plane flag selects exact semantics. This closes desktop→terminal
    // privilege bleed and lets file edits avoid unrelated terminal bearers.
    const wantDesktop = parsed.desktop ?? false;
    const wantFiles = parsed.files ?? false;
    const hasExactPlaneSet = parsed.terminal !== undefined || parsed.files !== undefined;
    // v1 clients sent only `desktop:false` for both terminal and file warming;
    // retain its terminal-only grant during rolling upgrades. Presence of either
    // v2 flag switches to exact-plane semantics.
    const wantTerminal = parsed.terminal ?? (!hasExactPlaneSet && !wantDesktop);
    if (!wantDesktop && !wantTerminal && !wantFiles) {
      throw new HTTPException(400, {
        message: "viewer attach requires a live plane",
      });
    }
    if (wantDesktop) requirePermission(grant, "stream:view");
    if (wantTerminal) requirePermission(grant, "terminal:attach");
    if (wantFiles) requirePermission(grant, "files:write");

    // Consent gate (P3.2 / addendum E.1): only the explicitly requested,
    // un-redacted desktop plane needs acknowledgment. Terminal and files retain
    // their independent permission boundaries.
    if (wantDesktop) {
      const { shared } = await resolveSharedExposure(workspaceId, session);
      const ack = await getStreamAcknowledgment(db, {
        workspaceId,
        sandboxGroupId: session.sandboxGroupId,
        subjectId: grant.subjectId,
      });
      if (!ack?.acknowledgedUnredacted) {
        throw new HTTPException(409, {
          message: "stream_acknowledgment_required",
        });
      }
      if (shared && !ack.acknowledgedShared) {
        throw new HTTPException(409, {
          message: "shared_acknowledgment_required",
        });
      }
    }
    // SELFHOSTED ACTIVE: when the session's active sandbox is selfhosted, skip
    // attachViewer (it warms the Modal group box — the wrong target). Synthesize a
    // result shaped like ViewerAttachResult and mint relay cells directly.
    const activeSandbox = session.activeSandboxId
      ? await getSandbox(
          db,
          { accountId: grant.accountId, workspaceId, subjectId: grant.subjectId },
          session.activeSandboxId,
        )
      : null;
    const selfhostedActive = activeSandbox?.kind === "selfhosted";

    let stream: DesktopStreamMint | null = null;
    let terminal: TerminalStreamMint | null = null;

    let result: Awaited<ReturnType<typeof attachViewer>>;
    if (selfhostedActive) {
      const viewerId = parsed.viewerId ?? crypto.randomUUID();
      result = {
        viewerId,
        liveness: "warm",
        leaseEpoch: session.activeEpoch,
        workspaceGeneration: null,
        archiveGeneration: null,
        archiveComplete: false,
        sandboxGroupId: session.sandboxGroupId,
        viewerHeartbeatIntervalMs: viewerHeartbeatIntervalMs(settings),
        viewerIdleDrainMs: viewerIdleDrainMs(settings),
        dataPlaneUrl: null,
      };
      if (
        ((wantDesktop && settings.sandboxDesktopEnabled) ||
          (wantTerminal && settings.sandboxTerminalEnabled)) &&
        !streamTokenDegraded(settings)
      ) {
        if (wantDesktop && settings.sandboxDesktopEnabled) {
          stream = await mintDesktopStream(viewerServices, {
            accountId: grant.accountId,
            workspaceId,
            resourceSubjectId: grant.subjectId,
            resourceSubjectDelegated: grant.metadata?.delegated === true,
            session,
            viewerId,
            // No Modal lease for selfhosted-active; the mint routes to the relay.
          });
        }
        if (wantTerminal && settings.sandboxTerminalEnabled) {
          terminal = await mintTerminalStream(viewerServices, {
            accountId: grant.accountId,
            workspaceId,
            resourceSubjectId: grant.subjectId,
            resourceSubjectDelegated: grant.metadata?.delegated === true,
            session,
            viewerId,
            // terminal:attach (required above) is the interactive grant: the
            // token may type into the PTY, independent of desktop control.
            terminalInput: hasPermission(grant.permissions, "terminal:attach"),
            // No Modal lease for selfhosted-active; the mint routes to the relay.
          });
        }
      }
    } else {
      try {
        // The attach bounds its own lifecycle wait, so the server idle timeout
        // must not cut it (that abort would then read as a client disconnect).
        result = await withoutRequestIdleTimeout(c, () =>
          attachViewer(viewerServices, {
            accountId: grant.accountId,
            workspaceId,
            session,
            viewerSubjectId: grant.subjectId,
            grant,
            waitSignal: c.req.raw.signal,
            ...(parsed.viewerId ? { viewerId: parsed.viewerId } : {}),
            ...viewerInteractionAgeFor(c.req.raw, grant, parsed.lastInteractionAgeMs),
          }),
        );
      } catch (error) {
        // A caller that disconnects while the attach waits on a lifecycle
        // transition cancels that wait through `waitSignal`. That is a client
        // disconnect, not a server failure: answer with the client-gone
        // convention (mcp/request-abort.ts), 499 and no body.
        if (c.req.raw.signal.aborted) return new Response(null, { status: 499 });
        throw error;
      }

      // A caller that went away after its holder was created (it cold-started
      // the box, or closed the tab during the mint) never learns the viewer id,
      // so it cannot detach: release that holder here, as a client detach
      // would, so the box can stop instead of staying warm until the reaper.
      const attachedViewerId = result.viewerId;
      const releaseAbandonedViewer = async (): Promise<Response> => {
        await detachViewer(
          { db, settings },
          {
            accountId: grant.accountId,
            workspaceId,
            sandboxGroupId: session.sandboxGroupId,
            viewerId: attachedViewerId,
          },
        ).catch(() => undefined);
        return new Response(null, { status: 499 });
      };
      if (c.req.raw.signal.aborted) return await releaseAbandonedViewer();

      // P4.2 — the viewer now holds a WARM box; mint the real pixel cell IN-PROCESS
      // (resume by id → ensureDisplayStack → exposeStreamPort) scoped to THIS
      // viewer holder, record data_plane_url, and fold the live address into the
      // response. A degraded mint (no secret / headless / display-stack or tunnel
      // failure) leaves dataPlaneUrl null — the client falls back to Channel-A. The
      // box is warm here (attachViewer spun it up or attached), so the handshake's
      // never-spin-up rule does not apply.
      try {
        if (
          ((wantDesktop && settings.sandboxDesktopEnabled) ||
            (wantTerminal && settings.sandboxTerminalEnabled)) &&
          !streamTokenDegraded(settings)
        ) {
          const lease = await readGroupLease(
            { db, settings },
            { workspaceId, sandboxGroupId: session.sandboxGroupId },
          );
          if (lease) {
            // Mint only explicitly authorized plane credentials. The shared holder
            // supplies liveness; it is not itself authority for another plane.
            if (wantDesktop && settings.sandboxDesktopEnabled) {
              stream = await mintDesktopStream(viewerServices, {
                accountId: grant.accountId,
                workspaceId,
                resourceSubjectId: grant.subjectId,
                resourceSubjectDelegated: grant.metadata?.delegated === true,
                session,
                viewerId: result.viewerId,
                lease,
              });
            }
            if (wantTerminal && settings.sandboxTerminalEnabled) {
              terminal = await mintTerminalStream(viewerServices, {
                accountId: grant.accountId,
                workspaceId,
                resourceSubjectId: grant.subjectId,
                resourceSubjectDelegated: grant.metadata?.delegated === true,
                session,
                viewerId: result.viewerId,
                terminalInput: hasPermission(grant.permissions, "terminal:attach"),
                lease,
              });
            }
          }
        }
      } catch (error) {
        if (c.req.raw.signal.aborted) return await releaseAbandonedViewer();
        throw error;
      }
      if (c.req.raw.signal.aborted) return await releaseAbandonedViewer();
    }
    const response = {
      ...result,
      dataPlaneUrl: stream?.url ?? null,
      streamToken: stream?.token ?? null,
      streamExpiresAt: stream?.expiresAt ?? null,
      resolution: stream?.resolution ?? null,
      // Transport MUST match where the pixels were minted: a selfhosted-active box
      // serves the RELAY framebuffer (relay-frames/frames), a Modal box serves noVNC
      // (vnc-ws/novnc). Hardcoding vnc-ws here handed a machine's relay URL to the
      // noVNC renderer (and vice-versa on the swap-away case) → "closed before it
      // opened". Key off the SAME selfhostedActive the mint routed on.
      transport: stream
        ? selfhostedActive
          ? ("relay-frames" as const)
          : ("vnc-ws" as const)
        : null,
      client: stream ? (selfhostedActive ? ("frames" as const) : ("novnc" as const)) : null,
      // The REAL PTY terminal address (pty-ws), null when degraded.
      terminalUrl: terminal?.url ?? null,
      terminalToken: terminal?.token ?? null,
      terminalExpiresAt: terminal?.expiresAt ?? null,
      terminalTransport: terminal?.transport ?? null,
    } satisfies AttachViewerResponse;
    return c.json(response, 201);
  });

  // POST .../viewers/:viewerId/heartbeat — refresh the holder TTL (epoch-fenced).
  // A holder may belong to any exact live plane. Lifecycle control accepts any
  // permission that could have minted it; the unguessable holder id and workspace
  // grant remain the ownership boundary.
  app.post(
    "/v1/workspaces/:workspaceId/sessions/:sessionId/viewers/:viewerId/heartbeat",
    async (c) => {
      const workspaceId = c.req.param("workspaceId");
      const grant = await requireAccessGrant(c, deps, workspaceId);
      requireViewerLifecyclePermission(grant);
      assertOwnershipEnabled();
      const sessionId = c.req.param("sessionId");
      const sessionNotFound = () => new HTTPException(404, { message: "session not found" });
      let parsed: z.output<typeof ViewerHeartbeatRequest>;
      try {
        parsed = parseRequestBody(ViewerHeartbeatRequest, await c.req.json().catch(() => ({})), {
          status: 400,
          message: "viewer heartbeat requires { leaseEpoch }",
        });
      } catch (error) {
        // A missing session still answers 404 before a malformed body's 400.
        if (!(await getSession(db, workspaceId, sessionId))) throw sessionNotFound();
        throw error;
      }
      // The session lookup and the heartbeat share one transaction.
      const alive = await heartbeatSessionViewer(
        { db, settings },
        {
          accountId: grant.accountId,
          workspaceId,
          sessionId,
          viewerId: c.req.param("viewerId"),
          expectedEpoch: parsed.leaseEpoch,
          ...viewerInteractionAgeFor(c.req.raw, grant, parsed.lastInteractionAgeMs),
        },
      );
      if (alive === null) throw sessionNotFound();
      return c.json({ alive });
    },
  );

  // DELETE .../viewers/:viewerId — release the holder (idempotent).
  app.delete("/v1/workspaces/:workspaceId/sessions/:sessionId/viewers/:viewerId", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId);
    requireViewerLifecyclePermission(grant);
    assertOwnershipEnabled();
    const sessionId = c.req.param("sessionId");
    const session = await getSession(db, workspaceId, sessionId);
    if (!session) {
      throw new HTTPException(404, { message: "session not found" });
    }
    await detachViewer(
      { db, settings },
      {
        accountId: grant.accountId,
        workspaceId,
        sandboxGroupId: session.sandboxGroupId,
        viewerId: c.req.param("viewerId"),
      },
    );
    return c.body(null, 204);
  });

  // POST .../viewers/:viewerId/revoke — OD-6 v1 revocation. Drops the named
  // viewer's holder from the GROUP lease so refcount recomputes; the box drains
  // iff nothing else holds it (a turn-held or other-viewer-held box survives —
  // group-refcount liveness). Gated on stream:view (no new permission). The
  // live-RFB force-disconnect of an already-open socket is a P4 follow-up; the
  // holder-drop (so the box can drain) is the v1 deliverable.
  app.post(
    "/v1/workspaces/:workspaceId/sessions/:sessionId/viewers/:viewerId/revoke",
    async (c) => {
      const workspaceId = c.req.param("workspaceId");
      const grant = await requireAccessGrant(c, deps, workspaceId, "stream:view");
      assertOwnershipEnabled();
      const sessionId = c.req.param("sessionId");
      const session = await getSession(db, workspaceId, sessionId);
      if (!session) {
        throw new HTTPException(404, { message: "session not found" });
      }
      const result = await revokeViewer(db, {
        accountId: grant.accountId,
        workspaceId,
        sandboxGroupId: session.sandboxGroupId,
        viewerId: c.req.param("viewerId"),
        idleGraceMs: settings.sandboxIdleGraceMs,
      });
      // null ⇒ the lease was already cold-and-reaped (revoke is an idempotent no-op).
      return c.json({
        liveness: result?.liveness ?? null,
        refcount: result?.refcount ?? null,
      });
    },
  );
}

function registerWorkspaceFileRoutes(
  app: Hono,
  deps: SessionRouteDeps,
  helpers: SessionRouteHelpers,
): void {
  const { db, objectStorage } = deps;
  const { channelAServices, channelAPreamble } = helpers;
  const workspaceCaptureManifestCache = new WorkspaceCaptureManifestCache();

  // ── FileSystem ──────────────────────────────────────────────────────────
  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/fs/list", async (c) => {
    const ctx = await channelAPreamble(c, "files:read", "fs.list");
    const req = await parseChannelABody(c, FsListRequest);
    const out = await withChannelARead(channelAServices, ctx, ({ service }) => service.fsList(req));
    return c.json(out);
  });

  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/fs/list-batch", async (c) => {
    const ctx = await channelAPreamble(c, "files:read", "fs.list-batch");
    const req = await parseChannelABody(c, FsListBatchRequest);
    const out = await withChannelARead(channelAServices, ctx, async ({ service }) => ({
      results: await runConcurrentChannelAReads(
        req.requests.map((request) => async () => await service.fsList(request)),
      ),
    }));
    return c.json(out);
  });

  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/fs/read", async (c) => {
    const ctx = await channelAPreamble(c, "files:read", "fs.read");
    const req = await parseChannelABody(c, FsReadRequest);
    const out = await withChannelARead(channelAServices, ctx, ({ service }) => service.fsRead(req));
    return c.json(out);
  });

  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/fs/read-workspace", async (c) => {
    const ctx = await channelAPreamble(c, "files:read", "fs.read");
    const req = await parseChannelABody(c, FsReadRequest);
    const out = await withChannelARead(channelAServices, ctx, ({ service }) =>
      service.fsRead({ ...req, workspaceOnly: true }),
    );
    return c.json(out);
  });

  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/artifacts/publish", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const authorization = await requireAccessGrantAuthorization(
      c,
      deps,
      workspaceId,
      "files:upload",
    );
    const ctx = await channelAPreamble(c, "files:read", "artifact.publish");
    const request = await parseChannelABody(c, PublishSandboxFileArtifactRequest);
    // A large file uploads from the sandbox as a job. Callers opting in with
    // respondAsync=true get 202 with its progress while it moves, and publish
    // the same path again to follow it; others keep the final-only contract.
    const respondAsync = c.req.query("respondAsync") === "true";
    const published = await publishSandboxFileArtifact(deps, {
      grant: ctx.grant,
      authorization,
      session: ctx.session,
      path: request.path,
      visibility: request.visibility,
      signal: ctx.waitSignal,
      ...(respondAsync ? { waitMs: SANDBOX_FILE_PUBLISH_WAIT_MS } : {}),
    });
    return published.type === "sandbox_file_upload" ? c.json(published, 202) : c.json(published);
  });

  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/fs/write", async (c) => {
    const ctx = await channelAPreamble(c, "files:write", "fs.write");
    const req = await parseChannelABody(c, FsWriteRequest);
    const out = await withChannelA(channelAServices, ctx, ({ service }) => service.fsWrite(req));
    return c.json(out);
  });

  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/fs/delete", async (c) => {
    const ctx = await channelAPreamble(c, "files:write", "fs.delete");
    const req = await parseChannelABody(c, FsDeleteRequest);
    const out = await withChannelA(channelAServices, ctx, ({ service }) => service.fsDelete(req));
    return c.json(out);
  });

  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/fs/move", async (c) => {
    const ctx = await channelAPreamble(c, "files:write", "fs.move");
    const req = await parseChannelABody(c, FsMoveRequest);
    const out = await withChannelA(channelAServices, ctx, ({ service }) => service.fsMove(req));
    return c.json(out);
  });

  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/fs/mkdir", async (c) => {
    const ctx = await channelAPreamble(c, "files:write", "fs.mkdir");
    const req = await parseChannelABody(c, FsMkdirRequest);
    const out = await withChannelA(channelAServices, ctx, ({ service }) => service.fsMkdir(req));
    return c.json(out);
  });

  // ── Git (read-only) ─────────────────────────────────────────────────────
  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/git/status", async (c) => {
    const ctx = await channelAPreamble(c, "files:read", "git.status");
    const req = await parseChannelABody(c, GitStatusRequest);
    const out = await withChannelARead(channelAServices, ctx, ({ service }) =>
      service.gitStatus(req),
    );
    return c.json(out);
  });

  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/git/diff", async (c) => {
    const ctx = await channelAPreamble(c, "files:read", "git.diff");
    const req = await parseChannelABody(c, GitDiffRequest);
    const out = await withChannelARead(channelAServices, ctx, ({ service }) =>
      service.gitDiff(req),
    );
    return c.json(out);
  });

  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/git/read-batch", async (c) => {
    const ctx = await channelAPreamble(c, "files:read", "git.read-batch");
    const req = await parseChannelABody(c, GitReadBatchRequest);
    const out = await withChannelARead(channelAServices, ctx, async ({ service }) => {
      type StatusResult = Awaited<ReturnType<typeof service.gitStatus>>;
      type DiffResult = Awaited<ReturnType<typeof service.gitDiff>>;
      type ReadResult =
        | { requestIndex: number; kind: "status"; value: StatusResult }
        | { requestIndex: number; kind: "diff"; value: DiffResult };
      const operations: Array<() => Promise<ReadResult>> = [];
      req.requests.forEach((request, requestIndex) => {
        operations.push(async () => ({
          requestIndex,
          kind: "status" as const,
          value: await service.gitStatus(request.status),
        }));
        if (request.diff) {
          const diffRequest = request.diff;
          operations.push(async () => ({
            requestIndex,
            kind: "diff" as const,
            value: await service.gitDiff(diffRequest),
          }));
        }
      });

      const reads = await runConcurrentChannelAReads(operations);
      const statuses = new Map<number, StatusResult>();
      const diffs = new Map<number, DiffResult>();
      for (const read of reads) {
        if (read.kind === "status") statuses.set(read.requestIndex, read.value);
        else diffs.set(read.requestIndex, read.value);
      }

      return {
        results: req.requests.map((request, requestIndex) => {
          const status = statuses.get(requestIndex);
          if (!status) {
            throw new Error(`Workspace Git batch omitted status result ${requestIndex}.`);
          }
          const diff = request.diff ? diffs.get(requestIndex) : undefined;
          if (request.diff && !diff) {
            throw new Error(`Workspace Git batch omitted diff result ${requestIndex}.`);
          }
          return { status, ...(diff ? { diff } : {}) };
        }),
      };
    });
    return c.json(out);
  });

  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/git/log", async (c) => {
    const ctx = await channelAPreamble(c, "files:read", "git.log");
    const req = await parseChannelABody(c, GitLogRequest);
    const out = await withChannelARead(channelAServices, ctx, ({ service }) => service.gitLog(req));
    return c.json(out);
  });

  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/git/show", async (c) => {
    const ctx = await channelAPreamble(c, "files:read", "git.show");
    const req = await parseChannelABody(c, GitShowRequest);
    const out = await withChannelARead(channelAServices, ctx, ({ service }) =>
      service.gitShow(req),
    );
    return c.json(out);
  });

  // ── Workspace capture (read-only; served from DB + object storage, NO box) ──
  // Grant-first (files:read) then a pure DB/storage read — deliberately NOT the
  // channelAPreamble path: a capture is the durable turn-end snapshot, served
  // without warming a machine (the <200ms cold paint). No ownership-flag gate:
  // absent captures return {available:false} (200) so the client falls back to
  // the live/wake path — the feature degrades to today's behavior, never worse.
  app.get("/v1/workspaces/:workspaceId/sessions/:sessionId/workspace/capture", async (c) => {
    const workspaceId = c.req.param("workspaceId") ?? "";
    const grant = await requireAccessGrant(c, deps, workspaceId, "files:read");
    const sessionId = c.req.param("sessionId") ?? "";
    const lookup = await sessionLatestWorkspaceCapture(db, workspaceId, sessionId);
    if (!lookup.sessionExists) {
      throw new HTTPException(404, { message: "session not found" });
    }
    if (!objectStorage) {
      // No storage configured → no captures can exist. Cold-fallback, not an error.
      return c.json({ available: false });
    }
    return c.json(
      await serveWorkspaceCapture(
        lookup.capture,
        objectStorage,
        workspaceCaptureManifestCache,
        (fact) =>
          recordAuditEvent(db, {
            accountId: grant.accountId,
            workspaceId,
            subjectId: grant.subjectId,
            action: "file.signed_url.issued",
            targetType: "workspace_capture",
            targetId: sessionId,
            metadata: { sessionId, ...fact },
          }),
      ),
    );
  });

  app.get("/v1/workspaces/:workspaceId/sessions/:sessionId/workspace/capture/file", async (c) => {
    const workspaceId = c.req.param("workspaceId") ?? "";
    const grant = await requireAccessGrant(c, deps, workspaceId, "files:read");
    const sessionId = c.req.param("sessionId") ?? "";
    const path = c.req.query("path");
    if (!path) {
      throw new HTTPException(400, {
        message: "path query parameter is required",
      });
    }
    const session = await getSession(db, workspaceId, sessionId);
    if (!session) {
      throw new HTTPException(404, { message: "session not found" });
    }
    if (!objectStorage) {
      throw new HTTPException(404, { message: "capture not found" });
    }
    // Explicit ?revision pins a specific capture; omitted → latest.
    const revisionParam = c.req.query("revision");
    let row;
    if (revisionParam !== undefined && revisionParam !== "") {
      const revision = Number(revisionParam);
      if (!Number.isInteger(revision) || revision < 0) {
        throw new HTTPException(400, {
          message: "revision must be a non-negative integer",
        });
      }
      row = await workspaceCaptureAtRevision(db, workspaceId, sessionId, revision);
    } else {
      row = await latestWorkspaceCapture(db, workspaceId, sessionId);
    }
    return c.json(
      await serveWorkspaceCaptureFile(row, path, objectStorage, (fact) =>
        recordAuditEvent(db, {
          accountId: grant.accountId,
          workspaceId,
          subjectId: grant.subjectId,
          action: "file.signed_url.issued",
          targetType: "workspace_capture",
          targetId: sessionId,
          // The captured PATH is workspace-file identity (like a filename),
          // not content; the signed URL and object key are never recorded.
          metadata: { sessionId, path, ...fact },
        }),
      ),
    );
  });
}

function registerTerminalRoutes(
  app: Hono,
  deps: SessionRouteDeps,
  helpers: SessionRouteHelpers,
): void {
  const { db, bus } = deps;
  const { channelAServices, channelAPreamble } = helpers;
  const adoptPtyProcess = async (
    ctx: ChannelAContext,
    handle: ChannelAHandle,
    pty: SandboxOpenPtySessionRow,
  ): Promise<SandboxRetainedProcess> => {
    if (!handle.lease) {
      throw new HTTPException(409, {
        message: "durable interactive terminals require a session-home provider lease",
      });
    }
    const process = await getRetainedProcess(db, {
      workspaceId: ctx.workspaceId,
      sessionId: ctx.session.id,
      processId: pty.retainedProcessId,
    });
    if (
      !process ||
      process.state !== "active" ||
      process.ownerActorKind !== "direct" ||
      process.accountId !== ctx.accountId ||
      process.leaseId !== pty.leaseId ||
      process.sandboxGroupId !== pty.sandboxGroupId ||
      process.parentAdmissionId !== pty.openAdmissionId ||
      process.leaseEpoch !== pty.leaseEpoch ||
      process.providerBackend !== pty.providerBackend ||
      process.providerInstanceId !== pty.providerInstanceId ||
      process.routeKind !== pty.routeKind ||
      process.routeTargetId !== pty.routeTargetId ||
      process.routeEpoch !== pty.routeEpoch ||
      process.providerSessionId !== pty.execSessionId ||
      // Only a persistable home backend can currently be reconstructed by an
      // API request without consulting the mutable active pointer.
      process.routeTargetId !== null ||
      handle.lease.id !== process.leaseId ||
      handle.lease.sandboxGroupId !== process.sandboxGroupId ||
      handle.lease.leaseEpoch !== process.leaseEpoch ||
      handle.lease.backend !== process.providerBackend ||
      handle.lease.instanceId !== process.providerInstanceId
    ) {
      throw new HTTPException(409, {
        message: "pty retained-process identity is stale; reopen the terminal",
      });
    }
    const providerCommand = await getRetainedProviderCommand(db, {
      accountId: ctx.accountId,
      workspaceId: ctx.workspaceId,
      sessionId: ctx.session.id,
      processId: process.id,
    });
    handle.routingSession.adoptRetainedProcess({
      process: {
        id: process.id,
        providerSessionId: process.providerSessionId,
        ...(providerCommand ? { providerCommand } : {}),
      },
      backend: {
        sandboxId: null,
        leaseEpoch: process.leaseEpoch,
        providerInstanceId: process.providerInstanceId,
        activeEpoch: process.routeEpoch,
      },
    });
    return process;
  };

  const emitPtyExited = async (
    ctx: ChannelAContext,
    ptyId: string,
    process: SandboxRetainedProcess,
  ): Promise<void> => {
    const exited: TerminalPtyExitedPayload = {
      ptyId,
      exitCode: process.exitCode,
      reason: process.state === "exited" ? "exit" : "lost",
    };
    await appendAndPublishEvents(db, bus, ctx.workspaceId, ctx.session.id, [
      { type: "terminal.pty.exited", payload: exited },
    ]);
  };

  // ── Terminal: synchronous exec ────────────────────────────────────────────
  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/terminal/exec", async (c) => {
    const ctx = await channelAPreamble(c, "terminal:attach", "terminal.exec");
    const req = await parseChannelABody(c, TerminalExecRequest);
    const out = await withChannelA(channelAServices, ctx, ({ service }) =>
      service.terminalExec(req),
    );
    return c.json(out);
  });

  // ── Terminal: interactive PTY control (output rides A1) ───────────────────
  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/terminal/pty", async (c) => {
    const ctx = await channelAPreamble(c, "terminal:attach", "terminal.pty.open");
    const req = await parseChannelABody(c, PtyOpenRequest);
    // A durable PTY is a provider process retained under the session-home lease.
    // Agent-transport routes (Connected Machines and compute sandboxes) serve
    // interactive terminals as relay streams from the agent instead (the
    // viewer's `relay-pty` transport), so they are refused here before any PTY
    // is opened.
    if (usesAgentTransport(ctx.session.sandboxBackend) || ctx.session.activeSandboxId !== null) {
      throw new HTTPException(409, {
        message:
          "durable interactive terminals require the session-home provider route and are unavailable on active swaps or non-persistable routes; use synchronous exec or attach the session home sandbox",
      });
    }
    const ptyId = crypto.randomUUID();
    const out = await withChannelA(channelAServices, ctx, async (handle) => {
      if (!handle.lease) {
        throw new HTTPException(409, {
          message: "durable interactive terminals require a session-home provider lease",
        });
      }
      const { service } = handle;
      const opened = await service.ptyOpen(req, ptyId);
      const execSessionId = opened.execSessionId;
      const retained =
        execSessionId === null
          ? null
          : handle.routingSession.retainedProcessIdentity(execSessionId);
      const process = retained
        ? await getRetainedProcess(db, {
            workspaceId: ctx.workspaceId,
            sessionId: ctx.session.id,
            processId: retained.id,
          })
        : null;
      if (
        execSessionId === null ||
        !retained ||
        !process ||
        process.state !== "active" ||
        process.ownerActorKind !== "direct" ||
        process.providerSessionId !== execSessionId ||
        process.routeTargetId !== null ||
        process.leaseId !== handle.lease.id ||
        process.sandboxGroupId !== handle.lease.sandboxGroupId ||
        process.leaseEpoch !== handle.lease.leaseEpoch ||
        process.providerBackend !== handle.lease.backend ||
        process.providerInstanceId !== handle.lease.instanceId
      ) {
        if (execSessionId !== null && handle.routingSession.hasRetainedProcess(execSessionId)) {
          await drainOpenedPty(handle, execSessionId);
        }
        throw new HTTPException(409, {
          message: "interactive terminal did not acquire durable process authority",
        });
      }
      const identity: SandboxPtyProcessIdentity = {
        leaseId: process.leaseId,
        sandboxGroupId: process.sandboxGroupId,
        retainedProcessId: process.id,
        openAdmissionId: process.parentAdmissionId,
        execSessionId: process.providerSessionId,
        leaseEpoch: process.leaseEpoch,
        providerBackend: process.providerBackend,
        providerInstanceId: process.providerInstanceId,
        routeKind: process.routeKind,
        routeTargetId: process.routeTargetId,
        routeEpoch: process.routeEpoch,
      };
      try {
        await insertPtySession(db, {
          id: ptyId,
          accountId: ctx.accountId,
          workspaceId: ctx.workspaceId,
          sessionId: ctx.session.id,
          identity,
          cols: req.cols,
          rows: req.rows,
          shell: opened.shell,
          cwd: req.cwd,
          openedBy: ctx.subjectId,
        });
      } catch (persistenceError) {
        try {
          await drainOpenedPty(handle, execSessionId);
        } catch (drainError) {
          failPtyPersistenceAndDrain(persistenceError, drainError);
        }
        throw persistenceError;
      }
      // Emit terminal.pty.started + any initial banner output on A1.
      const started: TerminalPtyStartedPayload = {
        ptyId,
        cols: req.cols,
        rows: req.rows,
        shell: opened.shell,
        cwd: req.cwd,
      };
      const events: AppendEventInput[] = [{ type: "terminal.pty.started", payload: started }];
      if (opened.initialOutput) {
        const delta: TerminalPtyOutputDeltaPayload = {
          ptyId,
          stream: "stdout",
          chunk: opened.initialOutput,
          seq: 0,
        };
        events.push({ type: "terminal.pty.output.delta", payload: delta });
      }
      await appendAndPublishEvents(db, bus, ctx.workspaceId, ctx.session.id, events);
      return opened.response;
    });
    return c.json(out, 201);
  });

  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/terminal/pty/write", async (c) => {
    const ctx = await channelAPreamble(c, "terminal:attach", "terminal.pty.write");
    const req = await parseChannelABody(c, PtyWriteRequest);
    const pty = await getOpenPtySession(db, {
      workspaceId: ctx.workspaceId,
      sessionId: ctx.session.id,
      ptyId: req.ptyId,
    });
    if (!pty) {
      throw new HTTPException(404, { message: "pty not found or closed" });
    }
    let seq = 1;
    await withChannelA(channelAServices, ctx, async (handle) => {
      await adoptPtyProcess(ctx, handle, pty);
      let output: string;
      try {
        output = await handle.service.ptyWrite(req, pty.execSessionId, req.data);
      } catch (error) {
        const terminal = await getRetainedProcess(db, {
          workspaceId: ctx.workspaceId,
          sessionId: ctx.session.id,
          processId: pty.retainedProcessId,
        });
        if (terminal && terminal.state !== "active") {
          await emitPtyExited(ctx, req.ptyId, terminal);
        }
        throw error;
      }
      const updated = await updatePtySessionActivity(db, {
        accountId: ctx.accountId,
        workspaceId: ctx.workspaceId,
        sessionId: ctx.session.id,
        ptyId: req.ptyId,
        identity: ptyIdentity(pty),
      });
      if (!updated) {
        const terminal = await getRetainedProcess(db, {
          workspaceId: ctx.workspaceId,
          sessionId: ctx.session.id,
          processId: pty.retainedProcessId,
        });
        if (terminal && terminal.state !== "active") {
          await emitPtyExited(ctx, req.ptyId, terminal);
          return;
        }
        throw new HTTPException(409, {
          message: "pty identity changed while input was in flight; reopen the terminal",
        });
      }
      if (output) {
        const delta: TerminalPtyOutputDeltaPayload = {
          ptyId: req.ptyId,
          stream: "stdout",
          chunk: output,
          seq: seq++,
        };
        await appendAndPublishEvents(db, bus, ctx.workspaceId, ctx.session.id, [
          { type: "terminal.pty.output.delta", payload: delta },
        ]);
      }
    });
    return c.body(null, 204);
  });

  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/terminal/pty/resize", async (c) => {
    const ctx = await channelAPreamble(c, "terminal:attach", "terminal.pty.resize");
    const req = await parseChannelABody(c, PtyResizeRequest);
    const pty = await getOpenPtySession(db, {
      workspaceId: ctx.workspaceId,
      sessionId: ctx.session.id,
      ptyId: req.ptyId,
    });
    if (!pty) {
      throw new HTTPException(404, { message: "pty not found or closed" });
    }
    await withChannelA(channelAServices, ctx, async (handle) => {
      await adoptPtyProcess(ctx, handle, pty);
      await handle.service.ptyResize(req, pty.execSessionId);
      const updated = await updatePtySessionActivity(db, {
        accountId: ctx.accountId,
        workspaceId: ctx.workspaceId,
        sessionId: ctx.session.id,
        ptyId: req.ptyId,
        identity: ptyIdentity(pty),
        cols: req.cols,
        rows: req.rows,
      });
      if (!updated) {
        throw new HTTPException(409, {
          message: "pty identity changed while resize was in flight; reopen the terminal",
        });
      }
    });
    return c.body(null, 204);
  });

  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/terminal/pty/close", async (c) => {
    const ctx = await channelAPreamble(c, "terminal:attach", "terminal.pty.close");
    const req = await parseChannelABody(c, PtyCloseRequest);
    const pty = await getOpenPtySession(db, {
      workspaceId: ctx.workspaceId,
      sessionId: ctx.session.id,
      ptyId: req.ptyId,
    });
    // Idempotent: closing an already-closed/absent PTY is a 204 no-op.
    if (pty) {
      await withChannelA(channelAServices, ctx, async (handle) => {
        await adoptPtyProcess(ctx, handle, pty);
        await handle.service.ptyClose(req, pty.execSessionId);
        const terminal = await getRetainedProcess(db, {
          workspaceId: ctx.workspaceId,
          sessionId: ctx.session.id,
          processId: pty.retainedProcessId,
        });
        if (!terminal || terminal.state === "active") {
          throw new HTTPException(409, {
            message: "pty close is pending exact provider exit proof; retry",
          });
        }
        await emitPtyExited(ctx, req.ptyId, terminal);
      });
    }
    return c.body(null, 204);
  });
}

export function registerSessionRoutes(app: Hono, deps: SessionRouteDeps): void {
  const helpers = createSessionRouteHelpers(deps);
  registerSessionAccessMiddleware(app, deps, helpers);
  registerSessionCollectionRoutes(app, deps);
  registerToolEventRoutes(app, deps);
  registerSessionDetailRoutes(app, deps, helpers);
  registerSessionConfigurationRoutes(app, deps);
  registerRealtimeRoutes(app, deps);
  registerSessionStateRoutes(app, deps, helpers);
  registerSessionPolicyRoutes(app, deps, helpers);
  registerCapabilityContinuationRoutes(app, deps, helpers);
  registerSessionAgentRoutes(app, deps);
  registerSessionGoalRoutes(app, deps);
  registerSessionContextRoutes(app, deps);
  registerSessionEventReadRoutes(app, deps);
  registerSessionQueueRoutes(app, deps, helpers);
  registerSandboxRecoveryRoutes(app, deps, helpers);
  registerSessionCommandRoutes(app, deps, helpers);
  registerHumanInputRoutes(app, deps);
  registerViewerRoutes(app, deps, helpers);
  registerWorkspaceFileRoutes(app, deps, helpers);
  registerTerminalRoutes(app, deps, helpers);
}

export function goalProposalMatchesExpectedRevision(
  revision: Pick<SessionGoalRevision, "baseObjectiveRevision">,
  expectedObjectiveRevision: number,
): boolean {
  return revision.baseObjectiveRevision === expectedObjectiveRevision;
}

function eventListLimit(raw: string | undefined, max = 2000, fallback = 500): number {
  const limit = Number(raw ?? fallback);
  if (!Number.isFinite(limit)) {
    return fallback;
  }
  return Math.min(max, Math.max(1, Math.floor(limit)));
}

function codexRealtimeHttpFailure(error: CodexRealtimeBrokerError): {
  status: ContentfulStatusCode;
  code: ErrorCode;
  retryable: boolean;
} {
  switch (error.reason) {
    case "invalid_request":
    case "incompatible":
      return { status: 422, code: "validation_failed", retryable: false };
    case "entitlement_denied":
      return { status: 403, code: "forbidden", retryable: false };
    case "rate_limited":
      return { status: 429, code: "limit_exceeded", retryable: true };
    case "timeout":
      return { status: 504, code: "upstream_unavailable", retryable: true };
    case "cancelled":
      return { status: 408, code: "upstream_unavailable", retryable: true };
    case "provider_error":
    case "invalid_provider_response":
    case "network_error":
      return { status: 502, code: "upstream_unavailable", retryable: true };
    case "subscription_disabled":
    case "credential_unavailable":
    case "reconnect_required":
      return { status: 409, code: "conflict", retryable: false };
  }
}

/**
 * Conflicts a person can hit by starting voice, in plain words. Clients word
 * them from `details.reason` (the lowercased conflict code).
 */
const SESSION_REALTIME_USER_MESSAGES: Partial<Record<string, string>> = {
  REALTIME_ACTIVE:
    "Voice is already on for this session in another tab or window. End it there, or try again in a minute.",
  CONTROL_NOT_ACTIVE: "Resume this session to start voice.",
  SESSION_CANCELLED: "This session was cancelled, so voice can't start.",
};

export function sessionRealtimeHttpError(error: unknown): HTTPException {
  if (error instanceof HTTPException) return error;
  if (error instanceof SessionRealtimeConflictError) {
    const missing = error.code === "REALTIME_NOT_FOUND";
    return new ApiHttpError(missing ? 404 : 409, {
      code: missing ? "not_found" : "conflict",
      message: SESSION_REALTIME_USER_MESSAGES[error.code] ?? error.message,
      retryable: false,
      details: { reason: error.code.toLowerCase() },
    });
  }
  throw error;
}

/**
 * Map every mounted session-addressed HTTP path to the host-neutral operation
 * the embedding port authorizes. Returning null is deliberately fail-closed in
 * host-managed mode; standalone deployments never consult this classifier.
 */
export function sessionAuthorizationOperationForHttp(
  method: string,
  pathname: string,
  sessionId: string,
): SessionAuthorizationOperation | null {
  const marker = `/sessions/${sessionId}`;
  const markerAt = pathname.indexOf(marker);
  if (markerAt < 0) return null;
  const suffix = pathname.slice(markerAt + marker.length);
  const verb = method.toUpperCase();

  if (suffix === "") {
    if (verb === "GET") return "session.read";
    if (verb === "PATCH") return "session.title.write";
    if (verb === "DELETE") return "session.delete";
    return null;
  }
  if (suffix === "/pin" && verb === "PUT") return "session.pin.write";
  if (suffix === "/attention" && verb === "PUT") return "session.attention.write";
  if (suffix === "/archive" && verb === "PUT") return "session.archive.write";
  if (suffix === "/retention" && verb === "PUT") return "session.retention.write";
  if (suffix === "/model-settings" && verb === "PUT") return "session.model.write";
  // Changes what the agent may ask and wait for, like its tools.
  if (suffix === "/unattended" && verb === "PUT") return "session.tool_policy.write";
  // Task usage limit: read with the session; change as a control write
  // (the route additionally admits only a person or the host server key).
  if (suffix === "/usage-limit") {
    if (verb === "GET") return "session.read";
    if (verb === "PUT") return "session.control";
    return null;
  }
  if (suffix === "/visibility" && verb === "PUT") return "session.visibility.write";
  // Owner-only preview of the same change: identical authority to making it.
  if (suffix === "/visibility/preview" && verb === "GET") return "session.visibility.write";
  if (suffix === "/forks" && verb === "POST") return "session.fork.create";
  // A read-only link anyone holding it can open: reading the state is a read,
  // creating, refreshing or stopping it is its own operation.
  if (suffix === "/share-link") {
    if (verb === "GET") return "session.read";
    if (verb === "PUT" || verb === "DELETE") return "session.share_link.write";
    return null;
  }
  // The Linked panel: reading it is a read; adding or removing a link is a
  // control write, like the agent's own link tools.
  if (suffix === "/links") {
    if (verb === "GET") return "session.read";
    if (verb === "POST") return "session.control";
    return null;
  }
  if (/^\/links\/[^/]+$/.test(suffix) && verb === "DELETE") return "session.control";
  // A linked pull request's details (files, commits, discussion, checks): a read.
  if (/^\/links\/[^/]+\/pull-request$/.test(suffix) && verb === "GET") return "session.read";
  if (suffix === "/channel" && verb === "PUT") return "session.channel.write";
  if (suffix === "/tool-policy" && verb === "PUT") return "session.tool_policy.write";
  // Stands in for the person's own next message, so it needs the same access.
  if (suffix === "/capability-continuations" && verb === "POST") return "session.append";
  if (suffix === "/agent" && verb === "PUT") return "session.tool_policy.write";
  // A guided agent setup kept on the chat: reading it is a read; changing it
  // or turning its agent on changes what the chat may use, like its tools.
  if (suffix === "/agent-setup") {
    if (verb === "GET") return "session.read";
    if (verb === "PUT") return "session.tool_policy.write";
    return null;
  }
  if (suffix === "/agent-setup/activate" && verb === "POST") return "session.tool_policy.write";
  if (suffix === "/skills" && verb === "PUT") return "session.tool_policy.write";
  if (suffix === "/resources/remove" && verb === "POST") return "session.resources.write";
  if (suffix === "/admin-access") {
    if (verb === "GET") return "session.read";
    if (verb === "PUT" || verb === "DELETE") return "session.tool_policy.write";
    return null;
  }
  if (suffix === "/mcp-credentials/rotate" && verb === "POST")
    return "session.mcp.credentials.rotate";
  if (/^\/mcp-servers\/[^/]+\/approval-policy$/.test(suffix) && verb === "PATCH") {
    return "session.mcp.approval_policy.write";
  }
  if (suffix === "/lineage" && verb === "GET") return "session.lineage.read";
  if (suffix === "/background-commands" && verb === "GET") return "session.read";
  if (suffix === "/model-context" && verb === "GET") return "session.read";
  if (suffix === "/details" && verb === "GET") return "session.read";
  if (suffix === "/configuration" && verb === "GET") return "session.tool_policy.write";
  if (/^\/tool-reviews\/[^/]+(?:\/details)?$/.test(suffix) && verb === "GET") return "session.read";
  if (suffix === "/codex-accounts" && verb === "GET") return "session.read";
  if (/^\/background-commands\/[^/]+$/.test(suffix) && verb === "DELETE") {
    return "session.control";
  }
  if (suffix === "/codex-account" && verb === "POST") {
    return "session.model_account.write";
  }
  // The provider-neutral account choice (any provider) and the older
  // per-provider pin share one internal operation. Core adapts its name at the
  // host boundary according to the authorization port's explicit capability.
  if (suffix === "/model-account") {
    if (verb === "GET") return "session.read";
    if (verb === "PUT") return "session.model_account.write";
    return null;
  }
  // Preparing a connection in advance is part of starting a call.
  if (
    (suffix === "/realtime/webrtc" || suffix === "/realtime/webrtc/connections") &&
    verb === "POST"
  ) {
    return "session.realtime.start";
  }
  if (
    (suffix === "/realtime/websocket" ||
      suffix === "/realtime/gateway" ||
      suffix === "/realtime/supergrok") &&
    verb === "POST"
  ) {
    return "session.realtime.start";
  }
  if (suffix === "/realtime" && verb === "POST") {
    return "session.realtime.start";
  }
  if (/^\/realtime\/[^/]+\/heartbeat$/.test(suffix) && verb === "PATCH") {
    return "session.realtime.control";
  }
  if (/^\/realtime\/[^/]+\/sync$/.test(suffix) && verb === "POST") {
    return "session.realtime.control";
  }
  if (/^\/realtime\/[^/]+\/connections\/[^/]+\/activate$/.test(suffix) && verb === "POST") {
    return "session.realtime.control";
  }
  // The call's recording for the chat's agent; only the call's owner creates it.
  if (/^\/realtime\/[^/]+\/recording$/.test(suffix) && verb === "POST") {
    return "session.realtime.control";
  }
  if (/^\/realtime\/[^/]+$/.test(suffix) && verb === "DELETE") {
    return "session.realtime.control";
  }
  if (suffix === "/goal") {
    return verb === "GET"
      ? "session.goal.read"
      : ["PATCH", "DELETE"].includes(verb)
        ? "session.goal.write"
        : null;
  }
  if (suffix === "/goal/revisions" && verb === "GET") return "session.goal.read";
  if (suffix === "/goal/revisions/page" && verb === "GET") return "session.goal.read";
  if (/^\/goal\/revisions\/[^/]+\/apply$/.test(suffix) && verb === "POST") {
    return "session.goal.write";
  }
  if (/^\/goal\/revisions\/[^/]+\/(reject|rollback)$/.test(suffix) && verb === "POST") {
    return "session.goal.write";
  }
  if (suffix === "/context/clear" || suffix === "/context/compact") {
    return verb === "POST" ? "session.context.write" : null;
  }
  if (suffix === "/events/stream" && verb === "GET") return "session.stream.read";
  if (suffix === "/tool-event-bindings" && verb === "POST") return "session.events.read";
  if (/^\/events\/[^/]+\/message-preview$/.test(suffix) && verb === "GET")
    return "session.events.read";
  if (suffix === "/events") {
    if (verb === "GET") return "session.events.read";
    if (verb === "POST") return "session.append";
    return null;
  }
  if (suffix === "/turns" && verb === "GET") return "session.turns.read";
  if (suffix === "/queue" && verb === "GET") return "session.queue.read";
  if (suffix.startsWith("/queue/") && verb === "POST") return "session.queue.control";
  if (suffix === "/composer-draft") {
    if (verb === "GET") return "session.composer.read";
    if (verb === "PUT") return "session.composer.write";
    return null;
  }
  // Same HTTP gate as POST /events. Delivery `steer` is re-authorized inside
  // acceptSessionUserMessageWithOutcome after the body is parsed.
  if (suffix === "/composer-draft/submit" && verb === "POST") return "session.append";
  if (suffix === "/control" && verb === "POST") return "session.control";
  if (suffix === "/retry" && verb === "POST") return "session.control";
  if (suffix === "/sandbox-recovery" && ["GET", "POST"].includes(verb)) return "session.control";
  // Same gate as POST /events: `add_or_send` needs only what a Send needs.
  // `steer` and `steer_or_send` are re-authorized as `session.steer` inside
  // acceptSessionUserMessageWithOutcome after the body is parsed.
  if (suffix === "/steer" && verb === "POST") return "session.append";
  if (suffix === "/human-input-requests" && verb === "GET") {
    return "session.human_input.read";
  }
  if (suffix.startsWith("/human-input-requests/") && verb === "GET") {
    return "session.human_input.read";
  }
  if (suffix === "/stream-capabilities" && verb === "GET") return "session.viewer.read";
  if (suffix === "/stream-capabilities/acknowledge" && verb === "POST") {
    return "session.stream.acknowledge";
  }
  if (suffix === "/viewers" && verb === "POST") return "session.viewer.control";
  if (suffix.startsWith("/viewers/") && ["POST", "DELETE"].includes(verb)) {
    return "session.viewer.control";
  }
  if (
    suffix === "/fs/list" ||
    suffix === "/fs/list-batch" ||
    suffix === "/fs/read" ||
    suffix === "/fs/read-workspace"
  ) {
    return verb === "POST" ? "session.files.read" : null;
  }
  if (suffix === "/artifacts/publish" && verb === "POST") return "session.files.write";
  if (suffix.startsWith("/artifact-associations/") && verb === "GET") return "session.read";
  if (["/fs/write", "/fs/delete", "/fs/move", "/fs/mkdir"].includes(suffix)) {
    return verb === "POST" ? "session.files.write" : null;
  }
  if (suffix.startsWith("/git/") && verb === "POST") return "session.git.read";
  if ((suffix === "/workspace/capture" || suffix === "/workspace/capture/file") && verb === "GET") {
    return "session.capture.read";
  }
  if (suffix === "/terminal/exec" && verb === "POST") return "session.terminal.control";
  if (suffix === "/terminal/pty" && verb === "POST") return "session.terminal.control";
  if (suffix.startsWith("/terminal/pty/") && verb === "POST") {
    return "session.terminal.control";
  }
  return null;
}

export function sessionAuthorizationHttpError(error: unknown): HTTPException {
  if (error instanceof SessionAuthorizationDeniedError) {
    return new HTTPException(404, { message: "session not found" });
  }
  if (error instanceof SessionAuthorizationUnavailableError) {
    return new HTTPException(503, {
      message: "session authorization is unavailable",
    });
  }
  if (error instanceof HTTPException) return error;
  throw error;
}

const SESSION_FORK_POINT_REFUSAL_MESSAGES: Record<SessionForkPointRefusal, string> = {
  message_unavailable:
    "Only your messages and the agent's replies can be fork points. Choose one of those, or fork the whole session.",
  boundary_not_retained:
    "This message can't be matched to a point in the conversation the agent saw, so it can't be a fork point. Choose a nearby message, or fork the whole session.",
  history_compacted:
    "The conversation up to this message was compacted, so it can't be copied as it was then. Choose a more recent message, or fork the whole session.",
  unfinished_tool_exchange:
    "The agent was still waiting for a tool result at this message. Choose a later message, or fork the whole session.",
};

export function sessionTenancyHttpError(error: unknown): Error {
  if (error instanceof SessionAgentRequiresPrivateChatError) {
    return new ApiHttpError(409, {
      code: "conflict",
      message: error.message,
      retryable: false,
      details: { code: "agent_requires_private_chat" },
    });
  }
  if (error instanceof SessionTenancyManagedHumanRequiredError) {
    return new ApiHttpError(403, {
      code: "forbidden",
      message: "Session tenancy mutations require the owning managed-human session.",
      retryable: false,
    });
  }
  if (
    error instanceof SessionTenancyNotActivatedError ||
    nestedPostgresSqlState(error) === "P0793"
  ) {
    return new ApiHttpError(409, {
      code: "conflict",
      message: "Only-me chats are not enabled for this organization.",
      retryable: false,
      details: { reason: "not_activated" },
    });
  }
  if (error instanceof SessionTenancyConflictError) {
    return new ApiHttpError(409, {
      code: error.reason === "operation_reuse" ? "idempotency_conflict" : "conflict",
      message:
        error.reason === "not_quiescent"
          ? "The session must be fully quiescent before this change."
          : error.reason === "authority_epoch"
            ? "The session authority changed before this operation committed."
            : "The idempotency key was already used with different input.",
      retryable: false,
      details: {
        reason: error.reason,
        ...(error.blocker ? { blocker: error.blocker } : {}),
      },
    });
  }
  if (error instanceof SessionVisibilityWorkConflictError) {
    return new ApiHttpError(409, {
      code: "conflict",
      message:
        error.reason === "active_work"
          ? "The chat has work in progress. Send stopActiveWork to stop it and make the change."
          : "The chat's work is still stopping. Retry with the same idempotency key.",
      retryable: error.reason === "stopping_active_work",
      details: {
        reason: error.reason,
        runningTurnCount: error.work.runningTurnCount,
        queuedTurnCount: error.work.queuedTurnCount,
        activeGoal: error.work.activeGoal,
        liveVoice: error.work.liveVoice,
        otherPeoplePendingUpdateCount: error.work.otherPeoplePendingUpdateCount,
        otherPeopleAccountChoiceCount: error.work.otherPeopleAccountChoiceCount,
      },
    });
  }
  if (
    error instanceof SessionTenancyAccessError ||
    error instanceof SessionAuthorizationDeniedError
  ) {
    return new ApiHttpError(404, {
      code: "not_found",
      message: "Session not found.",
      retryable: false,
    });
  }
  if (error instanceof SessionTenancyInvalidRequestError) {
    if (error.forkPointRefusal) {
      return new ApiHttpError(422, {
        code: "validation_failed",
        message: SESSION_FORK_POINT_REFUSAL_MESSAGES[error.forkPointRefusal],
        retryable: false,
        details: { reason: `fork_point_${error.forkPointRefusal}` },
      });
    }
    return new ApiHttpError(422, {
      code: "validation_failed",
      message: "Invalid session tenancy request.",
      retryable: false,
    });
  }
  if (error instanceof SessionTenancyPersistenceOutcomeUnknownError) {
    return new ApiHttpError(503, {
      code: "upstream_unavailable",
      message:
        "The session tenancy mutation outcome is unknown. Retry with the same idempotency key.",
      retryable: true,
      outcomeUnknown: true,
    });
  }
  if (error instanceof SessionAuthorizationUnavailableError) {
    return sessionAuthorizationHttpError(error);
  }
  return error instanceof Error ? error : new Error("Unknown session tenancy error");
}

function eventEnumValue<T extends string>(
  raw: string | undefined,
  schema: { safeParse(value: unknown): { success: boolean; data?: T } },
  name: string,
  fallback: T,
): T;
function eventEnumValue<T extends string>(
  raw: string | undefined,
  schema: { safeParse(value: unknown): { success: boolean; data?: T } },
  name: string,
  fallback: undefined,
): T | undefined;
function eventEnumValue<T extends string>(
  raw: string | undefined,
  schema: { safeParse(value: unknown): { success: boolean; data?: T } },
  name: string,
  fallback: T | undefined,
): T | undefined {
  if (raw === undefined) return fallback;
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw new HTTPException(400, { message: `${name} is invalid` });
  }
  return parsed.data as T;
}

function eventEnumList<T extends string>(
  raw: string | undefined,
  schema: { safeParse(value: unknown): { success: boolean; data?: T } },
  name: string,
): T[] {
  if (raw === undefined || raw.trim() === "") return [];
  const values = raw
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  if (values.length > 100) {
    throw new HTTPException(400, {
      message: `${name} accepts at most 100 values`,
    });
  }
  return values.map((value) => {
    const parsed = schema.safeParse(value);
    if (!parsed.success) {
      throw new HTTPException(400, {
        message: `${name} contains an invalid value`,
      });
    }
    return parsed.data as T;
  });
}

export function sessionListQuery(
  query: Record<string, string>,
  allowCursor = true,
): {
  originSiteId: string | undefined;
  siteAccessId: string | undefined;
  siteConversations: "include" | "group" | undefined;
  scheduledRuns: "group" | undefined;
  scheduledTaskId: string | undefined;
  limit: string | undefined;
  parentSessionId: string | null | undefined;
  cursor: ReturnType<typeof decodeSessionListCursor> | undefined;
  search: string | undefined;
  pinsOnly: boolean;
  includePinned: boolean;
  includeTotals: boolean;
  needsYouOnly: boolean;
  contentArchivedOnly: boolean;
  mineOnly: boolean;
  archivedOnly: boolean;
  sortBy: "updatedAt" | "createdAt" | "name" | "archivedAt" | undefined;
  archiveStatus: "active" | "archived" | "all" | undefined;
  channelId: string | null | undefined;
  createdBy: { kind?: "subject" | "service"; subjectId: string } | undefined;
  updatedFrom: Date | undefined;
  updatedBefore: Date | undefined;
  createdFrom: Date | undefined;
  createdBefore: Date | undefined;
  scopeSubjectId: SessionScopeSubjectId | undefined;
  sessionIds: string[] | undefined;
  hasPageFilters: boolean;
} {
  const parentSessionId = query.parentSessionId;
  const originSiteId = query.originSiteId;
  const siteAccessId = query.siteAccessId;
  if (
    siteAccessId !== undefined &&
    (!z.string().uuid().safeParse(siteAccessId).success || originSiteId !== undefined)
  )
    throw new HTTPException(400, {
      message: "siteAccessId must name one app without an origin filter",
    });
  if (originSiteId !== undefined && !z.string().uuid().safeParse(originSiteId).success)
    throw new HTTPException(400, { message: "originSiteId must be an app id" });
  const siteConversations = query.siteConversations;
  if (siteConversations !== undefined) {
    if (siteConversations !== "include" && siteConversations !== "group")
      throw new HTTPException(400, { message: 'siteConversations must be "include" or "group"' });
    if (!allowCursor)
      throw new HTTPException(400, { message: 'siteConversations requires view="page"' });
    // A Site's own history is already explicit; Site frames never reach this.
    if (originSiteId !== undefined || siteAccessId !== undefined)
      throw new HTTPException(400, {
        message: "siteConversations cannot be combined with an app filter",
      });
    if (
      siteConversations === "group" &&
      (query.parentSessionId !== "null" || query.pinsOnly === "true")
    )
      throw new HTTPException(400, {
        message: 'siteConversations="group" requires a root page (parentSessionId=null)',
      });
    // Archived is a flat list: its Site conversations are ordinary rows.
    if (
      siteConversations === "group" &&
      (query.archiveStatus === "archived" || query.archivedOnly === "true")
    )
      throw new HTTPException(400, {
        message: 'siteConversations="group" cannot list archived sessions; use "include"',
      });
  }
  // "null" = roots only; a uuid = children of that session; anything else is
  // a client error (an unvalidated value would surface as a Postgres uuid cast
  // failure -> 500 rather than an honest 400).
  if (
    parentSessionId !== undefined &&
    parentSessionId !== "null" &&
    !z.string().uuid().safeParse(parentSessionId).success
  ) {
    throw new HTTPException(400, {
      message: 'parentSessionId must be a session id or the literal "null"',
    });
  }
  const rawCursor = allowCursor ? query.cursor : undefined;
  const cursor = rawCursor ? decodeSessionListCursor(rawCursor) : undefined;
  if (rawCursor && !cursor) {
    throw new HTTPException(400, { message: "cursor is invalid" });
  }
  const search = query.search?.trim();
  if (search && search.length > 200) {
    throw new HTTPException(400, {
      message: "search must be at most 200 characters",
    });
  }
  if (query.pinsOnly !== undefined && query.pinsOnly !== "true") {
    throw new HTTPException(400, {
      message: 'pinsOnly must be the literal "true"',
    });
  }
  const pinsOnly = query.pinsOnly === "true";
  if (query.includePinned !== undefined && !["true", "false"].includes(query.includePinned)) {
    throw new HTTPException(400, { message: 'includePinned must be "true" or "false"' });
  }
  const includePinned = query.includePinned !== "false";
  for (const key of ["includeTotals", "needsYouOnly", "contentArchivedOnly", "mineOnly"]) {
    if (query[key] !== undefined && !["true", "false"].includes(query[key]!))
      throw new HTTPException(400, { message: `${key} must be "true" or "false"` });
  }
  const includeTotals = query.includeTotals === "true";
  const needsYouOnly = query.needsYouOnly === "true";
  const contentArchivedOnly = query.contentArchivedOnly === "true";
  const mineOnly = query.mineOnly === "true";
  if (includeTotals && (!allowCursor || (parentSessionId !== "null" && !pinsOnly)))
    throw new HTTPException(400, { message: "includeTotals requires a root page" });
  if (needsYouOnly && !allowCursor)
    throw new HTTPException(400, { message: 'needsYouOnly requires view="page"' });
  if (mineOnly && !allowCursor)
    throw new HTTPException(400, { message: 'mineOnly requires view="page"' });
  // Folding is a page shape: only a page can say it folded (its receipt).
  if (query.scheduledRuns !== undefined && query.scheduledRuns !== "group")
    throw new HTTPException(400, { message: 'scheduledRuns must be "group"' });
  const scheduledRuns = query.scheduledRuns === "group" ? ("group" as const) : undefined;
  if (scheduledRuns && !allowCursor)
    throw new HTTPException(400, { message: 'scheduledRuns requires view="page"' });
  const scheduledTaskId = query.scheduledTaskId;
  // Only a page echoes the filter, which tells a caller it was applied.
  if (scheduledTaskId !== undefined && !allowCursor)
    throw new HTTPException(400, { message: 'scheduledTaskId requires view="page"' });
  if (scheduledTaskId !== undefined && !z.string().uuid().safeParse(scheduledTaskId).success)
    throw new HTTPException(400, { message: "scheduledTaskId must be an automation id" });
  if (pinsOnly && !includePinned) {
    throw new HTTPException(400, { message: "pinsOnly requires includePinned" });
  }
  if (query.archivedOnly !== undefined && query.archivedOnly !== "true") {
    throw new HTTPException(400, { message: 'archivedOnly must be the literal "true"' });
  }
  const archivedOnly = query.archivedOnly === "true";
  const sortBy = z
    .enum(["updatedAt", "createdAt", "name", "archivedAt"])
    .optional()
    .safeParse(query.sortBy);
  const archiveStatus = z
    .enum(["active", "archived", "all"])
    .optional()
    .safeParse(query.archiveStatus);
  if (!sortBy.success || !archiveStatus.success) {
    throw new HTTPException(400, { message: "Invalid session sortBy or archiveStatus" });
  }
  // Only archived chats have an archive date to sort by.
  if (sortBy.data === "archivedAt" && archiveStatus.data !== "archived" && !archivedOnly) {
    throw new HTTPException(400, {
      message: 'sortBy "archivedAt" requires archiveStatus "archived"',
    });
  }
  if (archivedOnly && archiveStatus.data !== undefined && archiveStatus.data !== "archived") {
    throw new HTTPException(400, { message: "archivedOnly conflicts with archiveStatus" });
  }
  if (pinsOnly && archiveStatus.data === "archived") {
    throw new HTTPException(400, { message: "pinsOnly cannot be combined with archived status" });
  }
  const channelId = query.channelId;
  if (
    channelId !== undefined &&
    channelId !== "null" &&
    !z.string().uuid().safeParse(channelId).success
  ) {
    throw new HTTPException(400, {
      message: 'channelId must be a channel id or the literal "null"',
    });
  }
  const createdByKind = query.createdByKind;
  const createdBySubjectId = query.createdBySubjectId;
  // A kind alone names no creator. A subject id alone matches every session
  // that subject created, whichever kind it was frozen as.
  if (createdByKind !== undefined && createdBySubjectId === undefined) {
    throw new HTTPException(400, {
      message: "createdByKind requires createdBySubjectId",
    });
  }
  if (createdByKind !== undefined && createdByKind !== "subject" && createdByKind !== "service") {
    throw new HTTPException(400, {
      message: 'createdByKind must be "subject" or "service"',
    });
  }
  if (
    createdBySubjectId !== undefined &&
    (createdBySubjectId.trim().length < 1 || createdBySubjectId.length > 1_024)
  ) {
    throw new HTTPException(400, {
      message: "createdBySubjectId must be between 1 and 1024 characters",
    });
  }
  const parseDateBound = (name: string): Date | undefined => {
    const raw = query[name];
    if (raw === undefined) return undefined;
    const parsed = z.string().datetime({ offset: true }).safeParse(raw);
    if (!parsed.success) {
      throw new HTTPException(400, { message: `${name} must be an ISO-8601 timestamp` });
    }
    // Date-backed filters must not silently round accepted microseconds to an
    // earlier boundary. Clients can use any ISO offset with at most 3 decimals.
    if (/\.\d{4,}/.test(parsed.data)) {
      throw new HTTPException(400, { message: `${name} supports at most millisecond precision` });
    }
    return new Date(parsed.data);
  };
  const updatedFrom = parseDateBound("updatedFrom");
  const updatedBefore = parseDateBound("updatedBefore");
  const createdFrom = parseDateBound("createdFrom");
  const createdBefore = parseDateBound("createdBefore");
  if (updatedFrom && updatedBefore && updatedFrom >= updatedBefore) {
    throw new HTTPException(400, { message: "updatedFrom must be earlier than updatedBefore" });
  }
  if (createdFrom && createdBefore && createdFrom >= createdBefore) {
    throw new HTTPException(400, { message: "createdFrom must be earlier than createdBefore" });
  }
  // The opaque end-user label filter is an exact pair: one half alone is a
  // client error rather than a silently unfiltered list.
  if (query.endUserSource !== undefined || query.endUserId !== undefined) {
    throw new HTTPException(400, {
      message: "Use canonical scopeSubjectId, not an external-user label",
    });
  }
  let scopeSubjectId: SessionScopeSubjectId | undefined;
  if (query.scopeSubjectId !== undefined) {
    const parsedEndUser = SessionScopeSubjectId.safeParse(query.scopeSubjectId);
    if (!parsedEndUser.success) {
      throw new HTTPException(400, {
        message: "scopeSubjectId must be a canonical user subject",
      });
    }
    scopeSubjectId = parsedEndUser.data;
  }
  // Comma-separated; one id per value keeps 200 ids within ordinary URL limits.
  let sessionIds: string[] | undefined;
  if (query.sessionIds !== undefined) {
    if (!allowCursor) throw new HTTPException(400, { message: 'sessionIds requires view="page"' });
    const ids = query.sessionIds.split(",");
    if (
      ids.length > SESSION_LIST_MAX_SESSION_IDS ||
      ids.some((id) => !z.string().uuid().safeParse(id).success)
    )
      throw new HTTPException(400, {
        message: `sessionIds must be 1 to ${SESSION_LIST_MAX_SESSION_IDS} comma-separated session ids`,
      });
    sessionIds = [...new Set(ids.map((id) => id.toLowerCase()))];
  }
  const hasPageFilters =
    needsYouOnly ||
    contentArchivedOnly ||
    mineOnly ||
    sessionIds !== undefined ||
    originSiteId !== undefined ||
    siteAccessId !== undefined ||
    channelId !== undefined ||
    createdBySubjectId !== undefined ||
    updatedFrom !== undefined ||
    updatedBefore !== undefined ||
    createdFrom !== undefined ||
    createdBefore !== undefined ||
    scopeSubjectId !== undefined ||
    scheduledTaskId !== undefined;
  if (pinsOnly && !allowCursor) {
    throw new HTTPException(400, { message: 'pinsOnly requires view="page"' });
  }
  if (pinsOnly && (rawCursor || parentSessionId !== undefined || search || hasPageFilters)) {
    throw new HTTPException(400, {
      message: "pinsOnly cannot be combined with cursor, parentSessionId, search, or filters",
    });
  }
  if (pinsOnly && archivedOnly) {
    throw new HTTPException(400, { message: "pinsOnly cannot be combined with archivedOnly" });
  }
  return {
    limit: query.limit,
    originSiteId,
    siteAccessId,
    siteConversations,
    scheduledRuns,
    scheduledTaskId,
    parentSessionId:
      parentSessionId === undefined
        ? undefined
        : parentSessionId === "null"
          ? null
          : parentSessionId,
    cursor,
    search: search || undefined,
    pinsOnly,
    includePinned,
    includeTotals,
    needsYouOnly,
    contentArchivedOnly,
    mineOnly,
    archivedOnly,
    sortBy: sortBy.data,
    archiveStatus: archiveStatus.data,
    channelId: channelId === undefined ? undefined : channelId === "null" ? null : channelId,
    createdBy: createdBySubjectId
      ? {
          ...(createdByKind ? { kind: createdByKind } : {}),
          subjectId: createdBySubjectId,
        }
      : undefined,
    updatedFrom,
    updatedBefore,
    createdFrom,
    createdBefore,
    scopeSubjectId,
    sessionIds,
    hasPageFilters,
  };
}

export type AgentTopologyCursorEnvelope = {
  cursor: SessionDiscoveryCursor;
  parentSessionId: string | null | "all";
  rootSessionId: string | null;
  query: string | null;
  statuses: SessionStatus[];
  activeOnly: boolean;
  recentHours: number | null;
  subject: WorkClaimSubjectFilter | null;
  claimLimit: number | null;
};

export function encodeAgentTopologyCursor(value: AgentTopologyCursorEnvelope): string {
  return Buffer.from(JSON.stringify({ v: 2, ...value }), "utf8").toString("base64url");
}

function decodeAgentTopologyCursor(value: string): AgentTopologyCursorEnvelope {
  if (value.length > 2_048) {
    throw new HTTPException(400, {
      message: "agent topology cursor is invalid",
    });
  }
  try {
    const decoded = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as unknown;
    const legacy = z
      .object({
        v: z.literal(1),
        parentSessionId: z.string().uuid().nullable(),
        search: z.string().max(WORK_DISCOVERY_QUERY_MAX_CHARS).nullable(),
        cursor: z.object({
          orderBy: z.literal("updatedAt"),
          sortRevision: z.string().max(64),
          sortAt: z.string().max(64),
          id: z.string().uuid(),
          snapshotAt: z.string().max(64),
          snapshotRevision: z.string().max(64),
          updatedAfter: z.null(),
        }),
      })
      .safeParse(decoded);
    if (legacy.success) {
      if (legacy.data.search !== null) {
        throw new Error("legacy search cursor is not relevance-fenced");
      }
      const cursor = {
        ...legacy.data.cursor,
        sortRank: null,
        filterHash: null,
      } satisfies SessionDiscoveryCursor;
      return {
        cursor,
        parentSessionId: legacy.data.parentSessionId,
        rootSessionId: null,
        query: null,
        statuses: [],
        activeOnly: false,
        recentHours: null,
        subject: null,
        claimLimit: null,
      };
    }
    const parsed = z
      .object({
        v: z.literal(2),
        parentSessionId: z.union([z.string().uuid(), z.literal("all"), z.null()]),
        rootSessionId: z.string().uuid().nullable(),
        query: z.string().max(WORK_DISCOVERY_QUERY_MAX_CHARS).nullable(),
        statuses: z
          .array(
            z.enum([
              "queued",
              "running",
              "idle",
              "requires_action",
              "recovering",
              "waiting_capacity",
              "failed",
              "cancelled",
            ]),
          )
          .max(8),
        activeOnly: z.boolean(),
        recentHours: z.number().int().positive().max(WORK_DISCOVERY_RECENT_HOURS_MAX).nullable(),
        subject: z
          .object({
            namespace: z.string().min(1).max(WORK_CLAIM_NAMESPACE_MAX_BYTES),
            type: WorkClaimSubjectType,
            canonicalKey: z.string().min(1).max(WORK_CLAIM_CANONICAL_KEY_MAX_BYTES),
          })
          .strict()
          .nullable(),
        claimLimit: z.number().int().positive().max(WORK_CLAIM_DISCOVERY_LIMIT).nullable(),
        cursor: z.object({
          orderBy: z.enum(["updatedAt", "relevance"]),
          sortRank: z.number().int().nonnegative().nullable(),
          sortRevision: z.string().max(64),
          sortAt: z.string().max(64),
          id: z.string().uuid(),
          snapshotAt: z.string().max(64),
          snapshotRevision: z.string().max(64),
          updatedAfter: z.null(),
          filterHash: z
            .string()
            .regex(/^[0-9a-f]{64}$/)
            .nullable(),
        }),
      })
      .parse(decoded);
    if (
      !/^(?:0|[1-9]\d*)$/.test(parsed.cursor.sortRevision) ||
      !/^(?:0|[1-9]\d*)$/.test(parsed.cursor.snapshotRevision) ||
      BigInt(parsed.cursor.sortRevision) > (1n << 65n) - 1n ||
      BigInt(parsed.cursor.snapshotRevision) > (1n << 65n) - 1n ||
      Number.isNaN(Date.parse(parsed.cursor.sortAt)) ||
      Number.isNaN(Date.parse(parsed.cursor.snapshotAt))
    ) {
      throw new Error("invalid topology cursor fields");
    }
    if (
      (parsed.cursor.orderBy === "relevance" &&
        (parsed.cursor.sortRank === null || parsed.cursor.filterHash === null)) ||
      (parsed.cursor.orderBy === "updatedAt" &&
        (parsed.cursor.sortRank !== null || parsed.cursor.filterHash !== null))
    ) {
      throw new Error("invalid topology cursor relevance fields");
    }
    return parsed;
  } catch {
    throw new HTTPException(400, {
      message: "agent topology cursor is invalid",
    });
  }
}

export function agentTopologyQuery(query: Record<string, string>): {
  limit: number;
  parentSessionId: string | null | undefined;
  rootSessionId: string | undefined;
  query: string | undefined;
  statuses: SessionStatus[] | undefined;
  activeOnly: boolean;
  recentHours: number | undefined;
  subject: WorkClaimSubjectFilter | undefined;
  claimLimit: number | undefined;
  cursor: SessionDiscoveryCursor | undefined;
} {
  const rawLimit = query.limit;
  const limit = rawLimit === undefined ? 25 : Number(rawLimit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new HTTPException(400, {
      message: "limit must be an integer between 1 and 100",
    });
  }
  const rawParent = query.parentSessionId;
  if (
    rawParent !== undefined &&
    rawParent !== "null" &&
    !z.string().uuid().safeParse(rawParent).success
  ) {
    throw new HTTPException(400, {
      message: 'parentSessionId must be a session id or the literal "null"',
    });
  }
  const rootSessionId = query.rootSessionId?.trim();
  if (rootSessionId && !z.string().uuid().safeParse(rootSessionId).success) {
    throw new HTTPException(400, { message: "rootSessionId must be a session id" });
  }
  const normalizeSearchQuery = (value: string | undefined): string | undefined => {
    if (value === undefined) return undefined;
    const canonical = value.normalize("NFKC");
    if (/[\u0000-\u001f\u007f-\u009f]/u.test(canonical)) {
      throw new HTTPException(400, { message: "query must not contain control characters" });
    }
    const normalized = canonical.trim().replace(/\s+/gu, " ").toLowerCase();
    if (!normalized) return undefined;
    if (Array.from(normalized).length > WORK_DISCOVERY_QUERY_MAX_CHARS) {
      throw new HTTPException(400, {
        message: `query must be at most ${WORK_DISCOVERY_QUERY_MAX_CHARS} characters`,
      });
    }
    return normalized;
  };
  const requestedQuery = normalizeSearchQuery(query.query);
  const legacySearch = normalizeSearchQuery(query.search);
  const searchQuery = requestedQuery ?? legacySearch;
  if (requestedQuery && legacySearch && requestedQuery !== legacySearch) {
    throw new HTTPException(400, { message: "query and legacy search must match" });
  }
  const statuses = query.statuses
    ? [
        ...new Set(
          query.statuses
            .split(",")
            .map((status) => status.trim())
            .filter(Boolean),
        ),
      ].sort()
    : [];
  const parsedStatuses = z
    .array(
      z.enum([
        "queued",
        "running",
        "idle",
        "requires_action",
        "recovering",
        "waiting_capacity",
        "failed",
        "cancelled",
      ]),
    )
    .max(8)
    .safeParse(statuses);
  if (!parsedStatuses.success) {
    throw new HTTPException(400, { message: "statuses contains an unsupported lifecycle state" });
  }
  const activeOnly = query.activeOnly === "true";
  if (
    query.activeOnly !== undefined &&
    query.activeOnly !== "true" &&
    query.activeOnly !== "false"
  ) {
    throw new HTTPException(400, { message: "activeOnly must be true or false" });
  }
  const recentHours = query.recentHours === undefined ? undefined : Number(query.recentHours);
  if (
    recentHours !== undefined &&
    (!Number.isSafeInteger(recentHours) ||
      recentHours < 1 ||
      recentHours > WORK_DISCOVERY_RECENT_HOURS_MAX)
  ) {
    throw new HTTPException(400, {
      message: `recentHours must be an integer between 1 and ${WORK_DISCOVERY_RECENT_HOURS_MAX}`,
    });
  }
  const subjectFields = [query.subjectNamespace, query.subjectType, query.subjectKey];
  if (subjectFields.some((value) => value !== undefined) && subjectFields.some((value) => !value)) {
    throw new HTTPException(400, {
      message: "subjectNamespace, subjectType, and subjectKey must be supplied together",
    });
  }
  const parsedSubject = subjectFields.every((value) => value !== undefined)
    ? WorkClaimSubjectFilterSchema.safeParse({
        namespace: normalizeWorkClaimNamespace(query.subjectNamespace!),
        type: query.subjectType,
        canonicalKey: normalizeWorkClaimCanonicalKey(query.subjectKey!),
      })
    : null;
  if (parsedSubject && !parsedSubject.success) {
    throw new HTTPException(400, { message: "exact subject filter is invalid" });
  }
  const subject = parsedSubject?.success ? parsedSubject.data : undefined;
  if (searchQuery && subject) {
    throw new HTTPException(400, { message: "query cannot be combined with an exact subject" });
  }
  const relevanceRequested = Boolean(searchQuery || subject);
  // An explicit root scopes the whole workstream; only an explicit parent
  // narrows it to one level. Ordinary browse still defaults to root sessions.
  const parentSessionId =
    rawParent === undefined
      ? relevanceRequested || Boolean(rootSessionId)
        ? undefined
        : null
      : rawParent === "null"
        ? null
        : rawParent;
  const claimLimit = query.claimLimit === undefined ? undefined : Number(query.claimLimit);
  if (
    claimLimit !== undefined &&
    (!Number.isSafeInteger(claimLimit) || claimLimit < 1 || claimLimit > WORK_CLAIM_DISCOVERY_LIMIT)
  ) {
    throw new HTTPException(400, {
      message: `claimLimit must be an integer between 1 and ${WORK_CLAIM_DISCOVERY_LIMIT}`,
    });
  }
  const envelope = query.cursor ? decodeAgentTopologyCursor(query.cursor) : undefined;
  const expectedEnvelope = {
    parentSessionId: parentSessionId === undefined ? "all" : parentSessionId,
    rootSessionId: rootSessionId ?? null,
    query: searchQuery || null,
    statuses: parsedStatuses.data,
    activeOnly,
    recentHours: recentHours ?? null,
    subject: subject ?? null,
    claimLimit: claimLimit ?? null,
  };
  if (
    envelope &&
    JSON.stringify({
      parentSessionId: envelope.parentSessionId,
      rootSessionId: envelope.rootSessionId,
      query: envelope.query,
      statuses: envelope.statuses,
      activeOnly: envelope.activeOnly,
      recentHours: envelope.recentHours,
      subject: envelope.subject,
      claimLimit: envelope.claimLimit,
    }) !== JSON.stringify(expectedEnvelope)
  ) {
    throw new HTTPException(400, {
      message: "agent topology cursor does not match its filters",
    });
  }
  return {
    limit,
    parentSessionId,
    rootSessionId: rootSessionId || undefined,
    query: searchQuery || undefined,
    statuses: parsedStatuses.data.length > 0 ? parsedStatuses.data : undefined,
    activeOnly,
    recentHours,
    subject,
    claimLimit,
    cursor: envelope?.cursor,
  };
}

function compactEvents(raw: string | undefined): boolean {
  return raw === "1" || raw === "true";
}

function eventSequence(raw: string | undefined, fallback: number): number {
  const sequence = Number(raw ?? fallback);
  if (!Number.isFinite(sequence)) {
    return fallback;
  }
  return Math.floor(sequence);
}

type SessionEventDbPage = Awaited<ReturnType<typeof listSessionEventPage>>;
type SessionHistoryEvent = SessionEventDbPage["events"][number];

/**
 * The bookkeeping rows a conversation page keeps (see
 * listSessionEventConversationBookkeeping), limited to the sequences this page
 * covers: when more rows remain, beyond the page's last row in its reading
 * direction belongs to the next page.
 */
async function conversationBookkeeping(
  db: Database,
  workspaceId: string,
  sessionId: string,
  page: SessionEventDbPage,
  options: {
    after: number;
    before: number | undefined;
    direction: "before" | "after";
    payloadMode: SessionEventPayloadMode;
  },
): Promise<SessionHistoryEvent[]> {
  const first = page.events[0];
  const last = page.events.at(-1);
  const turns = new Map<string, number | null>();
  for (const event of page.events) {
    if (!event.turnId) continue;
    const started = turns.get(event.turnId) ?? null;
    if (started === null && event.type === "turn.started") turns.set(event.turnId, event.sequence);
    else if (!turns.has(event.turnId)) turns.set(event.turnId, null);
  }
  return await listSessionEventConversationBookkeeping(db, workspaceId, sessionId, {
    turns: [...turns].map(([turnId, started]) => ({ turnId, started })),
    // An empty page covers the whole requested range (the turn running at its
    // start may still have startup rows there).
    after: first && page.hasMore && options.direction === "before" ? first.sequence : options.after,
    before: last && page.hasMore && options.direction === "after" ? last.sequence : options.before,
    payloadMode: options.payloadMode,
  });
}

function mergeBySequence(
  events: readonly SessionHistoryEvent[],
  extra: readonly SessionHistoryEvent[],
): SessionHistoryEvent[] {
  const ids = new Set(events.map((event) => event.id));
  return [...events, ...extra.filter((event) => !ids.has(event.id))].sort(
    (left, right) => left.sequence - right.sequence,
  );
}

function optionalEventSequence(raw: string | undefined): number | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const sequence = Number(raw);
  if (!Number.isFinite(sequence)) {
    return undefined;
  }
  return Math.floor(sequence);
}

/**
 * The create body as the route's early check reads it. An `agent` that names
 * an organization agent (a key, an id or `{ ref }`) is not today's agent
 * object; the core create resolves and validates it, so the early check reads
 * the rest of the body. Every other body is returned unchanged.
 */
export function withoutOrgAgentFieldsForPreflight(payload: unknown): unknown {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return payload;
  const request = payload as Record<string, unknown>;
  if (!sessionAgentFieldNamesOrgAgent(request["agent"])) return payload;
  const { agent: _orgAgent, ...rest } = request;
  return rest;
}

/** Stable, value-free JSON errors for only the create-session boundary. */
/** An Only me agent's chat defaults to Only me (see sessionAgentBinding). */
async function defaultAgentChatVisibility(
  deps: SessionRouteDeps,
  grant: AccessGrant,
  workspaceId: string,
  payload: unknown,
): Promise<void> {
  if (!payload || typeof payload !== "object") return;
  const request = payload as Record<string, unknown>;
  if (typeof request["agentId"] !== "string" || request["visibility"] !== undefined) return;
  const agent = await getAgent(
    deps.db,
    { accountId: grant.accountId, workspaceId },
    request["agentId"],
  ).catch(() => null);
  if (agent?.visibility === "private") request["visibility"] = "private";
}

export function sessionCreateErrorResponse(c: Context, error: unknown): Response {
  if (error instanceof OrgAgentSessionCreateError) {
    // An organization agent the create named, in this route's envelope:
    // `details.code` is one of ORG_AGENT_ERROR_CODES.
    return c.json(
      {
        code: error.httpStatus === 403 ? "SESSION_CREATE_FORBIDDEN" : "SESSION_CREATE_REJECTED",
        message: error.message,
        details: { code: error.code },
      },
      error.httpStatus,
    );
  }
  if (error instanceof SessionUsageLimitHttpError) {
    // a create-time usage limit the caller may not set (agents and
    // children) or that this server does not accept yet (producer flag off).
    return c.json(
      {
        code: error.status === 403 ? "SESSION_CREATE_FORBIDDEN" : "SESSION_CREATE_REJECTED",
        message: error.message,
        details: { code: error.code },
      },
      error.status as 403 | 404 | 409 | 422 | 503,
    );
  }
  if (error instanceof UnsupportedLatencyModeError) {
    return c.json(
      {
        code: "SESSION_CREATE_REJECTED",
        message: error.message,
        details: {
          code: error.code,
          modelId: error.modelId,
          latencyMode: error.latencyMode,
          allowedLatencyModes: [...error.allowedLatencyModes],
        },
      },
      422,
    );
  }
  if (error instanceof SessionCreateConnectionSelectionUnavailableError) {
    return c.json({ code: error.code, message: error.message, retryable: false }, 409);
  }
  if (error instanceof SessionTenancyManagedHumanRequiredError) {
    return c.json(
      {
        code: "SESSION_CREATE_FORBIDDEN",
        message: "Only managed-account users can create an Only-me session.",
      },
      403,
    );
  }
  if (
    error instanceof SessionTenancyNotActivatedError ||
    nestedPostgresSqlState(error) === "P0793"
  ) {
    return c.json(
      {
        code: "SESSION_TENANCY_NOT_ACTIVATED",
        message: "Private sessions are not enabled for this organization.",
      },
      409,
    );
  }
  if (error instanceof SessionAgentNotFoundError) {
    return c.json(
      {
        code: "SESSION_CREATE_REJECTED",
        message: error.message,
        details: {
          code:
            error.reason === "requires_private_chat"
              ? "agent_requires_private_chat"
              : error.reason === "child_chat"
                ? "agent_child_chat"
                : "agent_not_found",
        },
      },
      422,
    );
  }
  if (error instanceof ChannelNotFoundError) {
    // Covers the create-vs-channel-delete race the pre-validation cannot: the
    // insert's FK rejection surfaces as the same 422 an unknown id gets.
    return c.json({ code: "SESSION_CREATE_REJECTED", message: error.message }, 422);
  }
  if (error instanceof SessionSpawnDeniedError) {
    return c.json(
      sessionSpawnDenialEnvelope(error),
      error.denial.code === "nested_agent_depth_override_forbidden" ? 403 : 409,
    );
  }
  if (error instanceof ZodError) {
    return c.json(
      {
        code: "INVALID_SESSION_CREATE_REQUEST",
        message: `Invalid session create request: ${zodErrorFields(error)} failed schema validation`,
      },
      422,
    );
  }
  if (
    error instanceof HTTPException &&
    error.status === 409 &&
    error.cause instanceof NewSessionDraftConflictError
  ) {
    return c.json(
      {
        code: "NEW_SESSION_DRAFT_CONFLICT",
        message: error.cause.message,
        currentRevision: error.cause.currentRevision,
      },
      409,
    );
  }
  if (
    error instanceof HTTPException &&
    error.status === 422 &&
    error.cause instanceof AgentConfigError
  ) {
    // Typed agent-configuration failure: the specific code is details.code.
    return c.json(
      {
        code: "SESSION_CREATE_REJECTED",
        message: error.message,
        details: {
          code: error.cause.code,
          ...(error.cause.capability ? { capability: error.cause.capability } : {}),
        },
      },
      422,
    );
  }
  if (
    error instanceof HTTPException &&
    error.status === 422 &&
    error.cause instanceof ModelUnavailableError
  ) {
    // Typed like every other route's refusal, so the composer can say the
    // model is unavailable instead of "check your input".
    return c.json(
      {
        code: "SESSION_CREATE_REJECTED",
        message: error.message,
        details: { code: error.cause.code, modelId: error.cause.modelId },
      },
      422,
    );
  }
  if (
    error instanceof HTTPException &&
    error.status === 422 &&
    error.cause instanceof ModelPolicyRefusedError
  ) {
    return c.json(
      {
        code: "SESSION_CREATE_REJECTED",
        message: error.message,
        details: {
          code: error.cause.code,
          modelId: error.cause.modelId,
          reason: error.cause.reason,
        },
      },
      422,
    );
  }
  if (
    error instanceof HTTPException &&
    error.status === 422 &&
    error.cause instanceof GitHubRepositoryUnavailableError
  ) {
    return c.json(
      {
        code: "SESSION_CREATE_REJECTED",
        message: error.message,
        details: { code: error.cause.code, repositories: [...error.cause.repositories] },
      },
      422,
    );
  }
  if (
    error instanceof HTTPException &&
    error.status === 422 &&
    error.cause instanceof SessionTargetMachineOfflineError
  ) {
    // The new chat's machine is known but not connected: name it, so the
    // composer can say which machine to reconnect or replace.
    return c.json(
      {
        code: "SESSION_CREATE_REJECTED",
        message: error.message,
        details: {
          code: error.cause.code,
          sandboxId: error.cause.sandboxId,
          machineName: error.cause.machineName,
        },
      },
      422,
    );
  }
  if (error instanceof HTTPException && error.status === 422) {
    return c.json(
      {
        code: "SESSION_CREATE_REJECTED",
        message: error.message,
      },
      422,
    );
  }
  if (error instanceof HTTPException && error.status === 409) {
    return c.json(
      {
        code: "SESSION_CREATE_CONFLICT",
        message: error.message,
      },
      409,
    );
  }
  throw error;
}

function zodErrorFields(error: ZodError): string {
  const paths = [
    ...new Set(
      error.issues.map((issue) => {
        const path = issue.path.map(String).join(".");
        return path || "request";
      }),
    ),
  ];
  const shown = paths.slice(0, 5);
  const remainder = paths.length - shown.length;
  return `${shown.join(", ")}${remainder > 0 ? `, and ${remainder} more` : ""}`;
}

export function commandConflictResponse(c: Context, error: unknown): Response {
  if (error instanceof QueueCommandConflictError) {
    return c.json({ code: error.code, message: error.message, current: error.current }, 409);
  }
  if (error instanceof SessionControlConflictError) {
    return c.json({ code: error.code, message: error.message }, 409);
  }
  if (error instanceof StopNeedsConfirmationError) {
    return c.json(
      {
        code: error.code,
        message: error.message,
        details: {
          subSessionCount: error.subSessionCount,
          backgroundCommandCount: error.backgroundCommandCount,
        },
      },
      409,
    );
  }
  if (error instanceof SessionCommandIdempotencyError) {
    return c.json({ code: error.code, message: error.message }, 409);
  }
  if (error instanceof PersonalSessionInitiatorRequiredError) {
    return c.json({ code: error.code, message: error.message }, 403);
  }
  throw error;
}

function isToolPresentationRead(c: Context, auth: AccessGrantAuthorization): boolean {
  return !!externalActorContinuationForAuthorization(auth) && !hidesCreditUsage(c, auth.grant);
}

// Only the embedding server ties a saved review to a matched event. Ordinary
// browser and agent reads keep looking up a review by its approval id alone.
function presentationReviewTurnId(c: Context, auth: AccessGrantAuthorization) {
  if (!isToolPresentationRead(c, auth)) return undefined;
  return parseRequestQuery(
    z.object({ expectedTurnId: z.string().uuid().optional() }),
    c.req.query(),
    { status: 400, message: "Invalid review request" },
  ).expectedTurnId;
}

function compactSessionResponse(c: Context): boolean {
  c.header("Vary", "Accept", { append: true });
  return acceptsCompactSessionResponse(c);
}

/** Whether the client asked for the compact chat projection, without declaring
 * the Vary header; callers that respond must still call compactSessionResponse. */
function acceptsCompactSessionResponse(c: Context): boolean {
  return (c.req.header("accept") ?? "")
    .split(",")
    .some((value) => value.trim() === "application/json; opengeni-session=chat");
}

type EffectivePolicyContext = {
  workspaceServerIds: string[];
  workspaceDefaultServerIds: string[];
  /** The Codex session pointers by cutover disposition (see codex-session-pointers). */
  codexPointers: CodexSessionPointerProjection;
  toolsContext: Awaited<ReturnType<typeof workspaceSessionEffectiveToolsContext>> | undefined;
};

/**
 * Everything a Session response projection needs, loaded once for all the
 * sessions it returns. Every route that returns a Session projects it through
 * `sessionResponse` with this context.
 */
async function loadEffectivePolicyContext(
  deps: ApiRouteDeps,
  workspaceId: string,
  subjectId: string,
  sessions: readonly SessionWithoutSkills[],
  compact: boolean,
): Promise<EffectivePolicyContext> {
  // Both projections read the same workspace row; hydrate it once.
  const workspaceRead = requireWorkspace(deps.db, workspaceId);
  void workspaceRead.catch(() => undefined);
  const [policy, codexPointers, toolsContext] = await Promise.all([
    workspaceSessionToolPolicyContext(
      deps.db,
      workspaceId,
      deps.settings,
      subjectId,
      workspaceRead,
    ),
    loadCodexSessionPointerProjection(deps.db, workspaceId, sessions),
    compact
      ? undefined
      : workspaceSessionEffectiveToolsContext(
          deps,
          workspaceId,
          subjectId,
          sessions.map(sessionWithSkills),
          workspaceRead,
        ),
  ]);
  return { ...policy, codexPointers, toolsContext };
}

/** Only compact responses read a Session without its Skill folders. */
function sessionWithSkills(session: Session | SessionWithoutSkills): Session {
  if (!("skills" in session))
    throw new Error("A complete Session response requires the Session's Skill folders");
  return session;
}

/** The response projection of one Session: Codex pointers and effective tool policy. */
function sessionResponse(
  session: Session | SessionWithoutSkills,
  policy: EffectivePolicyContext,
): SessionChatResponse {
  // Preserve the public response for previously shipped clients. Current SDKs
  // explicitly request the compact projection on every request.
  if (policy.toolsContext) {
    return sessionWithEffectiveToolPolicy(
      policy.codexPointers(sessionWithSkills(session)),
      policy.workspaceServerIds,
      policy.workspaceDefaultServerIds,
      policy.toolsContext,
    );
  }
  // The compact policy is used by the composer. The full tool catalog belongs
  // only to /configuration; don't resolve it on every chat read or mutation.
  const { effectivePolicy } = resolveSessionToolPolicy({
    toolPolicy: session.toolPolicy,
    sessionTools: session.tools,
    availableMcpServerIds: [
      ...policy.workspaceServerIds,
      ...session.mcpServers.map((server) => server.id),
    ],
    defaultMcpServerIds: policy.workspaceDefaultServerIds,
  });
  return sessionChatResponse({
    ...policy.codexPointers(session),
    effectiveToolPolicy: effectivePolicy,
  });
}

async function withEffectivePolicy(
  deps: ApiRouteDeps,
  workspaceId: string,
  subjectId: string,
  session: Session,
  compact: boolean,
): Promise<SessionChatResponse> {
  const policy = await loadEffectivePolicyContext(deps, workspaceId, subjectId, [session], compact);
  return sessionResponse(session, policy);
}

type ChatLineageNode = Omit<LineageNode, "session" | "children"> & {
  session: SessionChatResponse;
  children: ChatLineageNode[];
};

function mapLineageNodes(
  nodes: LineageNodeWithoutSkills[],
  policy: EffectivePolicyContext,
): ChatLineageNode[] {
  return nodes.map((node) => ({
    ...node,
    session: sessionResponse(node.session, policy),
    children: mapLineageNodes(node.children, policy),
  }));
}
