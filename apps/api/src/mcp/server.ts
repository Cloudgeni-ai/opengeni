import {
  getSessionSystemUpdateById,
  getSessionMessageOutcomeEvent,
  setSessionTargetContext,
  getAttemptToolCatalog,
  createChannel,
  listChannels,
  getChannel,
  updateChannel,
  reorderChannels,
  deleteChannel,
  setSessionChannel,
} from "@opengeni/db";
import { createHash, randomUUID } from "node:crypto";
import {
  AGENT_LIST_CHATS_TOOL,
  assertGoalResumeAllowed,
  createGitHubPersonalEventSource,
  MissingPermissionRefusal,
  personalGitHubReader,
} from "@opengeni/core";
import { mintEnrollToken } from "../sandbox/enrollment";
import { registerSidebarLayoutTools } from "./sidebar-layout-tools";
import { enableMachineScreenControl, enrollmentAccess } from "../sandbox/screen-control";
import { registerAgentCallTools } from "./agent-call-tools";
import { registerNotificationTools } from "./notification-tools";
import { registerAgentSetupTools } from "./agent-setup-tools";
import { listEventSources as listSessionLinkEventSources } from "@opengeni/db";
import { getAppServerManifest } from "@opengeni/db";
import { appServerObjectKey, setupCardReader } from "@opengeni/contracts";
import { sessionLinkGitHubWakeTarget } from "../integrations/session-link-status";
import {
  registerSessionCoordinationTools,
  type SessionLinkWake,
} from "./session-coordination-tools";
import { excelAddinSetup, registerExcelTools } from "./excel-tools";
import {
  connectableIntegrationDefinitions,
  integrationDefinitionCardPostedMessage,
  integrationDefinitionSetupContext,
  integrationDefinitionSetup,
  chatToolSelectionIncludes,
} from "./integration-definition-capabilities";
import { capabilityAccountReadiness } from "./capability-account-readiness";
import {
  capabilityForSourceId,
  sourceConnector,
  type CapabilitySource,
} from "./capability-source-ids";
import { sessionChatUrl, withUserSetupCard, type UserSetupCardPost } from "./user-setup-card";
import {
  prepareWorkspaceArtifactUpload,
  prepareWorkspaceArtifactPublication,
  inlineAppSource,
  workspaceArtifactDownloads,
} from "../site-uploads";
import {
  sessionTargetContext,
  isSecretReferenceError,
  SetSessionTargetRequest,
  CreateScheduledTaskRequest,
  ScheduledTaskAgentConfigInput,
  ResourceRef,
  ToolRef,
  SessionMcpServerInput,
  CreateSessionRequest,
  GoalSpec,
  SessionGoalReportRequirements,
  SessionGoalReportDeliveries,
  boundSessionMcpText as capSessionDiscoveryText,
  compactSessionMcpListRow,
  sessionMcpIncludesRelatedWork,
  FIRST_PARTY_MCP_TOOL_NAMES,
  SESSION_EVENT_RAW_DELTA_TYPES,
  SessionEventLatestClass,
  SessionEventPayloadMode,
  SessionEventReadDirection,
  SessionEventReadMode,
  SessionEventResultMode,
  SessionEventSemanticClass,
  SessionEventType,
  stableJson,
  compactSessionEventResult,
  turnCompletedReply,
  sessionEventLatestClassToSemanticClass,
  SessionMcpCredentialUpdateInput,
  ToolAuthNeededPayload,
  capabilityCatalogItemIsTrustedForExposure,
  type AccessGrant,
  type CapabilityCatalogItem,
  type GitHubRepository,
  type FirstPartyMcpToolName,
  type SandboxBackend,
  Permission,
  type SessionAuthorizationOperation,
  type SessionAuthorizationActor,
  type SessionAuthorizationSurface,
  type Session,
  type WorkspaceMemoryPromptMode,
  type WorkspaceArtifactMutationResponse,
  type ScheduledTask,
  UpdateScheduledTaskRequest,
  normalizeWorkspaceArtifactSlug,
  WORKSPACE_ARTIFACT_HTML_MAX_UTF8_BYTES,
  WORKSPACE_ARTIFACT_REQUESTED_TOOLS_MAX,
  WORKSPACE_ARTIFACT_SOURCE_MAX_FILES,
  SESSION_GOAL_PROGRESS_MAX_BYTES,
  SESSION_GOAL_RATIONALE_MAX_BYTES,
  SESSION_GOAL_SUCCESS_CRITERIA_MAX_BYTES,
  SESSION_GOAL_TEXT_MAX_BYTES,
  SESSION_INSTRUCTIONS_MAX_CHARACTERS,
  AGENT_IDENTITY_MAX_CHARACTERS,
  SESSION_TITLE_MAX_CHARACTERS,
  sessionGoalUtf8Bytes,
  TASK_NOTE_LIST_DEFAULT_LIMIT,
  TASK_NOTE_LIST_MAX_LIMIT,
  TASK_NOTE_MAX_LIFETIME_DAYS,
  TASK_NOTE_REASON_MAX_BYTES,
  TASK_NOTE_TEXT_MAX_BYTES,
  WORK_CLAIM_CANONICAL_KEY_MAX_BYTES,
  WORK_CLAIM_DISPLAY_LABEL_MAX_BYTES,
  WORK_CLAIM_DISCOVERY_LIMIT,
  WORK_CLAIM_NAMESPACE_MAX_BYTES,
  WORK_CLAIM_VERSION_VALUE_MAX_BYTES,
  WORK_DISCOVERY_QUERY_MAX_CHARS,
  WORK_DISCOVERY_RECENT_HOURS_MAX,
  WorkClaimSubjectType,
  type WorkClaimSubjectFilter,
  type SessionStatus,
  SubmitHumanInputResponseRequest,
  FIRST_PARTY_MCP_CALLER_META_KEY,
  FIRST_PARTY_MCP_MODEL_CALL_ID_META_KEY,
  TOOL_DISCOVERY_CARD_META_KEY,
  firstPartyMcpToolAliasTarget,
  GOAL_SESSION_FAILED_RATIONALE,
  goalStoppedWithFailedChat,
} from "@opengeni/contracts";
import {
  SessionCreateConnectionSelectionUnavailableError,
  beginRigChangeVerificationAttempt,
  getSession,
  getSessionAgentMemoryState,
  getScheduledTaskRevisionAuthoritySubject,
  getSessionGoal,
  getSessionMcpMonitoringSummary,
  getSessionQueueSnapshot,
  getSessionQueueMonitoringSummary,
  getSessionTurn,
  getSessionTurnSurfaces,
  getSessionTurnMcpAccountBindings,
  getOrCreatePreferenceRegistrySnapshot,
  getPreferenceRegistryFullContent,
  listScheduledTaskRuns,
  listScheduledTasks,
  listSessionEventPage,
  appendTurnCapabilityCardOnce,
  withConnectionCardNotice,
  listOutstandingSessionSystemUpdates,
  listSessionDiscoverySummaries,
  getSandbox,
  authorizePersonalMachineForAttempt,
  listEnrollments,
  projectEffectiveControlForRelatedAccess,
  projectSessionForRelatedAccess,
  type SessionDiscoveryCursor,
  type SessionDiscoveryOrderBy,
  listRigs,
  listRigChangeMonitoringSummaries,
  listRigVersionMonitoringSummaries,
  listSocialPosts,
  recordAuditEvent,
  removeEnrollment,
  recordSyncedSocialPosts,
  getScheduledTaskIncludingDeleted,
  requireSession,
  requireWorkspace,
  type MemoryAgentScope,
  serializeEffectiveSessionControl,
  setSessionGoalStatusWithEvent,
  recordSessionGoalProgressWithEvent,
  waitForSessionInputWithEvent,
  SESSION_INPUT_WAIT_MAX_SECONDS,
  SESSION_INPUT_WAIT_MIN_SECONDS,
  updateSessionGoalWithEvent,
  upsertSessionGoalWithEvent,
  RigChangeTransitionError,
  createWorkspaceArtifact,
  getWorkspaceArtifact,
  getWorkspaceArtifactContentRef,
  listWorkspaceArtifacts,
  publishWorkspaceArtifactVersion,
  rollbackWorkspaceArtifact,
  setWorkspaceArtifactStatus,
  archiveTaskNote,
  createTaskNote,
  listTaskNotes,
  replaceTaskNote,
  TaskNoteRefusedError,
  releaseWorkClaim,
  upsertWorkClaim,
  acceptSessionHumanInputResponse,
  HumanInputResponseValidationError,
  getWorkspaceGrant,
  readTurnSenderAccess,
  getPersonalGitHubRepositorySelectionState,
} from "@opengeni/db";
import { appendAndPublishTurnEventsFenced, publishDurableSessionEvents } from "@opengeni/events";
import {
  allowedFirstPartyMcpToolsForSession,
  canonicalPublicOrigin,
  codemodeWorkspaceUrl,
  personalGitHubOffersWorkflowScope,
  resolveFirstPartyMcpToolPolicy,
  servedSandboxBackends,
  sandboxSizeOffered,
  type Settings,
} from "@opengeni/config";
import {
  createSignedState,
  GitHubAppConfigurationError,
  githubAppMissingSettings,
} from "@opengeni/github";
import {
  McpServer,
  type RegisteredTool,
  type ToolCallback,
} from "@modelcontextprotocol/sdk/server/mcp.js";
import type { AnySchema, ZodRawShapeCompat } from "@modelcontextprotocol/sdk/server/zod-compat.js";
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { HTTPException } from "hono/http-exception";
import * as z4 from "zod/v4";
import {
  AvatarInput,
  avatarFromToolInput,
  PROJECT_AVATAR_TOOL_GUIDANCE,
  SESSION_PROFILE_TOOL_GUIDANCE,
  projectAvatarFromToolInput,
  registerBotTemplateTools,
  sessionProfileToolInputShape,
  setSessionProfileFromTool,
} from "./session-profile-tools";
import { normalizeObjectSchema } from "@modelcontextprotocol/sdk/server/zod-compat.js";
import {
  ApiHttpError,
  scheduledTaskSyncHttpError,
  scheduledTaskTargetAccessHttpError,
} from "../http/api-error";
import { assertDescribedToolInput, contractToolInput } from "./contract-input";
import { registerSiteDataTools } from "./site-data-tools";
import { registerAppSyncTools } from "./app-sync-tools";
import { registerAppServerTools } from "./app-server-tools";
import { registerAppWebhookTools } from "./app-webhook-tools";
import { registerSitePublicationTools } from "./site-publication-tools";
import { registerAppPackageTools } from "./app-package-tools";
import { registerSiteSqlTools } from "./site-sql-tools";
import { siteSqlGatewayConfig } from "../site-sql/gateway";
import { resolveSiteAgentDataContext } from "../site-publishing/agent-data-tools";
import {
  resolveScheduledTaskCreateInput,
  SCHEDULED_TASK_TOOL_OMITTED_AGENT_CONFIG,
  scheduledTaskCreateToolInput as buildScheduledTaskCreateToolInput,
  scheduledTaskScheduleToolInput,
  scheduledTaskCreateToolValidation,
  scheduledTaskEventsToolInput,
  scheduledTaskOverlapPolicyToolInput,
  scheduledTaskAgentNameRefusal,
  scheduledTaskAgentNameToolInput,
  scheduledTaskUpdateToolValidation,
  withResolvedScheduledTaskAgent,
} from "./scheduled-task-input";
import { registerEventTools } from "./event-tools";
import {
  browserExtensionForAgents,
  browserExtensionSentence,
  connectedMachineCardReadyMessage,
  personConnectedMachines,
} from "./connected-machine-card";
import {
  exactAgentAttemptClaims,
  sessionFleetContextForCaller,
} from "../sandbox/agent-fleet-context";
import { editableArtifactActorForGrant } from "../routes/editable-artifacts";
import { readOnlySessionRefusal } from "../routes/session-history-imports";
import { vaultProviderRegistryFor } from "../routes/vault-providers";
import { registerKnowledgeEntryTools } from "./knowledge-entries";
import { registerMeetingTools } from "./meeting-tools";
import { registerSecretTools } from "./secret-tools";
import {
  attemptSecretWriteContext,
  prepareSecretAnswers,
  SecretAnswerRejectedError,
  splitSecretAnswers,
} from "../secret-answers";
import { isVaultError, vaultErrorFromDatabase } from "@opengeni/db";
import {
  FIRST_PARTY_TOOL_AUTHORIZATION,
  sandboxFilePublishProgressMessage,
  type FirstPartyToolAuthorization,
} from "@opengeni/contracts";
import {
  hasPermission,
  authorizedSocialConnectionsForGrant,
  buildCapabilityCatalog,
  CONNECTED_MACHINE_CAPABILITY_ID,
  EXCEL_ADDIN_CAPABILITY_ID,
  browserExtension,
  nativeConnectionCapabilityRecommendations,
  userSetupCardPayload,
  requireLiveAgentAttemptAuthorization,
  requireSessionAuthorization,
  requireSessionAuthorizationListScope,
  resolveWorkspaceCatalogSettings,
  SessionAuthorizationDeniedError,
  SessionAuthorizationUnavailableError,
  dispatchWithSessionAuthorizationReadReuse,
  searchCapabilityCatalogItems,
  connectedFirstCatalogMatchOrder,
  suggestCapabilityCatalogItems,
  connectionReconnectDay,
  connectionsNeedingReconnectFor,
  listConnectionsNeedingReconnect,
  listOwnConnectionMetadata,
  nangoBackendsFor,
  builtInIntegrationDuplicated,
  builtInIntegrationPolicyApplies,
  builtInIntegrationTurnedOffDetail,
  withoutBuiltInIntegrationDuplicates,
  nangoReplacedSocialProviders,
  type ConnectionNeedingReconnect,
  type ResolvedSessionAuthorization,
} from "@opengeni/core";
import {
  recordWorkspaceUsage,
  organizationPlanAllowsLargeSandbox,
  requireLimit,
  resolveScheduledTaskPreflightModel,
  workflowIdForSession,
} from "@opengeni/core";
import type { AccessGrantAuthorization, ApiRouteDeps } from "@opengeni/core";
import {
  githubBindingStatus,
  listWorkspaceGitHubInstallationBindings,
  githubRepositoryResourceRef,
  listWorkspaceGitHubRepositories,
} from "../github-access";
import {
  GITHUB_REPOSITORY_ATTACH_TOOL_NAME,
  attachApprovedSessionRepository,
} from "../session-repository-attach";
import { githubBrowserBaseUrl, githubBrowserGrantClaims } from "../github-browser-flow";
import {
  canonicalPersonalGitHubConnection,
  listPersonalGitHubConnections,
} from "../integrations/personal-github";
import {
  githubIdentitiesGuidance,
  GITHUB_APP_SETTINGS_GUIDANCE,
  githubSettingsUrl,
  personalGitHubConsoleBaseUrl,
  personalGitHubIdentityStatus,
  personalGitHubSetupProjection,
  resolvePersonalGitHubPerson,
  type PersonalGitHubIdentityStatus,
  type PersonalGitHubPerson,
} from "./github-identity-status";
import { PERSONAL_GITHUB_CAPABILITY_ID } from "@opengeni/contracts/personal-github";
import { connectionAccountLabel } from "@opengeni/contracts/connection-account-label";
import {
  canonicalMcpEndpointUrl,
  MICROSOFT_DYNAMICS_CAPABILITY_ID,
  MICROSOFT_DYNAMICS_CONNECTION_NAME,
  microsoftDynamicsEnvironmentAddress,
  microsoftDynamicsAddressProblem,
  microsoftDynamicsMcpEndpoint,
  microsoftDynamicsProductForMcpUrl,
  type MicrosoftDynamicsProduct,
} from "@opengeni/contracts/microsoft-dynamics";
import {
  capabilityConnectEndpoint,
  capabilityConnectInputs,
  type CapabilityConnectInput,
} from "@opengeni/contracts/capability-connect-inputs";

/**
 * How to show a card that asks the person for its connect-time inputs: the
 * card tool posts it, and the agent may fill in values the person already gave.
 */
function connectInputsCardDetail(
  capabilityId: string,
  inputs: readonly CapabilityConnectInput[],
): string {
  const asks = inputs.map((input) => input.label.toLowerCase()).join(" and ");
  const keys = inputs.map((input) => input.id).join(", ");
  return `Call capability_authorization_request with capabilityId ${capabilityId}: its card asks the person for the ${asks}, then signs them in. If they already gave it, also pass it in inputs (${keys}) to fill it in.`;
}

/** A catalog match's connect-time inputs, which its card asks the person for. */
function connectInputsOf(
  item: CapabilityCatalogItem,
  setup: CapabilitySetupProjection,
): { connectInputs?: { id: string; label: string }[] } {
  const inputs =
    setup.status === "authorization_required" && capabilityConnectInputs(item.surfaceType);
  return inputs ? { connectInputs: inputs.map(({ id, label }) => ({ id, label })) } : {};
}

/** How a Microsoft Dynamics environment is connected. */
const MICROSOFT_DYNAMICS_SETUP_DETAIL = `Each connection is one Dynamics environment. ${connectInputsCardDetail(MICROSOFT_DYNAMICS_CAPABILITY_ID, capabilityConnectInputs("microsoft_dynamics") ?? [])}`;

/** The workspace's own Dynamics environments: catalog entries for an exact environment endpoint. */
function microsoftDynamicsEnvironments(
  items: readonly CapabilityCatalogItem[],
): CapabilityCatalogItem[] {
  return items.filter((item) => {
    const url = item.mcpUrl ?? item.endpointUrl;
    return (
      item.kind === "mcp" &&
      !!url &&
      microsoftDynamicsProductForMcpUrl(url) !== null &&
      capabilityCatalogItemIsTrustedForExposure(item)
    );
  });
}

/**
 * The generic Microsoft Dynamics entry's setup once the workspace already has
 * environments: one this caller can use is ready, and one they can still
 * connect is offered by its own card, which needs no address. Null when there
 * are none, so the entry asks for the environment's address as before.
 */
function microsoftDynamicsSetupFromEnvironments(
  environments: readonly { item: CapabilityCatalogItem; setup: CapabilitySetupProjection }[],
): CapabilitySetupProjection | null {
  const describe = (list: typeof environments) =>
    list
      .map(({ item }) => {
        const address = microsoftDynamicsEnvironmentAddress(item.mcpUrl ?? item.endpointUrl ?? "");
        return `${item.name}${address ? ` (${address})` : ""}, capabilityId ${item.id}`;
      })
      .join("; ");
  const ready = environments.filter(({ setup }) => setup.status === "ready");
  if (ready.length > 0)
    return {
      status: "ready",
      action: null,
      detail: `Already connected and usable in this chat: ${describe(ready)}. Use its tools. Only for a different environment: ${MICROSOFT_DYNAMICS_SETUP_DETAIL}`,
    };
  const connectable = environments.filter(({ setup }) => setup.status === "authorization_required");
  if (connectable.length > 0)
    return {
      status: "authorization_required",
      action: "connect",
      detail: `This workspace already has ${describe(connectable)}. Call capability_authorization_request with ${connectable.length === 1 ? "this capabilityId" : "the capabilityId of the one the person means"}; its card signs them in without asking for the address. Only for a different environment: ${MICROSOFT_DYNAMICS_SETUP_DETAIL}`,
    };
  if (environments.length > 0)
    return {
      status: "authorization_required",
      action: "connect",
      detail: `This workspace already has ${describe(environments)}, but it is not usable in this chat: ${environments[0]!.setup.detail} Only for a different environment: ${MICROSOFT_DYNAMICS_SETUP_DETAIL}`,
    };
  return null;
}

/**
 * What a posted setup card means for the turn: the chat continues the request
 * once the person finishes it, so the agent doesn't ask them to report back.
 */
const SETUP_CARD_CONTINUES =
  "When the person who asked finishes it, you get an update and continue then, so don't ask them to tell you when they're done.";

/**
 * Why a Microsoft Dynamics address can't be connected here, in words the
 * agent can pass on, or null when it can. `product` is null when the address
 * is not a recognized Dynamics environment.
 */
function microsoftDynamicsSetupProblem(
  settings: ApiRouteDeps["settings"],
  product: MicrosoftDynamicsProduct | null,
  addressProblem: string | null = null,
): string | null {
  if (
    !settings.microsoftDynamicsClientId?.trim() ||
    !settings.microsoftDynamicsClientSecret?.trim()
  )
    return "Microsoft Dynamics isn't available on this Opengeni deployment yet. Nothing was posted; tell the person.";
  if (!product && addressProblem)
    return `${addressProblem} Nothing was posted; ask the person for that address, then call custom_mcp_setup_request again.`;
  if (!product)
    return "That isn't a Dynamics environment address. Ask the person to open Dynamics and copy the address bar (it looks like https://contoso.crm4.dynamics.com), or find Environment URL in the Power Platform admin center, then call custom_mcp_setup_request again.";
  return null;
}

/**
 * A Microsoft-hosted Dynamics or Power Platform page that is not itself an
 * environment address (for example apps.powerapps.com or home.dynamics.com).
 * Third-party Dynamics MCP servers live elsewhere and stay ordinary servers.
 */
function looksLikeMicrosoftDynamicsPage(address: string): boolean {
  try {
    const host = new URL(address).hostname.toLowerCase();
    return /(^|\.)(dynamics\.com|powerapps\.com|microsoftdynamics\.us|microsoftdynamics\.de|dynamics\.cn|appsplatform\.us)$/.test(
      host,
    );
  } catch {
    return false;
  }
}
import {
  changeWorkspaceFileVisibility,
  codemodeCallExecutionMachine,
  publishSandboxFileArtifact,
  SANDBOX_FILE_PUBLISH_TOOL_WAIT_MS,
} from "../sandbox-file-artifacts";
import { changeSiteAudienceForAgent } from "../site-audience-change";
import {
  projectWorkspaceArtifactDetailProvenance,
  projectWorkspaceArtifactMutationProvenance,
  projectWorkspaceArtifactVersionProvenance,
  redactWorkspaceArtifactListProvenance,
} from "../workspace-artifact-provenance";
import {
  assertSocialConnectionProvider,
  socialMentionsLive,
  socialOwnPostsLive,
  socialPostReply,
  socialSearchLive,
  socialThreadLive,
} from "../integrations/social-api";
import {
  promoteVerifiedDefinitionEditChangeForApi,
  proposeRigChangeForApi,
  requireRigChangeForApi,
  requireRigForApi,
} from "@opengeni/core";
import {
  type ScheduledTaskRestoreState,
  createValidatedScheduledTask,
  eventTriggersEnabled,
  manualScheduledTaskTriggerUsageKey,
  manualScheduledTaskTriggerWorkflowId,
  scheduledTaskForGrant,
  pauseScheduledTaskAsAdmin,
  pausePrivateScheduledTaskAsAdmin,
  resumeScheduledTaskAsAdmin,
  scheduledTaskTogglesAsAdmin,
  scheduledTaskFinishedOnce,
  requirePausableScheduledTask,
  requireVisibleScheduledTask,
  scheduledTaskAccess,
  scheduledTaskViewerForGrant,
  eventSourceAccess as sessionLinkEventSourceAccess,
  siteViewerForGrant,
  resolveNewSiteAudience,
  resolveNewProjectAudience,
  projectSourceSessionId,
  scheduledTaskRunForGrant,
  scheduledTaskToolsProvided,
  scheduledTaskTriggerToken,
  ScheduledTaskSyncError,
  syncCreatedScheduledTask,
  syncUpdatedScheduledTask,
  validateScheduledTaskMachineTarget,
  validateScheduledTaskTarget,
  updateScheduledTaskForApi,
  triggerScheduledTaskForGrant,
  manualScheduledTaskTriggerBillingOrigin,
  validatedScheduledTaskUpdate,
  withScheduledTaskEvents,
  withScheduledTaskRunEventOccurrences,
  scheduledTaskViewerSubjectForGrant,
} from "@opengeni/core";
import {
  acceptSessionUserMessageWithOutcome,
  controlAgentSessionWorkstream,
  controlHumanSessionWorkstreamWithOutcome,
  createSessionForRequestWithOutcome,
  SessionSpawnDeniedError,
  sessionSpawnDenialEnvelope,
  sendAgentSessionMessage,
  steerAgentSession,
  setSessionModel,
  sessionWithEffectiveToolPolicy,
  workspaceSessionEffectiveToolsContext,
  workspaceSessionToolPolicyContext,
  type AgentSessionCommandContext,
} from "@opengeni/core";
import {
  fleetAgentNotice,
  listFleet,
  provisionSandbox,
  connectedMachineCommandBaseUrl,
  runOnSandbox,
  createRunOnSecretResolver,
  createSessionCredentialEnvironment,
  swapActiveSandbox,
  type FleetContext,
  type FleetServices,
  type RunOnOp,
} from "@opengeni/core";
import {
  getSessionBackgroundCommand,
  parseCommandOutputCursor,
  readSessionBackgroundCommandOutput,
  COMMAND_OUTPUT_MAX_BYTES,
} from "@opengeni/db/session-background-commands";
import {
  readCommandWithWait,
  readCommandsWithWait,
  COMMAND_READ_DEFAULT_SECONDS,
  COMMAND_READ_MAX_WAIT_SECONDS,
  COMMAND_WAIT_DEFAULT_SECONDS,
  COMMAND_WAIT_MAX_COMMANDS,
} from "./command-read";
import {
  ToolRefusal,
  ToolArgumentError,
  isToolRefusal,
  isVaultRefusalCode,
  markToolRefusal,
} from "./tool-refusal";
import { FirstPartyMcpServer, taskNoteRefusalResult } from "./database-tool-failure";
import type { Observability } from "@opengeni/observability";
import {
  boundSessionEventCompactResult,
  boundSessionEventMcpPage,
  boundSessionDetailMcp,
  boundSessionCompactDetailMcp,
  boundRigDetailMcp,
  SESSION_EVENT_MCP_MAX_BYTES,
} from "./session-view";
import { completeChildReadSequences } from "./child-read-evidence";
import {
  sessionEventAuditSelectorMessage,
  addUnknownSessionEventTypeIssues,
  unknownSessionEventTypeMessage,
} from "./session-event-errors";
import {
  decodeSessionEventSearchCursor,
  encodeSessionEventSearchCursor,
} from "./session-event-search";
import {
  acknowledgeConsumedChildEvents,
  hasPendingSteerForTurn,
  listOutstandingSessionSystemUpdatesForAttempt,
  recordConsumedChildAnswers,
} from "@opengeni/db";
import {
  SESSION_WAIT_COMPLETION_EVENT_TYPES,
  SESSION_WAIT_DEFAULT_SECONDS,
  SESSION_WAIT_EVENT_TYPES,
  SESSION_WAIT_EVENTS_PER_TARGET,
  SESSION_WAIT_MAX_SECONDS,
  SESSION_WAIT_MAX_TARGETS,
  sessionWaitChangeEventMatches,
  sessionWaitCompletionEventMatches,
  waitForSessionChanges,
  withOwnPendingUpdateKinds,
  type SessionWaitResult,
} from "./session-wait";
import {
  agentSessionInputReceipt,
  mcpMutationReceipt,
  operatorSessionInputSummary,
  sessionControlMutationReceipt,
  sessionMessageStatusSummary,
  sessionCreateMutationReceipt,
} from "./receipts";
import {
  boundScheduledTaskDetailMcp,
  boundScheduledTaskMcpPage,
  scheduledTaskMcpSummary,
  scheduledTaskPromptPage,
} from "./scheduled-task-view";
import { ensureSessionGroupReady as ensureViewerSessionGroupReady } from "../sandbox/viewer";
import {
  createOpenGeniSlackBotClient,
  prepareSlackBotPost,
  requireReadableSlackBotConversation,
  resolveSlackBotConnectionForTool,
  sendSlackBotPost,
  slackBotToolsAvailable,
  type OpenGeniSlackBotClient,
} from "../integrations/slack-bot";
import { uploadSlackTaskFile } from "../integrations/slack-task-file-upload";
import {
  handOffSlackAgentChat,
  suggestSlackAgentForChat,
  listSlackAgentChatsForSession,
} from "../integrations/slack-interactions";
import {
  proposeSlackAgentFromChat,
  CARD_INSTRUCTIONS_MAX_CHARS,
  SLACK_AGENT_PROPOSE_TOOL_DESCRIPTION,
} from "../integrations/slack-agent-proposals";
import {
  marketplacePluginCapabilityItem,
  marketplacePluginCapabilityItems,
  mcpConnectionEndpointKey,
  pluginCapabilitySetup,
  pluginMcpEndpointKeys,
} from "../integrations/marketplace-plugin-catalog";
import { createFikenClient, resolveFikenConnectionForTool } from "../integrations/fiken";
import {
  allowanceExhaustedMessage,
  parseAllowanceExhaustedRefusal,
} from "@opengeni/contracts/allowance-refusal";
import {
  deploymentCannotConnect,
  inChatCapabilitySetup,
} from "@opengeni/contracts/personal-integration-setup";
import {
  readOrganizationIntegrationPolicyForServing,
  withOrganizationIntegrationPolicyFence,
} from "@opengeni/db/organization-integration-policy";
import { registerEditableArtifactAgentTools } from "./editable-artifacts";
import { mergeGitConfigEnvironment, mintSandboxCodemodeToken } from "@opengeni/runtime/sandbox";
import { personalGitExecEnvironmentForAttempt } from "@opengeni/core/git-credentials";
import { deleteScheduledTaskWithDurableCleanup } from "../scheduled-task-deletion";
import { scheduleTimeZoneFacts, withAgentScheduleTimeZone } from "../scheduled-task-time-zone";
import { observeWorkDiscovery, summarizeWorkDiscoveryRows } from "../work-discovery-observability";
import { orchestrationFailureDiagnostic } from "./orchestration-failure-diagnostic";
import { loadCodexSessionPointerProjection } from "../codex-session-pointers";
import {
  afterSiteArtifactMutation,
  requireSiteVersionPublishOpen,
} from "../site-publishing/service";
import { sitePlatformBrakeToolRefusal } from "../site-publishing/platform-usage";
import { SITE_PAGE_HEAVY_BYTES, withSitePageSizeWarnings } from "../site-publishing/page-size";
import { withSitePageScriptWarnings } from "../site-publishing/page-scripts";

import {
  createSessionAdminReach,
  registerSessionAdminAccessTools,
  type SessionAdminAccessDispatch,
  type SessionAdminReach,
} from "./session-admin-access-tools";
import {
  reachSessionInOtherWorkspace,
  sessionToolDenialHint,
  workspaceIdToolInput,
  type OtherWorkspaceSessionTool,
} from "./session-other-workspace";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  agentRefToolInput,
  delegatedChatHasListChatsTool,
  delegatedChatInstructions,
  resolveDelegationAgent,
  delegationAgentSubject,
} from "../agent-delegation";
import { errorMessage } from "@opengeni/contracts/values";

export type McpServerOptions = {
  // Origin of the HTTP request that reached the MCP route. Browser-oriented
  // tools use it only when no configured public base URL is available.
  requestOrigin?: string | null;
  /** @deprecated Ignored compatibility input since Knowledge replaced agent Memory. */
  workspaceMemoryEnabled?: boolean | undefined;
  /** @deprecated Ignored compatibility input since Knowledge replaced agent Memory. */
  workspaceMemoryPromptMode?: WorkspaceMemoryPromptMode | undefined;
  /** @deprecated Ignored compatibility input; Knowledge resolves scope at execution. */
  sessionMemory?: MemoryAgentScope | null | undefined;
  /**
   * Set by the route for a bound session: how app actions reach the API, and
   * the facts that list the app-action tools. A session a person started lists
   * them when selected (fixed for the session's life); one with full access
   * lists them whatever its selection, as before. Each call checks, live, as
   * whom it runs and whether a change was confirmed.
   */
  appActions?:
    | { access: SessionAdminAccessDispatch; startedByPerson: boolean; fullAccess: boolean }
    | null
    | undefined;
  /**
   * Whether the workspace has an Opengeni Slack bot available, resolved by the
   * route with `resolveSlackBotToolAvailability`. `false` leaves every
   * `slack_bot_*` tool unlisted; omitted keeps them listed.
   */
  slackBotAvailable?: boolean | undefined;
  /**
   * The bound session is a ready-made agent's guided setup chat, resolved by
   * the route (`readyMadeAgentSetup`). Only such a chat lists
   * `agent_setup_plan_save`; omitted, it isn't.
   */
  setupChat?: boolean | undefined;
  /**
   * Native social providers a Nango-backed integration currently serves
   * (docs/nango.md). Their provider tools are not listed; calls are refused
   * either way.
   */
  nangoReplacedSocialProviders?: ReadonlySet<string> | undefined;
  /**
   * The caller's resolved authorization, set by the routes. First-party tools
   * use it only to prove organization powers that a chat or schedule they
   * create gives its agent; absent, such powers are refused.
   */
  organizationAuthority?: AccessGrantAuthorization | undefined;
};

/**
 * Whether this grant could list any `slack_bot_*` tool at all: they need
 * `connections:read`, and a session lists only what its signed selection holds.
 * Lets the route skip the availability read when its answer changes nothing.
 */
export function grantMayListSlackBotTools(grant: AccessGrant): boolean {
  if (!hasPermission(grant.permissions, "connections:read")) return false;
  if (typeof grant.metadata?.["sessionId"] !== "string") return true;
  const selection = grant.metadata?.["firstPartyMcpTools"];
  return (
    Array.isArray(selection) &&
    selection.some((name) => typeof name === "string" && name.startsWith("slack_bot_"))
  );
}

/**
 * The `slackBotAvailable` fact for one first-party MCP surface. The bot tools
 * are offered only where a bot is installed or shared, like other tools that
 * are listed only when what they act on exists; selection still decides which
 * of them a session holds.
 */
export async function resolveSlackBotToolAvailability(
  db: ApiRouteDeps["db"],
  grant: AccessGrant,
): Promise<boolean> {
  if (!grantMayListSlackBotTools(grant)) return false;
  return await slackBotToolsAvailable(db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
  });
}

/**
 * Whether one JSON-RPC message's answer depends on the bot tools being
 * registered: a tool listing, or a call of a `slack_bot_*` tool. Other calls
 * answer the same either way, so the route skips the availability read.
 */
export function mcpMessageNeedsSlackBotAvailability(message: unknown): boolean {
  if (!message || typeof message !== "object" || Array.isArray(message)) return false;
  const { method, params } = message as { method?: unknown; params?: unknown };
  if (method === "tools/list") return true;
  if (method !== "tools/call") return false;
  const name =
    params && typeof params === "object" ? (params as { name?: unknown }).name : undefined;
  return typeof name === "string" && name.startsWith("slack_bot_");
}

const ORCHESTRATION_FAILURE_CODE_MAX_LENGTH = 128;
// A person's message to a session on someone else's personal machine waits
// for that machine's owner; said on the receipt of a sent or steered message.
const WAITS_FOR_MACHINE_OWNER_WARNING =
  "The session runs on another person's personal machine, so this message waits for its owner instead of running. Their next message brings it to their agent, or it runs once the session moves to a machine you may use.";
const ORCHESTRATION_FAILURE_MESSAGE_MAX_UTF8_BYTES = 1_024;
// Keep pathological raw MCP payloads away from Unicode normalization while
// leaving the shared DB normalizer authoritative for the exact post-NFKC
// code-point limit. The multiplier admits supplementary-plane characters,
// decomposed forms, and ordinary whitespace folding without reopening the
// API-wide request-body ceiling for this 200-code-point field.
const MCP_DISCOVERY_QUERY_MAX_UTF16_CODE_UNITS = WORK_DISCOVERY_QUERY_MAX_CHARS * 8;

type OrchestrationToolName = "session_create" | "session_queue_message" | "session_steer";

function boundedOrchestrationFailureMessage(value: string): string {
  const normalized = value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  if (!normalized) return "The workspace could not complete the request.";
  const encoded = new TextEncoder().encode(normalized);
  if (encoded.byteLength <= ORCHESTRATION_FAILURE_MESSAGE_MAX_UTF8_BYTES) return normalized;
  let end = ORCHESTRATION_FAILURE_MESSAGE_MAX_UTF8_BYTES;
  while (end > 0 && (encoded[end]! & 0xc0) === 0x80) end -= 1;
  return new TextDecoder().decode(encoded.slice(0, end)).trim();
}

function orchestrationFailureCode(tool: OrchestrationToolName, error: HTTPException): string {
  const suffix =
    error.status === 401
      ? "unauthenticated"
      : error.status === 403
        ? "forbidden"
        : error.status === 404
          ? "not_found"
          : error.status === 409
            ? "conflict"
            : error.status === 429
              ? "limit_exceeded"
              : error.status >= 500
                ? "unavailable"
                : "rejected";
  return `${tool}_${suffix}`.slice(0, ORCHESTRATION_FAILURE_CODE_MAX_LENGTH);
}

function agentDelegationFailureResult(code: string, message: string) {
  const envelope = { error: { code, message: boundedOrchestrationFailureMessage(message) } };
  return markToolRefusal({
    content: [{ type: "text" as const, text: JSON.stringify(envelope, null, 2) }],
    structuredContent: envelope,
    isError: true as const,
  });
}

function sessionCreateValidationFailureResult(error: z4.ZodError) {
  // Only call with issues from the raw request preflight, never downstream errors.
  // Paths may contain caller-controlled record keys, and custom issue messages
  // may contain values. Only publish canonical field names and fixed type labels.
  const details = error.issues.slice(0, 5).map((issue) => {
    const [field, goalField] = issue.path;
    let path =
      typeof field === "string" && Object.hasOwn(CreateSessionRequest.out.shape, field)
        ? field
        : "request";
    if (
      field === "goal" &&
      typeof goalField === "string" &&
      Object.hasOwn(GoalSpec.shape, goalField)
    ) {
      path += `.${goalField}`;
    }
    const expected =
      issue.code === "invalid_type" &&
      ["string", "number", "boolean", "object", "array", "int"].includes(issue.expected)
        ? `expected ${issue.expected === "int" ? "integer" : issue.expected}`
        : "failed schema validation";
    return `${path} ${expected}`;
  });
  const envelope = {
    error: {
      code: "session_create_invalid_request",
      message: boundedOrchestrationFailureMessage(
        `Invalid session create request: ${details.join("; ") || "request failed schema validation"}${error.issues.length > 5 ? "; additional fields failed validation" : ""}.`,
      ),
    },
  };
  return markToolRefusal({
    content: [{ type: "text" as const, text: JSON.stringify(envelope, null, 2) }],
    structuredContent: envelope,
    isError: true as const,
  });
}

export function orchestrationFailureEnvelope(
  tool: OrchestrationToolName,
  error: unknown,
  // How a chat in another workspace is reached; added to a not-found-or-denied
  // answer without saying whether the chat exists anywhere.
  denialHint?: string,
) {
  if (
    tool === "session_create" &&
    error instanceof SessionCreateConnectionSelectionUnavailableError
  ) {
    return {
      error: {
        code: "session_create_connection_selection_unavailable",
        message: error.message,
        retryable: false,
      },
    };
  }
  // An archived or imported session is read-only: say so, so the calling agent
  // starts a new session instead of retrying.
  const readOnly = readOnlySessionRefusal(error);
  if (readOnly) {
    return {
      error: {
        code: `${tool}_session_read_only`,
        message: readOnly.message,
        reason: readOnly.code,
        retryable: false,
      },
    };
  }
  const allowance =
    (error instanceof HTTPException ? parseAllowanceExhaustedRefusal(error.cause) : null) ??
    parseAllowanceExhaustedRefusal(error);
  if (allowance) {
    return {
      error: { ...allowance, message: allowanceExhaustedMessage(allowance), retryable: false },
    };
  }
  if (error instanceof SessionSpawnDeniedError) {
    const denial = sessionSpawnDenialEnvelope(error);
    return {
      error: {
        ...denial.error,
        message: boundedOrchestrationFailureMessage(denial.error.message),
      },
    };
  }
  if (error instanceof HTTPException) {
    return {
      error: {
        code: orchestrationFailureCode(tool, error),
        message:
          error.status >= 500
            ? "The workspace is temporarily unavailable — retry."
            : boundedOrchestrationFailureMessage(error.message),
        // The plain sentence doesn't name the permission; keep it machine-readable.
        ...(error instanceof MissingPermissionRefusal ? { permission: error.permission } : {}),
      },
    };
  }
  if (error instanceof SessionAuthorizationDeniedError) {
    return {
      error: {
        code: `${tool}_not_found_or_denied`,
        message:
          denialHint && (error.reason === "not_found" || error.reason === "forbidden")
            ? `Session not found or access denied. ${denialHint}`
            : "Session not found or access denied.",
      },
    };
  }
  if (error instanceof SessionAuthorizationUnavailableError) {
    return {
      error: {
        code: `${tool}_authorization_unavailable`,
        message: "Session authorization is temporarily unavailable — retry.",
      },
    };
  }
  const typedCode =
    error && typeof error === "object" && "code" in error
      ? (error as { code?: unknown }).code
      : null;
  const knownFailure =
    typedCode === "CALLER_STALE"
      ? ["caller_stale", "The calling session no longer owns this attempt."]
      : typedCode === "CALLER_INTERRUPTED"
        ? ["caller_interrupted", "The calling session was interrupted before delivery."]
        : typedCode === "TARGET_NOT_VERTICAL"
          ? ["target_not_vertical", "The calling agent cannot act on that session."]
          : typedCode === "PERSONAL_MACHINE_OWNER_REQUIRED"
            ? [
                "personal_machine_owner_required",
                "That session runs on another person's personal machine, so only its owner can steer it. Nothing was applied.",
              ]
            : typedCode === "CONTROL_CHANGED"
              ? ["conflict", "The target session control state changed; refresh and retry."]
              : typedCode === "IDEMPOTENCY_KEY_REUSED"
                ? ["idempotency_key_reused", "The idempotency key was reused with different input."]
                : typedCode === "WORKSPACE_CONTROL_BUSY"
                  ? [
                      "workspace_busy",
                      "The workspace is busy applying other session commands; nothing was applied. Retry the same call shortly.",
                    ]
                  : null;
  if (knownFailure) {
    return {
      error: {
        code: `${tool}_${knownFailure[0]}`,
        message: knownFailure[1],
      },
    };
  }
  return {
    error: {
      code: `${tool}_failed`,
      message: "The workspace could not complete the request.",
    },
  };
}

function orchestrationFailureResult(
  tool: OrchestrationToolName,
  error: unknown,
  deps: ApiRouteDeps,
  grant: AccessGrant,
  denialHint?: string,
) {
  const envelope = orchestrationFailureEnvelope(tool, error, denialHint);
  let result: Record<string, unknown> = envelope;
  if (envelope.error.code === `${tool}_failed` || envelope.error.code === `${tool}_unavailable`) {
    try {
      result = {
        error: {
          ...envelope.error,
          ...orchestrationFailureDiagnostic(deps, tool, error, exactAgentAttemptClaims(grant)),
        },
      };
    } catch {
      // Diagnostic construction must never replace the original tool outcome.
    }
  }
  const failure = {
    content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }],
    structuredContent: result,
    isError: true as const,
  };
  return isToolRefusal(error) ? markToolRefusal(failure) : failure;
}

const FIRST_PARTY_MCP_TOOL_NAME_SET = new Set<string>(FIRST_PARTY_MCP_TOOL_NAMES);
// Tool names whose input passed `assertDescribedToolInput` in this process.
// The check is about code structure, which cannot change while the process
// runs, so converting every input to JSON Schema per request only re-proves it.
const DESCRIBED_TOOL_INPUTS = new Set<string>();

/**
 * Build a caller-independent tool input once per process. Zod construction and
 * JSON Schema conversion are a large part of building the per-request server.
 */
function staticToolInput<T>(build: () => T): () => T {
  let value: T | undefined;
  return () => (value ??= build());
}

const scheduledTaskCreateToolProjections = {
  withEvents: staticToolInput(() => buildScheduledTaskCreateToolInput({ events: true })),
  withoutEvents: staticToolInput(() => buildScheduledTaskCreateToolInput({ events: false })),
};
const scheduledTaskCreateToolProjection = (events: boolean) =>
  events
    ? scheduledTaskCreateToolProjections.withEvents()
    : scheduledTaskCreateToolProjections.withoutEvents();

const buildScheduledTaskUpdateToolInput = (events: boolean) =>
  contractToolInput(
    z4
      .object({
        ...UpdateScheduledTaskRequest.out.shape,
        id: z4.string().uuid(),
        schedule: scheduledTaskScheduleToolInput().optional(),
        overlapPolicy: scheduledTaskOverlapPolicyToolInput(),
        action: CreateScheduledTaskRequest.options[1].out.shape.action.optional(),
        agentConfig: z4
          .object(ScheduledTaskAgentConfigInput.shape)
          .omit(SCHEDULED_TASK_TOOL_OMITTED_AGENT_CONFIG)
          .strict()
          .optional(),
        agentConfigPatch: z4
          .object({
            ...UpdateScheduledTaskRequest.out.shape.agentConfigPatch.unwrap().shape,
            agentName: scheduledTaskAgentNameToolInput(),
          })
          .strict()
          .optional()
          .describe(
            "Change prompt, model, reasoningEffort or the agent (agentName or agentId; null removes it) without replacing agentConfig.",
          ),
        ...(events ? { events: scheduledTaskEventsToolInput() } : {}),
      })
      // Only a person pins connector accounts; agents never do.
      .omit({
        agentLearning: true,
        connectionAuthorities: true,
        pinnedAccounts: true,
        pinnedAccountsRequired: true,
        ...(events ? {} : { events: true as const }),
      })
      .strict(),
    scheduledTaskUpdateToolValidation(),
  );
const scheduledTaskUpdateToolInputs = {
  withEvents: staticToolInput(() => buildScheduledTaskUpdateToolInput(true)),
  withoutEvents: staticToolInput(() => buildScheduledTaskUpdateToolInput(false)),
};
const scheduledTaskUpdateToolInput = (events: boolean) =>
  events
    ? scheduledTaskUpdateToolInputs.withEvents()
    : scheduledTaskUpdateToolInputs.withoutEvents();

const sessionCreateToolInputs = new Map<string, ReturnType<typeof buildSessionCreateToolInput>>();

/** Whether a child on `backend` (omitted: the deployment's) can be large. */
function largeSandboxOfferedFor(settings: Settings, backend: SandboxBackend | undefined): boolean {
  const chosen = backend ?? settings.sandboxBackend;
  return sandboxSizeOffered(
    settings,
    chosen === "selfhosted" ? settings.sandboxBackend : chosen,
    "large",
  );
}

/** Distinct selections are few; cache each built contract for reuse. */
function sessionCreateToolInput(
  allowedTools: readonly FirstPartyMcpToolName[],
  servedBackends: readonly SandboxBackend[],
  personalGitHub = false,
  largeSandbox = false,
) {
  const key = `${allowedTools.join(",")}|${servedBackends.join(",")}|${personalGitHub}|${largeSandbox}`;
  let input = sessionCreateToolInputs.get(key);
  if (!input) {
    if (sessionCreateToolInputs.size >= 256) sessionCreateToolInputs.clear();
    input = buildSessionCreateToolInput(allowedTools, servedBackends, personalGitHub, largeSandbox);
    sessionCreateToolInputs.set(key, input);
  }
  return input;
}

function buildSessionCreateToolInput(
  allowedTools: readonly FirstPartyMcpToolName[],
  servedBackends: readonly SandboxBackend[],
  personalGitHub = false,
  // Offered only where the deployment has a large sandbox size.
  largeSandbox = false,
) {
  const capabilityToggle = z4.boolean().optional();
  const sessionCreateAgentInput = z4
    .object({
      capabilities: z4
        .union([
          z4.enum(["all", "none"]),
          z4
            .object({
              from: z4.enum(["all", "none"]),
              webSearch: capabilityToggle,
              humanInput: capabilityToggle,
              skills: z4
                .union([z4.literal("read"), z4.literal("manage"), z4.literal(false)])
                .optional(),
              goals: capabilityToggle,
              subagents: capabilityToggle,
              knowledge: capabilityToggle,
              schedules: capabilityToggle,
              artifacts: capabilityToggle,
              browser: capabilityToggle,
              media: capabilityToggle,
              workspaceFiles: capabilityToggle,
              workspaceConnectors: capabilityToggle,
              workspaceAdmin: capabilityToggle,
            })
            .strict(),
        ])
        .optional(),
      identity: z4.string().min(1).max(AGENT_IDENTITY_MAX_CHARACTERS).nullable().optional(),
      instructions: z4.string().min(1).max(SESSION_INSTRUCTIONS_MAX_CHARACTERS).optional(),
      renderer: z4.enum(["opengeni", "markdown"]).optional(),
    })
    .strict()
    .optional()
    .describe(
      "Optional agent configuration for the child. Omit to inherit this session's. capabilities 'all' means everything this session has; 'none' keeps only essentials; an object starts from one and switches capabilities off (or back on within this session's own set). A child may only narrow: enabling a capability this session lacks is rejected. For a worker that must not start, message, or follow other sessions, use agent: { capabilities: { from: 'all', subagents: false } } and omit firstPartyMcpTools. This keeps the parent's other capabilities and tool selections; the worker's final answer still reaches its parent automatically.",
    );
  const sessionCreateInput = z4
    .object({
      initialMessage: z4.string().min(1),
      projectId: z4
        .string()
        .uuid()
        .nullable()
        .optional()
        .describe(
          "Workspace project to file the new session into. Omit for existing default behavior; does not change runtime or visibility.",
        ),
      title: z4
        .string()
        .min(1)
        .max(SESSION_TITLE_MAX_CHARACTERS)
        .optional()
        .describe(
          "Concise semantic title for the child session. Omit only when the delegated goal or initial message already provides a suitable title, a sensitive-safe bounded fallback is derived from that text.",
        ),
      instructions: z4.string().min(1).max(SESSION_INSTRUCTIONS_MAX_CHARACTERS).optional(),
      goal: GoalSpec.optional(),
      resources: z4
        .array(ResourceRef)
        .optional()
        .describe(
          `Omit to inherit parent repositories only. Files are never inherited automatically; explicitly include file resources to attach them. An empty array inherits no resources.${
            personalGitHub
              ? ' For a repository as the person, give uri, ref and connectionType "github_personal"; the rest comes from this turn\'s Your GitHub access.'
              : ""
          }`,
        ),
      tools: z4.array(ToolRef).optional(),
      mcpServers: z4.array(SessionMcpServerInput).optional(),
      rigId: z4.string().uuid().optional(),
      model: z4
        .string()
        .min(1)
        .optional()
        .describe(
          "Model for the worker. Omit to inherit the exact calling turn's model, including its Codex subscription billing path.",
        ),
      reasoningEffort: CreateSessionRequest.out.shape.reasoningEffort.describe(
        "Omit to inherit the exact calling turn's reasoning effort.",
      ),
      latencyMode: CreateSessionRequest.out.shape.latencyMode.describe(
        "Omit for standard latency, even when model and reasoning are inherited. Fast, priority or ultrafast must be selected explicitly and supported by the model.",
      ),
      // Advertise only the backends this deployment serves; core rejects any
      // other value at create (sandboxBackendServed).
      sandboxBackend: z4.enum(servedBackends as [SandboxBackend, ...SandboxBackend[]]).optional(),
      // Model-only structural coupling: workingDir cannot exist without a
      // targetSandboxId because both live inside one optional object. The
      // handler maps this back to the stable public REST/SDK request fields.
      machineTarget: z4
        .object({
          targetSandboxId: z4.string().uuid(),
          workingDir: z4.string().optional(),
        })
        .strict()
        .optional(),
      metadata: z4.record(z4.string(), z4.unknown()).optional(),
      idempotencyKey: z4.string().min(1).max(200).optional(),
      firstPartyMcpPermissions: z4
        .array(Permission)
        .optional()
        .describe(
          "Optional first-party capability set for the child. Omit to inherit this session's effective permissions. An explicit set may only narrow capabilities held by this session. A goal-bearing child requires goals:manage in the resulting set; creation fails rather than adding it implicitly.",
        ),
      firstPartyMcpTools: z4
        .array(
          allowedTools.length
            ? z4.enum(allowedTools as [FirstPartyMcpToolName, ...FirstPartyMcpToolName[]])
            : z4.never(),
        )
        .optional()
        .describe(
          "Exact model-visible first-party tool selection for the child. Omit it in almost every case: omission inherits this session's effective selection, which is what workers normally need. The allowed values are exactly the tools this session holds that a child may keep. An explicit array replaces the entire inherited selection, including browser, computer, and scheduling tools; it is not an additions list. Do not construct a partial list merely because a worker has a specialist role or bounded task. For a worker that must not coordinate other sessions, prefer agent.capabilities with from: 'all' and subagents: false. Use an explicit array only for deliberate per-tool restrictions. A tool outside the allowed values is rejected, and [] selects no tools from this server. This does not grant permissions.",
        ),
      // The child's agent-access scope and end-user label are never model
      // choices: it inherits this session's exactly. Only the Memory
      // selector may be narrowed here (workspace > user > off).
      memoryScope: z4
        .enum(["workspace", "user", "off"])
        .optional()
        .describe(
          "Optional Memory selector for the child. Omit to inherit this session's selector. An explicit value may only narrow it (workspace > user > off); off gives the child no Memory tools. Use task notes for task-local findings.",
        ),
      // Omission is the ordinary safe sharing path. Literal "shared" remains
      // available to advanced REST/SDK callers but is intentionally absent
      // from the model surface because it turns compatibility drift into a
      // deterministic failure instead of the omission path's safe own-box fallback.
      sandbox: z4.union([z4.literal("new"), z4.object({ groupId: z4.string().uuid() })]).optional(),
      ...(largeSandbox
        ? {
            sandboxSize: z4
              .literal("large")
              .optional()
              .describe(
                "A larger sandbox (more memory and processors) for heavy work such as a full typecheck or database test suites, at a higher cost. Omit to keep the standard size or share the creator's box.",
              ),
          }
        : {}),
      agent: sessionCreateAgentInput,
      agentName: agentRefToolInput().optional(),
    })
    .strict();
  return contractToolInput(sessionCreateInput, sessionCreateInput, {
    jsonObjectFields: ["agent", "goal", "machineTarget"],
  });
}

export class PolicyMcpServer extends FirstPartyMcpServer {
  private registeredToolCount = 0;

  constructor(
    private readonly grant: AccessGrant,
    private readonly sessionId: string | null,
    private readonly selectedTools: ReadonlySet<FirstPartyMcpToolName> | null,
    private readonly appActions: { startedByPerson: boolean; fullAccess: boolean } | null = null,
    failureLog?: Pick<Observability, "error">,
    /** A ready-made agent's guided setup chat: it lists `setupChatRequired` tools. */
    private readonly setupChat = false,
  ) {
    super({ name: "opengeni", version: "1.0.0" }, failureLog);
    // Hidden aliases (FIRST_PARTY_MCP_TOOL_ALIASES): a call by a tool's former
    // name runs the registered tool under its current name. Lookups by name
    // resolve the alias; listing enumerates only registered names, so
    // tools/list never shows one. `_registeredTools` is the MCP SDK's private
    // table: apps/api/test/first-party-tool-aliases.test.ts fails if an SDK
    // upgrade changes it.
    const tools = this as unknown as { _registeredTools: Record<string, RegisteredTool> };
    tools._registeredTools = new Proxy(tools._registeredTools, {
      get(target, property, receiver) {
        if (typeof property === "string" && !Object.hasOwn(target, property)) {
          const current = firstPartyMcpToolAliasTarget(property);
          if (current !== undefined && Object.hasOwn(target, current)) return target[current];
        }
        return Reflect.get(target, property, receiver);
      },
    });
  }

  /**
   * Whether a selection-governed tool is both selected and authorized for this
   * grant. App-action tools act as a person, so a child selection can never
   * carry them.
   */
  holdsSelectableTool(toolName: FirstPartyMcpToolName): boolean {
    const policy: FirstPartyToolAuthorization = FIRST_PARTY_TOOL_AUTHORIZATION[toolName];
    if (policy.personSessionRequired || policy.setupChatRequired) return false;
    const authorized =
      (policy.allOf?.every((permission) => hasPermission(this.grant.permissions, permission)) ??
        true) &&
      (policy.anyOf?.some((permission) => hasPermission(this.grant.permissions, permission)) ??
        true);
    return authorized && (this.selectedTools === null || this.selectedTools.has(toolName));
  }

  override registerTool<
    OutputArgs extends ZodRawShapeCompat | AnySchema,
    InputArgs extends undefined | ZodRawShapeCompat | AnySchema = undefined,
  >(
    name: string,
    config: {
      title?: string;
      description?: string;
      inputSchema?: InputArgs;
      outputSchema?: OutputArgs;
      annotations?: ToolAnnotations;
      _meta?: Record<string, unknown>;
    },
    cb: ToolCallback<InputArgs>,
  ): RegisteredTool {
    const catalogued = FIRST_PARTY_MCP_TOOL_NAME_SET.has(name);
    let admitted = false;
    if (catalogued) {
      const toolName = name as FirstPartyMcpToolName;
      const policy: FirstPartyToolAuthorization = FIRST_PARTY_TOOL_AUTHORIZATION[toolName];
      if (policy.personSessionRequired) {
        // The tools act as a person, not with the agent's own permissions:
        // listed in a session a person started when selected, or whenever the
        // session has full access.
        admitted =
          this.sessionId !== null &&
          this.appActions !== null &&
          (this.appActions.fullAccess ||
            (this.appActions.startedByPerson && this.selectedTools?.has(toolName) === true));
      } else if (policy.setupChatRequired) {
        // Part of the setup chat whatever its selection; no other chat lists it.
        admitted = this.sessionId !== null && this.setupChat;
      } else {
        admitted =
          (!policy.sessionRequired || this.sessionId !== null) &&
          this.holdsSelectableTool(toolName);
      }
    }
    if (!admitted) {
      return {
        ...(config.title ? { title: config.title } : {}),
        ...(config.description ? { description: config.description } : {}),
        ...(config.annotations ? { annotations: config.annotations } : {}),
        ...(config._meta ? { _meta: config._meta } : {}),
        handler: cb as RegisteredTool["handler"],
        enabled: false,
        enable() {},
        disable() {},
        update() {},
        remove() {},
      };
    }
    if (config.inputSchema && !DESCRIBED_TOOL_INPUTS.has(name)) {
      const schema =
        normalizeObjectSchema(config.inputSchema) ??
        (Object.keys(config.inputSchema).length === 0 ? z4.object({}) : undefined);
      if (!schema) throw new Error(`${name}: MCP input must be an object schema`);
      assertDescribedToolInput(
        z4.toJSONSchema(schema as z4.ZodType, { io: "input", target: "draft-7" }),
        name,
      );
      DESCRIBED_TOOL_INPUTS.add(name);
    }
    this.registeredToolCount += 1;
    const handler = cb as (...args: unknown[]) => unknown;
    return super.registerTool(
      name,
      config,
      (async (...args: unknown[]) =>
        await dispatchWithSessionAuthorizationReadReuse(() =>
          handler(...args),
        )) as ToolCallback<InputArgs>,
    );
  }

  ensureToolsListHandler(): void {
    if (this.registeredToolCount > 0) return;
    super
      .registerTool(
        "__opengeni_empty_first_party_surface__",
        {
          description: "Internal disabled placeholder for an empty first-party surface.",
          inputSchema: z4.object({}),
        },
        async () => ({
          content: [{ type: "text" as const, text: '{"unavailable":true}' }],
        }),
      )
      .disable();
  }
}

export function slackBotFileContentResult(
  result: Awaited<ReturnType<OpenGeniSlackBotClient["fileContent"]>>,
) {
  if (!("image" in result)) {
    return {
      content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }],
      structuredContent: {
        kind: "text" as const,
        fileId: result.file.id,
        contentType: result.contentType,
        content: result.content,
        sizeBytes: null,
        nextOffset: result.nextOffset,
      },
    };
  }
  return {
    structuredContent: {
      kind: "image" as const,
      fileId: result.file.id,
      contentType: result.image.contentType,
      content: null,
      sizeBytes: result.image.bytes.byteLength,
      nextOffset: null,
    },
    content: [
      {
        type: "text" as const,
        text: JSON.stringify({
          channel: result.channel,
          file: result.file,
          contentType: result.image.contentType,
          sizeBytes: result.image.bytes.byteLength,
          receipt: result.receipt,
        }),
      },
      {
        type: "image" as const,
        mimeType: result.image.contentType,
        data: Buffer.from(result.image.bytes).toString("base64"),
      },
    ],
  };
}

/**
 * The first-party server as seen by MCP protocol messages that touch no tool:
 * `initialize`, `ping` and notifications. It advertises exactly what the full
 * server does (the same name, version and tools capability) without the
 * catalog and admin reads that registering tools needs.
 * Never route `tools/*` here: it lists no tools.
 */
export function buildOpenGeniMcpProtocolServer(grant: AccessGrant): McpServer {
  const sessionId =
    typeof grant.metadata?.["sessionId"] === "string"
      ? (grant.metadata["sessionId"] as string)
      : null;
  const server = new PolicyMcpServer(grant, sessionId, new Set());
  server.ensureToolsListHandler();
  return server;
}

/** JSON-RPC methods {@link buildOpenGeniMcpProtocolServer} answers like the full server. */
export function isOpenGeniMcpProtocolOnlyMessage(message: unknown): boolean {
  if (!message || typeof message !== "object" || Array.isArray(message)) return false;
  const method = (message as { method?: unknown }).method;
  if (typeof method !== "string") return false;
  if (method === "initialize" || method === "ping") return true;
  // Notifications carry no id and get no response. The stateless transport
  // holds no in-flight request a cancellation could reach.
  return method.startsWith("notifications/") && !("id" in message);
}

/**
 * The grant of the person an in-chat setup card is for, as their chat sees it.
 * For an agent, that is the human it acts for, with what their sign-in could
 * do when they sent this turn's message, or their latest message in this chat
 * for a turn the platform started for them (frozen with each message: an
 * embed's token narrows it, and their own workspace counts without a
 * membership). Without such a message it falls back to their membership. Any
 * other caller is the person, with this request's own (already effective)
 * grant.
 */
async function connectingPersonGrant(
  db: ApiRouteDeps["db"],
  grant: AccessGrant,
  sessionId: string,
): Promise<{
  permissions: readonly string[];
  permissionMode?: "legacy" | "explicit" | undefined;
} | null> {
  const claims = exactAgentAttemptClaims(grant);
  if (!claims) {
    return {
      permissions: grant.permissions,
      ...(grant.permissionMode ? { permissionMode: grant.permissionMode } : {}),
    };
  }
  const { initiatingHumanSubjectId } = await requireLiveAgentAttemptAuthorization(
    db,
    grant,
    sessionId,
  );
  if (!initiatingHumanSubjectId) return null;
  const sent = await readTurnSenderAccess(db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    sessionId,
    turnId: claims.turnId,
    subjectId: initiatingHumanSubjectId,
  });
  if (sent) return { permissions: sent.permissions, permissionMode: "explicit" };
  return await getWorkspaceGrant(db, initiatingHumanSubjectId, grant.workspaceId);
}

function registerGitHubRepositoryTools(
  deps: ApiRouteDeps,
  grant: AccessGrant,
  server: PolicyMcpServer,
  json: (value: unknown) => { content: Array<{ type: "text"; text: string }> },
  can: (permission: Permission) => boolean,
  sessionId: string | null,
  attemptClaims: ReturnType<typeof exactAgentAttemptClaims>,
): void {
  if (can("github:use")) {
    server.registerTool(
      "github_repositories_list",
      {
        description:
          "List GitHub App repositories available as scheduled task repository resources. Use the returned resource object in scheduled task agentConfig.resources.",
        inputSchema: { limit: z4.number().int().positive().optional() },
      },
      async ({ limit }) => {
        try {
          const repositories = await listWorkspaceGitHubRepositories(deps, grant.workspaceId);
          const visible = typeof limit === "number" ? repositories.slice(0, limit) : repositories;
          return json({
            repositories: visible.map((repository) =>
              repositoryWithScheduledTaskResource(repository),
            ),
          });
        } catch (error) {
          if (error instanceof GitHubAppConfigurationError) {
            throw new Error(`GitHub App is not configured: ${error.missing.join(", ")}`, {
              cause: error,
            });
          }
          throw error;
        }
      },
    );
  }

  // The agent's own chat only, from a signed attempt; a person approves each
  // call in the chat, and the API attaches only a call a person approved.
  if (can("github:use") && sessionId !== null && attemptClaims !== null) {
    const attempt = attemptClaims;
    server.registerTool(
      GITHUB_REPOSITORY_ATTACH_TOOL_NAME,
      {
        description:
          "Ask to attach a repository the workspace GitHub App offers to this chat. A person approves it in the chat; once approved it joins this chat's repositories, with this chat's GitHub App access. Find it with github_repositories_list.",
        inputSchema: {
          repository: z4
            .string()
            .min(1)
            .max(512)
            .describe("owner/name, as listed by github_repositories_list"),
          ref: z4
            .string()
            .min(1)
            .max(255)
            .optional()
            .describe("Branch to check out; defaults to the repository's default branch."),
        },
      },
      async ({ repository, ref }) => {
        await authorizeFirstPartySession(deps, grant, sessionId, "session.first_party_mcp.call");
        try {
          return json(
            await attachApprovedSessionRepository(deps, {
              accountId: grant.accountId,
              workspaceId: grant.workspaceId,
              sessionId,
              turnId: attempt.turnId,
              attemptId: attempt.attemptId,
              repository,
              ref,
            }),
          );
        } catch (error) {
          if (error instanceof GitHubAppConfigurationError) {
            throw new Error(`GitHub App is not configured: ${error.missing.join(", ")}`, {
              cause: error,
            });
          }
          throw error;
        }
      },
    );
  }
}

function registerSocialConnectionTools(
  deps: ApiRouteDeps,
  grant: AccessGrant,
  options: McpServerOptions,
  server: PolicyMcpServer,
  json: (value: unknown) => { content: Array<{ type: "text"; text: string }> },
  can: (permission: Permission) => boolean,
): void {
  let socialConnectionsPromise: ReturnType<typeof authorizedSocialConnectionsForGrant> | undefined;

  const authorizedSocialConnections = () =>
    (socialConnectionsPromise ??= authorizedSocialConnectionsForGrant({
      db: deps.db,
      grant,
      limit: 500,
    }));

  const requireAuthorizedSocialConnection = async (connectionId: string) => {
    const authority = (await authorizedSocialConnections()).find(
      ({ connection }) => connection.id === connectionId,
    );
    if (!authority)
      throw new ToolArgumentError(`Unknown or unavailable social connection: ${connectionId}`);
    // While Nango serves a provider, its native accounts are not used here.
    if (
      nangoReplacedSocialProviders(await nangoBackendsFor(deps.db, deps.settings)).has(
        authority.connection.provider,
      )
    )
      throw new ToolArgumentError(`Unknown or unavailable social connection: ${connectionId}`);
    return authority;
  };

  const nativeSocialProviders = (["x", "reddit"] as const).filter(
    (provider) => !options.nangoReplacedSocialProviders?.has(provider),
  );

  const requireAuthorizedSocialConnectionForProvider = async (
    provider: "x" | "reddit",
    connectionId: string,
  ) => {
    const authority = await requireAuthorizedSocialConnection(connectionId);
    assertSocialConnectionProvider(authority.connection, provider);
    return authority;
  };

  if (can("connections:read")) {
    server.registerTool(
      "social_connections_list",
      {
        description: "List connected social media accounts available for analysis.",
        inputSchema: { limit: z4.number().int().positive().optional() },
      },
      async ({ limit }) =>
        json({
          connections: (await authorizedSocialConnections())
            .slice(0, boundedMcpLimit(limit))
            .map(({ connection }) => connection),
        }),
    );

    server.registerTool(
      "social_posts_recent",
      {
        description: "List recent social media posts imported or synced into the workspace.",
        inputSchema: {
          connectionIds: z4.array(z4.string().uuid()).optional(),
          since: z4.string().optional(),
          windowHours: z4.number().int().positive().optional(),
          limit: z4.number().int().positive().optional(),
        },
      },
      async ({ connectionIds, since, windowHours, limit }) => {
        const authorized = await authorizedSocialConnections();
        const selected = connectionIds?.length
          ? connectionIds.map((id) => {
              const match = authorized.find(({ connection }) => connection.id === id);
              if (!match)
                throw new ToolArgumentError(`Unknown or unavailable social connection: ${id}`);
              return match;
            })
          : authorized;
        const personalSubjectId = selected.find(({ subjectId }) => subjectId)?.subjectId ?? null;
        const sinceDate = since
          ? parseMcpDate(since, "since")
          : new Date(Date.now() - (windowHours ?? 24) * 60 * 60 * 1000);
        return json({
          since: sinceDate.toISOString(),
          posts: await listSocialPosts(deps.db, {
            workspaceId: grant.workspaceId,
            subjectId: personalSubjectId,
            connectionIds: selected.map(({ connection }) => connection.id),
            since: sinceDate,
            limit: boundedMcpLimit(limit),
          }),
        });
      },
    );

    server.registerTool(
      "social_daily_analysis_context",
      {
        description:
          "Collect social account and recent post context for a daily marketing analysis run.",
        inputSchema: {
          connectionIds: z4.array(z4.string().uuid()).optional(),
          documentBaseIds: z4.array(z4.string().uuid()).optional(),
          since: z4.string().optional(),
          windowHours: z4.number().int().positive().optional(),
          limit: z4.number().int().positive().optional(),
        },
      },
      async ({ connectionIds, documentBaseIds, since, windowHours, limit }) => {
        const authorized = await authorizedSocialConnections();
        const allConnections = authorized.map(({ connection }) => connection);
        const selectedIds =
          connectionIds && connectionIds.length > 0 ? new Set(connectionIds) : null;
        const connections = selectedIds
          ? allConnections.filter((connection) => selectedIds.has(connection.id))
          : allConnections.filter((connection) => connection.status === "connected");
        if (selectedIds) {
          const foundIds = new Set(connections.map((connection) => connection.id));
          const missing = [...selectedIds].filter((id) => !foundIds.has(id));
          if (missing.length > 0) {
            throw new ToolArgumentError(`Unknown social connection IDs: ${missing.join(", ")}`);
          }
        }
        const sinceDate = since
          ? parseMcpDate(since, "since")
          : new Date(Date.now() - (windowHours ?? 24) * 60 * 60 * 1000);
        const posts =
          connections.length > 0
            ? await listSocialPosts(deps.db, {
                workspaceId: grant.workspaceId,
                subjectId:
                  authorized.find(
                    ({ connection, subjectId }) =>
                      subjectId && connections.some((selected) => selected.id === connection.id),
                  )?.subjectId ?? null,
                connectionIds: connections.map((connection) => connection.id),
                since: sinceDate,
                limit: boundedMcpLimit(limit),
              })
            : [];
        return json({
          generatedAt: new Date().toISOString(),
          window: {
            since: sinceDate.toISOString(),
            until: new Date().toISOString(),
          },
          documentBaseIds: documentBaseIds ?? [],
          connections,
          posts,
          instructions: [
            "Use docs MCP search tools for the supplied documentBaseIds when brand, campaign, or audience knowledge is needed.",
            "Report data gaps explicitly when posts or metrics are missing.",
            "Do not infer unpublished metrics or hidden platform data.",
          ],
        });
      },
    );

    // Live provider reads (X / Reddit). Tokens are resolved and used entirely
    // host-side; the agent only ever sees normalized post payloads.
    server.registerTool(
      "social_search_live",
      {
        description:
          "Search live conversations on a connected social account (X recent search or Reddit search). Use social_connections_list first to find the connectionId. For Reddit, pass subreddit to scope the search.",
        inputSchema: {
          connectionId: z4.string().uuid(),
          query: z4.string().min(1).max(512),
          subreddit: z4.string().min(1).max(100).optional(),
          limit: z4.number().int().positive().optional(),
        },
      },
      async ({ connectionId, query, subreddit, limit }) => {
        const authority = await requireAuthorizedSocialConnection(connectionId);
        const result = await socialSearchLive(
          deps,
          {
            workspaceId: grant.workspaceId,
            connectionId,
            subjectId: authority.subjectId,
          },
          { query, subreddit, limit },
        );
        return json({
          provider: result.connection.provider,
          posts: result.posts,
        });
      },
    );

    server.registerTool(
      "social_mentions_live",
      {
        description:
          "Fetch live mentions of the connected account (X mentions timeline, or the Reddit inbox with username mentions and comment replies).",
        inputSchema: {
          connectionId: z4.string().uuid(),
          sinceId: z4.string().optional(),
          limit: z4.number().int().positive().optional(),
        },
      },
      async ({ connectionId, sinceId, limit }) => {
        const authority = await requireAuthorizedSocialConnection(connectionId);
        const result = await socialMentionsLive(
          deps,
          {
            workspaceId: grant.workspaceId,
            connectionId,
            subjectId: authority.subjectId,
          },
          { sinceId, limit },
        );
        return json({
          provider: result.connection.provider,
          posts: result.posts,
        });
      },
    );

    server.registerTool(
      "social_thread_fetch",
      {
        description:
          "Fetch a live conversation thread: for X pass a tweet id (returns the conversation), for Reddit pass a post id or t3_ fullname (returns the post plus top comments).",
        inputSchema: {
          connectionId: z4.string().uuid(),
          id: z4.string().min(1).max(100),
          limit: z4.number().int().positive().optional(),
        },
      },
      async ({ connectionId, id, limit }) => {
        const authority = await requireAuthorizedSocialConnection(connectionId);
        const result = await socialThreadLive(
          deps,
          {
            workspaceId: grant.workspaceId,
            connectionId,
            subjectId: authority.subjectId,
          },
          { id, limit },
        );
        return json({
          provider: result.connection.provider,
          posts: result.posts,
        });
      },
    );

    // Provider-scoped aliases are the canonical tools advertised by the X and
    // Reddit Integration cards. The legacy social_* names remain available to

    // identity and reject a near-identical Connection from the other adapter.
    for (const provider of nativeSocialProviders) {
      const providerName = provider === "x" ? "X" : "Reddit";
      server.registerTool(
        `${provider}_accounts_list`,
        {
          description: `List the exact visible ${providerName} accounts available to this work.`,
          inputSchema: { limit: z4.number().int().positive().optional() },
        },
        async ({ limit }) =>
          json({
            connections: (await authorizedSocialConnections())
              .filter(
                ({ connection }) =>
                  connection.provider === provider && connection.status !== "disabled",
              )
              .slice(0, boundedMcpLimit(limit))
              .map(({ connection }) => connection),
          }),
      );
      server.registerTool(
        `${provider}_search_live`,
        {
          description:
            provider === "x"
              ? "Search recent X conversations through one exact connected X account."
              : "Search Reddit through one exact connected Reddit account; optionally scope to a subreddit.",
          inputSchema: {
            connectionId: z4.string().uuid(),
            query: z4.string().min(1).max(512),
            subreddit: z4.string().min(1).max(100).optional(),
            limit: z4.number().int().positive().optional(),
          },
        },
        async ({ connectionId, query, subreddit, limit }) => {
          const authority = await requireAuthorizedSocialConnectionForProvider(
            provider,
            connectionId,
          );
          const result = await socialSearchLive(
            deps,
            {
              workspaceId: grant.workspaceId,
              connectionId,
              subjectId: authority.subjectId,
            },
            { query, subreddit, limit },
          );
          return json({
            provider: result.connection.provider,
            posts: result.posts,
          });
        },
      );
      server.registerTool(
        `${provider}_mentions_live`,
        {
          description: `Fetch live ${providerName} mentions and replies through one exact connected account.`,
          inputSchema: {
            connectionId: z4.string().uuid(),
            sinceId: z4.string().optional(),
            limit: z4.number().int().positive().optional(),
          },
        },
        async ({ connectionId, sinceId, limit }) => {
          const authority = await requireAuthorizedSocialConnectionForProvider(
            provider,
            connectionId,
          );
          const result = await socialMentionsLive(
            deps,
            {
              workspaceId: grant.workspaceId,
              connectionId,
              subjectId: authority.subjectId,
            },
            { sinceId, limit },
          );
          return json({
            provider: result.connection.provider,
            posts: result.posts,
          });
        },
      );
      server.registerTool(
        `${provider}_thread_fetch`,
        {
          description: `Fetch one live ${providerName} conversation thread through an exact connected account.`,
          inputSchema: {
            connectionId: z4.string().uuid(),
            id: z4.string().min(1).max(100),
            limit: z4.number().int().positive().optional(),
          },
        },
        async ({ connectionId, id, limit }) => {
          const authority = await requireAuthorizedSocialConnectionForProvider(
            provider,
            connectionId,
          );
          const result = await socialThreadLive(
            deps,
            {
              workspaceId: grant.workspaceId,
              connectionId,
              subjectId: authority.subjectId,
            },
            { id, limit },
          );
          return json({
            provider: result.connection.provider,
            posts: result.posts,
          });
        },
      );
    }
  }

  // Writes are gated on connections:write (never in the default first-party
  // agent permission set) so scheduled tasks must opt in, and deployments can
  // additionally wrap posting in a requireApproval policy.
  if (can("connections:write")) {
    server.registerTool(
      "social_posts_sync",
      {
        description:
          "Sync the connected account's own recent posts from the provider into the workspace's social_posts store (idempotent), so social_posts_recent and daily analysis see fresh data.",
        inputSchema: {
          connectionId: z4.string().uuid(),
          limit: z4.number().int().positive().optional(),
        },
      },
      async ({ connectionId, limit }) => {
        const authority = await requireAuthorizedSocialConnection(connectionId);
        const result = await socialOwnPostsLive(
          deps,
          {
            workspaceId: grant.workspaceId,
            connectionId,
            subjectId: authority.subjectId,
          },
          { limit },
        );
        // A post without a provider timestamp is skipped rather than recorded
        // at sync time: publishedAt drives analysis windows, and the dedup
        // index would freeze a fabricated date forever.
        const datedPosts = result.posts.filter((post) => post.createdAt !== null);
        const synced = await recordSyncedSocialPosts(deps.db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId,
          connectionId,
          subjectId: authority.subjectId,
          posts: datedPosts.map((post) => ({
            externalPostId: post.id,
            url: post.url,
            authorHandle: post.author,
            text: post.text,
            publishedAt: new Date(post.createdAt!),
            metrics: post.metrics,
          })),
        });
        return json({
          provider: result.connection.provider,
          fetched: result.posts.length,
          inserted: synced.inserted,
          skipped: synced.skipped,
          skippedMissingDate: result.posts.length - datedPosts.length,
        });
      },
    );

    server.registerTool(
      "social_post_reply",
      {
        description:
          "Publish a reply from the connected social account. X: inReplyToId is the tweet id to reply to. Reddit: inReplyToId is a fullname (t3_<post> or t1_<comment>). Draft and get approval before calling this — it posts publicly and immediately.",
        inputSchema: {
          connectionId: z4.string().uuid(),
          inReplyToId: z4.string().min(1).max(100),
          text: z4.string().min(1).max(10000),
        },
      },
      async ({ connectionId, inReplyToId, text }) => {
        const authority = await requireAuthorizedSocialConnection(connectionId);
        const result = await socialPostReply(
          deps,
          {
            workspaceId: grant.workspaceId,
            connectionId,
            subjectId: authority.subjectId,
          },
          { inReplyToId, text },
        );
        // Outbound publishes leave a durable, secret-free receipt (house
        // pattern: the Slack bot post audit), so who posted what where stays
        // answerable after the session is gone.
        await recordAuditEvent(deps.db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId,
          subjectId: grant.subjectId,
          action: "social.post_reply",
          targetType: "social_connection",
          targetId: connectionId,
          metadata: {
            provider: result.connection.provider,
            inReplyToId,
            postedId: result.postedId,
            url: result.url,
          },
        });
        return json({
          provider: result.connection.provider,
          postedId: result.postedId,
          url: result.url,
        });
      },
    );

    for (const provider of nativeSocialProviders) {
      const providerName = provider === "x" ? "X" : "Reddit";
      server.registerTool(
        `${provider}_posts_sync`,
        {
          description: `Sync one exact connected ${providerName} account's recent posts into the workspace (idempotent).`,
          inputSchema: {
            connectionId: z4.string().uuid(),
            limit: z4.number().int().positive().optional(),
          },
        },
        async ({ connectionId, limit }) => {
          const authority = await requireAuthorizedSocialConnectionForProvider(
            provider,
            connectionId,
          );
          const result = await socialOwnPostsLive(
            deps,
            {
              workspaceId: grant.workspaceId,
              connectionId,
              subjectId: authority.subjectId,
            },
            { limit },
          );
          const datedPosts = result.posts.filter((post) => post.createdAt !== null);
          const synced = await recordSyncedSocialPosts(deps.db, {
            accountId: grant.accountId,
            workspaceId: grant.workspaceId,
            connectionId,
            subjectId: authority.subjectId,
            posts: datedPosts.map((post) => ({
              externalPostId: post.id,
              url: post.url,
              authorHandle: post.author,
              text: post.text,
              publishedAt: new Date(post.createdAt!),
              metrics: post.metrics,
            })),
          });
          return json({
            provider: result.connection.provider,
            fetched: result.posts.length,
            inserted: synced.inserted,
            skipped: synced.skipped,
            skippedMissingDate: result.posts.length - datedPosts.length,
          });
        },
      );
      server.registerTool(
        `${provider}_post_reply`,
        {
          description: `Publish a reply from one exact connected ${providerName} account. This is a public write and should require approval.`,
          inputSchema: {
            connectionId: z4.string().uuid(),
            inReplyToId: z4.string().min(1).max(100),
            text: z4.string().min(1).max(10000),
          },
        },
        async ({ connectionId, inReplyToId, text }) => {
          const authority = await requireAuthorizedSocialConnectionForProvider(
            provider,
            connectionId,
          );
          const result = await socialPostReply(
            deps,
            {
              workspaceId: grant.workspaceId,
              connectionId,
              subjectId: authority.subjectId,
            },
            { inReplyToId, text },
          );
          await recordAuditEvent(deps.db, {
            accountId: grant.accountId,
            workspaceId: grant.workspaceId,
            subjectId: grant.subjectId,
            action: "social.post_reply",
            targetType: "social_connection",
            targetId: connectionId,
            metadata: {
              provider: result.connection.provider,
              adapterTool: `${provider}_post_reply`,
              inReplyToId,
              postedId: result.postedId,
              url: result.url,
            },
          });
          return json({
            provider: result.connection.provider,
            postedId: result.postedId,
            url: result.url,
          });
        },
      );
    }
  }
}

export function buildOpenGeniMcpServer(
  deps: ApiRouteDeps,
  grant: AccessGrant,
  options: McpServerOptions = {},
): McpServer {
  const json = (value: unknown) => ({
    content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
  });

  const can = (permission: Permission) => hasPermission(grant.permissions, permission);

  // Session-scoped tools key off the worker-asserted sessionId claim (signed
  // into the delegated token by the worker, never agent-controlled).
  const sessionId =
    typeof grant.metadata?.["sessionId"] === "string"
      ? (grant.metadata["sessionId"] as string)
      : null;

  // A session-scoped grant carries its model-visible selection as a signed
  // claim. When that claim is absent the grant was not minted for the ordinary
  // first-party MCP surface (today only the sandbox Codemode bearer has that
  // shape), so it resolves to no session tools rather than the deployment
  // default catalog: an omitted claim must never widen.
  const signedSelection = grant.metadata?.["firstPartyMcpTools"] as
    | FirstPartyMcpToolName[]
    | undefined;

  const selectedTools =
    sessionId !== null
      ? new Set(
          signedSelection === undefined
            ? []
            : allowedFirstPartyMcpToolsForSession(deps.settings, signedSelection),
        )
      : null;

  const nestedAgentDepth = grant.metadata?.["nestedAgentDepth"];

  const effectiveMaxNestedAgentDepth = grant.metadata?.["effectiveMaxNestedAgentDepth"];

  // Optional claims keep rolling deployments compatible. When both trusted
  // facts are present, an exhausted session does not receive an unusable spawn
  // tool; stale/legacy callers still meet the authoritative DB admission gate.
  const sessionCreateVisible =
    typeof nestedAgentDepth !== "number" ||
    typeof effectiveMaxNestedAgentDepth !== "number" ||
    nestedAgentDepth < effectiveMaxNestedAgentDepth;

  const attemptClaims = sessionId !== null ? exactAgentAttemptClaims(grant) : null;

  const appActions = attemptClaims !== null ? (options.appActions ?? null) : null;

  const server = new PolicyMcpServer(
    grant,
    sessionId,
    selectedTools,
    appActions && {
      startedByPerson: appActions.startedByPerson,
      fullAccess: appActions.fullAccess,
    },
    deps.observability,
    // Within the deployment's tool ceiling, like every other tool, and only
    // for a grant minted for the ordinary surface (it signs a selection).
    options.setupChat === true &&
      signedSelection !== undefined &&
      resolveFirstPartyMcpToolPolicy(deps.settings).allowed.includes("agent_setup_plan_save"),
  );

  // One authority for everything this session does as a person: the app
  // action tools, and the session tools' chats in other workspaces, which
  // only live full access reaches.
  const sessionAdminReach: SessionAdminReach | null =
    sessionId !== null && attemptClaims !== null && appActions !== null
      ? createSessionAdminReach({
          db: deps.db,
          grant,
          sessionId,
          turnId: attemptClaims.turnId,
          access: appActions.access,
          authorize: async () => {
            await authorizeFirstPartySession(
              deps,
              grant,
              sessionId,
              "session.first_party_mcp.call",
            );
          },
        })
      : null;

  if (sessionId !== null && attemptClaims !== null && sessionAdminReach !== null) {
    registerSessionAdminAccessTools({
      server,
      db: deps.db,
      grant,
      sessionId,
      attempt: { turnId: attemptClaims.turnId, attemptId: attemptClaims.attemptId },
      reach: sessionAdminReach,
    });
  }

  // set_session_title names the agent's OWN session — pure session metadata,
  // not a goal operation — so it is available on every session, gated only on
  // the signed sessionId (NOT goals:manage, and NOT on a goal existing).
  if (sessionId !== null) {
    server.registerTool(
      "set_session_title",
      {
        description: `Name this chat. Once a new chat has a task, question or subject (not while it holds only a greeting or small talk), give it a concise 3-7 word topic label in the language the person writes in: a stable noun phrase about the actual task or subject, never a quote/prefix of a prompt, greeting, request boilerplate, URL, identifier, credential, token, or other sensitive value. After that, rename it only when the topic materially changes or the person asks, never as routine setup after a continuation, resume, or interruption, or merely to reassert the same title. ${SESSION_PROFILE_TOOL_GUIDANCE}`,
        inputSchema: {
          title: z4.string().min(1).max(200).optional(),
          ...sessionProfileToolInputShape,
        },
      },
      async (input) => {
        await authorizeFirstPartySession(deps, grant, sessionId, "session.title.write");
        return json(await setSessionProfileFromTool(deps, grant, sessionId, input));
      },
    );
  }

  // A chat makes itself an agent people can start new chats with.
  if (sessionId !== null) {
    registerBotTemplateTools({
      server,
      deps,
      grant,
      sessionId,
      authorize: async () => {
        await authorizeFirstPartySession(deps, grant, sessionId, "session.first_party_mcp.call");
      },
      json,
    });
  }

  // Who the chat waits on and what it works on (session-coordination-tools.ts).
  // A link's wake is set up with the schedule tools below, when this chat
  // may create event automations.
  let sessionLinkWake: SessionLinkWake | null = null;

  if (sessionId !== null) {
    registerSessionCoordinationTools({
      server,
      deps,
      grant,
      sessionId,
      authorize: async () => {
        await authorizeFirstPartySession(deps, grant, sessionId, "session.first_party_mcp.call");
      },
      wake: () => sessionLinkWake,
      wakeTarget: async (link) =>
        await sessionLinkGitHubWakeTarget(deps, grant.workspaceId, link, async () => {
          const { subjectId } = await scheduledTaskViewerForGrant(deps.db, grant, deps.settings);
          return subjectId ? { accountId: grant.accountId, subjectId } : null;
        }),
      json,
    });
  }

  // A ready-made agent's setup chat saves its plan (agent-setup-tools.ts);
  // no other chat lists the tool.
  if (sessionId !== null) {
    registerAgentSetupTools({
      server,
      deps,
      grant,
      sessionId,
      authorize: async () => {
        await authorizeFirstPartySession(deps, grant, sessionId, "session.first_party_mcp.call");
      },
      json,
    });
  }

  // Notifications reach the person who started this session: their inbox and,
  // when new, their phones (see notification-tools.ts).
  if (sessionId !== null) {
    registerNotificationTools({
      server,
      deps,
      grant,
      sessionId,
      authorize: async () => {
        await authorizeFirstPartySession(deps, grant, sessionId, "session.first_party_mcp.call");
      },
      attempt: () => exactAgentCommandContext(grant, sessionId),
      json,
    });
    // Calling the person: their phones ring (see agent-call-tools.ts).
    registerAgentCallTools({
      server,
      deps,
      grant,
      sessionId,
      authorize: async () => {
        await authorizeFirstPartySession(deps, grant, sessionId, "session.first_party_mcp.call");
      },
      attempt: () => exactAgentCommandContext(grant, sessionId),
      json,
    });
  }

  // Office.js code in a workbook the person has open with the Opengeni add-in.
  if (sessionId !== null) {
    registerExcelTools({
      server,
      deps,
      grant,
      sessionId,
      cardTool: selectedTools === null || selectedTools.has("capability_authorization_request"),
      authorize: async () => {
        await authorizeFirstPartySession(deps, grant, sessionId, "session.first_party_mcp.call");
      },
    });
  }

  // PolicyMcpServer applies each tool's own permission contract. Register this
  // mixed group for every session so session-level wait_for_input remains
  // available with sessions:control even when goals:manage is intentionally
  // absent.
  if (sessionId !== null) {
    registerGoalTools(server, deps, grant, sessionId, json);
  }

  // Agent learning controls authoring at the accepted-attempt write boundary.
  // Reading existing Knowledge and Skills remains available when authoring is Off.
  if (sessionId !== null) {
    registerKnowledgeEntryTools(server, deps, grant, sessionId);
    // Recorded meetings, as the person this session works for (meeting-tools.ts).
    registerMeetingTools({
      server,
      deps,
      grant,
      sessionId,
      authorize: async () => {
        await authorizeFirstPartySession(deps, grant, sessionId, "session.first_party_mcp.call");
      },
      json,
    });
    // secret_* (capability `secrets`): gated by permission and the signed
    // tool selection like every catalogued tool; agent attempts only.
    registerSecretTools(server, deps, grant, sessionId);
  }

  server.registerTool(
    "artifacts_list",
    {
      description:
        "List the published apps you can see in this workspace (shared with the workspace, or Only me apps that belong to the person you act for) and their current versions and audience.",
      inputSchema: {},
    },
    async () => {
      if (sessionId !== null && exactAgentAttemptClaims(grant) !== null) {
        await authorizeFirstPartySession(deps, grant, sessionId, "session.first_party_mcp.call");
      }
      return json(
        redactWorkspaceArtifactListProvenance(
          await listWorkspaceArtifacts(
            deps.db,
            grant.workspaceId,
            await siteViewerForGrant(deps.db, grant),
          ),
        ),
      );
    },
  );

  if (sessionId !== null && exactAgentAttemptClaims(grant) !== null) {
    registerPreferenceRegistryTools(server, deps, grant, json);
    registerTaskNoteTools(server, deps, grant, sessionId, json);
    registerWorkClaimTools(server, deps, grant, sessionId, json);
  }

  if (sessionId !== null && exactAgentAttemptClaims(grant) !== null) {
    registerWorkspaceArtifactTools(server, deps, grant, sessionId, json);
    // A published Site's own agent: its Site Data and Site SQL tools are
    // pinned to that Site and act as the conversation's viewer. Resolve on
    // every call: a long-lived MCP server must observe audience revocations.
    const siteAgent = () =>
      resolveSiteAgentDataContext(
        deps,
        { accountId: grant.accountId, workspaceId: grant.workspaceId },
        sessionId,
      );
    registerSiteDataTools(
      server,
      deps,
      grant,
      async () => {
        await authorizeFirstPartySession(deps, grant, sessionId, "session.first_party_mcp.call");
      },
      json,
      siteAgent,
    );
    registerAppSyncTools(
      server,
      deps,
      grant,
      async () => {
        await authorizeFirstPartySession(deps, grant, sessionId, "session.first_party_mcp.call");
      },
      json,
      siteAgent,
    );
    registerAppWebhookTools(
      server,
      deps,
      grant,
      async () => {
        await authorizeFirstPartySession(deps, grant, sessionId, "session.first_party_mcp.call");
      },
      json,
      siteAgent,
    );
    registerAppServerTools(
      server,
      deps,
      grant,
      async () => {
        await authorizeFirstPartySession(deps, grant, sessionId, "session.first_party_mcp.call");
      },
      json,
      siteAgent,
    );
    // Site SQL tools need a configured gateway (they also reach databases
    // that already exist after the deployment stops offering Site SQL).
    if (siteSqlGatewayConfig(deps.settings) !== null)
      registerSiteSqlTools(
        server,
        deps,
        grant,
        async () => {
          await authorizeFirstPartySession(deps, grant, sessionId, "session.first_party_mcp.call");
        },
        json,
        siteAgent,
      );
    registerSitePublicationTools(
      server,
      deps,
      grant,
      async () => {
        await authorizeFirstPartySession(deps, grant, sessionId, "session.first_party_mcp.call");
      },
      json,
    );
    registerAppPackageTools(
      server,
      deps,
      grant,
      async () => {
        await authorizeFirstPartySession(deps, grant, sessionId, "session.first_party_mcp.call");
      },
      json,
      siteAgent,
    );
    registerSandboxFileArtifactTool(server, deps, grant, sessionId, json);
    registerEditableArtifactAgentTools({
      server,
      deps,
      grant,
      sessionId,
      authorize: async () => {
        await authorizeFirstPartySession(deps, grant, sessionId, "session.first_party_mcp.call");
      },
    });
  }

  // Fleet tools (M7 bring-your-own-compute): list / attach / swap / run_on /
  // provision over the session's Modal box + the workspace's enrolled machines.
  // Session-scoped like goals (they steer THIS session's active-sandbox pointer),
  // so they register only when the grant carries the worker-signed sessionId claim
  // (never agent-controlled). Gated on the selfhosted feature flag: the active
  // pointer + swap are only meaningful when bring-your-own-compute is enabled.
  if (sessionId !== null && deps.settings.sandboxSelfhostedEnabled) {
    registerFleetTools(server, deps, grant, sessionId, json);
  }

  if (can("enrollments:manage") && deps.settings.sandboxSelfhostedEnabled) {
    registerConnectedMachineTools(server, deps, grant, sessionId, json);
  }

  registerRigTools(server, deps, grant, can, sessionId, json);

  // Only where an Opengeni Slack bot is installed or shared: elsewhere the
  // tools can only fail, and listing them hides the Slack Connect card.
  if (options.slackBotAvailable !== false)
    registerSlackBotTools(server, deps, grant, sessionId, json);

  registerFikenTools(server, deps, grant, sessionId, json);

  // Orchestration, secret, and GitHub status tools are permission-gated
  // at registration: a grant without the permission does not see the tool.
  // Sandboxed workers reach this server with the first-party delegated
  // permission set (firstPartyMcpPermissions in @opengeni/runtime), which is
  // POWERFUL BY DEFAULT — it carries sessions:*, secrets:*, and github:use,
  // so agents can spawn/read sessions, use and save vault secrets, inspect
  // GitHub connection availability, and use already-bound repository resources
  // out of the box. GitHub installation credentials are refreshed host-side and
  // never returned through a model-visible MCP tool. A user DEMOTES a specific
  // session by setting a narrower session.firstPartyMcpPermissions (capped to
  // the creator's own grant); operators still cap what any session can be given.
  registerWorkspaceOrchestrationTools(
    server,
    deps,
    grant,
    can,
    sessionId,
    sessionCreateVisible,
    // A child selection may only narrow this session's: advertise exactly the
    // deployment-allowed tools this session holds, never the whole catalog.
    allowedFirstPartyMcpToolsForSession(deps.settings, FIRST_PARTY_MCP_TOOL_NAMES).filter((tool) =>
      server.holdsSelectableTool(tool),
    ),
    json,
    // Chats in other workspaces: only while this session has full access.
    appActions?.fullAccess === true ? sessionAdminReach : null,
    options.organizationAuthority,
  );

  registerProjectTools(server, deps, grant, can, json);

  if (can("workspace:read")) registerSidebarLayoutTools(server, deps, grant, json);

  if (sessionId !== null && can("workspace:read")) {
    registerCapabilityDiscoveryTools(server, deps, grant, sessionId, json);
  }

  if (can("github:use")) {
    registerGitHubConnectTool(server, deps, grant, options, sessionId, json);
  }
  registerGitHubRepositoryTools(deps, grant, server, json, can, sessionId, attemptClaims);
  registerSocialConnectionTools(deps, grant, options, server, json, can);
  if (can("scheduled_tasks:manage") || can("scheduled_tasks:run")) {
    // Where the deployment runs event triggers, reads show them. Setting them
    // belongs to sessions that can also find sources (event_sources_list).
    const eventsRun = eventTriggersEnabled(deps.settings);
    const eventTriggers = eventsRun && server.holdsSelectableTool("event_sources_list");
    const withEvents = (tasks: ScheduledTask[]) =>
      eventsRun ? withScheduledTaskEvents(deps.db, tasks) : Promise.resolve(tasks);
    // Someone else's Only me schedule is indistinguishable from a missing one.
    const requireVisibleTask = async (id: string) => {
      try {
        return await requireVisibleScheduledTask(deps.db, grant, id);
      } catch (error) {
        if (error instanceof HTTPException && error.status === 404)
          throw new ToolArgumentError(`Scheduled task not found: ${id}`, { cause: error });
        throw error;
      }
    };
    // A schedule sync failure as a tool error, in the HTTP API's envelope.
    const scheduledTaskSyncToolError = (failure: ApiHttpError) => ({
      isError: true,
      ...json({
        error: {
          code: failure.code,
          message: failure.message,
          retryable: failure.retryable,
          details: failure.details,
        },
      }),
    });
    // Brings an edit, pause or resume in line with the scheduler. A change the
    // scheduler did not take is answered as a tool error saying whether the
    // task was left as it was; one it takes once it answers again carries a
    // warning not to repeat the call.
    const syncScheduledTaskChange = async (
      previous: ScheduledTaskRestoreState,
      task: ScheduledTask,
    ): Promise<
      { warnings: string[] } | { failure: ReturnType<typeof scheduledTaskSyncToolError> }
    > => {
      try {
        const { schedule } = await syncUpdatedScheduledTask({
          db: deps.db,
          workflowClient: deps.workflowClient,
          previous,
          task,
        });
        return {
          warnings:
            schedule === "pending"
              ? [
                  "The scheduler did not answer; this change takes effect automatically once it does. Don't repeat the call.",
                ]
              : [],
        };
      } catch (error) {
        const failure = scheduledTaskSyncHttpError(error, { existingTask: true });
        if (!failure) throw error;
        return { failure: scheduledTaskSyncToolError(failure) };
      }
    };
    server.registerTool(
      "scheduled_tasks_list",
      {
        description:
          "List compact scheduled-task summaries. Prompts, goal text, resource/tool bodies, and metadata values are represented by byte/count facts; page with offset and use scheduled_tasks_get for a bounded explicit detail projection.",
        inputSchema: {
          limit: z4.number().int().positive().max(50).optional(),
          offset: z4.number().int().nonnegative().max(10_000).optional(),
        },
      },
      async ({ limit: requestedLimit, offset: requestedOffset }) => {
        const limit = requestedLimit ?? 25;
        const offset = requestedOffset ?? 0;
        const viewer = await scheduledTaskViewerForGrant(deps.db, grant, deps.settings);
        const rows = await listScheduledTasks(
          deps.db,
          grant.workspaceId,
          limit + 1,
          offset,
          undefined,
          viewer.subjectId,
        );
        return json(
          boundScheduledTaskMcpPage({
            tasks: (await withEvents(rows.slice(0, limit))).map((task) =>
              scheduledTaskForGrant(task, grant),
            ),
            limit,
            offset,
            sourceHasMore: rows.length > limit,
          }),
        );
      },
    );

    server.registerTool(
      "scheduled_tasks_get",
      {
        description:
          "Get one scheduled task. The default is the same compact summary used by scheduled_tasks_list; pass includeEntity=true for a bounded projection with an 8 KiB prompt preview, bounded goal fields, resource/tool identity previews, and metadata keys without values. For exact complete message text, pass promptOffset=0, then follow prompt.nextOffset with expectedExecutionDigest from the first page. This returns only the prompt page and preserves every character.",
        inputSchema: {
          id: z4.string().uuid(),
          includeEntity: z4.boolean().optional(),
          promptOffset: z4.number().int().nonnegative().max(2_147_483_647).optional(),
          expectedExecutionDigest: z4.string().min(1).max(128).optional(),
        },
      },
      async ({ id, includeEntity, promptOffset, expectedExecutionDigest }) => {
        const [visible] = await withEvents([await requireVisibleTask(id)]);
        const task = scheduledTaskForGrant(visible!, grant);
        if (promptOffset !== undefined)
          return json(scheduledTaskPromptPage(task, promptOffset, expectedExecutionDigest));
        return json(
          includeEntity ? boundScheduledTaskDetailMcp(task) : scheduledTaskMcpSummary(task),
        );
      },
    );

    server.registerTool(
      "scheduled_tasks_create",
      {
        description:
          "Schedule a message in this chat by supplying name, schedule and prompt. Omitted destination uses the calling chat, with its model, tools, machine and attachments at run time. Choose reusable_session or new_session_per_run and agentConfig only when the user explicitly wants a separate agent; omit agentConfig.tools so each run gets the workspace's default connectors at that time, like a new chat, or list tools to give it exactly those. Each run uses the schedule owner’s current connected accounts; it never uses another chat owner’s credentials." +
          (eventTriggers
            ? " To run when something happens in another app, add events with triggers on sources from event_sources_list, with or without a schedule. For “wake me when…”, set events.once and keep this chat as the destination."
            : ""),
        inputSchema: contractToolInput(
          scheduledTaskCreateToolProjection(eventTriggers),
          scheduledTaskCreateToolValidation(sessionId),
        ),
      },
      async (rawArgs) => {
        const { input: zonedArgs, timeZoneDefault } = await withAgentScheduleTimeZone(
          deps.db,
          grant,
          rawArgs,
        );
        // An agent named by name runs as the person this chat acts for may use it.
        const args = await withResolvedScheduledTaskAgent(zonedArgs, async (ref) => {
          const resolved = await resolveDelegationAgent(deps, grant, grant.workspaceId, ref);
          return resolved.ok
            ? { ok: true, agentId: resolved.agent.id }
            : {
                ok: false,
                message: scheduledTaskAgentNameRefusal(ref, resolved) ?? resolved.message,
              };
        });
        const payload = resolveScheduledTaskCreateInput(args, sessionId);
        await requireLimit(deps, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId,
          action: "schedule:create",
          quantity: 1,
        });
        const task = await createValidatedScheduledTask({
          settings: deps.settings,
          db: deps.db,
          objectStorage: deps.objectStorage,
          grant,
          payload,
          toolsProvided: scheduledTaskToolsProvided(args),
          sessionAuthorization: deps.sessionAuthorization,
          authorizationSurface: "first_party_mcp",
          organizationAuthority: options.organizationAuthority,
          eventSourceFetch: deps.eventSourceFetch,
          githubPersonalFetch: deps.githubPersonalFetch,
        });
        let registration: Awaited<ReturnType<typeof syncCreatedScheduledTask>>;
        try {
          registration = await syncCreatedScheduledTask({
            db: deps.db,
            workflowClient: deps.workflowClient,
            task,
          });
        } catch (error) {
          if (!(error instanceof ScheduledTaskSyncError)) throw error;
          if (error.persistenceRestored) {
            // Nothing was saved: say why, as the HTTP API does.
            const failure = scheduledTaskSyncHttpError(error);
            if (!failure) throw error;
            return scheduledTaskSyncToolError(failure);
          }
          return json(
            scheduledTaskReceipt("scheduled_tasks_create", task, "partial_failure", true, {
              partialFailure: { stage: "schedule_sync", retryable: true },
              warnings: [
                "The task database record committed, but Temporal schedule synchronization failed.",
              ],
              ...scheduleTimeZoneReceiptFacts(timeZoneDefault),
            }),
          );
        }
        return json(
          scheduledTaskReceipt("scheduled_tasks_create", task, "created", true, {
            ...(registration.schedule === "pending"
              ? {
                  warnings: [
                    "The scheduler did not answer; the schedule is registered automatically once it does. Don't create the task again.",
                  ],
                }
              : {}),
            ...scheduleTimeZoneReceiptFacts(timeZoneDefault),
          }),
        );
      },
    );

    // session_links_add's wakeWhen: the same create path as above, with a
    // one-time GitHub event trigger into this chat.
    if (eventTriggers && sessionId !== null) {
      sessionLinkWake = async (wake) => {
        // Asking again for the same wake reuses the pending automation.
        const pending = (
          await listScheduledTasks(deps.db, grant.workspaceId, 100, 0, sessionId)
        ).find(
          (task) =>
            task.targetSessionId === sessionId &&
            task.status === "active" &&
            task.name === wake.name &&
            task.events?.once === true &&
            task.events.completedAt === null,
        );
        if (pending) {
          return { automationId: pending.id, name: pending.name, once: true, existing: true };
        }
        const viewer = await scheduledTaskViewerForGrant(deps.db, grant, deps.settings);
        // The workspace's GitHub App source, or, where only the person's own
        // GitHub connection can read the repository, their "GitHub (your
        // connection)" source, added on first use.
        const sources = await listSessionLinkEventSources(
          deps.db,
          grant.workspaceId,
          viewer.subjectId,
        );
        const usable = (kind: "github" | "github_personal") =>
          sources.find(
            (candidate) =>
              candidate.kind === kind &&
              (kind === "github" || candidate.ownerSubjectId === viewer.subjectId) &&
              sessionLinkEventSourceAccess(viewer, candidate) !== "none",
          );
        let kind: "github" | "github_personal" =
          wake.via === "personal" ? "github_personal" : "github";
        let source: { id: string } | undefined = usable(kind);
        // The App reads the repository but the workspace has no GitHub event
        // source: the person's own connection can still watch it.
        const repository = wake.conditions.find(
          (condition) => condition.field === "data.repository.full_name",
        )?.value;
        if (
          !source &&
          kind === "github" &&
          viewer.subjectId &&
          typeof repository === "string" &&
          (await personalGitHubReader(
            { db: deps.db, settings: deps.settings, fetch: deps.githubPersonalFetch },
            {
              accountId: grant.accountId,
              workspaceId: grant.workspaceId,
              subjectId: viewer.subjectId,
              repository,
            },
          ).catch(() => null))
        ) {
          kind = "github_personal";
          source = usable(kind);
        }
        if (!source && kind === "github_personal" && viewer.subjectId) {
          source = await createGitHubPersonalEventSource({
            db: deps.db,
            settings: deps.settings,
            accountId: grant.accountId,
            workspaceId: grant.workspaceId,
            createdBySubjectId: grant.subjectId,
            ownerSubjectId: viewer.subjectId,
          }).catch((error: unknown) => {
            throw new ToolArgumentError(
              `${errorMessage(error)} The link was added without a wake.`,
            );
          });
        }
        if (!source) {
          throw new ToolArgumentError(
            "No GitHub event source is available. A person adds it in Automations (it needs the workspace's GitHub app); the link was added without a wake.",
          );
        }
        const payload = resolveScheduledTaskCreateInput(
          {
            name: wake.name,
            prompt: wake.prompt,
            events: {
              once: true,
              triggers: [
                {
                  sourceId: source.id,
                  eventTypes: [wake.eventType],
                  conditions: wake.conditions,
                  // A merge or release made through Opengeni's own GitHub App
                  // (an agent or the merge queue) still reports back.
                  includeOwnEvents: true,
                },
              ],
            },
          },
          sessionId,
        );
        await requireLimit(deps, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId,
          action: "schedule:create",
          quantity: 1,
        });
        const task = await createValidatedScheduledTask({
          settings: deps.settings,
          db: deps.db,
          objectStorage: deps.objectStorage,
          grant,
          payload,
          toolsProvided: false,
          sessionAuthorization: deps.sessionAuthorization,
          authorizationSurface: "first_party_mcp",
          organizationAuthority: options.organizationAuthority,
          eventSourceFetch: deps.eventSourceFetch,
          githubPersonalFetch: deps.githubPersonalFetch,
        });
        try {
          await syncCreatedScheduledTask({
            db: deps.db,
            workflowClient: deps.workflowClient,
            task,
          });
        } catch (error) {
          if (!(error instanceof ScheduledTaskSyncError) || error.persistenceRestored) {
            throw error;
          }
          // The automation is saved; its schedule sync is retried. Don't create it again.
          return {
            automationId: task.id,
            name: task.name,
            once: true,
            partialFailure: { stage: "schedule_sync", retryable: true },
          };
        }
        return { automationId: task.id, name: task.name, once: true };
      };
    }

    server.registerTool(
      "scheduled_tasks_update",
      {
        description:
          "Update a schedule without reconstructing its configuration: use prompt for message edits or targetSessionId to move it to an existing chat. Omitted fields are preserved. Send expectedExecutionDigest from get to reject stale edits. A move inherits the destination chat’s execution settings; if it reports an attached-access change, review it before retrying with adoptSessionSettings=true. To change the model, reasoning or agent of each run use agentConfigPatch. agentConfig is full replacement; bounded get output is not replacement input. A schedule whose configuration.connectors is workspace_default keeps following the workspace's default connectors; its agentConfig.tools lists only connectors added on top." +
          (eventTriggers
            ? " events replaces the event triggers and their run policy; triggers: [] removes them."
            : ""),
        inputSchema: scheduledTaskUpdateToolInput(eventTriggers),
      },
      async ({ id, ...requested }) => {
        const existing = await requireVisibleTask(id);
        const previous: ScheduledTaskRestoreState = { task: existing };
        const { input: zoned, timeZoneDefault } = await withAgentScheduleTimeZone(
          deps.db,
          grant,
          requested,
          existing.schedule,
        );
        // An agent named by name runs as the person this chat acts for may use it.
        const raw = await withResolvedScheduledTaskAgent(
          zoned,
          async (ref) => {
            const resolved = await resolveDelegationAgent(deps, grant, grant.workspaceId, ref);
            return resolved.ok
              ? { ok: true, agentId: resolved.agent.id }
              : {
                  ok: false,
                  message:
                    scheduledTaskAgentNameRefusal(ref, resolved, "agentConfigPatch") ??
                    resolved.message,
                };
          },
          "agentConfigPatch",
        );
        const payload = UpdateScheduledTaskRequest.parse(raw);
        const patchWarnings = (task: ScheduledTask) =>
          (payload.agentConfigPatch?.model !== undefined ||
            payload.agentConfigPatch?.reasoningEffort !== undefined) &&
          (task.runMode === "existing_session" || task.reusableSessionId)
            ? [
                "The task uses an existing session, whose model and reasoning are unchanged. Change that session separately if intended.",
              ]
            : [];
        const updateOrError = await validatedScheduledTaskUpdate({
          githubPersonalFetch: deps.githubPersonalFetch,
          settings: deps.settings,
          db: deps.db,
          objectStorage: deps.objectStorage,
          grant,
          existing,
          payload,
          toolsProvided: scheduledTaskToolsProvided(raw),
          sessionAuthorization: deps.sessionAuthorization,
          authorizationSurface: "first_party_mcp",
          eventSourceFetch: deps.eventSourceFetch,
        }).catch((error: unknown) => {
          const conflict = scheduledTaskTargetAccessHttpError(error);
          if (conflict) return conflict;
          throw error;
        });
        if (updateOrError instanceof ApiHttpError) {
          return {
            isError: true,
            ...json({
              error: {
                code: updateOrError.code,
                message: updateOrError.message,
                details: updateOrError.details,
              },
            }),
          };
        }
        const update = updateOrError;
        // events always rewrites the triggers, so it always counts as a change.
        if (payload.events === undefined && !scheduledTaskUpdateChangesState(existing, update)) {
          return json(
            scheduledTaskReceipt("scheduled_tasks_update", existing, "unchanged", false, {
              warnings: patchWarnings(existing),
            }),
          );
        }
        const task = await updateScheduledTaskForApi(deps.db, grant, id, update);
        const sync = await syncScheduledTaskChange(previous, task);
        if ("failure" in sync) return sync.failure;
        return json(
          scheduledTaskReceipt("scheduled_tasks_update", task, "updated", true, {
            warnings: [...patchWarnings(task), ...sync.warnings],
            ...scheduleTimeZoneReceiptFacts(timeZoneDefault),
          }),
        );
      },
    );

    server.registerTool(
      "scheduled_tasks_pause",
      {
        description: "Pause a scheduled task.",
        inputSchema: { id: z4.string().uuid() },
      },
      async ({ id }) => {
        // Admins can pause any schedule, including someone else's Only me one,
        // which they only ever see as a summary.
        const viewer = await scheduledTaskViewerForGrant(deps.db, grant, deps.settings);
        let pausable: Awaited<ReturnType<typeof requirePausableScheduledTask>>;
        try {
          pausable = await requirePausableScheduledTask(deps.db, grant, id, viewer);
        } catch (error) {
          if (error instanceof HTTPException && error.status === 404)
            throw new ToolArgumentError(`Scheduled task not found: ${id}`, { cause: error });
          throw error;
        }
        if (pausable.access === "summary") {
          const changed = pausable.summary.status !== "paused";
          if (changed) await pausePrivateScheduledTaskAsAdmin(deps.db, grant, id, viewer);
          return json({ operation: "scheduled_tasks_pause", id, status: "paused", changed });
        }
        const existing = pausable.task;
        if (existing.status === "paused") {
          return json(scheduledTaskReceipt("scheduled_tasks_pause", existing, "unchanged", false));
        }
        const previous: ScheduledTaskRestoreState = { task: existing };
        const task = scheduledTaskTogglesAsAdmin(viewer, existing)
          ? await pauseScheduledTaskAsAdmin(deps.db, grant, existing)
          : await updateScheduledTaskForApi(deps.db, grant, id, { status: "paused" });
        const sync = await syncScheduledTaskChange(previous, task);
        if ("failure" in sync) return sync.failure;
        return json(
          scheduledTaskReceipt(
            "scheduled_tasks_pause",
            task,
            "updated",
            true,
            sync.warnings.length > 0 ? { warnings: sync.warnings } : {},
          ),
        );
      },
    );

    server.registerTool(
      "scheduled_tasks_resume",
      {
        description: "Resume a scheduled task.",
        inputSchema: { id: z4.string().uuid() },
      },
      async ({ id }) => {
        const existing = await requireVisibleTask(id);
        // An active one is already on, unless it ran once and needs re-arming.
        if (existing.status === "active" && !(await scheduledTaskFinishedOnce(deps.db, existing))) {
          return json(scheduledTaskReceipt("scheduled_tasks_resume", existing, "unchanged", false));
        }
        const previous: ScheduledTaskRestoreState = { task: existing };
        // Admins resume what they may pause; editing and running stay with the owner.
        const viewer = await scheduledTaskViewerForGrant(deps.db, grant, deps.settings);
        if (scheduledTaskTogglesAsAdmin(viewer, existing)) {
          const task = await resumeScheduledTaskAsAdmin(deps.db, grant, existing, deps.settings);
          const sync = await syncScheduledTaskChange(previous, task);
          if ("failure" in sync) return sync.failure;
          return json(
            scheduledTaskReceipt(
              "scheduled_tasks_resume",
              task,
              "updated",
              true,
              sync.warnings.length > 0 ? { warnings: sync.warnings } : {},
            ),
          );
        }
        const update = await validatedScheduledTaskUpdate({
          githubPersonalFetch: deps.githubPersonalFetch,
          settings: deps.settings,
          db: deps.db,
          objectStorage: deps.objectStorage,
          grant,
          existing,
          payload: { status: "active" },
          sessionAuthorization: deps.sessionAuthorization,
          authorizationSurface: "first_party_mcp",
        });
        const task = await updateScheduledTaskForApi(deps.db, grant, id, update);
        const sync = await syncScheduledTaskChange(previous, task);
        if ("failure" in sync) return sync.failure;
        return json(
          scheduledTaskReceipt(
            "scheduled_tasks_resume",
            task,
            "updated",
            true,
            sync.warnings.length > 0 ? { warnings: sync.warnings } : {},
          ),
        );
      },
    );

    server.registerTool(
      "scheduled_tasks_trigger",
      {
        description:
          "Trigger a scheduled task immediately. Pass a stable triggerId to make a retried trigger idempotent (one charge, one run).",
        inputSchema: {
          id: z4.string().uuid(),
          triggerId: z4.string().min(1).max(128).optional(),
        },
      },
      async ({ id, triggerId }) => {
        const task = await requireVisibleTask(id);
        if (task.action.kind === "agent_turn") {
          const targetSession = await validateScheduledTaskTarget({
            db: deps.db,
            sessionAuthorization: deps.sessionAuthorization,
            authorizationSurface: "first_party_mcp",
            grant,
            targetSessionId: task.targetSessionId,
            runMode: task.runMode,
            rigId: task.rigId,
            agentConfig: task.agentConfig,
            missingTargetStatus: 404,
          });
          const catalogSourceSettings = deps.catalogSourceSettings ?? deps.settings;
          const catalogSettings = (
            await resolveWorkspaceCatalogSettings(deps.db, catalogSourceSettings, {
              accountId: grant.accountId,
              workspaceId: grant.workspaceId,
              ...(targetSession ? { retainedProductModelId: targetSession.model } : {}),
            })
          ).settings;
          await validateScheduledTaskMachineTarget({
            settings: catalogSettings,
            db: deps.db,
            grant,
            runMode: task.runMode,
            reusableSessionId: task.reusableSessionId,
            agentConfig: task.agentConfig,
            savedSandboxBackend: task.agentConfig.sandboxBackend,
            requireOnline: true,
          });
          const taskAuthoritySubjectId = await getScheduledTaskRevisionAuthoritySubject(deps.db, {
            accountId: task.accountId,
            workspaceId: task.workspaceId,
            taskId: task.id,
            taskAuthorityRevision: task.authorityRevision,
          });
          await requireLimit(
            { ...deps, settings: catalogSettings },
            {
              accountId: grant.accountId,
              workspaceId: grant.workspaceId,
              initiatingHumanSubjectId:
                taskAuthoritySubjectId === task.ownerSubjectId ? taskAuthoritySubjectId : null,
              action: "agent_run:create",
              quantity: 1,
              // The run is API use when the caller or the task is.
              billingOrigin: await manualScheduledTaskTriggerBillingOrigin(deps.db, grant, task.id),
              model: await resolveScheduledTaskPreflightModel(deps.db, catalogSettings, task),
            },
          );
        }
        const triggerToken = scheduledTaskTriggerToken(triggerId);
        const agentRunUsageIdempotencyKey = manualScheduledTaskTriggerUsageKey(
          grant.workspaceId,
          task.id,
          triggerToken,
        );
        const triggerWorkflowId = manualScheduledTaskTriggerWorkflowId(task.id, triggerToken);
        await triggerScheduledTaskForGrant(deps.db, grant, deps.workflowClient, {
          task,
          agentRunUsageIdempotencyKey,
          triggerWorkflowId,
          initiator: { kind: "subject", subjectId: grant.subjectId },
        });
        try {
          if (task.action.kind !== "agent_turn") {
            return json(
              scheduledTaskReceipt("scheduled_tasks_trigger", task, "triggered", true, {
                idempotencyStatus: triggerId ? "unknown" : "not_requested",
                facts: { triggerWorkflowId },
              }),
            );
          }
          await recordWorkspaceUsage(deps, {
            accountId: grant.accountId,
            workspaceId: grant.workspaceId,
            subjectId: grant.subjectId,
            eventType: "agent_run.created",
            quantity: 1,
            unit: "run",
            sourceResourceType: "scheduled_task",
            sourceResourceId: task.id,
            idempotencyKey: agentRunUsageIdempotencyKey,
          });
        } catch {
          return json(
            scheduledTaskReceipt("scheduled_tasks_trigger", task, "partial_failure", true, {
              partialFailure: { stage: "usage_recording", retryable: true },
              warnings: [
                "The Temporal run trigger completed, but usage recording failed; retry with the same triggerId.",
              ],
              idempotencyStatus: triggerId ? "unknown" : "not_requested",
              facts: { triggerWorkflowId },
            }),
          );
        }
        return json(
          scheduledTaskReceipt("scheduled_tasks_trigger", task, "triggered", true, {
            idempotencyStatus: triggerId ? "unknown" : "not_requested",
            facts: { triggerWorkflowId },
          }),
        );
      },
    );

    server.registerTool(
      "scheduled_tasks_delete",
      {
        description: "Delete a scheduled task.",
        inputSchema: { id: z4.string().uuid() },
      },
      async ({ id }) => {
        const target = await getScheduledTaskIncludingDeleted(deps.db, grant.workspaceId, id);
        if (
          target &&
          scheduledTaskAccess(
            await scheduledTaskViewerForGrant(deps.db, grant, deps.settings),
            target,
          ) !== "full"
        )
          throw new ToolArgumentError(`Scheduled task not found: ${id}`);
        const { task, changed } = await deleteScheduledTaskWithDurableCleanup(deps, {
          grant,
          taskId: id,
        });
        return json(
          mcpMutationReceipt({
            operation: "scheduled_tasks_delete",
            committed: true,
            outcome: "deleted",
            changed,
            resource: { type: "scheduled_task", id: task.id, state: "deleted" },
            idempotency: { status: changed ? "applied" : "replayed" },
          }),
        );
      },
    );

    server.registerTool(
      "scheduled_task_runs_list",
      {
        description: "List runs for a scheduled task.",
        inputSchema: {
          taskId: z4.string().uuid(),
          limit: z4.number().int().positive().optional(),
        },
      },
      async ({ taskId, limit }) => {
        const task = await requireVisibleTask(taskId);
        const runs = await listScheduledTaskRuns(deps.db, grant.workspaceId, taskId, limit ?? 100);
        return json({
          runs: (eventsRun
            ? await withScheduledTaskRunEventOccurrences(deps.db, runs, {
                ownerSubjectId: task.ownerSubjectId,
                readerSubjectId: await scheduledTaskViewerSubjectForGrant(deps.db, grant),
              })
            : runs
          ).map((run) => {
            const visible = scheduledTaskRunForGrant(run, grant);
            // Counts only: events_get with the run id reads its events.
            return visible.eventOccurrence
              ? {
                  ...visible,
                  eventOccurrence: {
                    triggerIds: visible.eventOccurrence.triggerIds,
                    eventCount: visible.eventOccurrence.eventCount,
                  },
                }
              : visible;
          }),
        });
      },
    );

    registerEventTools(
      server,
      deps,
      grant,
      json,
      requireVisibleTask,
      can("scheduled_tasks:manage"),
    );
  }

  server.ensureToolsListHandler();

  return server;
}

function registerSandboxFileArtifactTool(
  server: McpServer,
  deps: ApiRouteDeps,
  grant: AccessGrant,
  sessionId: string,
  json: JsonResult,
): void {
  server.registerTool(
    "sandbox_file_publish",
    {
      // Sites take the same artifactId path, so they are named only where the
      // grant may change one.
      description: `Publish one file from this session's workspace so the person can open it. Use it for every file you hand over: document, spreadsheet, PDF, image, video, archive or data. Link the result as [Descriptive label](artifact:<artifactId>), or ![Descriptive label](artifact:<artifactId>) to preview an image, video, audio or PDF inline; never give a sandbox: link instead. The artifactId is also the file's workspace file ID, which tools such as a browser upload accept. A new file gets this chat's visibility unless you pass visibility. To change who can open an existing file${hasPermission(grant.permissions, "artifacts:publish") ? " or app" : ""}, such as a generated image, pass its artifactId and visibility instead of path. Check access.whoCanOpen in the result before sharing the link with anyone else.`,
      inputSchema: {
        path: z4.string().min(1).max(4_096).optional(),
        artifactId: z4.string().uuid().optional(),
        visibility: z4
          .enum(["private", "workspace"])
          .optional()
          .describe(
            '"private" is Only me (only the person you work for); "workspace" is everyone in the workspace.',
          ),
      },
    },
    async ({ path, artifactId, visibility }, extra) => {
      await authorizeFirstPartySession(deps, grant, sessionId, "session.first_party_mcp.call");
      if ((path === undefined) === (artifactId === undefined))
        throw new ToolArgumentError("Pass exactly one of path or artifactId.");
      if (artifactId !== undefined) {
        if (!visibility)
          throw new ToolArgumentError(
            "Pass visibility with artifactId to change who can open that file.",
          );
        const change = { grant, artifactId, visibility };
        const fileAccess = await changeWorkspaceFileVisibility(deps, change);
        if (fileAccess)
          return json({
            ...fileAccess,
            artifactReference: `[Open file](artifact:${artifactId})`,
          });
        return json(await changeSiteAudienceForAgent(deps, change));
      }
      const session = await requireSession(deps.db, grant.workspaceId, sessionId);
      // A Codemode call names its operation in the worker's trusted call
      // metadata; code that a run_on exec runs on another machine publishes
      // that machine's file (see codemodeCallExecutionMachine).
      const operationId = extra?._meta?.["opengeniOperationId"];
      const executionMachine = await codemodeCallExecutionMachine(deps, {
        grant,
        sessionId,
        codemodeOperationId:
          extra?._meta?.[FIRST_PARTY_MCP_CALLER_META_KEY] === "codemode" &&
          typeof operationId === "string" &&
          UUID_TARGET.test(operationId)
            ? operationId
            : null,
      });
      // A large file uploads from the sandbox as a job that outlives this
      // call; a call that would outlast the tool call's own time limit
      // returns its progress, and calling again follows the same upload.
      const receipt = await publishSandboxFileArtifact(deps, {
        grant,
        session,
        path: path!,
        visibility,
        executionMachine,
        waitMs: SANDBOX_FILE_PUBLISH_TOOL_WAIT_MS,
      });
      if (receipt.type === "sandbox_file_upload") {
        return json({
          state: receipt.state,
          sandboxPath: receipt.sandboxPath,
          sizeBytes: receipt.sizeBytes,
          transferredBytes: receipt.transferredBytes,
          message: sandboxFilePublishProgressMessage(receipt),
        });
      }
      return json({
        ...receipt,
        artifactReference: `[Open file](artifact:${receipt.artifact.artifactId})`,
      });
    },
  );
}

function registerSlackBotTools(
  server: McpServer,
  deps: ApiRouteDeps,
  grant: AccessGrant,
  sessionId: string | null,
  json: JsonResult,
): void {
  const connectionFor = (connectionId?: string) =>
    resolveSlackBotConnectionForTool({
      db: deps.db,
      grant,
      sessionId,
      ...(connectionId ? { requestedConnectionId: connectionId } : {}),
    });
  const clientOf = (resolved: Awaited<ReturnType<typeof connectionFor>>) =>
    createOpenGeniSlackBotClient(
      {
        ...deps,
        authorizeProviderRequest: async () => {
          if (sessionId !== null)
            await authorizeFirstPartySession(
              deps,
              grant,
              sessionId,
              "session.first_party_mcp.call",
            );
          return true;
        },
      },
      resolved,
    );
  const clientFor = async (connectionId?: string) => clientOf(await connectionFor(connectionId));
  /** A conversation this chat may read, and the Slack channel that holds it. */
  const readerFor = async (
    connectionId: string | undefined,
    conversation: { channelId: string; threadTimestamp?: string },
  ) => {
    const resolved = await connectionFor(connectionId);
    const channelId = await requireReadableSlackBotConversation({
      db: deps.db,
      grant,
      sessionId,
      target: resolved,
      ...conversation,
    });
    return { client: clientOf(resolved), channelId };
  };

  server.registerTool(
    "slack_bot_list_channels",
    {
      description:
        "List public and bot-visible private Slack channels through the workspace-shared Slack bot. isMember identifies channels the bot may read/post in; the bot never joins channels automatically.",
      inputSchema: {
        connectionId: z4.string().uuid().optional(),
        cursor: z4.string().max(1024).optional(),
        limit: z4.number().int().min(1).max(200).optional(),
      },
    },
    async ({ connectionId, cursor, limit }) =>
      json(
        await (
          await clientFor(connectionId)
        ).listChannels({
          ...(cursor ? { cursor } : {}),
          ...(limit !== undefined ? { limit } : {}),
        }),
      ),
  );

  // Real-time Search requires an approved app and a trusted Slack interaction
  // action token. Generic agent calls cannot provide that interaction proof.

  server.registerTool(
    "slack_bot_channel_history",
    {
      description:
        "Read Slack channel history as the workspace-shared Slack bot. Public and private channels both require bot membership; invite the bot to private channels first.",
      inputSchema: {
        connectionId: z4.string().uuid().optional(),
        channelId: z4.string().min(1).max(64),
        cursor: z4.string().max(1024).optional(),
        limit: z4.number().int().min(1).max(100).optional(),
      },
    },
    async ({ connectionId, channelId, cursor, limit }) => {
      const reader = await readerFor(connectionId, { channelId });
      return json(
        await reader.client.channelHistory({
          channelId: reader.channelId,
          ...(cursor ? { cursor } : {}),
          ...(limit !== undefined ? { limit } : {}),
        }),
      );
    },
  );

  server.registerTool(
    "slack_bot_thread_replies",
    {
      description:
        "Read a Slack thread as the workspace-shared Slack bot. Pass the channel ID and the parent message timestamp returned by channel history. The result includes the parent followed by its replies.",
      inputSchema: {
        connectionId: z4.string().uuid().optional(),
        channelId: z4.string().min(1).max(64),
        threadTimestamp: z4.string().min(1).max(64),
        cursor: z4.string().max(1024).optional(),
        limit: z4.number().int().min(1).max(100).optional(),
      },
    },
    async ({ connectionId, channelId, threadTimestamp, cursor, limit }) => {
      const reader = await readerFor(connectionId, { channelId, threadTimestamp });
      const thread = await reader.client.threadReplies({
        channelId: reader.channelId,
        threadTimestamp,
        ...(cursor ? { cursor } : {}),
        ...(limit !== undefined ? { limit } : {}),
      });
      // A thread asked for by the person's id is named by it, never by the
      // direct message's conversation id.
      return json(
        reader.channelId === channelId
          ? thread
          : { ...thread, channel: { ...thread.channel, id: channelId } },
      );
    },
  );

  server.registerTool(
    "slack_bot_list_users",
    {
      description: "List Slack workspace users through the workspace-shared Slack bot.",
      inputSchema: {
        connectionId: z4.string().uuid().optional(),
        cursor: z4.string().max(1024).optional(),
        limit: z4.number().int().min(1).max(200).optional(),
      },
    },
    async ({ connectionId, cursor, limit }) =>
      json(
        await (
          await clientFor(connectionId)
        ).listUsers({
          ...(cursor ? { cursor } : {}),
          ...(limit !== undefined ? { limit } : {}),
        }),
      ),
  );

  server.registerTool(
    "slack_bot_list_files",
    {
      description:
        "List Slack files and canvases shared with a channel where the workspace-shared Slack bot is already a member.",
      inputSchema: {
        connectionId: z4.string().uuid().optional(),
        channelId: z4.string().min(1).max(64),
        cursor: z4.string().max(1024).optional(),
        limit: z4.number().int().min(1).max(200).optional(),
      },
    },
    async ({ connectionId, channelId, cursor, limit }) => {
      const reader = await readerFor(connectionId, { channelId });
      return json(
        await reader.client.listFiles({
          channelId: reader.channelId,
          ...(cursor ? { cursor } : {}),
          ...(limit !== undefined ? { limit } : {}),
        }),
      );
    },
  );

  server.registerTool(
    "slack_bot_file_info",
    {
      description:
        "Read safe metadata for a Slack file or canvas shared with a channel where the workspace-shared Slack bot is already a member. For an embedded huddle transcript, also pass the shared canvas file ID as parentFileId so the indirect share can be verified.",
      inputSchema: {
        connectionId: z4.string().uuid().optional(),
        channelId: z4.string().min(1).max(64),
        fileId: z4.string().min(1).max(64),
        parentFileId: z4.string().min(1).max(64).optional(),
      },
    },
    async ({ connectionId, channelId, fileId, parentFileId }) => {
      const reader = await readerFor(connectionId, { channelId });
      return json(
        await reader.client.fileInfo({
          channelId: reader.channelId,
          fileId,
          ...(parentFileId ? { parentFileId } : {}),
        }),
      );
    },
  );

  server.registerTool(
    "slack_bot_file_content",
    {
      description:
        "Read a bounded page of text or view a PNG, JPEG, or WebP image from a Slack file shared with a channel where the workspace-shared Slack bot is already a member. Use the file ID from thread replies to view images in earlier thread messages. Images are returned as viewable content, only when directly shared to a non-shared channel, up to 640 KiB; offset must be 0. For an embedded huddle transcript, also pass the shared canvas file ID as parentFileId so the channel-to-canvas-to-transcript chain can be verified. Slack may still restrict a huddle transcript body to participants; that returns huddle_transcript_requires_participant_access. Private Slack URLs and credentials are never returned. Continue with nextOffset for truncated text.",
      inputSchema: {
        connectionId: z4.string().uuid().optional(),
        channelId: z4.string().min(1).max(64),
        fileId: z4.string().min(1).max(64),
        parentFileId: z4.string().min(1).max(64).optional(),
        offset: z4.number().int().min(0).max(4_000_000).optional(),
      },
      outputSchema: {
        kind: z4.enum(["text", "image"]),
        fileId: z4.string(),
        contentType: z4.string(),
        content: z4.string().nullable(),
        sizeBytes: z4.number().int().nullable(),
        nextOffset: z4.number().int().nullable(),
      },
    },
    async ({ connectionId, channelId, fileId, parentFileId, offset }) => {
      const reader = await readerFor(connectionId, { channelId });
      const result = await reader.client.fileContent({
        channelId: reader.channelId,
        fileId,
        ...(parentFileId ? { parentFileId } : {}),
        ...(offset !== undefined ? { offset } : {}),
      });
      return slackBotFileContentResult(result);
    },
  );

  server.registerTool(
    "slack_bot_upload_file",
    {
      description:
        "Upload one explicitly selected retained workspace file (including generated images) into this session's existing Slack task thread as the workspace Slack bot. Use the file/artifact UUID returned by sandbox_file_publish or image generation. No channel or URL is accepted. Generate one operationId UUID per intended delivery and reuse the same operationId on every retry, including unknown outcomes; never start a replacement delivery to retry. Requires the bot's optional files:write scope: a Slack administrator must apply the bot manifest and reinstall an older bot, not connect a personal Slack account. Nonempty files up to 25 MiB; personal files stay in private task threads. Does not automatically upload files merely because they appear in a message.",
      inputSchema: { fileId: z4.string().uuid(), operationId: z4.string().uuid() },
    },
    async ({ fileId, operationId }) => {
      if (!sessionId) throw new ToolRefusal("File upload requires an existing Slack task session");
      return json(
        await uploadSlackTaskFile(deps, {
          grant,
          sessionId,
          fileId,
          operationId,
          authorize: async () => {
            await authorizeFirstPartySession(
              deps,
              grant,
              sessionId,
              "session.first_party_mcp.call",
            );
          },
        }),
      );
    },
  );

  server.registerTool(
    "slack_agent_handoff",
    {
      description:
        "Pass this Slack request to the agent the person asked for by name; it answers in the same thread. After status passed_on, make your entire final response exactly NO_REPLY.",
      inputSchema: {
        agent: z4.string().min(1).max(120),
        note: z4
          .string()
          .max(1000)
          .optional()
          .describe("Context the other agent needs; it starts a new chat and can't see this one."),
        reason: z4.string().max(500).optional().describe("Why, in a few words. Logged only."),
      },
    },
    async ({ agent, note, reason }) => {
      if (!sessionId)
        throw new ToolRefusal("Passing a request on requires a chat started from Slack");
      await authorizeFirstPartySession(deps, grant, sessionId, "session.first_party_mcp.call");
      return json(await handOffSlackAgentChat(deps, { grant, sessionId, agent, note, reason }));
    },
  );

  server.registerTool(
    "slack_agent_suggest",
    {
      description:
        "After answering yourself, name the agent that handles requests like this one; a button to ask it is added under your answer. Don't mention the suggestion.",
      inputSchema: { agent: z4.string().min(1).max(120) },
    },
    async ({ agent }) => {
      if (!sessionId)
        throw new ToolRefusal("Suggesting an agent requires a chat started from Slack");
      await authorizeFirstPartySession(deps, grant, sessionId, "session.first_party_mcp.call");
      return json(await suggestSlackAgentForChat(deps, { grant, sessionId, agent }));
    },
  );

  server.registerTool(
    "slack_agent_chats",
    {
      description:
        "List this agent's other recent shared chats, newest first. Read one with session_events.",
      inputSchema: { limit: z4.number().int().min(1).max(50).optional() },
    },
    async ({ limit }) => {
      if (!sessionId) throw new ToolRefusal("Listing agent chats requires an agent's chat");
      await authorizeFirstPartySession(deps, grant, sessionId, "session.first_party_mcp.call");
      return json(await listSlackAgentChatsForSession(deps, { grant, sessionId, limit }));
    },
  );

  server.registerTool(
    "slack_agent_propose",
    {
      description: SLACK_AGENT_PROPOSE_TOOL_DESCRIPTION,
      inputSchema: {
        name: z4.string().min(1).max(80),
        description: z4.string().min(1).max(200),
        instructions: z4.string().max(CARD_INSTRUCTIONS_MAX_CHARS).optional(),
        workspace: z4.string().min(1).max(200).optional(),
        avatar: AvatarInput.unwrap().unwrap(),
      },
    },
    async ({ name, description, instructions, workspace, avatar }) => {
      if (!sessionId)
        throw new ToolRefusal("Proposing an agent requires a chat started from Slack");
      await authorizeFirstPartySession(deps, grant, sessionId, "session.first_party_mcp.call");
      const exactAvatar = avatarFromToolInput(avatar);
      if (!exactAvatar) throw new ToolArgumentError("An icon is required");
      return json(
        await proposeSlackAgentFromChat(deps, {
          grant,
          sessionId,
          proposal: { name, description, instructions, workspace, avatar: exactAvatar },
        }),
      );
    },
  );

  // All accepted work uses the same selected bot capability. A server-owned
  // prepared message ID is the durable delivery identity; legacy schedules can
  // still use their saved destination as a default.
  const authorizeBotPost = async () => {
    if (sessionId === null) {
      throw new ToolRefusal("Bot posting requires a chat");
    }
    await authorizeFirstPartySession(deps, grant, sessionId, "session.first_party_mcp.call");
  };
  server.registerTool(
    "slack_bot_prepare_message",
    {
      description:
        "Prepare a message as the workspace Slack bot, never as a personal Slack account. Supply channelId (a person's user ID sends them a direct message) and, if multiple bots are available, connectionId. Scheduled and interactive work use the same capability. Older schedules may omit both to use their saved destination. Nothing is sent until slack_bot_send_prepared_message is called with the returned messageId. Reuse that messageId for retries. Bot membership and organization sharing are checked when sending.",
      inputSchema: {
        connectionId: z4.string().uuid().optional(),
        // Person ids share channelId so that a server on the previous release,
        // which allows only C/G here, refuses a direct message instead of
        // dropping an unknown field and using a schedule's saved channel.
        channelId: z4
          .string()
          .regex(/^[CGUW][A-Z0-9]{2,63}$/)
          .optional(),
        text: z4.string().min(1).max(40_000),
        threadTimestamp: z4
          .string()
          .regex(/^\d{1,20}\.\d{1,12}$/)
          .optional(),
      },
    },
    async ({ text, threadTimestamp, channelId, connectionId }) => {
      await authorizeBotPost();
      const userId = channelId && /^[UW]/.test(channelId) ? channelId : undefined;
      return json(
        await prepareSlackBotPost({
          db: deps.db,
          grant,
          sessionId,
          text,
          ...(userId
            ? {
                userId,
                settings: deps.settings,
                ...(deps.slackFetch ? { slackFetch: deps.slackFetch } : {}),
                authorizeProviderRequest: authorizeBotPost,
              }
            : channelId
              ? { channelId }
              : {}),
          ...(connectionId ? { connectionId } : {}),
          ...(threadTimestamp ? { threadTimestamp } : {}),
        }),
      );
    },
  );
  server.registerTool(
    "slack_bot_send_prepared_message",
    {
      description:
        "Send a message prepared by slack_bot_prepare_message in this chat, exactly as saved, as the workspace Slack bot. If a send is interrupted or its outcome is unclear, retry with the same messageId: the send checks Slack and never posts the same message twice. Do not prepare a new message just to retry.",
      inputSchema: { messageId: z4.string().uuid() },
    },
    async ({ messageId }) => {
      await authorizeBotPost();
      const { channelId, ...sent } = await sendSlackBotPost({
        db: deps.db,
        settings: deps.settings,
        grant,
        sessionId,
        messageId,
        ...(deps.slackFetch ? { slackFetch: deps.slackFetch } : {}),
        authorizeProviderRequest: authorizeBotPost,
      });
      // A direct message is reported by the person's id; never pass on a
      // conversation id that names one.
      return json(channelId?.startsWith("D") ? sent : { channelId, ...sent });
    },
  );

  server.registerTool(
    "slack_bot_delete_message",
    {
      description:
        "Delete a message authored by the workspace-shared Slack bot. Pass the channel ID and exact message timestamp returned by a prior post or channel/thread read. Generate one operationId UUID per intended deletion and reuse it on every retry, including after an unknown outcome. Slack refuses deletion of messages not authored by this bot.",
      inputSchema: {
        connectionId: z4.string().uuid().optional(),
        operationId: z4.string().uuid(),
        channelId: z4.string().min(1).max(64),
        timestamp: z4.string().min(1).max(64),
      },
    },
    async ({ connectionId, operationId, channelId, timestamp }) =>
      json(
        await (await clientFor(connectionId)).deleteMessage({ operationId, channelId, timestamp }),
      ),
  );
}

function registerFikenTools(
  server: McpServer,
  deps: ApiRouteDeps,
  grant: AccessGrant,
  sessionId: string | null,
  json: JsonResult,
): void {
  // One resolution per requested connection per MCP server instance: the
  // bound row cannot change mid-request, and re-resolving on every tool call
  // would pay an extra connections read each time.
  const clients = new Map<string, Promise<ReturnType<typeof createFikenClient>>>();
  const clientFor = (connectionId?: string) => {
    const cacheKey = connectionId ?? "";
    let client = clients.get(cacheKey);
    if (!client) {
      client = resolveFikenConnectionForTool({
        db: deps.db,
        grant,
        sessionId,
        ...(connectionId ? { requestedConnectionId: connectionId } : {}),
      }).then((resolved) => createFikenClient(deps, resolved));
      // A failed resolution must not be cached as a poisoned entry.
      client.catch(() => clients.delete(cacheKey));
      clients.set(cacheKey, client);
    }
    return client;
  };
  const companySlugInput = z4
    .string()
    .min(1)
    .max(128)
    .optional()
    .describe(
      "Fiken company slug. Optional when the connection has a default company or access to exactly one company.",
    );
  const pageInputs = {
    page: z4.number().int().min(0).optional(),
    pageSize: z4.number().int().min(1).max(100).optional(),
  };
  const isoDate = z4
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional();

  server.registerTool(
    "fiken_companies_list",
    {
      description:
        "List the Fiken companies this workspace's Fiken connection can act on. Use the returned slug as companySlug in other fiken tools.",
      inputSchema: {
        connectionId: z4.string().uuid().optional(),
        ...pageInputs,
      },
    },
    async ({ connectionId, page, pageSize }) =>
      json(
        await (
          await clientFor(connectionId)
        ).listCompanies({
          ...(page !== undefined ? { page } : {}),
          ...(pageSize !== undefined ? { pageSize } : {}),
        }),
      ),
  );

  server.registerTool(
    "fiken_contacts_list",
    {
      description:
        "List or search contacts (customers and suppliers) in a Fiken company. Filters combine with AND. customerId used elsewhere equals a contact's contactId where customer is true.",
      inputSchema: {
        connectionId: z4.string().uuid().optional(),
        companySlug: companySlugInput,
        ...pageInputs,
        name: z4.string().min(1).max(256).optional(),
        email: z4.string().min(1).max(256).optional(),
        organizationNumber: z4.string().min(1).max(64).optional(),
        customer: z4.boolean().optional(),
        supplier: z4.boolean().optional(),
        inactive: z4.boolean().optional(),
      },
    },
    async ({ connectionId, ...input }) =>
      json(await (await clientFor(connectionId)).listContacts(input)),
  );

  server.registerTool(
    "fiken_contact_create",
    {
      description:
        "Create a contact in a Fiken company. Retrying after an unknown outcome may create a duplicate; search fiken_contacts_list first when unsure.",
      inputSchema: {
        connectionId: z4.string().uuid().optional(),
        companySlug: companySlugInput,
        name: z4.string().min(1).max(256),
        email: z4.string().min(1).max(256).optional(),
        organizationNumber: z4.string().min(1).max(64).optional(),
        phoneNumber: z4.string().min(1).max(64).optional(),
        customer: z4.boolean().optional(),
        supplier: z4.boolean().optional(),
      },
    },
    async ({ connectionId, ...input }) =>
      json(await (await clientFor(connectionId)).createContact(input)),
  );

  server.registerTool(
    "fiken_products_list",
    {
      description: "List products in a Fiken company.",
      inputSchema: {
        connectionId: z4.string().uuid().optional(),
        companySlug: companySlugInput,
        ...pageInputs,
        name: z4.string().min(1).max(256).optional(),
        active: z4.boolean().optional(),
      },
    },
    async ({ connectionId, ...input }) =>
      json(await (await clientFor(connectionId)).listProducts(input)),
  );

  server.registerTool(
    "fiken_invoices_list",
    {
      description:
        "List invoices in a Fiken company. Dates are yyyy-mm-dd; monetary amounts in results are in cents/øre of the invoice currency.",
      inputSchema: {
        connectionId: z4.string().uuid().optional(),
        companySlug: companySlugInput,
        ...pageInputs,
        issueDateGe: isoDate,
        issueDateLe: isoDate,
        customerId: z4.number().int().positive().optional(),
        settled: z4.boolean().optional(),
        invoiceNumber: z4.string().min(1).max(64).optional(),
      },
    },
    async ({ connectionId, ...input }) =>
      json(await (await clientFor(connectionId)).listInvoices(input)),
  );

  server.registerTool(
    "fiken_invoice_get",
    {
      description: "Read a single Fiken invoice by its invoiceId.",
      inputSchema: {
        connectionId: z4.string().uuid().optional(),
        companySlug: companySlugInput,
        invoiceId: z4.number().int().positive(),
      },
    },
    async ({ connectionId, ...input }) =>
      json(await (await clientFor(connectionId)).getInvoice(input)),
  );

  server.registerTool(
    "fiken_invoice_draft_create",
    {
      description:
        "Create an invoice DRAFT in Fiken. Drafts are not sent to the customer; a human finishes and sends them from Fiken. unitPriceCents is the net price per unit in cents/øre. Each line needs either productId or an incomeAccount + vatType. Generate one operationId UUID per intended draft and reuse that same UUID on every retry; a retry returns the existing draft instead of duplicating it.",
      inputSchema: {
        connectionId: z4.string().uuid().optional(),
        companySlug: companySlugInput,
        operationId: z4.string().uuid(),
        customerId: z4.number().int().positive(),
        daysUntilDueDate: z4.number().int().min(0).max(365),
        invoiceText: z4.string().max(500).optional(),
        yourReference: z4.string().max(128).optional(),
        ourReference: z4.string().max(128).optional(),
        currency: z4
          .string()
          .regex(/^[A-Z]{3}$/)
          .optional(),
        bankAccountNumber: z4.string().min(1).max(64).optional(),
        lines: z4
          .array(
            z4.object({
              description: z4.string().max(200).optional(),
              productId: z4.number().int().positive().optional(),
              unitPriceCents: z4.number().int().optional(),
              vatType: z4.string().min(1).max(64).optional(),
              quantity: z4.number().positive(),
              discountPercent: z4.number().min(0).max(100).optional(),
              incomeAccount: z4.string().min(1).max(16).optional(),
              comment: z4.string().max(200).optional(),
            }),
          )
          .min(1)
          .max(100),
      },
    },
    async ({ connectionId, ...input }) =>
      json(await (await clientFor(connectionId)).createInvoiceDraft(input)),
  );

  server.registerTool(
    "fiken_bank_accounts_list",
    {
      description:
        "List bank accounts in a Fiken company, including reconciled balances in cents/øre.",
      inputSchema: {
        connectionId: z4.string().uuid().optional(),
        companySlug: companySlugInput,
        ...pageInputs,
        inactive: z4.boolean().optional(),
      },
    },
    async ({ connectionId, ...input }) =>
      json(await (await clientFor(connectionId)).listBankAccounts(input)),
  );

  server.registerTool(
    "fiken_purchases_list",
    {
      description: "List purchases in a Fiken company. Dates are yyyy-mm-dd.",
      inputSchema: {
        connectionId: z4.string().uuid().optional(),
        companySlug: companySlugInput,
        ...pageInputs,
        dateGe: isoDate,
        dateLe: isoDate,
        paid: z4.boolean().optional(),
      },
    },
    async ({ connectionId, ...input }) =>
      json(await (await clientFor(connectionId)).listPurchases(input)),
  );

  server.registerTool(
    "fiken_sales_list",
    {
      description: "List sales in a Fiken company. Dates are yyyy-mm-dd.",
      inputSchema: {
        connectionId: z4.string().uuid().optional(),
        companySlug: companySlugInput,
        ...pageInputs,
        dateGe: isoDate,
        dateLe: isoDate,
        settled: z4.boolean().optional(),
      },
    },
    async ({ connectionId, ...input }) =>
      json(await (await clientFor(connectionId)).listSales(input)),
  );
}

/** Only a prompt explicitly supplied through the human/API channel may redirect a user-paused goal. */
export function isHumanDirectedTurn(turn: { source: string }): boolean {
  return turn.source === "user" || turn.source === "api";
}

/**
 * Sacred user pause: a goal a human paused (pausedReason 'user_pause') must
 * never be resurrected by a MACHINE turn. Child-completion notification turns
 * carry a "resume it now" nudge; without this guard the agent processing one of
 * them would call goal_set and re-arm the exact autonomous loop the user just
 * paused (the runaway that made Pause feel broken). A genuine user message
 * still redirects freely (it is not a child-notification turn), and the
 * human-driven API resume path (PATCH /goal) is unaffected.
 *
 * Classification is by CALLER IDENTITY — `callerTurnId` is the turn that minted
 * this MCP token (signed into it by the worker at turn setup). We deliberately
 * do NOT read the session's live `active_turn_id`: that pointer can flip to a
 * different turn between reads (a machine turn ends and a human turn becomes
 * active mid-check), which would misclassify the caller and, worst case, refuse
 * a legitimate human `goal_set` — inverting the guard against the very human
 * power it must preserve. A caller turn's source/metadata are immutable, so this
 * read is race-free. No caller identity ⇒ fail OPEN (only a positively
 * identified machine child-notification caller is refused).
 */
export async function assertGoalReactivationAllowed(
  deps: ApiRouteDeps,
  workspaceId: string,
  sessionId: string,
  callerTurnId: string | null,
): Promise<void> {
  if (!callerTurnId) {
    return;
  }
  const goal = await getSessionGoal(deps.db, workspaceId, sessionId);
  if (!goal || goal.status !== "paused" || goal.pausedReason !== "user_pause") {
    return;
  }
  const turn = await getSessionTurn(deps.db, workspaceId, callerTurnId);
  if (turn && !isHumanDirectedTurn(turn)) {
    throw new ToolRefusal(
      "This session was paused by the user. An internal turn cannot resume or replace the goal — only a new human/API prompt can. Report your findings and do not call goal_set.",
    );
  }
}

/**
 * `wait_for_input`'s description: the single statement of how a wait behaves.
 * It names no tool or feature a session may lack (goals, child sessions,
 * Steer, Codemode); the system prompt adds that guidance only where it applies.
 */
export const WAIT_FOR_INPUT_DESCRIPTION =
  "End this turn and wait out of turn. If you are only waiting for the person's answer, do not call it: reply and end your turn, and their answer arrives as a new message. Use it only while something you started is still running or for an explicit timer, not for work you can still advance; for a long or uncertain wait, use it in place of sleeping or polling inside the turn. When this turn answers a person's message, put the complete answer in reply, shown exactly as written; text written before this call may reach them only as a short summary. On success the runtime ends the turn after this tool batch. A new message, scheduled input, the result of work you started through your tools (outside systems such as CI only through a configured event trigger or schedule), or the deadline starts the next turn. timeoutSeconds is a safety deadline, not a blocking wait: choose it for the dependency or an explicit check or update cadence, potentially hours or days within the schema limits, not for reassurance; no short wait or status check is needed first, and the deadline never cancels a command. The turn's first absolute deadline persists and repeated calls do not extend it: after answering a question during a wait, keep the same reason and pass the time remaining. If less than the schema minimum remains or the deadline has passed, a turn that only answered a question and consumed no other machine input may end without a new wait, and the deadline still wakes you once to recheck what you were waiting for; otherwise register a valid wait if still needed and say how the deadline changed.";

function registerGoalTools(
  server: McpServer,
  deps: ApiRouteDeps,
  grant: AccessGrant,
  sessionId: string,
  json: (value: unknown) => { content: Array<{ type: "text"; text: string }> },
): void {
  // Each tool's description states its byte limits and the normal-spacing,
  // ledger-not-answer rule once; the schema enforces the limit per field.
  const boundedGoalToolString = (maxBytes: number, field: string, purpose: string) =>
    z4
      .string()
      .min(1)
      .max(maxBytes)
      .describe(purpose)
      .refine((value) => sessionGoalUtf8Bytes(value) <= maxBytes, {
        message: `${field} exceeds ${maxBytes} UTF-8 bytes`,
      });
  const goalText = boundedGoalToolString(
    SESSION_GOAL_TEXT_MAX_BYTES,
    "goal text",
    "The human-readable standing objective, not a progress report.",
  );
  const successCriteriaSchema = boundedGoalToolString(
    SESSION_GOAL_SUCCESS_CRITERIA_MAX_BYTES,
    "goal success criteria",
    "Human-readable conditions that prove the full objective is achieved.",
  );
  const goalRationale = boundedGoalToolString(
    SESSION_GOAL_RATIONALE_MAX_BYTES,
    "goal rationale",
    "A short human-readable explanation of the goal change or blocker and what must happen next.",
  );
  const progressNoteSchema = boundedGoalToolString(
    SESSION_GOAL_PROGRESS_MAX_BYTES,
    "goal progress note",
    "A short human-readable status of concrete progress toward the unchanged goal.",
  );
  const inputWaitReasonSchema = boundedGoalToolString(
    2 * 1024,
    "session input wait reason",
    "One short human-readable sentence explaining the dependency being awaited.",
  ).refine((value) => value.trim().length > 0, {
    message: "session input wait reason must not be blank",
  });
  server.registerTool(
    "goal_set",
    {
      description:
        "Create a goal for a long-running objective that needs several turns or continued autonomous work, when this session has none or its goal is completed; answer a short or single-step request directly without a goal. text is the human-readable objective and successCriteria states its completion conditions; each allows 8192 UTF-8 bytes. These are ledger fields, not the final answer: keep normal spaces and sentences, and summarize instead of squeezing words. Declare user-facing native document reports with reportRequirements before producing them. While active, idle moments synthesize continuation turns until goal_complete or goal_pause. To change an active or paused goal, use goal_update with its objective revision, a change kind, and rationale.",
      // `maxAutoContinuations` is deliberately not agent-facing: the ceiling is
      // API/scheduled-task pacing configuration, and an agent that set its own
      // cap used to silence its orchestration for hours. Continuation pacing is
      // the deployment's input-aware idle backoff instead.
      inputSchema: {
        text: goalText,
        successCriteria: successCriteriaSchema.optional(),
        reportRequirements: SessionGoalReportRequirements.optional(),
      },
    },
    async ({ text, successCriteria, reportRequirements }) => {
      await authorizeFirstPartySession(deps, grant, sessionId, "session.goal.write");
      await requireSession(deps.db, grant.workspaceId, sessionId);
      const existing = await getSessionGoal(deps.db, grant.workspaceId, sessionId);
      if (existing && existing.status !== "completed") {
        throw new ToolRefusal(
          `this session's goal is ${existing.status} at objective revision ${existing.objectiveRevision}; use goal_update to revise it`,
        );
      }
      const callerTurnId =
        typeof grant.metadata?.["turnId"] === "string"
          ? (grant.metadata["turnId"] as string)
          : null;
      await assertGoalReactivationAllowed(deps, grant.workspaceId, sessionId, callerTurnId);
      const context = exactAgentCommandContext(grant, sessionId);
      const { goal, replaced, events } = await upsertSessionGoalWithEvent(deps.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        sessionId,
        text,
        successCriteria: successCriteria ?? null,
        ...(reportRequirements !== undefined ? { reportRequirements } : {}),
        maxAutoContinuations: null,
        createdBy: "agent",
        actor: "agent",
        commandActor: {
          type: "agent_attempt",
          sessionId: context.callerSessionId,
          turnId: context.callerTurnId,
          attemptId: context.callerAttemptId,
          executionGeneration: context.callerExecutionGeneration,
        },
      });
      if (events.length > 0) {
        await deps.bus.publish(grant.workspaceId, sessionId, events);
      }
      return json(
        mcpMutationReceipt({
          operation: "goal_set",
          committed: true,
          outcome: replaced ? "updated" : "created",
          changed: true,
          resource: {
            type: "session_goal",
            id: goal.id,
            version: goal.version,
            state: goal.status,
          },
          timestamp: goal.updatedAt,
          idempotency: { status: "not_supported" },
          facts: { replaced },
          nextAction: { tool: "session_get", arguments: { sessionId } },
        }),
      );
    },
  );

  server.registerTool(
    "goal_update",
    {
      description:
        "Maintain your operational goal as user direction or meaningful new evidence clarifies the intended outcome. text and successCriteria each allow 8192 UTF-8 bytes; rationale allows 2048 UTF-8 bytes for a short human-readable explanation. These are ledger fields, not the final answer: use normal spaces and summarize instead of squeezing words. Changes apply directly unless the user explicitly configured review_changes; refinement, adaptation, and replacement are audit classifications, not approval gates under the default policy. Use the exact expected objective revision. Updating a goal grants no additional authority and cannot change root constraints. Progress notes belong in goal_progress (8192 UTF-8 bytes), not a semantic goal rewrite; deliver the answer in your final reply.",
      inputSchema: {
        text: goalText.optional(),
        successCriteria: successCriteriaSchema.nullable().optional(),
        changeKind: z4.enum(["refinement", "adaptation", "replacement"]),
        rationale: goalRationale,
        expectedObjectiveRevision: z4.number().int().positive(),
        idempotencyKey: z4.guid(),
      },
    },
    async ({
      text,
      successCriteria,
      changeKind,
      rationale,
      expectedObjectiveRevision,
      idempotencyKey,
    }) => {
      await authorizeFirstPartySession(deps, grant, sessionId, "session.goal.write");
      if (text === undefined && successCriteria === undefined) {
        throw new ToolArgumentError("goal_update requires text or successCriteria");
      }
      const context = exactAgentCommandContext(grant, sessionId);
      const command = {
        accountId: grant.accountId,
        actor: {
          type: "agent_attempt" as const,
          attemptId: context.callerAttemptId,
          sessionId: context.callerSessionId,
          turnId: context.callerTurnId,
          executionGeneration: context.callerExecutionGeneration,
        },
        operationKey: idempotencyKey,
      };
      const semantic = await updateSessionGoalWithEvent(deps.db, grant.workspaceId, sessionId, {
        ...(text !== undefined ? { text } : {}),
        ...(successCriteria !== undefined ? { successCriteria } : {}),
        changeKind,
        rationale,
        expectedObjectiveRevision,
        actor: "agent",
        command,
      });
      await publishDurableSessionEvents(deps.bus, grant.workspaceId, sessionId, semantic.events);
      return json({
        ...semantic.goal,
        operationId: semantic.operationId,
        replay: semantic.replay,
        outcome: semantic.outcome,
        proposalId: semantic.proposalId,
        ...(semantic.outcome === "unchanged"
          ? {
              message: `Nothing changed: the goal already has this content, so its objective revision stays ${semantic.goal.objectiveRevision}.`,
            }
          : {}),
      });
    },
  );

  server.registerTool(
    "goal_progress",
    {
      description:
        "Record concrete progress toward the unchanged active goal. progressNote is a short human-readable status with useful milestones, at most 8192 UTF-8 bytes. Use normal spaces and sentences; summarize instead of compressing words. It is not the deliverable, a raw command transcript, or instructions for the next turn; the final answer still belongs in chat. Optionally append reportRequirements for secondary user-facing reports discovered during other work; existing requirement IDs and titles cannot be changed or removed. This does not change goal text, success criteria, mutation policy, or objective revision. Do not use it merely to keep the continuation loop alive.",
      inputSchema: {
        progressNote: progressNoteSchema,
        idempotencyKey: z4.guid(),
        reportRequirements: SessionGoalReportRequirements.optional(),
      },
    },
    async ({ progressNote, idempotencyKey, reportRequirements }) => {
      await authorizeFirstPartySession(deps, grant, sessionId, "session.goal.write");
      const context = exactAgentCommandContext(grant, sessionId);
      const { goal, events, operationId, replay } = await recordSessionGoalProgressWithEvent(
        deps.db,
        grant.workspaceId,
        sessionId,
        {
          progressNote,
          ...(reportRequirements !== undefined ? { reportRequirements } : {}),
          command: {
            accountId: grant.accountId,
            actor: {
              type: "agent_attempt",
              attemptId: context.callerAttemptId,
              sessionId: context.callerSessionId,
              turnId: context.callerTurnId,
              executionGeneration: context.callerExecutionGeneration,
            },
            operationKey: idempotencyKey,
          },
        },
      );
      await publishDurableSessionEvents(deps.bus, grant.workspaceId, sessionId, events);
      return json({ ...goal, operationId, replay });
    },
  );

  server.registerTool(
    "wait_for_input",
    {
      // The one statement of how a wait behaves. The system prompt says only
      // when to end a turn on one, and only for the features a session has,
      // so this text names no tool or feature a session may lack.
      description: WAIT_FOR_INPUT_DESCRIPTION,
      inputSchema: {
        reply: z4
          .string()
          .nullish()
          .describe(
            "Your complete message to the person, shown verbatim (Markdown, tables and artifact images work); do not also write it before this call.",
          ),
        reason: inputWaitReasonSchema.describe(
          "Shown directly to the user (at most 2048 UTF-8 bytes): one short, natural sentence with normal spacing saying what you are waiting for, without internal IDs, cursors, commit hashes, paths or continuation instructions. Example: Waiting for the build and database checks to finish.",
        ),
        timeoutSeconds: z4
          .number()
          .int()
          .min(SESSION_INPUT_WAIT_MIN_SECONDS)
          .max(SESSION_INPUT_WAIT_MAX_SECONDS),
        idempotencyKey: z4.guid().optional(),
      },
    },
    async ({ reason, timeoutSeconds, idempotencyKey }) => {
      await authorizeFirstPartySession(deps, grant, sessionId, "session.control");
      const context = exactAgentCommandContext(grant, sessionId);
      const operationKey =
        idempotencyKey ??
        `wait-for-input:${context.callerTurnId}:${createHash("sha256")
          .update(JSON.stringify({ reason, timeoutSeconds }))
          .digest("hex")
          .slice(0, 32)}`;
      const { events, operationId, replay, deadlineAt } = await waitForSessionInputWithEvent(
        deps.db,
        grant.workspaceId,
        sessionId,
        {
          reason,
          timeoutSeconds,
          command: {
            accountId: grant.accountId,
            actor: {
              type: "agent_attempt",
              attemptId: context.callerAttemptId,
              sessionId: context.callerSessionId,
              turnId: context.callerTurnId,
              executionGeneration: context.callerExecutionGeneration,
            },
            operationKey,
          },
        },
      );
      await publishDurableSessionEvents(deps.bus, grant.workspaceId, sessionId, events);
      return json({
        status: "waiting_for_input",
        deadlineAt,
        operationId,
        replay,
        nextAction:
          "The runtime yields this turn after the tool batch settles. Relevant input or the timeout deadline will start a new turn; the timeout does not cancel commands.",
      });
    },
  );

  server.registerTool(
    "goal_complete",
    {
      description:
        "Mark the session goal as completed with short concrete proof for the goal ledger (evidence: at most 8192 characters). Evidence is not the deliverable; do not squeeze a report into it or remove spaces to fit. Put your final answer to the user in reply (the requested deliverable, or its summary and retained artifact link): it is shown exactly as written and the runtime ends the turn after this tool batch, so call this tool on its own after you have seen your last results. Without reply, reply to the user after this tool succeeds. Completion stops automatic goal continuations. Every persisted report requirement must have a matching reportDeliveries entry with a native document artifactId and its server-issued inspectionReceiptId from a post-edit body inspection; missing, stale, inaccessible or summary-only proof fails, so inspect again after an edit. Omit reportDeliveries only when no reports were declared.",
      inputSchema: {
        evidence: z4
          .string()
          .min(1)
          .max(8192)
          .describe("Short ledger proof; not the final answer."),
        // Read by the runtime, which ends the turn with it as the final
        // answer once the completion succeeds; the ledger never stores it.
        reply: z4
          .string()
          .nullish()
          .describe(
            "Your final answer, shown verbatim (Markdown, tables and artifact images work); do not also write it before this call.",
          ),
        reportDeliveries: SessionGoalReportDeliveries.optional(),
      },
    },
    async ({ evidence, reply, reportDeliveries }) => {
      await authorizeFirstPartySession(deps, grant, sessionId, "session.goal.write");
      await requireSession(deps.db, grant.workspaceId, sessionId);
      const existing = await getSessionGoal(deps.db, grant.workspaceId, sessionId);
      if (!existing) {
        throw new ToolRefusal("this session has no goal; use goal_set first");
      }
      const context = exactAgentCommandContext(grant, sessionId);
      const reportArtifactActor = editableArtifactActorForGrant(grant, "0000000000000001");
      if (reportArtifactActor.kind !== "agent")
        throw new Error("Goal completion requires exact agent authority");
      const { goal, events } = await setSessionGoalStatusWithEvent(
        deps.db,
        grant.workspaceId,
        sessionId,
        {
          status: "completed",
          evidence,
          ...(reportDeliveries !== undefined ? { reportDeliveries } : {}),
          reportArtifactActor,
          commandActor: {
            type: "agent_attempt",
            sessionId: context.callerSessionId,
            turnId: context.callerTurnId,
            attemptId: context.callerAttemptId,
            executionGeneration: context.callerExecutionGeneration,
          },
          event: { type: "goal.completed", evidence },
        },
      );
      const changed = events.length > 0;
      if (events.length > 0) {
        await deps.bus.publish(grant.workspaceId, sessionId, events);
      }
      return json({
        ...mcpMutationReceipt({
          operation: "goal_complete",
          committed: true,
          outcome: changed ? "updated" : "unchanged",
          changed,
          resource: {
            type: "session_goal",
            id: goal.id,
            version: goal.version,
            state: goal.status,
          },
          timestamp: goal.updatedAt,
          idempotency: { status: "not_supported" },
          nextAction: { tool: "session_get", arguments: { sessionId } },
        }),
        reportDeliveries: SessionGoalReportDeliveries.parse(
          goal.metadata.reportDeliveriesV1 ?? [],
        ).map((delivery) => ({
          ...delivery,
          artifactReference: `[Open report](artifact:${delivery.artifactId})`,
        })),
        handoff: reply?.trim()
          ? "Your reply is this turn's final answer and ends the turn after this tool batch; if this turn still continues, give that answer as your final reply."
          : "Now reply to the user with the requested deliverable, or its summary and retained artifact link. The evidence is only ledger proof; this receipt does not deliver your final answer.",
      });
    },
  );

  server.registerTool(
    "goal_pause",
    {
      description:
        "Pause the session goal with an evidence-based rationale when no meaningful authorized progress remains. rationale (at most 2048 UTF-8 bytes; keep normal spaces and summarize instead of compressing words) states the blocker and what must change to resume. Investigate recoverable failures and try plausible safe alternatives that could materially help; no fixed turn or retry count is required. A task that seems infeasible, missing data or a result you cannot verify is not by itself a reason to pause: if you still pause after trying those alternatives, name the ones you tried. A definitive missing permission or required human decision can justify pausing immediately. Work already in flight or a meaningful timed recheck uses the available waiting mechanism instead. Tool approvals remain human-only. No further continuation turns are synthesized until the goal is resumed or replaced.",
      inputSchema: { rationale: goalRationale },
    },
    async ({ rationale }) => {
      await authorizeFirstPartySession(deps, grant, sessionId, "session.goal.write");
      await requireSession(deps.db, grant.workspaceId, sessionId);
      const existing = await getSessionGoal(deps.db, grant.workspaceId, sessionId);
      if (!existing) {
        throw new ToolRefusal("this session has no goal; use goal_set first");
      }
      const { goal, events } = await setSessionGoalStatusWithEvent(
        deps.db,
        grant.workspaceId,
        sessionId,
        {
          status: "paused",
          rationale,
          pausedReason: "agent",
          event: {
            type: "goal.paused",
            actor: "agent",
            reason: "agent",
            rationale,
          },
        },
      );
      const changed = events.length > 0;
      if (events.length > 0) {
        await deps.bus.publish(grant.workspaceId, sessionId, events);
      }
      return json(
        mcpMutationReceipt({
          operation: "goal_pause",
          committed: true,
          outcome: changed ? "updated" : "unchanged",
          changed,
          resource: {
            type: "session_goal",
            id: goal.id,
            version: goal.version,
            state: goal.status,
          },
          timestamp: goal.updatedAt,
          idempotency: { status: "not_supported" },
          nextAction: { tool: "session_get", arguments: { sessionId } },
        }),
      );
    },
  );
  server.registerTool(
    "goal_resume",
    {
      description:
        "Resume this session's paused goal when the user asks you to continue (whoever paused it), or when the blocker you paused for has cleared. A user's question alone is not a reason to resume: answer it and leave the goal paused. Already active is a successful no-op. Preserves the objective and resets continuation counters.",
      inputSchema: {},
    },
    async () => {
      await authorizeFirstPartySession(deps, grant, sessionId, "session.goal.write");
      const goalSession = await requireSession(deps.db, grant.workspaceId, sessionId);
      const existing = await getSessionGoal(deps.db, grant.workspaceId, sessionId);
      if (!existing) {
        throw new ToolRefusal("this session has no goal; use goal_set first");
      }
      // A goal whose chat a failure stopped continues only when a message
      // revives the chat, as the REST resume answers.
      if (goalStoppedWithFailedChat(existing, goalSession.status)) {
        throw new ToolRefusal(GOAL_SESSION_FAILED_RATIONALE);
      }
      const { goal, events, workflowWakeRevision } = await setSessionGoalStatusWithEvent(
        deps.db,
        grant.workspaceId,
        sessionId,
        {
          status: "active",
          beforeResume: (tx, session, causalTurn) =>
            assertGoalResumeAllowed({ ...deps, db: tx }, session, causalTurn),
          event: { type: "goal.resumed", actor: "agent" },
        },
      );
      const changed = events.length > 0;
      if (events.length > 0) {
        await deps.bus.publish(grant.workspaceId, sessionId, events);
      }
      if (workflowWakeRevision !== null) {
        await deps.workflowClient.wakeSessionWorkflow({
          accountId: grant.accountId,
          workspaceId: grant.workspaceId,
          sessionId,
          workflowId: workflowIdForSession(sessionId),
          wakeRevision: workflowWakeRevision,
        });
      }
      return json(
        mcpMutationReceipt({
          operation: "goal_resume",
          committed: true,
          outcome: changed ? "updated" : "unchanged",
          changed,
          resource: {
            type: "session_goal",
            id: goal.id,
            version: goal.version,
            state: goal.status,
          },
          timestamp: goal.updatedAt,
          idempotency: { status: "not_supported" },
          nextAction: { tool: "session_get", arguments: { sessionId } },
        }),
      );
    },
  );
}

type JsonResult = (value: unknown) => {
  content: Array<{ type: "text"; text: string }>;
};

async function authorizeFirstPartySession(
  deps: ApiRouteDeps,
  grant: AccessGrant,
  sessionId: string,
  operation: SessionAuthorizationOperation,
): Promise<ResolvedSessionAuthorization | null> {
  return await requireSessionAuthorization(deps, grant, {
    sessionId,
    operation,
    surface: "first_party_mcp",
  });
}

function registerWorkspaceArtifactTools(
  server: McpServer,
  deps: ApiRouteDeps,
  grant: AccessGrant,
  sessionId: string,
  json: JsonResult,
): void {
  const attempt = () => {
    const claims = exactAgentAttemptClaims(grant);
    if (!claims) throw new Error("Exact signed artifact attempt authority is required.");
    return claims;
  };
  const authorize = async () => {
    await authorizeFirstPartySession(deps, grant, sessionId, "session.first_party_mcp.call");
  };
  const canReadProvenanceSession = (sourceSessionId: string): Promise<boolean> =>
    authorizeFirstPartySession(deps, grant, sourceSessionId, "session.read")
      .then(() => true)
      .catch((error) => {
        if (error instanceof SessionAuthorizationDeniedError) return false;
        throw error;
      });
  const mutation = async (response: WorkspaceArtifactMutationResponse) => ({
    ...(await projectWorkspaceArtifactMutationProvenance(response, canReadProvenanceSession)),
    artifactReference: `[Open app](artifact:${response.artifact.id})`,
  });
  // A published Site follows its Site here exactly as through the API routes:
  // the same hook resyncs the edge and scans a version that became current.
  const siteMutation = async (response: WorkspaceArtifactMutationResponse, scan: boolean) =>
    await mutation(await afterSiteArtifactMutation(deps, response, { scan }));

  const prepare = (
    html: string | undefined,
    source?: {
      entrypoint: string;
      files: Array<{ path: string; content: string }>;
    },
    requestedTools?: Array<{ serverId: string; toolName: string }>,
    uploadId?: string,
  ) => {
    if (!deps.objectStorage) throw new Error("Object storage is not configured");
    return prepareWorkspaceArtifactPublication(deps, grant, {
      ...(html === undefined ? {} : { html }),
      ...(uploadId ? { uploadId } : {}),
      ...(source ? { source } : {}),
      ...(requestedTools ? { requestedTools } : {}),
    });
  };
  // The published page's HTML, for its script warnings: inline HTML as sent,
  // an upload read back from storage. Null when it is too heavy to read,
  // can't be read or takes over a second; the publish never fails for this.
  const publishedHtml = async (
    prepared: { contentKey: string; sizeBytes: number },
    html: string | undefined,
  ): Promise<string | null> => {
    if (html !== undefined) return html;
    if (prepared.sizeBytes > SITE_PAGE_HEAVY_BYTES || !deps.objectStorage) return null;
    const storage = deps.objectStorage;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        storage
          .getObjectBytes(prepared.contentKey)
          .then((object) => (object ? new TextDecoder().decode(object.bytes) : null)),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), 1000);
        }),
      ]);
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  };
  const provenance = (
    idempotencyKey: string,
    sourceToolName:
      | "artifacts_create"
      | "artifacts_publish"
      | "artifacts_rollback"
      | "artifacts_archive"
      | "artifacts_restore",
  ) => {
    const claims = attempt();
    return {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      operationKey: `attempt:${createHash("sha256")
        .update(`${claims.sessionId}:${claims.turnId}:${idempotencyKey}`)
        .digest("hex")}`,
      actorSubjectId: grant.subjectId,
      sourceSessionId: claims.sessionId,
      sourceTurnId: claims.turnId,
      sourceAttemptId: claims.attemptId,
      sourceExecutionGeneration: claims.executionGeneration,
      sourceToolName,
    };
  };

  server.registerTool(
    "artifacts_prepare_upload",
    {
      description:
        'Get signed upload URLs for an app\'s HTML, optional source JSON, for a multi-file build optional assets JSON {files: [{path, base64}]} holding every build file beside the entry HTML, and optional server code JSON {main, files: [{path, content}], tools?, egress?, secrets?} (see the sites Skill; omit it to keep the current code, {"files": []} removes it). Upload with curl or fetch, then pass uploadId to artifacts_create/artifacts_publish. No hashes or sizes needed. Source and assets uploads may be omitted for single-file apps.',
      inputSchema: {},
    },
    async () => {
      await authorize();
      return json(await prepareWorkspaceArtifactUpload(deps, grant));
    },
  );

  server.registerTool(
    "artifacts_get_source",
    {
      description:
        "Get artifact metadata, version id, and the version's source: its source JSON (or HTML when source is null; edit the HTML then) and its server code files (server, null without code). Each comes with a signed download URL, and with its text in content when the whole app is small; download only what has no content, with curl or Bun. Omit versionId for the current version.",
      inputSchema: {
        artifactId: z4.string().uuid(),
        versionId: z4.string().uuid().optional(),
      },
    },
    async ({ artifactId, versionId }) => {
      await authorize();
      if (!deps.objectStorage) throw new Error("Object storage is not configured");
      const viewer = await siteViewerForGrant(deps.db, grant);
      const [rawDetail, ref] = await Promise.all([
        getWorkspaceArtifact(deps.db, grant.workspaceId, viewer, artifactId),
        getWorkspaceArtifactContentRef(deps.db, grant.workspaceId, viewer, artifactId, versionId),
      ]);
      const sourceAuthorizations = new Map<string, Promise<boolean>>();
      const canReadSourceSession = (sourceSessionId: string): Promise<boolean> => {
        const existing = sourceAuthorizations.get(sourceSessionId);
        if (existing) return existing;
        const decision = canReadProvenanceSession(sourceSessionId);
        sourceAuthorizations.set(sourceSessionId, decision);
        return decision;
      };
      const [detail, projectedVersion] = await Promise.all([
        projectWorkspaceArtifactDetailProvenance(rawDetail, canReadSourceSession),
        projectWorkspaceArtifactVersionProvenance(ref.version, canReadSourceSession),
      ]);
      const storage = deps.objectStorage;
      const [downloads, serverManifest] = await Promise.all([
        workspaceArtifactDownloads(storage, ref, "sandbox"),
        getAppServerManifest(deps.db, grant.workspaceId, artifactId, ref.version.id),
      ]);
      const inline = await inlineAppSource(
        storage,
        ref,
        (serverManifest?.files ?? []).map((file) => ({
          key: appServerObjectKey(grant.workspaceId, file.sha256),
          sizeBytes: file.sizeBytes,
        })),
      );
      if (inline.page !== null) {
        if (downloads.source) Object.assign(downloads.source, { content: inline.page });
        else Object.assign(downloads.html, { content: inline.page });
      }
      // The version's server code: download each file to edit it, then upload
      // the whole bundle again ({main, files, tools, egress, secrets,
      // toolResults}); keeping toolResults keeps what env.tools.call returns.
      const serverCode = serverManifest
        ? {
            main: serverManifest.main,
            tools: serverManifest.tools ?? [],
            egress: serverManifest.egress,
            secrets: serverManifest.secrets,
            toolResults: serverManifest.toolResults ?? "raw",
            files: await Promise.all(
              serverManifest.files.map(async (file, index) => {
                const signed = await storage.createGetUrl({
                  key: appServerObjectKey(grant.workspaceId, file.sha256),
                  audience: "sandbox",
                });
                const content = inline.server[index] ?? null;
                return {
                  path: file.path,
                  url: signed.url,
                  expiresAt: signed.expiresAt,
                  ...(content === null ? {} : { content }),
                };
              }),
            ),
          }
        : null;
      return json({
        detail,
        version: projectedVersion,
        downloads,
        server: serverCode,
        artifactReference: `[Open app](artifact:${artifactId})`,
      });
    },
  );

  server.registerTool(
    "artifacts_create",
    {
      description:
        'Create and publish an app from a complete HTML document. Its audience follows this chat unless you set visibility: in an Only me chat it is Only me (just the person you act for can see it; they can share it with the workspace from the app page, and in a Personal workspace publishing it to the web shares it), otherwise everyone in the workspace can open it. Set visibility to "workspace" or "private" only when the person asks for that audience. The exact HTML runs in an opaque-origin sandboxed iframe with JavaScript, external resources, forms, popups, and downloads enabled, but without parent-origin authority or top-level navigation. Keep the HTML small: compress images and link video or large media instead of embedding them; the result lists warnings for a heavy page and for inline scripts that fail before they run.',
      inputSchema: {
        title: z4.string().min(1).max(120),
        description: z4.string().max(2000).nullable().optional(),
        slug: z4
          .string()
          .regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/)
          .max(96)
          .optional(),
        html: z4.string().min(1).max(WORKSPACE_ARTIFACT_HTML_MAX_UTF8_BYTES).optional(),
        uploadId: z4.string().uuid().optional(),
        source: z4
          .object({
            entrypoint: z4.string().min(1).max(256),
            files: z4
              .array(
                z4.object({
                  path: z4.string().min(1).max(256),
                  content: z4.string(),
                }),
              )
              .min(1)
              .max(WORKSPACE_ARTIFACT_SOURCE_MAX_FILES),
          })
          .optional(),
        requestedTools: z4
          .array(
            z4.object({
              serverId: z4.string().min(1).max(256),
              toolName: z4.string().min(1).max(512),
            }),
          )
          .max(WORKSPACE_ARTIFACT_REQUESTED_TOOLS_MAX)
          .optional(),
        visibility: z4.enum(["private", "workspace"]).optional(),
        idempotencyKey: z4.string().min(1).max(200),
      },
    },
    async ({
      title,
      description,
      slug,
      html,
      source,
      requestedTools,
      visibility,
      idempotencyKey,
      uploadId,
    }) => {
      await authorize();
      const audience = await resolveNewSiteAudience({
        db: deps.db,
        settings: deps.settings,
        grant,
        viewer: await siteViewerForGrant(deps.db, grant),
        requested: visibility,
        sourceSessionId: attempt().sessionId,
      });
      const artifactId = crypto.randomUUID();
      const slugBase = slug ?? (normalizeWorkspaceArtifactSlug(title) || "artifact");
      const resolvedSlug = slug ?? `${slugBase.slice(0, 87)}-${artifactId.slice(0, 8)}`;
      const prepared = await prepare(html, source, requestedTools, uploadId);
      return json(
        withSitePageScriptWarnings(
          withSitePageSizeWarnings(
            await mutation(
              await createWorkspaceArtifact(deps.db, {
                artifactId,
                slug: resolvedSlug,
                requestedSlug: slug ?? null,
                title,
                description: description ?? null,
                ...audience,
                ...prepared,
                ...provenance(idempotencyKey, "artifacts_create"),
              }),
            ),
          ),
          await publishedHtml(prepared, html),
        ),
      );
    },
  );

  server.registerTool(
    "artifacts_publish",
    {
      description:
        "Publish a new immutable HTML version. The exact HTML runs in an opaque-origin sandboxed iframe. First read the current source and pass its version id for optimistic concurrency. The result lists warnings for a heavy page (embedded images or video: compress or link them instead) and for inline scripts that fail before they run.",
      inputSchema: {
        artifactId: z4.string().uuid(),
        expectedCurrentVersionId: z4.string().uuid(),
        title: z4.string().min(1).max(120).optional(),
        description: z4.string().max(2000).nullable().optional(),
        html: z4.string().min(1).max(WORKSPACE_ARTIFACT_HTML_MAX_UTF8_BYTES).optional(),
        uploadId: z4.string().uuid().optional(),
        source: z4
          .object({
            entrypoint: z4.string().min(1).max(256),
            files: z4
              .array(
                z4.object({
                  path: z4.string().min(1).max(256),
                  content: z4.string(),
                }),
              )
              .min(1)
              .max(WORKSPACE_ARTIFACT_SOURCE_MAX_FILES),
          })
          .optional(),
        requestedTools: z4
          .array(
            z4.object({
              serverId: z4.string().min(1).max(256),
              toolName: z4.string().min(1).max(512),
            }),
          )
          .max(WORKSPACE_ARTIFACT_REQUESTED_TOOLS_MAX)
          .optional(),
        idempotencyKey: z4.string().min(1).max(200),
      },
    },
    async ({
      artifactId,
      expectedCurrentVersionId,
      title,
      description,
      html,
      uploadId,
      source,
      requestedTools,
      idempotencyKey,
    }) => {
      await authorize();

      const braked = await sitePlatformBrakeToolRefusal(() =>
        requireSiteVersionPublishOpen(
          deps,
          { accountId: grant.accountId, workspaceId: grant.workspaceId },
          artifactId,
        ),
      );
      if (braked) return braked;
      const viewer = await siteViewerForGrant(deps.db, grant);
      const prepared = await prepare(html, source, requestedTools, uploadId);
      return json(
        withSitePageScriptWarnings(
          withSitePageSizeWarnings(
            await siteMutation(
              await publishWorkspaceArtifactVersion(deps.db, {
                artifactId,
                viewer,
                expectedCurrentVersionId,
                ...(title !== undefined ? { title } : {}),
                ...(description !== undefined ? { description } : {}),
                ...prepared,
                ...provenance(idempotencyKey, "artifacts_publish"),
              }),
              true,
            ),
          ),
          await publishedHtml(prepared, html),
        ),
      );
    },
  );

  server.registerTool(
    "artifacts_rollback",
    {
      description:
        "Promote an existing immutable artifact version back to current without rewriting history.",
      inputSchema: {
        artifactId: z4.string().uuid(),
        versionId: z4.string().uuid(),
        expectedCurrentVersionId: z4.string().uuid(),
        reason: z4.string().min(1).max(4096),
        idempotencyKey: z4.string().min(1).max(200),
      },
    },
    async ({ artifactId, versionId, expectedCurrentVersionId, reason, idempotencyKey }) => {
      await authorize();

      return json(
        await siteMutation(
          await rollbackWorkspaceArtifact(deps.db, {
            artifactId,
            viewer: await siteViewerForGrant(deps.db, grant),
            versionId,
            expectedCurrentVersionId,
            reason,
            ...provenance(idempotencyKey, "artifacts_rollback"),
          }),
          true,
        ),
      );
    },
  );

  server.registerTool(
    "artifacts_archive",
    {
      description:
        "Unpublish an active workspace artifact without deleting its immutable versions or retained source.",
      inputSchema: {
        artifactId: z4.string().uuid(),
        expectedCurrentVersionId: z4.string().uuid(),
        reason: z4.string().min(1).max(4096),
        idempotencyKey: z4.string().min(1).max(200),
      },
    },
    async ({ artifactId, expectedCurrentVersionId, reason, idempotencyKey }) => {
      await authorize();

      return json(
        await siteMutation(
          await setWorkspaceArtifactStatus(deps.db, {
            artifactId,
            viewer: await siteViewerForGrant(deps.db, grant),
            status: "archived",
            expectedCurrentVersionId,
            reason,
            ...provenance(idempotencyKey, "artifacts_archive"),
          }),
          false,
        ),
      );
    },
  );

  server.registerTool(
    "artifacts_restore",
    {
      description:
        "Republish an archived workspace artifact at its unchanged current immutable version.",
      inputSchema: {
        artifactId: z4.string().uuid(),
        expectedCurrentVersionId: z4.string().uuid(),
        reason: z4.string().min(1).max(4096),
        idempotencyKey: z4.string().min(1).max(200),
      },
    },
    async ({ artifactId, expectedCurrentVersionId, reason, idempotencyKey }) => {
      await authorize();

      return json(
        await siteMutation(
          await setWorkspaceArtifactStatus(deps.db, {
            artifactId,
            viewer: await siteViewerForGrant(deps.db, grant),
            status: "active",
            expectedCurrentVersionId,
            reason,
            ...provenance(idempotencyKey, "artifacts_restore"),
          }),
          false,
        ),
      );
    },
  );
}

function registerTaskNoteTools(
  server: McpServer,
  deps: ApiRouteDeps,
  grant: AccessGrant,
  sessionId: string,
  json: JsonResult,
): void {
  const attemptClaims = () => {
    const resolved = exactAgentAttemptClaims(grant);
    if (!resolved || resolved.sessionId !== sessionId) {
      throw new Error("Exact signed task-note attempt authority is required.");
    }
    return {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      ...resolved,
    };
  };
  const authorize = async () => {
    await authorizeFirstPartySession(deps, grant, sessionId, "session.first_party_mcp.call");
  };
  // A refusal the task-note routines raise becomes a typed, actionable result.
  const result = async (run: () => Promise<unknown>) => {
    try {
      return json(await run());
    } catch (error) {
      if (error instanceof TaskNoteRefusedError) return taskNoteRefusalResult(error);
      throw error;
    }
  };
  const boundedUtf8 = (maxBytes: number, label: string) =>
    z4
      .string()
      .min(1)
      .refine((value) => value === value.trim(), {
        message: `${label} must not have leading or trailing whitespace`,
      })
      .refine((value) => new TextEncoder().encode(value).byteLength <= maxBytes, {
        message: `${label} must be at most ${maxBytes} UTF-8 bytes`,
      });

  server.registerTool(
    "task_notes_list",
    {
      description:
        "Explicitly retrieve bounded, unexpired coordination notes shared by this session's root task tree. Notes are non-authoritative and are never injected into prompts automatically.",
      inputSchema: {
        includeArchived: z4.boolean().optional().default(false),
        limit: z4
          .number()
          .int()
          .min(1)
          .max(TASK_NOTE_LIST_MAX_LIMIT)
          .optional()
          .default(TASK_NOTE_LIST_DEFAULT_LIMIT),
      },
    },
    async ({ includeArchived, limit }) => {
      await authorize();
      return await result(
        async () =>
          await listTaskNotes(deps.db, {
            ...attemptClaims(),
            includeArchived,
            limit,
          }),
      );
    },
  );

  server.registerTool(
    "task_note_save",
    {
      description:
        "Save one bounded, expiring, non-authoritative coordination note for agents in this root task tree. Use a fresh operationId; exact retries of the same attempt and input replay safely.",
      inputSchema: {
        operationId: z4.string().uuid(),
        kind: z4.enum(["finding", "decision", "blocker", "ownership", "artifact", "handoff"]),
        text: boundedUtf8(TASK_NOTE_TEXT_MAX_BYTES, "Task note text"),
        expiresInDays: z4.number().int().min(1).max(TASK_NOTE_MAX_LIFETIME_DAYS),
      },
    },
    async ({ operationId, kind, text, expiresInDays }) => {
      await authorize();
      return await result(
        async () =>
          await createTaskNote(deps.db, {
            ...attemptClaims(),
            operationId,
            kind,
            text,
            expiresInDays,
          }),
      );
    },
  );

  server.registerTool(
    "task_note_archive",
    {
      description:
        "Archive a coordination note from this root task tree with optimistic version fencing. This preserves its immutable create receipt and records a separate archive receipt.",
      inputSchema: {
        operationId: z4.string().uuid(),
        noteId: z4.string().uuid(),
        expectedVersion: z4.number().int().min(1).max(1),
        reason: boundedUtf8(TASK_NOTE_REASON_MAX_BYTES, "Task note archive reason"),
      },
    },
    async ({ operationId, noteId, expectedVersion, reason }) => {
      await authorize();
      return await result(
        async () =>
          await archiveTaskNote(deps.db, {
            ...attemptClaims(),
            operationId,
            noteId,
            expectedVersion,
            reason,
          }),
      );
    },
  );

  server.registerTool(
    "task_note_replace",
    {
      description:
        "Atomically correct one exact active coordination note: archive the old immutable note and create a fresh linked replacement. Exact retries replay safely; stale versions or changed input fail closed.",
      inputSchema: {
        operationId: z4.string().uuid(),
        replacedNoteId: z4.string().uuid(),
        expectedReplacedVersion: z4.number().int().min(1).max(1),
        replacementKind: z4.enum([
          "finding",
          "decision",
          "blocker",
          "ownership",
          "artifact",
          "handoff",
        ]),
        replacementText: boundedUtf8(TASK_NOTE_TEXT_MAX_BYTES, "Task note replacement text"),
        replacementExpiresInDays: z4.number().int().min(1).max(TASK_NOTE_MAX_LIFETIME_DAYS),
        reason: boundedUtf8(TASK_NOTE_REASON_MAX_BYTES, "Task note replacement reason"),
      },
    },
    async ({
      operationId,
      replacedNoteId,
      expectedReplacedVersion,
      replacementKind,
      replacementText,
      replacementExpiresInDays,
      reason,
    }) => {
      await authorize();
      return await result(
        async () =>
          await replaceTaskNote(deps.db, {
            ...attemptClaims(),
            operationId,
            replacedNoteId,
            expectedReplacedVersion,
            replacementKind,
            replacementText,
            replacementExpiresInDays,
            reason,
          }),
      );
    },
  );
}

function registerWorkClaimTools(
  server: McpServer,
  deps: ApiRouteDeps,
  grant: AccessGrant,
  sessionId: string,
  json: JsonResult,
): void {
  const attemptClaims = () => {
    const resolved = exactAgentAttemptClaims(grant);
    if (!resolved || resolved.sessionId !== sessionId) {
      throw new Error("Exact signed work-claim attempt authority is required.");
    }
    return {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      ...resolved,
    };
  };
  const authorize = async () => {
    await authorizeFirstPartySession(deps, grant, sessionId, "session.first_party_mcp.call");
  };

  server.registerTool(
    "work_claim_upsert",
    {
      description:
        "Create or refresh one typed, non-exclusive claim describing this session's current external work. Claims are advisory evidence, never locks or authority. Use stable public identifiers only; never put credentials, tokens, or other secrets in claim fields. expectedRevision=0 creates a new active claim; refreshing an existing active claim requires its exact revision. Use a fresh operationId; an exact retry from a replacement attempt on the same logical turn replays safely.",
      inputSchema: {
        operationId: z4.string().uuid(),
        expectedRevision: z4.number().int().min(0),
        subjectNamespace: z4.string().min(1).max(WORK_CLAIM_NAMESPACE_MAX_BYTES),
        subjectType: z4.enum([
          "repository",
          "branch",
          "pull_request",
          "issue",
          "artifact",
          "release",
          "ci_run",
          "other",
        ]),
        canonicalKey: z4.string().min(1).max(WORK_CLAIM_CANONICAL_KEY_MAX_BYTES),
        displayLabel: z4.string().min(1).max(WORK_CLAIM_DISPLAY_LABEL_MAX_BYTES).optional(),
        role: z4.enum(["working", "reviewing", "monitoring", "delivering"]),
        versionKind: z4
          .enum([
            "git_commit",
            "branch_head",
            "pull_request_head",
            "artifact_version",
            "release_version",
            "ci_run",
            "other",
          ])
          .optional(),
        versionValue: z4.string().min(1).max(WORK_CLAIM_VERSION_VALUE_MAX_BYTES).optional(),
      },
    },
    async ({
      operationId,
      expectedRevision,
      subjectNamespace,
      subjectType,
      canonicalKey,
      displayLabel,
      role,
      versionKind,
      versionValue,
    }) => {
      await authorize();
      if ((versionKind === undefined) !== (versionValue === undefined)) {
        throw new ToolArgumentError(
          "work_claim_upsert versionKind and versionValue must be supplied together",
        );
      }
      return json(
        await upsertWorkClaim(deps.db, {
          ...attemptClaims(),
          operationId,
          expectedRevision,
          subjectNamespace,
          subjectType,
          canonicalKey,
          ...(displayLabel === undefined ? {} : { displayLabel }),
          role,
          ...(versionKind && versionValue
            ? { version: { kind: versionKind, value: versionValue } }
            : {}),
        }),
      );
    },
  );

  server.registerTool(
    "work_claim_release",
    {
      description:
        "Release one exact active claim owned by this session. This records an immutable receipt and does not affect other sessions claiming the same subject. Use a fresh operationId and the claim's exact revision.",
      inputSchema: {
        operationId: z4.string().uuid(),
        claimId: z4.string().uuid(),
        expectedRevision: z4.number().int().min(1),
        reason: z4.enum([
          "completed",
          "cancelled",
          "failed",
          "superseded",
          "no_longer_active",
          "corrected",
          "external_state_changed",
          "other",
        ]),
      },
    },
    async ({ operationId, claimId, expectedRevision, reason }) => {
      await authorize();
      return json(
        await releaseWorkClaim(deps.db, {
          ...attemptClaims(),
          operationId,
          claimId,
          expectedRevision,
          reason,
        }),
      );
    },
  );
}

function registerPreferenceRegistryTools(
  server: McpServer,
  deps: ApiRouteDeps,
  grant: AccessGrant,
  json: JsonResult,
): void {
  const attemptClaims = () => {
    const resolved = exactAgentAttemptClaims(grant);
    if (!resolved) throw new Error("Exact signed preference attempt authority is required.");
    return {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      ...resolved,
    };
  };

  server.registerTool(
    "preference_registry_summary",
    {
      description:
        "List bounded deterministic Skill descriptors for organization, workspace, and the immutable initiating human, frozen to this exact attempt. Full Skill instructions are omitted; retrieve only a relevant returned handle.",
      inputSchema: {},
    },
    async () => json(await getOrCreatePreferenceRegistrySnapshot(deps.db, attemptClaims())),
  );

  server.registerTool(
    "preference_registry_get",
    {
      description:
        "Retrieve the full instructions for one Skill in this exact attempt snapshot. Handles from another account, workspace, human, or attempt are rejected.",
      inputSchema: { retrievalHandle: z4.string().min(1).max(512) },
    },
    async ({ retrievalHandle }) =>
      json(await getPreferenceRegistryFullContent(deps.db, attemptClaims(), retrievalHandle)),
  );
}

/** Report the zone a schedule uses when the agent's call left it out. */
function scheduleTimeZoneReceiptFacts(
  timeZoneDefault: Parameters<typeof scheduleTimeZoneFacts>[0],
): { facts?: Record<string, string> } {
  const facts = scheduleTimeZoneFacts(timeZoneDefault);
  return facts ? { facts } : {};
}

function scheduledTaskReceipt(
  operation: string,
  task: ScheduledTask,
  outcome: "created" | "updated" | "unchanged" | "triggered" | "partial_failure",
  changed: boolean,
  options: {
    partialFailure?: { stage: string; retryable: boolean };
    warnings?: string[];
    idempotencyStatus?: "not_supported" | "not_requested" | "applied" | "replayed" | "unknown";
    facts?: Record<string, string | number | boolean | null>;
  } = {},
) {
  return mcpMutationReceipt({
    operation,
    committed: true,
    outcome,
    changed,
    resource: {
      type: "scheduled_task",
      id: task.id,
      version: task.updatedAt,
      state: task.status,
    },
    timestamp: task.updatedAt,
    idempotency: { status: options.idempotencyStatus ?? "not_supported" },
    ...(options.partialFailure ? { partialFailure: options.partialFailure } : {}),
    ...(options.warnings ? { warnings: options.warnings } : {}),
    ...(options.facts ? { facts: options.facts } : {}),
    nextAction: { tool: "scheduled_tasks_get", arguments: { id: task.id } },
  });
}

function scheduledTaskUpdateChangesState(
  task: ScheduledTask,
  update: Awaited<ReturnType<typeof validatedScheduledTaskUpdate>>,
): boolean {
  if (update.name !== undefined && update.name !== task.name) return true;
  if (update.status !== undefined && update.status !== task.status) return true;
  if (update.schedule !== undefined && stableJson(update.schedule) !== stableJson(task.schedule)) {
    return true;
  }
  if (update.runMode !== undefined && update.runMode !== task.runMode) return true;
  if (update.overlapPolicy !== undefined && update.overlapPolicy !== task.overlapPolicy)
    return true;
  if (
    update.agentConfig !== undefined &&
    stableJson(update.agentConfig) !== stableJson(task.agentConfig)
  ) {
    return true;
  }
  if (update.targetSessionId !== undefined && update.targetSessionId !== task.targetSessionId) {
    return true;
  }
  if (
    update.reusableSessionId !== undefined &&
    update.reusableSessionId !== task.reusableSessionId
  ) {
    return true;
  }
  if (update.rigId !== undefined && update.rigId !== task.rigId) return true;
  if (update.metadata !== undefined && stableJson(update.metadata) !== stableJson(task.metadata)) {
    return true;
  }
  return false;
}

export function memorySlackPublicationActor(
  actor: Extract<SessionAuthorizationActor, { kind: "agent_attempt" }>,
  sessionId: string,
  fallbackOwnerLabel: string | null,
) {
  return {
    actor: {
      kind: actor.initiator.kind === "subject" ? ("human" as const) : ("service" as const),
      subjectId: actor.initiator.subjectId,
      initiatingHumanSubjectId: actor.initiatingHumanSubjectId,
      sessionId,
      turnId: actor.turnId,
      attemptId: actor.attemptId,
    },
    ownerLabel: actor.initiator.label ?? fallbackOwnerLabel,
  };
}

function registerFleetTools(
  server: McpServer,
  deps: ApiRouteDeps,
  grant: AccessGrant,
  sessionId: string,
  json: JsonResult,
): void {
  const services: FleetServices = {
    db: deps.db,
    settings: deps.settings,
    bus: deps.bus,
    ensureSessionGroupReady: async (ctx) => {
      const session = await requireSession(deps.db, ctx.workspaceId, ctx.sessionId);
      return await ensureViewerSessionGroupReady(
        { db: deps.db, settings: deps.settings, bus: deps.bus },
        {
          accountId: ctx.accountId,
          workspaceId: ctx.workspaceId,
          session,
          subjectId: ctx.subjectId ?? null,
        },
      );
    },
  };

  // Resolve the session's group sandbox (the default/home fleet member) at
  // call-time via the shared helper (same context the user-authenticated swap
  // REST route builds). Throws when the session has no box (backend:none) — the
  // fleet is only meaningful for a session that runs in a sandbox.
  const fleetContext = async (): Promise<FleetContext> => {
    return await sessionFleetContextForCaller(deps, grant, sessionId);
  };

  const oneOffCodemodeEnvironment = async (
    op: RunOnOp,
    target: string,
  ): Promise<Readonly<Record<string, string>> | undefined> => {
    if (op.kind !== "exec") return undefined;
    const claims = exactAgentAttemptClaims(grant);
    if (!claims || claims.sessionId !== sessionId) return undefined;
    // The token names the machine the exec runs on, so a Codemode tool that
    // takes a workspace path (sandbox_file_publish) resolves it there rather
    // than on the session's active sandbox. run_on targets are sandbox ids.
    const material = await mintSandboxCodemodeToken(
      deps.settings,
      { accountId: grant.accountId, workspaceId: grant.workspaceId },
      {
        ...claims,
        ...(UUID_TARGET.test(target) ? { executionSandboxId: target.toLowerCase() } : {}),
      },
    );
    if (!material) return undefined;
    return {
      OPENGENI_CODEMODE_URL: codemodeWorkspaceUrl(deps.settings, grant.workspaceId),
      OPENGENI_CODEMODE_TOKEN: material.token,
      ...(deps.settings.ogtoolPackageSpec
        ? { OPENGENI_OGTOOL_PACKAGE_SPEC: deps.settings.ogtoolPackageSpec }
        : {}),
    };
  };

  // An exact agent attempt's run_on exec also carries the same Your GitHub
  // environment an agent-turn command gets on a Connected Machine: Git (and gh,
  // on agents that support it) act as the person for that attempt's accepted
  // repositories. Without them, the command runs as before. If the chat's
  // repositories can't be read, the command does not run, so it never falls
  // back to the machine's own GitHub login. It is prepared only once the
  // target resolved to a machine.
  const oneOffExecEnvironment = async (
    op: RunOnOp,
    target: string,
  ): Promise<Readonly<Record<string, string>> | undefined> => {
    const codemode = await oneOffCodemodeEnvironment(op, target);
    const claims = op.kind === "exec" ? exactAgentAttemptClaims(grant) : null;
    if (!claims || claims.sessionId !== sessionId) return codemode;
    const personal = await personalGitExecEnvironmentForAttempt({
      db: deps.db,
      settings: deps.settings,
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      sessionId,
      attemptId: claims.attemptId,
    }).catch(() => {
      throw new ToolRefusal("Your GitHub could not be prepared for this command. Try again.");
    });
    return personal ? mergeGitConfigEnvironment(codemode ?? {}, personal) : codemode;
  };

  // A refusal the person can fix themselves (USER_SETUP_BLOCKERS, for example
  // the owner not having allowed this chat to use their machine yet) posts the
  // setup card right away, in the agent's own turn, so the person sees the fix
  // without the agent having to find and call the card tool. Only exact agent
  // attempts post it. A machine card names the machine the agent asked for, so
  // it can lead with allowing that machine. A repeated refusal for the same
  // machine in the same turn reuses that turn's card; the lookup and append run
  // atomically under the attempt fence so parallel refusals cannot stack
  // copies. Cards for every other capability are never limited.
  const userSetupCard =
    (toolName: string, target: string): UserSetupCardPost =>
    async (blocker) => {
      const requestedSandboxId = UUID_TARGET.test(target) ? target.toLowerCase() : null;
      if (!exactAgentAttemptClaims(grant)) return null;
      const claims = exactAgentCommandContext(grant, sessionId);
      const payload = userSetupCardPayload(blocker, { toolName, requestedSandboxId });
      if (!payload) return null;
      const appended = await appendTurnCapabilityCardOnce(
        deps.db,
        grant.workspaceId,
        sessionId,
        claims.callerTurnId,
        claims.callerExecutionGeneration,
        claims.callerAttemptId,
        blocker.capabilityId,
        { type: "tool.auth_needed", payload },
        requestedSandboxId,
      );
      await publishDurableSessionEvents(deps.bus, grant.workspaceId, sessionId, appended.events);
      if (!appended.accepted) {
        throw new ToolRefusal("The calling turn was replaced before the setup card committed.");
      }
      // Someone reading this chat where the card shows (for example inside a
      // host app, also for a scheduled run there) needs no link, and may not
      // be able to open one.
      const surfaces = await getSessionTurnSurfaces(
        deps.db,
        grant.workspaceId,
        claims.callerTurnId,
      ).catch(() => null);
      const reader = setupCardReader(surfaces?.surface, surfaces?.personSurface);
      return {
        eventId: appended.existingEventId ?? appended.events[0]?.id ?? null,
        reader,
        chatUrl:
          reader === "here"
            ? null
            : sessionChatUrl(
                deps.settings.webBaseUrl ?? deps.settings.publicBaseUrl,
                grant.workspaceId,
                sessionId,
              ),
      };
    };

  server.registerTool(
    "sandboxes_list",
    {
      description:
        "List the sandboxes this session can run on: the person's connected computers and machines (enrolled selfhosted Connected Machines, such as their Mac, Windows PC or laptop, Linux desktop or server), plus the session's own managed sandbox when the deployment has one. Check it before telling the person you cannot reach their computer; when exactly one entry fits what they mean, use it without asking which. To work on a machine (commands, files, its screen with computer_open, a browser on it with browser_open), sandbox_swap to its `id`; staying there afterwards is fine. run_on is a one-off side channel to another machine without swapping. When talking to the person, name their computers plainly; never mention sandboxes, placements, swaps, sessions, enrollments, tool names or ids. `operationAvailability` is authoritative for ordinary shell/files use: `wakeable` means the next ordinary operation will wake or restore the idle managed home sandbox, even when `liveness=offline`, `leaseLiveness=cold|draining`, or `attachable=false`. `attachable` describes an already-live swap target, not ordinary operation availability. `recovering` requires a bounded retry/typed recovery result; `unavailable` is not usable. Provider, lease, route, archive, restore, workspace, lease epoch, and route epoch remain separate truth dimensions. Use an entry `id` as an attach/swap/run_on target.",
      inputSchema: {},
    },
    async () => {
      const fleet = await listFleet(services, await fleetContext());
      // The notice comes first so it is read before the machine details.
      return json({ notice: fleetAgentNotice(fleet), ...fleet });
    },
  );

  server.registerTool(
    "sandbox_attach",
    {
      description:
        'Attach this session to a sandbox for subsequent sandbox operations. The target must be owned and verified ready. A managed-home session currently running on a Connected Machine crosses a safe attempt boundary when attached back to home: the platform checkpoints completed work and continues the same logical turn on home without another user message. A same-target attach is a repair request: it revalidates readiness and advances the route epoch rather than returning unchanged success. Recovery-in-progress/degraded/unrecoverable outcomes are typed. Use a sandboxes_list `id`, or "session"/"default" for the session\'s own managed sandbox when the deployment has one.',
      inputSchema: { target: z4.string().min(1) },
    },
    async ({ target }) =>
      json(
        await withUserSetupCard(
          await swapActiveSandbox(services, await fleetContext(), target),
          userSetupCard("sandbox_attach", target),
        ),
      ),
  );

  server.registerTool(
    "sandbox_swap",
    {
      description:
        'Swap the active sandbox for this session mid-conversation: commands, files, computer_open and browser_open then work on that machine. Staying on it is a fine end state; there is no need to swap back. Validates ownership and verified readiness, then advances the route epoch. A managed-home session currently running on a Connected Machine crosses a safe attempt boundary when swapped back to home: the platform checkpoints completed work and continues the same logical turn on home without another user message. Same-target swaps also revalidate and fence stale route caches. An operation that encountered provider disappearance is not replayed; retry only after a typed recovery-ready result. Use a sandboxes_list `id`, or "session"/"default" for the session\'s own managed sandbox when the deployment has one.',
      inputSchema: { target: z4.string().min(1) },
    },
    async ({ target }) =>
      json(
        await withUserSetupCard(
          await swapActiveSandbox(services, await fleetContext(), target),
          userSetupCard("sandbox_swap", target),
        ),
      ),
  );

  server.registerTool(
    "run_on",
    {
      description:
        "Run a ONE-OFF op on a SPECIFIC enrolled selfhosted machine WITHOUT changing this session's active sandbox (a side-channel to another machine). Ops: exec (run a command), read (read a file), write (write a file). Exec returns exact exitCode plus typed timedOut and the effective deadlineMs. Long-running agent calls return state:running and a retained commandId: use command_read or command_wait rather than starting the command again. The observation wait does not stop the process. A deadline kill or a result without terminal proof or retained command ownership is never ok:true, and an ambiguous transport loss is not replayed. `target` = a selfhosted sandboxes_list `id`. To make a machine the active sandbox instead, use sandbox_swap.",
      inputSchema: {
        target: z4.string().min(1),
        op: z4.discriminatedUnion("kind", [
          z4.object({
            kind: z4.literal("exec"),
            cmd: z4.string().min(1),
            workdir: z4.string().optional(),
          }),
          z4.object({ kind: z4.literal("read"), path: z4.string().min(1) }),
          z4.object({
            kind: z4.literal("write"),
            path: z4.string().min(1),
            content: z4.string(),
          }),
        ]),
      },
    },
    async ({ target, op }) => {
      try {
        const typedOp = op as RunOnOp;
        // W1 (DL-9): an exact agent attempt resolves `{{secret:…}}` references.
        const claims = exactAgentAttemptClaims(grant);
        const secretResolver =
          claims && claims.sessionId === sessionId && typedOp.kind !== "read"
            ? await createRunOnSecretResolver(
                deps,
                { accountId: grant.accountId, workspaceId: grant.workspaceId, ...claims },
                (subjectId) =>
                  vaultProviderRegistryFor(deps, { workspaceId: grant.workspaceId, subjectId }),
              )
            : null;
        return json(
          await withUserSetupCard(
            await runOnSandbox(services, await fleetContext(), target, typedOp, {
              transientExecEnvironment: () => oneOffExecEnvironment(typedOp, target),
              ...(secretResolver ? { secretResolver } : {}),
              // The session's credential profile reaches run_on commands too.
              ...(secretResolver && claims && typedOp.kind === "exec"
                ? {
                    credentials: createSessionCredentialEnvironment({
                      db: deps.db,
                      workspaceId: grant.workspaceId,
                      sessionId: claims.sessionId,
                      resolver: secretResolver,
                    }),
                  }
                : {}),
            }),
            userSetupCard("run_on", target),
          ),
        );
      } catch (error) {
        if (isSecretReferenceError(error)) {
          return { isError: true, content: [{ type: "text", text: error.toModelOutput() }] };
        }
        throw error;
      }
    },
  );

  server.registerTool(
    "sandbox_provision",
    {
      description:
        "Provision a new sandbox for the fleet. kind=selfhosted posts the Connected Machine card in this chat: the person sets up their own computer from the card and chooses it for this chat; once it is connected, the card also offers the Chrome browser extension. When you can already run commands on the target machine, install it yourself with connected_machine_enroll_token instead. kind=modal creates a named Modal sandbox record, but it is NOT yet attachable as a swap target: routing a session onto a second Modal box is not supported yet, so sandbox_swap to its id is rejected. Use the session's own box (the default) or attach a Connected Machine instead.",
      inputSchema: {
        kind: z4.enum(["selfhosted", "modal"]),
        name: z4.string().min(1).max(120).optional(),
      },
    },
    async ({ kind, name }) => {
      if (kind === "selfhosted" && exactAgentAttemptClaims(grant)) {
        // Same live-attempt authority the other fleet tools resolve, without
        // requiring a session box: a chat with no sandbox can still connect one.
        await requireLiveAgentAttemptAuthorization(deps.db, grant, sessionId);
        const item = nativeConnectionCapabilityRecommendations({
          connectedMachines: true,
          browserExtension: browserExtension(deps.settings),
        }).find((candidate) => candidate.id === CONNECTED_MACHINE_CAPABILITY_ID)!;
        const setup = await capabilitySetupProjection(
          deps,
          grant.workspaceId,
          item,
          new Set(),
          new Set(),
          false,
          new Set(),
          // A workspace admin tool, like sandboxes_list that its result names.
          new Set(["sandboxes_list"]),
        );
        if (setup.status === "unavailable") {
          return json({ kind: "selfhosted", status: "unavailable", message: setup.detail });
        }
        const { eventId } = await appendCapabilityCardEvent(deps, grant, sessionId, {
          item,
          action: "connect",
          rationale: "Connect your computer so this chat can run on it.",
          toolName: "sandbox_provision",
        });
        return json({
          kind: "selfhosted",
          status: "card_posted",
          eventId,
          message:
            setup.status === "ready"
              ? `${connectedMachineCardReadyMessage(
                  await personConnectedMachines(deps, grant, sessionId),
                  browserExtensionForAgents(deps.settings),
                )} Check sandboxes_list after they confirm.`
              : `The Connected Machine card was posted. It shows the person what to do, so do not describe its buttons or steps; nothing is connected yet. Check sandboxes_list after they confirm. ${browserExtensionSentence(browserExtensionForAgents(deps.settings))}`,
        });
      }
      return json(
        await provisionSandbox(services, await fleetContext(), {
          kind,
          ...(name ? { name } : {}),
        }),
      );
    },
  );
}

// Enrollment-management surface for creating tokens and removing machines. This is
// deliberately separate from the session-scoped fleet tools: a worker can list,
// attach, or run on a machine only with session authority, while removal requires
// the explicit enrollments:manage permission. Removal accepts enrollment ids,
// never sandbox ids; a Modal record cannot be removed through this operation.
function registerConnectedMachineTools(
  server: McpServer,
  deps: ApiRouteDeps,
  grant: AccessGrant,
  sessionId: string | null,
  json: JsonResult,
): void {
  server.registerTool(
    "connected_machine_enroll_token",
    {
      description:
        "Create a single-use Connected Machine enrollment token for this workspace (expires in one hour) using existing enrollments:manage authority. Returns the token, expiry and Unix/PowerShell install commands. Use it when you can run commands on the target machine yourself (run_on, SSH, a VM you control): run the matching command there, then verify the machine with sandboxes_list. One token connects one machine; mint another for each additional machine (the same machine may rerun its command). When the person must run it on their own computer, post the Connected Machine card instead (capability_authorization_request with api:connected-machine), which mints the command in their browser; do not paste a token into the chat. Screen control is optional and defaults off; to turn it on for a machine that is already connected, use connected_machine_enable_screen_control instead of reconnecting. The token grants whole-machine access on enrollment; do not put it in public code or unrelated logs. Existing machine connections are preserved. For Chrome, the person installs the " +
        browserExtension(deps.settings).name +
        " extension (" +
        browserExtension(deps.settings).installUrl +
        ") after the machine is connected.",
      inputSchema: { allowScreenControl: z4.boolean().optional() },
    },
    async ({ allowScreenControl }) => {
      if (sessionId) {
        await authorizeFirstPartySession(deps, grant, sessionId, "session.first_party_mcp.call");
      }

      // Before a token is minted: without an address there is no command to
      // return it in, and a token nobody received would only wait to expire.
      const base = connectedMachineCommandBaseUrl(deps.settings);
      const minted = await mintEnrollToken(deps, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        allowScreenControl: allowScreenControl ?? false,
      });
      if (!minted) throw new Error("enrollment credential plane is not configured");
      const unixQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
      const windowsQuote = (value: string) => `'${value.replaceAll("'", "''")}'`;
      return json({
        ...minted,
        workspaceId: grant.workspaceId,
        allowScreenControl: allowScreenControl ?? false,
        installCommandUnix: `curl -fsSL ${unixQuote(`${base}/install.sh`)} | OPENGENI_API_URL=${unixQuote(base)} OPENGENI_ENROLL_TOKEN=${unixQuote(minted.token)} sh`,
        installCommandWindows: `$env:OPENGENI_API_URL=${windowsQuote(base)}; $env:OPENGENI_ENROLL_TOKEN=${windowsQuote(minted.token)}; irm ${windowsQuote(`${base}/install.ps1`)} | iex`,
      });
    },
  );
  server.registerTool(
    "connected_machine_enable_screen_control",
    {
      description:
        "Turn screen control on for a machine that is already connected, in place, so agents can see and use its screen (computer and attached-Chrome tools). `target` is a sandboxes_list id or an enrollment id. Needs no human click, token, terminal or reconnect: the platform records the consent on that machine and its agent refreshes its own credentials over the live connection. status=active means it is on now. status=pending means it is allowed and turns on by itself: reason=offline when the machine next connects; reason=agent_update_required after its agent is updated (update it with the machine update action, POST /v1/workspaces/{workspaceId}/machines/{enrollmentId}/update); reason=renewal_failed: call again shortly; reason=reconnect_required: the machine's connection predates in-place changes, so rerun the connect command on it (connected_machine_enroll_token with allowScreenControl=true). On a Mac the OS must also allow Screen Recording, Accessibility and Input Monitoring for the app that runs the agent (the name macOS lists in those panes): open each pane on the Mac with run_on exec `open 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture'` (Privacy_Accessibility, Privacy_ListenEvent; also the privacy-settings machine action) and ask the person to switch that app on there, choosing Quit & Reopen if macOS asks; the machine list reports runtime.macPermissions. Chrome additionally needs the " +
        browserExtension(deps.settings).name +
        " extension (" +
        browserExtension(deps.settings).installUrl +
        ") on that machine.",
      inputSchema: { target: z4.string().min(1) },
    },
    async ({ target }) => {
      if (sessionId) {
        await authorizeFirstPartySession(deps, grant, sessionId, "session.first_party_mcp.call");
      }

      // Personal machines belong to the person the attempt acts for.
      const attempt = sessionId ? exactAgentAttemptClaims(grant) : null;
      const resourceGrant =
        sessionId && attempt
          ? {
              ...grant,
              subjectId:
                (await requireLiveAgentAttemptAuthorization(deps.db, grant, sessionId))
                  .initiatingHumanSubjectId ?? grant.subjectId,
            }
          : grant;
      const enrollments = await listEnrollments(deps.db, resourceGrant, { status: "active" });
      let enrollment = enrollments.find((candidate) => candidate.id === target);
      if (!enrollment) {
        const sandbox = await getSandbox(deps.db, resourceGrant, target).catch(() => null);
        enrollment = enrollments.find((candidate) => candidate.id === sandbox?.enrollmentId);
      }
      if (!enrollment) {
        throw new ToolArgumentError(
          "machine not found in this access scope; use a sandboxes_list id",
        );
      }
      if (enrollment.scope === "organization" && !grant.permissions.includes("account:admin")) {
        throw new MissingPermissionRefusal("account:admin");
      }
      if (enrollment.scope === "user" && sessionId && attempt) {
        // The same per-attempt admission run_on requires for personal machines.
        const admitted = await authorizePersonalMachineForAttempt(deps.db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId,
          subjectId: resourceGrant.subjectId,
          sessionId,
          turnId: attempt.turnId,
          attemptId: attempt.attemptId,
          executionGeneration: attempt.executionGeneration,
          enrollmentId: enrollment.id,
          requireActiveSandbox: false,
        }).catch(() => false);
        if (!admitted) {
          throw new Error("personal Connected Machine authority was not admitted for this attempt");
        }
      }
      const result = await enableMachineScreenControl(
        {
          db: deps.db,
          settings: deps.settings,
          ...(deps.bus ? { bus: deps.bus } : {}),
          observability: deps.observability,
        },
        {
          enrollment,
          access: enrollmentAccess(enrollment, resourceGrant),
          actor: {
            subjectId: grant.subjectId,
            sessionId: sessionId ?? null,
            attemptId: attempt?.attemptId ?? null,
          },
        },
      );
      return json({ ...result, machine: enrollment.id });
    },
  );
  server.registerTool(
    "connected_machine_remove",
    {
      description:
        "Remove one enrolled self-hosted machine while it is offline. Access is revoked, future heartbeat/reconnect credentials are rejected, and session, route, lease, archive, and audit history is retained. Sessions that point at the machine are detached atomically, including ones whose turn is queued, paused or recovering (their next attempt uses no machine); machine-home sessions become compute-less (backend none) until another sandbox is selected. Only a live machine lease or pending lease recovery blocks removal, with a typed outcome that explains what must settle before retrying. Pass the enrollmentId from the Machines surface, never a Modal sandbox id. Reconnecting later requires fresh enrollment through device approval or an authorized enrollment token.",
      inputSchema: {
        enrollmentId: z4.string().uuid(),
        expectedUpdatedAt: z4.string().datetime({ offset: true }).optional(),
        idempotencyKey: z4.string().trim().min(1).max(200).optional(),
      },
    },
    async ({ enrollmentId, expectedUpdatedAt, idempotencyKey }) => {
      const resourceGrant =
        sessionId && exactAgentAttemptClaims(grant)
          ? {
              ...grant,
              subjectId:
                (await requireLiveAgentAttemptAuthorization(deps.db, grant, sessionId))
                  .initiatingHumanSubjectId ?? grant.subjectId,
            }
          : grant;
      const enrollment = (await listEnrollments(deps.db, resourceGrant, { status: "active" })).find(
        (candidate) => candidate.id === enrollmentId,
      );
      if (!enrollment) {
        throw new ToolArgumentError("machine enrollment not found in this access scope");
      }
      if (enrollment.scope === "organization" && !grant.permissions.includes("account:admin")) {
        throw new MissingPermissionRefusal("account:admin");
      }
      const result = await removeEnrollment(deps.db, {
        accountId: grant.accountId,
        workspaceId: enrollment.workspaceId,
        enrollmentId,
        operationKey: idempotencyKey?.trim() || randomUUID(),
        ...(expectedUpdatedAt ? { expectedUpdatedAt } : {}),
        subjectId: resourceGrant.subjectId,
      });
      if (!result) {
        throw new ToolArgumentError("machine enrollment not found in this workspace");
      }
      return json({ revoked: result.removed, ...result });
    },
  );
}

async function beginMcpRigVerificationAttempt(
  deps: ApiRouteDeps,
  workspaceId: string,
  changeId: string,
) {
  try {
    return await beginRigChangeVerificationAttempt(deps.db, workspaceId, changeId, {
      startedAt: new Date().toISOString(),
      allowAlreadyVerifying: true,
    });
  } catch (error) {
    if (error instanceof RigChangeTransitionError) {
      throw new ToolRefusal(error.message, { cause: error });
    }
    throw error;
  }
}

function verificationAttempt(change: {
  verification?: Record<string, unknown> | null;
}): number | string {
  return typeof change.verification?.attempt === "number"
    ? change.verification.attempt
    : crypto.randomUUID();
}

function registerRigTools(
  server: McpServer,
  deps: ApiRouteDeps,
  grant: AccessGrant,
  can: (permission: Permission) => boolean,
  sessionId: string | null,
  json: JsonResult,
): void {
  const resourceGrant = async (): Promise<AccessGrant> => {
    if (!sessionId || exactAgentAttemptClaims(grant) === null) return grant;
    const actor = await requireLiveAgentAttemptAuthorization(deps.db, grant, sessionId);
    return actor.initiatingHumanSubjectId
      ? { ...grant, subjectId: actor.initiatingHumanSubjectId }
      : grant;
  };
  const requireMutableRig = async (rigId: string) => {
    const rig = await requireRigForApi(deps.db, await resourceGrant(), rigId);
    if (rig.scope === "organization") {
      throw new Error(
        "Organization sandbox environment mutation requires account-admin authority through the authenticated REST surface.",
      );
    }
    return rig;
  };
  if (can("rigs:use")) {
    server.registerTool(
      "rig_list",
      {
        description: "List workspace sandbox environments and their active versions.",
        inputSchema: {},
      },
      async () => json({ rigs: await listRigs(deps.db, await resourceGrant()) }),
    );

    server.registerTool(
      "rig_get",
      {
        description:
          "Get one sandbox environment's bounded active definition plus compact historical version/change summaries. Historical setup scripts, checks, payloads, and verification logs are represented by counts/byte facts rather than copied into model context; use the access-controlled REST detail endpoints for exact retained definitions.",
        inputSchema: {
          rigId: z4.string().uuid(),
          versionLimit: z4.number().int().positive().optional(),
          changeLimit: z4.number().int().positive().optional(),
        },
      },
      async ({ rigId, versionLimit, changeLimit }) => {
        const rig = await requireRigForApi(deps.db, await resourceGrant(), rigId);
        const [versions, changes] = await Promise.all([
          listRigVersionMonitoringSummaries(
            deps.db,
            rig.workspaceId,
            rig.id,
            boundedRigHistoryLimit(versionLimit),
          ),
          listRigChangeMonitoringSummaries(
            deps.db,
            rig.workspaceId,
            rig.id,
            boundedRigHistoryLimit(changeLimit),
          ),
        ]);
        return json(boundRigDetailMcp(rig, versions, changes));
      },
    );

    server.registerTool(
      "rig_propose_change",
      {
        description:
          "Propose an additive sandbox environment setup command for clean verification. Use the exact command that already worked in this sandbox.",
        inputSchema: {
          rigId: z4.string().uuid(),
          command: z4.string().min(1).max(8192),
          note: z4.string().max(2000).optional(),
        },
      },
      async ({ rigId, command, note }) => {
        const rig = await requireMutableRig(rigId);
        const originGrant = { ...(await resourceGrant()), workspaceId: rig.workspaceId };
        const change = await proposeRigChangeForApi(
          { db: deps.db },
          originGrant,
          rig,
          {
            kind: "setup_append",
            payload: { command, ...(note ? { note } : {}) },
          },
          sessionId ? { proposedBy: `session:${sessionId}` } : {},
        );
        const verifying = await beginMcpRigVerificationAttempt(deps, rig.workspaceId, change.id);
        const attempt = verificationAttempt(verifying);
        try {
          await deps.workflowClient.startRigVerification({
            workspaceId: rig.workspaceId,
            changeId: change.id,
            workflowId: `rig-verification-change-${change.id}-attempt-${attempt}`,
          });
        } catch {
          return json(
            mcpMutationReceipt({
              operation: "rig_propose_change",
              committed: true,
              outcome: "partial_failure",
              changed: true,
              resource: {
                type: "rig_change",
                id: verifying.id,
                version: verifying.updatedAt,
                state: verifying.status,
              },
              relatedResources: [{ type: "rig", id: rig.id }],
              timestamp: verifying.updatedAt,
              idempotency: { status: "not_supported" },
              partialFailure: {
                stage: "verification_workflow_start",
                retryable: true,
              },
              warnings: [
                "The sandbox environment change and verifying transition committed, but verification workflow start failed.",
              ],
              facts: { verificationAttempt: attempt },
              nextAction: { tool: "rig_get", arguments: { rigId: rig.id } },
            }),
          );
        }
        return json(
          mcpMutationReceipt({
            operation: "rig_propose_change",
            committed: true,
            outcome: "created",
            changed: true,
            resource: {
              type: "rig_change",
              id: verifying.id,
              version: verifying.updatedAt,
              state: verifying.status,
            },
            relatedResources: [{ type: "rig", id: rig.id }],
            timestamp: verifying.updatedAt,
            idempotency: { status: "not_supported" },
            facts: { verificationStarted: true, verificationAttempt: attempt },
            nextAction: { tool: "rig_get", arguments: { rigId: rig.id } },
          }),
        );
      },
    );

    server.registerTool(
      "rig_verify",
      {
        description:
          "Trigger sandbox environment verification. Pass changeId for a proposed change, or omit it to re-verify the active version's checks.",
        inputSchema: {
          rigId: z4.string().uuid(),
          changeId: z4.string().uuid().optional(),
        },
      },
      async ({ rigId, changeId }) => {
        const rig = await requireMutableRig(rigId);
        if (changeId) {
          const change = await requireRigChangeForApi(deps.db, rig.workspaceId, rig.id, changeId);
          const verifying = await beginMcpRigVerificationAttempt(deps, rig.workspaceId, change.id);
          const attempt = verificationAttempt(verifying);
          try {
            await deps.workflowClient.startRigVerification({
              workspaceId: rig.workspaceId,
              changeId: change.id,
              workflowId: `rig-verification-change-${change.id}-attempt-${attempt}`,
            });
          } catch {
            return json(
              mcpMutationReceipt({
                operation: "rig_verify",
                committed: true,
                outcome: "partial_failure",
                changed: true,
                resource: {
                  type: "rig_change",
                  id: verifying.id,
                  version: verifying.updatedAt,
                  state: verifying.status,
                },
                relatedResources: [{ type: "rig", id: rig.id }],
                timestamp: verifying.updatedAt,
                idempotency: { status: "not_supported" },
                partialFailure: {
                  stage: "verification_workflow_start",
                  retryable: true,
                },
                warnings: [
                  "The verifying transition committed, but verification workflow start failed.",
                ],
                facts: { verificationAttempt: attempt },
                nextAction: { tool: "rig_get", arguments: { rigId: rig.id } },
              }),
            );
          }
          return json(
            mcpMutationReceipt({
              operation: "rig_verify",
              committed: true,
              outcome: "accepted",
              changed: true,
              resource: {
                type: "rig_change",
                id: verifying.id,
                version: verifying.updatedAt,
                state: verifying.status,
              },
              relatedResources: [{ type: "rig", id: rig.id }],
              timestamp: verifying.updatedAt,
              idempotency: { status: "not_supported" },
              facts: {
                verificationStarted: true,
                verificationAttempt: attempt,
              },
              nextAction: { tool: "rig_get", arguments: { rigId: rig.id } },
            }),
          );
        }
        if (!rig.activeVersion) {
          throw new ToolRefusal("sandbox environment has no active version");
        }
        await deps.workflowClient.startRigVerification({
          workspaceId: rig.workspaceId,
          versionId: rig.activeVersion.id,
          workflowId: `rig-verification-version-${rig.activeVersion.id}-${crypto.randomUUID()}`,
        });
        return json(
          mcpMutationReceipt({
            operation: "rig_verify",
            committed: true,
            outcome: "accepted",
            changed: true,
            resource: {
              type: "rig_version",
              id: rig.activeVersion.id,
              version: rig.activeVersion.version,
              state: "verification_started",
            },
            relatedResources: [{ type: "rig", id: rig.id }],
            idempotency: { status: "not_supported" },
            nextAction: { tool: "rig_get", arguments: { rigId: rig.id } },
          }),
        );
      },
    );
  }

  if (can("rigs:manage")) {
    server.registerTool(
      "rig_promote",
      {
        description:
          "Promote a verified definition_edit sandbox environment change to a new active immutable version. Requires rigs:manage.",
        inputSchema: {
          rigId: z4.string().uuid(),
          changeId: z4.string().uuid(),
        },
      },
      async ({ rigId, changeId }) => {
        const rig = await requireMutableRig(rigId);
        const change = await requireRigChangeForApi(deps.db, rig.workspaceId, rig.id, changeId);
        const originGrant = { ...(await resourceGrant()), workspaceId: rig.workspaceId };
        const promoted = await promoteVerifiedDefinitionEditChangeForApi(
          { db: deps.db },
          originGrant,
          rig,
          change,
        );
        return json(
          mcpMutationReceipt({
            operation: "rig_promote",
            committed: true,
            outcome: "updated",
            changed: true,
            resource: {
              type: "rig_version",
              id: promoted.version.id,
              version: promoted.version.version,
              state: "active",
            },
            relatedResources: [
              {
                type: "rig_change",
                id: promoted.change.id,
                state: promoted.change.status,
              },
              { type: "rig", id: rig.id },
            ],
            timestamp: promoted.version.createdAt,
            idempotency: { status: "not_supported" },
            nextAction: { tool: "rig_get", arguments: { rigId: rig.id } },
          }),
        );
      },
    );
  }
}

// Workspace orchestration for manager-style agents. Session-authenticated
// workers communicate through the typed internal-update plane; only a
// sessionless operator can append a visible prompt through this surface.
function exactAgentCommandContext(
  grant: AccessGrant,
  callerSessionId: string,
  authorizationSurface?: SessionAuthorizationSurface,
): AgentSessionCommandContext {
  const turnId = grant.metadata?.["turnId"];
  const attemptId = grant.metadata?.["attemptId"];
  const executionGeneration = grant.metadata?.["executionGeneration"];
  if (
    typeof turnId !== "string" ||
    typeof attemptId !== "string" ||
    typeof executionGeneration !== "number" ||
    !Number.isSafeInteger(executionGeneration) ||
    executionGeneration < 1
  ) {
    throw new Error("caller_attempt_claims_missing");
  }
  return {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    subjectId: grant.subjectId,
    callerSessionId,
    callerTurnId: turnId,
    callerAttemptId: attemptId,
    callerExecutionGeneration: executionGeneration,
    ...(authorizationSurface ? { authorizationSurface } : {}),
  };
}

/** Links, refusals and read bookkeeping that the session tools below share. */
function createSessionToolHelpers(
  deps: ApiRouteDeps,
  grant: AccessGrant,
  callerSessionId: string | null,
  sessionAdminReach: SessionAdminReach | null,
) {
  // A chat's canonical link, from the deployment's web base URL and this
  // workspace, so agents never build one themselves; null when none is set.
  // A chat in another workspace gets its link there, where the tool runs.
  const chatUrlFor = (sessionId: string): string | null =>
    sessionChatUrl(
      deps.settings.webBaseUrl ?? deps.settings.publicBaseUrl,
      grant.workspaceId,
      sessionId,
    );

  const withChatUrl = <T extends object>(value: T, sessionId: string): T => {
    const chatUrl = chatUrlFor(sessionId);
    return chatUrl ? { ...value, chatUrl } : value;
  };

  // A not-found-or-denied answer tells an agent how a chat in another
  // workspace is reached, never whether this one exists anywhere else.
  const denialHint =
    callerSessionId !== null ? sessionToolDenialHint(sessionAdminReach !== null) : undefined;

  const explainDenial = (error: unknown): unknown => {
    if (
      denialHint !== undefined &&
      error instanceof SessionAuthorizationDeniedError &&
      (error.reason === "not_found" || error.reason === "forbidden") &&
      !error.message.includes(denialHint)
    ) {
      error.message = `${error.message}. ${denialHint}`;
    }
    return error;
  };

  // Session tools that take workspaceId: this workspace runs the tool here;
  // another workspace runs the same tool there as the person who gave this
  // session full access, through the one authority admin_action_call uses.
  const inThisWorkspaceOr =
    <A extends { workspaceId?: string | undefined }, E, R>(
      toolName: OtherWorkspaceSessionTool,
      handler: (args: Omit<A, "workspaceId">, extra: E) => Promise<R>,
      adjust?: (value: unknown, args: Omit<A, "workspaceId">) => Promise<unknown>,
    ) =>
    async (args: A, extra: E): Promise<R | CallToolResult> => {
      const { workspaceId, ...rest } = args;
      if (workspaceId !== undefined && workspaceId !== grant.workspaceId) {
        return await reachSessionInOtherWorkspace({
          reach: sessionAdminReach,
          db: deps.db,
          here: { accountId: grant.accountId, workspaceId: grant.workspaceId },
          workspaceId,
          toolName,
          arguments: rest as Record<string, unknown>,
          ...(adjust ? { adjust: async (value: unknown) => await adjust(value, rest) } : {}),
        });
      }
      try {
        return await handler(rest, extra);
      } catch (error) {
        throw explainDenial(error);
      }
    };

  const acknowledgeReads = async (children: { sessionId: string; sequences: number[] }[]) => {
    if (
      !callerSessionId ||
      !exactAgentAttemptClaims(grant) ||
      !children.some((child) => child.sequences.length > 0)
    )
      return;
    // Never use grant.subjectId, session creator, or the latest queue human.
    // Reauthorize after the bounded read, including after a blocking wait.
    const actor = await requireLiveAgentAttemptAuthorization(deps.db, grant, callerSessionId);
    if (!actor.initiatingHumanSubjectId) return;
    await acknowledgeConsumedChildEvents(deps.db, {
      workspaceId: grant.workspaceId,
      sessionId: callerSessionId,
      subjectId: actor.initiatingHumanSubjectId,
      children,
    });
  };

  // The caller's exact live attempt just returned a direct child's complete
  // answer to its model. Record it on the reading turn: when that attempt
  // completes its turn, a pending terminal result repeating only answers the
  // model already holds is superseded instead of starting another inference.
  // The model's call id lets a later attempt of the same turn, which resumes
  // from durable history holding this read's output, count it too.
  // A Codemode call (for example `ogtool call` in a shell command) is recorded
  // apart: a script may keep the output to itself, so it counts only when the
  // turn's durable history shows the model received the answer. An unmarked
  // call proves nothing. Best-effort: a failure leaves that result to be
  // delivered.
  const recordConsumedChildResults = async (
    children: { sessionId: string; sequences: number[] }[],
    extra: { _meta?: Record<string, unknown> } | undefined,
  ): Promise<void> => {
    const claims = exactAgentAttemptClaims(grant);
    const caller = extra?._meta?.[FIRST_PARTY_MCP_CALLER_META_KEY];
    if (
      (caller !== "model" && caller !== "codemode") ||
      !callerSessionId ||
      !claims ||
      claims.sessionId !== callerSessionId ||
      !children.some((child) => child.sequences.length > 0)
    )
      return;
    const callId =
      caller === "model" ? extra?._meta?.[FIRST_PARTY_MCP_MODEL_CALL_ID_META_KEY] : undefined;
    try {
      await recordConsumedChildAnswers(deps.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        sessionId: callerSessionId,
        turnId: claims.turnId,
        attemptId: claims.attemptId,
        executionGeneration: claims.executionGeneration,
        via: caller,
        ...(typeof callId === "string" ? { callId } : {}),
        children,
      });
    } catch (error) {
      deps.observability?.warn("Failed to record a consumed child answer", {
        error: errorMessage(error),
      });
    }
  };

  // The caller's own pending input, less each child result its model already
  // holds whole: waiting for, or ending the turn to receive, such a result
  // would only repeat an answer it has.
  const listOwnPendingUpdates = async (ownSessionId: string) => {
    const claims = exactAgentAttemptClaims(grant);
    return claims && claims.sessionId === ownSessionId
      ? await listOutstandingSessionSystemUpdatesForAttempt(
          deps.db,
          grant.workspaceId,
          ownSessionId,
          { turnId: claims.turnId, attemptId: claims.attemptId },
        )
      : await listOutstandingSessionSystemUpdates(deps.db, grant.workspaceId, ownSessionId);
  };

  // Whether a Steer is waiting for the caller's own running turn. A foreground
  // wait then returns early so the turn reaches its next model step, where the
  // Steer is read; whatever was waited on keeps running.
  const callerTurnSteerPending = async (ownSessionId: string): Promise<boolean> => {
    const claims = exactAgentAttemptClaims(grant);
    if (!claims || claims.sessionId !== ownSessionId) return false;
    try {
      return await hasPendingSteerForTurn(deps.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        sessionId: ownSessionId,
        turnId: claims.turnId,
      });
    } catch {
      // The next model step checks on its own; a failed read only delays it.
      return false;
    }
  };

  const listOwnPendingKinds = async (ownSessionId: string): Promise<string[]> => {
    const [updates, steer] = await Promise.all([
      listOwnPendingUpdates(ownSessionId),
      callerTurnSteerPending(ownSessionId),
    ]);
    const kinds = updates.map((update) => update.kind);
    // An agent Steer is already listed as its own pending update.
    return steer && !kinds.includes("agent_steer_instruction") ? [...kinds, "steer"] : kinds;
  };

  return {
    chatUrlFor,
    withChatUrl,
    denialHint,
    inThisWorkspaceOr,
    acknowledgeReads,
    recordConsumedChildResults,
    callerTurnSteerPending,
    listOwnPendingKinds,
  };
}

type SessionToolHelpers = ReturnType<typeof createSessionToolHelpers>;

function registerSessionTargetTools(
  server: McpServer,
  deps: ApiRouteDeps,
  grant: AccessGrant,
  can: (permission: Permission) => boolean,
  callerSessionId: string | null,
  json: JsonResult,
): void {
  if (callerSessionId && can("sessions:read")) {
    server.registerTool(
      "session_target_get",
      {
        description:
          "Read this conversation's optional selected session. Selection is context, not permission to send, steer, resume or transfer a call. Access is checked live; clear an unavailable target with session_target_set(sessionId=null).",
        inputSchema: {},
      },
      async () => {
        await authorizeFirstPartySession(deps, grant, callerSessionId, "session.read");
        const own = await getSession(deps.db, grant.workspaceId, callerSessionId);
        if (!own) throw new Error("Calling session is unavailable");
        const target = sessionTargetContext(own.metadata);
        if (target.sessionId) {
          try {
            await authorizeFirstPartySession(deps, grant, target.sessionId, "session.read");
          } catch (error) {
            if (!(error instanceof SessionAuthorizationDeniedError)) throw error;
            return json({
              version: target.version,
              sessionId: null,
              unavailable: true,
              selectionOnly: true,
            });
          }
          const selected = await getSession(deps.db, grant.workspaceId, target.sessionId);
          if (!selected) throw new ToolRefusal("Selected session is unavailable");
          return json({ ...target, title: selected.title, selectionOnly: true });
        }
        return json({ ...target, title: null, selectionOnly: true });
      },
    );
    server.registerTool(
      "session_message_status",
      {
        description:
          "Follow the exact update ID returned by session_queue_message or session_steer. Returns a plain summary, delivery state (pending until the target gets it), the turn that read it and an exact outcome read when present; acceptance or another turn finishing is not completion. Never resends. Use session_wait for changes, then read again. A paused pending target requires an explicitly authorized resume; do not silently steer it.",
        inputSchema: { sessionId: z4.string().uuid(), updateId: z4.string().uuid() },
      },
      async ({ sessionId, updateId }) => {
        await authorizeFirstPartySession(deps, grant, sessionId, "session.events.read");
        const update = await getSessionSystemUpdateById(
          deps.db,
          grant.workspaceId,
          sessionId,
          updateId,
        );
        if (
          !update ||
          update.sourceId !== callerSessionId ||
          !["agent_message", "agent_steer_instruction"].includes(update.kind)
        )
          throw new ToolArgumentError("Message receipt not found for this caller and target");
        const turn = update.deliveredTurnId
          ? await getSessionTurn(deps.db, grant.workspaceId, update.deliveredTurnId)
          : null;
        if (turn && turn.sessionId !== sessionId) throw new Error("Message receipt turn mismatch");
        const outcome = turn
          ? await getSessionMessageOutcomeEvent(
              deps.db,
              grant.workspaceId,
              sessionId,
              turn.id,
              turn.executionGeneration,
            )
          : null;
        await authorizeFirstPartySession(deps, grant, sessionId, "session.events.read");
        return json({
          summary: sessionMessageStatusSummary({
            kind: update.kind as "agent_message" | "agent_steer_instruction",
            state: update.state,
            deliveredAt: update.deliveredAt,
            hasOutcome: outcome !== null,
          }),
          sessionId,
          updateId,
          delivery: update.state,
          turnId: turn?.id ?? null,
          turnStatus: turn?.status ?? null,
          outcome: outcome ? { type: outcome.type, sequence: outcome.sequence } : null,
          nextAction: outcome
            ? {
                tool: "session_events",
                arguments: {
                  sessionId,
                  ...(outcome.type === "turn.cancelled" || outcome.type === "turn.superseded"
                    ? {
                        view: "debug",
                        includeTypes: [outcome.type],
                        payloadMode: "full",
                      }
                    : { view: "results" }),
                  after: outcome.sequence - 1,
                  before: outcome.sequence + 1,
                  limit: 1,
                },
              }
            : { tool: "session_get", arguments: { sessionId } },
        });
      },
    );
    if (can("sessions:control"))
      server.registerTool(
        "session_target_set",
        {
          description:
            "Select an accessible session as conversational context, or clear with sessionId=null. Read session_target_get first and pass its version. Does not dispatch work, change authority or transfer/restart voice. Keep the same operationId for an exact retry.",
          inputSchema: SetSessionTargetRequest.shape,
        },
        async (request) => {
          await authorizeFirstPartySession(
            deps,
            grant,
            callerSessionId,
            "session.first_party_mcp.call",
          );
          const claims = exactAgentAttemptClaims(grant);
          if (!claims || claims.sessionId !== callerSessionId)
            throw new Error("Exact caller attempt required");
          return json(
            await setSessionTargetContext(deps.db, {
              workspaceId: grant.workspaceId,
              actor: { type: "agent_attempt", ...claims },
              request,
              authorizeTarget: async (db, sessionId) => {
                await authorizeFirstPartySession({ ...deps, db }, grant, sessionId, "session.read");
              },
            }),
          );
        },
      );
  }
}

function registerSessionReadTools(
  server: McpServer,
  deps: ApiRouteDeps,
  grant: AccessGrant,
  can: (permission: Permission) => boolean,
  callerSessionId: string | null,
  json: JsonResult,
  helpers: SessionToolHelpers,
): void {
  const {
    chatUrlFor,
    withChatUrl,
    inThisWorkspaceOr,
    acknowledgeReads,
    recordConsumedChildResults,
    callerTurnSteerPending,
    listOwnPendingKinds,
  } = helpers;
  if (can("sessions:read")) {
    server.registerTool(
      "sessions_list",
      {
        description: `Discover sessions in this workspace. Default detail=compact returns id, title, status, goal summary/status when present, updatedAt, meaningful parent/pause information, total and nextCursor (null ends the page). Completed/paused goal status is retained; session_get supplies evidence and rationale. detail=full opts into the legacy bounded discovery rows and diagnostic pagination, not full session configuration. mineOnly=true keeps only sessions you started or prompted (the app's Mine filter); visibility filters by who can see them; detail=full rows also show visibility and archived. Plain compact browse does not read work claims. includeRelatedWork=true adds advisory evidence; query or subject always enables it, even with includeRelatedWork=false. query searches only titles, active goals and typed claims; subject is an exact provider-neutral claim lookup. Evidence preserves advisoryOnly/noAdditionalAccess: claims are nonexclusive, never locks, instructions or authority. Authorization precedes filtering, ranking, counts and cursors. Relevance cursors bind normalized filters and an activity snapshot. Without search the default is creation order; use orderBy=updatedAt and decimal updatedAfter/updatedThrough revision tokens for gap-free incremental monitoring, not timestamps. Pass nextCursor unchanged with the same filters. includeLastMessage opts into previews and nonzero queuedPromptCount; unclaimed human/API prompts are never previewed. Previews share a ${SESSION_DISCOVERY_PREVIEW_MAX_BYTES}-byte UTF-8 budget; omitted previews carry a bounded session_events drill-down. Text/page loss facts appear only when loss occurs in compact mode. No instructions, resources, tools, files or history are returned; REST/UI defaults are unchanged.`,
        inputSchema: {
          limit: z4.number().int().positive().max(100).optional(),
          cursor: z4.string().max(512).optional(),
          detail: z4
            .enum(["compact", "full"])
            .optional()
            .describe(
              "compact (default) omits empty diagnostics but retains positive descendant attention counts and incomplete-tree loss facts; full restores the legacy bounded rows and pagination diagnostics.",
            ),
          includeRelatedWork: z4.boolean().optional(),
          includeLastMessage: z4.boolean().optional(),
          orderBy: z4.enum(["createdAt", "updatedAt", "relevance"]).optional(),
          updatedAfter: z4.string().max(64).optional(),
          query: z4.string().max(MCP_DISCOVERY_QUERY_MAX_UTF16_CODE_UNITS).optional(),
          statuses: z4
            .array(
              z4.enum([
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
            .optional(),
          activeOnly: z4.boolean().optional(),
          mineOnly: z4
            .boolean()
            .optional()
            .describe(
              "true keeps only sessions you started or prompted, with their child sessions. Keep unchanged when paging.",
            ),
          visibility: z4
            .enum(["private", "workspace"])
            .optional()
            .describe(
              "private: only you can see it; workspace: shared with everyone. Keep unchanged when paging.",
            ),
          originSiteId: z4
            .string()
            .uuid()
            .optional()
            .describe(
              "Conversations created through this app, regardless of their project. Keep unchanged when paging.",
            ),
          recentHours: z4.number().int().positive().max(WORK_DISCOVERY_RECENT_HOURS_MAX).optional(),
          projectId: z4
            .string()
            .uuid()
            .nullable()
            .optional()
            .describe(
              "Filter by workspace project; null selects unfiled sessions. Keep unchanged when paging.",
            ),
          rootSessionId: z4.string().uuid().optional(),
          parentSessionId: z4.string().uuid().nullable().optional(),
          subject: z4
            .object({
              namespace: z4.string().min(1).max(WORK_CLAIM_NAMESPACE_MAX_BYTES),
              type: WorkClaimSubjectType,
              canonicalKey: z4.string().min(1).max(WORK_CLAIM_CANONICAL_KEY_MAX_BYTES),
            })
            .strict()
            .optional(),
          claimLimit: z4.number().int().positive().max(WORK_CLAIM_DISCOVERY_LIMIT).optional(),
        },
      },
      async ({
        limit,
        cursor,
        detail,
        includeRelatedWork,
        includeLastMessage,
        orderBy: requestedOrderBy,
        updatedAfter,
        query,
        statuses,
        activeOnly,
        mineOnly,
        visibility,
        originSiteId,
        recentHours,
        rootSessionId,
        projectId,
        parentSessionId,
        subject,
        claimLimit,
      }) => {
        const authorizationScope = await requireSessionAuthorizationListScope(
          deps,
          grant,
          "first_party_mcp",
        );
        // Mine is the person the agent's turn acts for. The worker signs every
        // agent call under its own subject, which starts and prompts nothing;
        // a turn that acts for no person keeps it, so its Mine stays empty.
        const attempt = mineOnly === true ? exactAgentAttemptClaims(grant) : null;
        const mineSubjectId = attempt
          ? ((await requireLiveAgentAttemptAuthorization(deps.db, grant, attempt.sessionId))
              .initiatingHumanSubjectId ?? grant.subjectId)
          : grant.subjectId;
        const startedAtMs = performance.now();
        const mode = subject ? "subject" : query?.trim() ? "query" : "browse";
        const metricAuthorizationScope =
          authorizationScope?.kind === "scoped" ? "scoped" : "workspace";
        const decodedCursor = cursor ? decodeSessionDiscoveryCursor(cursor) : undefined;
        const relevanceRequested = Boolean(query?.trim() || subject);
        const relatedWorkRequested = sessionMcpIncludesRelatedWork({
          detail,
          includeRelatedWork,
          query,
          subject,
        });
        try {
          const orderBy: SessionDiscoveryOrderBy =
            requestedOrderBy ??
            decodedCursor?.orderBy ??
            (relevanceRequested ? "relevance" : "createdAt");
          if (decodedCursor && decodedCursor.orderBy !== orderBy) {
            throw new ToolArgumentError("sessions_list cursor order does not match orderBy");
          }
          const normalizedUpdatedAfter =
            updatedAfter !== undefined
              ? normalizeSessionDiscoveryRevision(updatedAfter, "updatedAfter")
              : (decodedCursor?.updatedAfter ?? undefined);
          if (normalizedUpdatedAfter !== undefined && orderBy !== "updatedAt") {
            throw new ToolArgumentError("sessions_list updatedAfter requires orderBy=updatedAt");
          }
          if (decodedCursor && decodedCursor.updatedAfter !== (normalizedUpdatedAfter ?? null)) {
            throw new ToolArgumentError("sessions_list cursor does not match updatedAfter");
          }
          const page = await listSessionDiscoverySummaries(deps.db, grant.workspaceId, {
            limit: boundedSessionDiscoveryLimit(limit),
            ...(decodedCursor ? { cursor: decodedCursor } : {}),
            includeLastMessage: includeLastMessage === true,
            orderBy,
            ...(normalizedUpdatedAfter ? { updatedAfter: normalizedUpdatedAfter } : {}),
            ...(query?.trim() ? { query } : {}),
            ...(statuses ? { statuses: statuses as SessionStatus[] } : {}),
            activeOnly: activeOnly === true,
            ...(mineOnly === true ? { mineOnly: true } : {}),
            ...(visibility ? { visibility } : {}),
            ...(originSiteId ? { originSiteId } : {}),
            ...(recentHours !== undefined ? { recentHours } : {}),
            ...(rootSessionId ? { rootSessionId } : {}),
            ...(projectId !== undefined ? { channelId: projectId } : {}),
            ...(parentSessionId !== undefined ? { parentSessionId } : {}),
            ...(subject ? { subject: subject as WorkClaimSubjectFilter } : {}),
            ...(claimLimit !== undefined ? { claimLimit } : {}),
            includeWorkDiscovery: relatedWorkRequested,
            subjectId: grant.subjectId,
            ...(mineOnly === true ? { mineSubjectId } : {}),
            ...(authorizationScope ? { authorizationScope } : {}),
          });
          const result =
            detail === "full"
              ? capSessionDiscoveryPage(page, includeLastMessage === true, { chatUrl: chatUrlFor })
              : capSessionDiscoveryCompactPage(page, {
                  includeLastMessage: includeLastMessage === true,
                  includeRelatedWork: relatedWorkRequested,
                  chatUrl: chatUrlFor,
                });
          observeWorkDiscovery(deps.observability, {
            surface: "first_party_mcp",
            mode,
            outcome: result.sessions.length === 0 ? "empty" : "ok",
            authorizationScope: metricAuthorizationScope,
            durationMs: performance.now() - startedAtMs,
            responseBytes: Buffer.byteLength(JSON.stringify(result, null, 2), "utf8"),
            ...summarizeWorkDiscoveryRows(result.sessions),
          });
          return json(result);
        } catch (error) {
          observeWorkDiscovery(deps.observability, {
            surface: "first_party_mcp",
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
      },
    );

    server.registerTool(
      "session_get",
      {
        description:
          "Get an authorized session. Omit sessionId to read only the authenticated current agent session (a child reads itself, never its parent or root); sessionless/operator callers must provide an explicit ID. Both forms retain live-attempt and target authorization checks. Default detail=compact returns status, goal (including completion evidence or pause rationale), latest recorded goal progress, meaningful pause/wait state, queue counts, active turn and snapshot lastSequence. Queued status and updatedAt are not proof of execution; inspect the active turn and durable results. An unchanged snapshot is not new evidence of a child's progress: do not poll it between session_wait calls as a ritual. For a long or uncertain child wait, call wait_for_input instead; no preliminary snapshot or short wait is required. Its terminal result wakes you and carries its final answer (payload.finalAnswer). Meaningful user/task/Skill monitoring cadences remain supported. Goal completion is not a terminal child result: join with session_wait waitFor=completion from the last consumed event cursor (0 if none), not this snapshot lastSequence, which may already include an unread completion. For an already-settled child, retrieve its result-bearing completion with session_events or join from the last consumed cursor. Use detail=full for the legacy bounded configuration including resources, persisted tool refs and effectiveToolPolicy. Full mode is configuration, not a substitute for compact goal/progress facts. Self reads inspect session state, not conversation history, which is supplied directly. Text loss is explicit; REST/UI defaults are unchanged.",
        inputSchema: {
          sessionId: z4
            .string()
            .uuid()
            .optional()
            .describe(
              "Omit only to read the authenticated current agent session, never its parent or root. Sessionless callers must provide an explicit ID.",
            ),
          detail: z4.enum(["compact", "full"]).optional(),
          workspaceId: workspaceIdToolInput(),
        },
      },
      inThisWorkspaceOr("session_get", async ({ sessionId: requestedSessionId, detail }) => {
        const sessionId = requestedSessionId ?? exactAgentAttemptClaims(grant)?.sessionId;
        if (sessionId === undefined) {
          throw new ToolArgumentError(
            "session_get requires an explicit sessionId without authenticated current agent session context",
          );
        }
        const authorization = await authorizeFirstPartySession(
          deps,
          grant,
          sessionId,
          "session.read",
        );
        const session = await getSession(deps.db, grant.workspaceId, sessionId);
        if (!session) {
          throw new ToolArgumentError("session not found");
        }
        const queue = await (
          detail === "full" ? getSessionQueueSnapshot : getSessionQueueMonitoringSummary
        )(deps.db, grant.workspaceId, sessionId);
        const projected = projectSessionForRelatedAccess(
          {
            ...session,
            effectiveControl: queue?.effectiveControl ?? session.effectiveControl,
          },
          authorization?.relatedSessionAccess ?? "root",
        );
        if (detail !== "full") {
          return json(
            withChatUrl(
              boundSessionCompactDetailMcp(
                projected,
                await getSessionMcpMonitoringSummary(deps.db, grant.workspaceId, sessionId),
                queue,
              ),
              sessionId,
            ),
          );
        }
        return json(
          withChatUrl(
            boundSessionDetailMcp(
              await withMcpEffectivePolicy(
                deps,
                grant.workspaceId,
                grant.subjectId,
                // The Codex pointers by cutover disposition, as REST shows them.
                (await loadCodexSessionPointerProjection(deps.db, grant.workspaceId, [projected]))(
                  projected,
                ),
              ),
            ),
            sessionId,
          ),
        );
      }),
    );

    server.registerTool(
      "session_events",
      {
        description:
          "Read session history. Default view=conversation returns roughly ten complete user/assistant messages, including completed commentary, in a 16 KiB envelope; no token deltas or execution records. To reread a whole conversation, page through this default view with nextCursor and keep notes outside your context (for example a scratch file); do not pull view=tools, view=debug or raw events for that. Prefer fewer complete messages; a single oversized message has fragment offsets and a lossless nextCursor continuation over retained source text, including large legacy rows. Fragment unit is codepoint for plain text or utf16 for codec text; pass the opaque v2 cursor unchanged (v1 cursors must restart). Pass cursor=nextCursor with sessionId, omitting other selectors; it preserves the view, detail, direction and page size. Copy nextCursor byte-for-byte, never retype or build one; when you cannot, repeat the call with before=nextBefore (or after=nextAfter) instead. limit is 1–50 for content views; larger values are rejected. after/nextAfter and before/nextBefore only change position, never view or detail; use nextCursor when present to avoid skipping a message fragment. view=results returns final turn answers and actionable outcomes without duplicate message-completion text. view=tools returns compact call/result identities; toolName finds exact named calls across retained history. includeArguments/includeOutput opt into one text or JSON-encoded value, and callId selects an exact call (sparse scans can return an empty advancing page). toolName with includeOutput=true returns each named call with its result, limit 1-3 (default 1, the newest unless direction=after). sourceExact=false and sourceOmitted identify oversized structured values that were omitted, never partial JSON presented as complete; scalar text remains resumable. Conversation/results/tools omit never-claimed human/API prompts and stale duplicate events. view=debug exposes the existing authorized audit query with explicit type/class filters, mode=monitoring|forensic and payloadMode=none|summary|full; raw deltas and never-claimed prompts require mode=forensic. Explicit legacy audit selectors remain supported without view. latest is an exclusive semantic-class lookup; resultMode=compact requires latest. No read observes commands or changes append-only history. REST behavior is unchanged.",
        inputSchema: {
          sessionId: z4.string().uuid(),
          view: z4.enum(["conversation", "results", "tools", "debug"]).optional(),
          query: z4
            .string()
            .min(1)
            .max(200)
            .optional()
            .describe(
              "Literal, case-insensitive search of user/assistant messages, newest first: each matching message's sequence and a snippet. Read around one with before/after.",
            ),
          cursor: z4.string().max(4096).optional(),
          callId: z4.string().max(512).optional(),
          toolName: z4
            .string()
            .min(1)
            .max(256)
            .optional()
            .describe(
              "Exact tool name; selects calls in view=tools. With includeOutput=true each call carries its result.",
            ),
          includeArguments: z4.boolean().optional(),
          includeOutput: z4.boolean().optional(),
          after: z4.number().int().nonnegative().optional(),
          before: z4.number().int().positive().optional(),
          limit: z4
            .number()
            .int()
            .positive()
            .optional()
            .describe("Page size, 1–50 for conversation/results/tools. Continuations preserve it."),
          direction: z4.enum(SessionEventReadDirection.options).optional(),
          mode: z4.enum(SessionEventReadMode.options).optional(),
          payloadMode: z4.enum(SessionEventPayloadMode.options).optional(),
          resultMode: z4.enum(SessionEventResultMode.options).optional(),
          includeTypes: z4
            .array(z4.string())
            .max(100)
            .superRefine((values, context) =>
              addUnknownSessionEventTypeIssues(
                values,
                (value) => SessionEventType.safeParse(value).success,
                (issue) => context.addIssue(issue),
              ),
            )
            .describe(
              "Debug audit event types, e.g. turn.completed, user.message, agent.message.completed, agent.toolCall.output. Validated against the canonical event-type registry.",
            )
            .optional(),
          excludeTypes: z4
            .array(z4.string())
            .max(100)
            .superRefine((values, context) =>
              addUnknownSessionEventTypeIssues(
                values,
                (value) => SessionEventType.safeParse(value).success,
                (issue) => context.addIssue(issue),
              ),
            )
            .describe(
              "Debug audit event types to exclude; validated against the canonical event-type registry.",
            )
            .optional(),
          includeClasses: z4
            .array(z4.enum(SessionEventSemanticClass.options))
            .max(SessionEventSemanticClass.options.length)
            .optional(),
          excludeClasses: z4
            .array(z4.enum(SessionEventSemanticClass.options))
            .max(SessionEventSemanticClass.options.length)
            .optional(),
          latest: z4.enum(SessionEventLatestClass.options).optional(),
          workspaceId: workspaceIdToolInput(),
        },
      },
      inThisWorkspaceOr(
        "session_events",
        async (
          {
            sessionId,
            view,
            query,
            cursor,
            callId,
            toolName,
            includeArguments,
            includeOutput,
            after,
            before,
            limit,
            direction: requestedDirection,
            mode: requestedMode,
            payloadMode: requestedPayloadMode,
            resultMode: requestedResultMode,
            includeTypes: requestedIncludeTypes,
            excludeTypes: requestedExcludeTypes,
            includeClasses,
            excludeClasses,
            latest,
          },
          extra,
        ) => {
          await authorizeFirstPartySession(deps, grant, sessionId, "session.events.read");
          // Keep the model schema compact without weakening either MCP validation
          // or direct adapter calls: the canonical registry owns accepted types.
          const canonicalType = (type: string) => {
            const parsed = SessionEventType.safeParse(type);
            if (!parsed.success) throw new ToolArgumentError(unknownSessionEventTypeMessage(type));
            return parsed.data;
          };
          const includeTypes = requestedIncludeTypes?.map(canonicalType);
          const excludeTypes = requestedExcludeTypes?.map(canonicalType);
          const latestClass =
            latest === undefined ? undefined : sessionEventLatestClassToSemanticClass(latest);
          if (requestedResultMode === "compact" && latestClass === undefined) {
            throw new ToolArgumentError("resultMode=compact requires latest");
          }
          await requireSession(deps.db, grant.workspaceId, sessionId);
          const searchCursor = cursor !== undefined ? decodeSessionEventSearchCursor(cursor) : null;
          if (query !== undefined || searchCursor) {
            if (searchCursor && query !== undefined && query !== searchCursor.query)
              throw new ToolArgumentError(
                "cursor continues a search for a different query; repeat the call without cursor.",
              );
            const search = searchCursor ?? {
              query: query!,
              order: requestedDirection === "after" ? ("oldest" as const) : ("newest" as const),
              limit: Math.min(50, limit ?? 10),
            };
            const innerCursor = searchCursor ? searchCursor.inner : cursor;
            const { searchSessionMessagesInReadableSession, SessionMessageSearchCursorError } =
              await import("@opengeni/db");
            const found = await searchSessionMessagesInReadableSession(
              deps.db,
              grant.workspaceId,
              sessionId,
              {
                query: search.query,
                order: search.order,
                limit: search.limit,
                ...(innerCursor !== undefined ? { cursor: innerCursor } : {}),
              },
              { signal: extra.signal },
            ).catch((error: unknown) => {
              if (error instanceof SessionMessageSearchCursorError)
                throw new ToolArgumentError(
                  "cursor is not a nextCursor of this search; repeat the call without cursor.",
                );
              throw error;
            });
            return json({
              matches: found.matches.map((match) => ({
                sequence: match.sequence,
                role: match.role,
                snippet: match.snippet.text,
              })),
              nextCursor: found.nextCursor
                ? encodeSessionEventSearchCursor({ ...search, inner: found.nextCursor })
                : null,
            });
          }
          const auditRequested = [
            requestedMode,
            requestedPayloadMode,
            requestedResultMode,
            includeTypes,
            excludeTypes,
            includeClasses,
            excludeClasses,
            latest,
          ].some((value) => value !== undefined);
          if (
            ((view !== undefined && view !== "debug") || cursor !== undefined) &&
            auditRequested
          ) {
            throw new ToolArgumentError(
              sessionEventAuditSelectorMessage({
                sessionId,
                view,
                cursor,
                audit: {
                  mode: requestedMode,
                  payloadMode: requestedPayloadMode,
                  resultMode: requestedResultMode,
                  includeTypes,
                  excludeTypes,
                  includeClasses,
                  excludeClasses,
                  latest,
                },
                position: { after, before, direction: requestedDirection, limit },
              }),
            );
          }
          if (view !== "debug" && !auditRequested) {
            const { readSessionEventView } = await import("./session-event-view");
            const { listSessionEventSlices } = await import("@opengeni/db/session-event-slices");
            const page = await readSessionEventView(
              {
                sessionId,
                view,
                cursor,
                callId,
                toolName,
                includeArguments,
                includeOutput,
                after,
                before,
                direction: requestedDirection,
                limit,
              },
              (options) =>
                listSessionEventSlices(
                  deps.db,
                  grant.workspaceId,
                  sessionId,
                  options,
                  (legacyOptions) =>
                    listSessionEventPage(deps.db, grant.workspaceId, sessionId, legacyOptions),
                ),
            );
            const consumed = [{ sessionId, sequences: completeChildReadSequences(page) }];
            await acknowledgeReads(consumed);
            await recordConsumedChildResults(consumed, extra);
            return json(page);
          }
          if (
            cursor !== undefined ||
            callId !== undefined ||
            toolName !== undefined ||
            includeArguments !== undefined ||
            includeOutput !== undefined
          ) {
            throw new ToolArgumentError(
              `cursor/callId/toolName/includeArguments/includeOutput require a non-debug view; view=debug pages with after/before. Use ${JSON.stringify(
                callId === undefined &&
                  toolName === undefined &&
                  includeArguments === undefined &&
                  includeOutput === undefined
                  ? { sessionId, cursor: "<nextCursor, unchanged>" }
                  : {
                      sessionId,
                      view: "tools",
                      ...(callId !== undefined ? { callId } : {}),
                      ...(toolName !== undefined ? { toolName } : {}),
                      ...(includeArguments !== undefined ? { includeArguments } : {}),
                      ...(includeOutput !== undefined ? { includeOutput } : {}),
                    },
              )} instead.`,
            );
          }
          if (
            latest &&
            [includeTypes, excludeTypes, includeClasses, excludeClasses].some(
              (filter) => filter !== undefined,
            )
          ) {
            throw new ToolArgumentError("latest cannot be combined with event filters");
          }
          const mode = requestedMode ?? "monitoring";
          const direction = latestClass
            ? "before"
            : (requestedDirection ??
              (before !== undefined ? "before" : after !== undefined ? "after" : "before"));
          const payloadMode =
            requestedResultMode === "compact"
              ? "full"
              : (requestedPayloadMode ?? (mode === "monitoring" ? "summary" : "full"));
          const dbPage = await listSessionEventPage(deps.db, grant.workspaceId, sessionId, {
            after: after ?? 0,
            ...(before !== undefined ? { before } : {}),
            direction,
            limit: latestClass ? 1 : boundedSessionEventMcpLimit(limit),
            payloadMode,
            includeTypes: includeTypes ?? [],
            excludeTypes: excludeTypes ?? [],
            includeClasses: latestClass ? [latestClass] : (includeClasses ?? []),
            excludeClasses: excludeClasses ?? [],
            ...(mode === "monitoring"
              ? { defaultExcludeTypes: SESSION_EVENT_RAW_DELTA_TYPES }
              : {}),
            ...(mode === "monitoring" ? { excludeUnclaimedHumanPrompts: true } : {}),
            ...(latestClass ? { authoritativeLatest: true } : {}),
            maxBytes: SESSION_EVENT_MCP_MAX_BYTES * 4,
          });
          if (requestedResultMode === "compact") {
            const event = dbPage.events[0];
            const result = event
              ? boundSessionEventCompactResult(
                  compactSessionEventResult(
                    event,
                    latestClass!,
                    dbPage.coveredSequence ?? {
                      first: event.sequence,
                      last: event.sequence,
                    },
                  ),
                )
              : null;
            // The compact text of a turn that ended waiting for input is its
            // empty output, never the reply its human's message received, so
            // returning it is not proof of reading that reply.
            if (
              result &&
              event &&
              ["turn.completed", "agent.message.completed"].includes(result.type) &&
              turnCompletedReply(event.payload) === null &&
              !result.truncation.truncated &&
              dbPage.fullPayloadsExact
            ) {
              const consumed = [{ sessionId, sequences: [result.sequence] }];
              await acknowledgeReads(consumed);
              await recordConsumedChildResults(consumed, extra);
            }
            return json(result);
          }
          const page = boundSessionEventMcpPage({
            events: dbPage.events,
            mode,
            payloadMode,
            direction,
            sourceHasMore: dbPage.hasMore,
            sourceTruncatedBy: dbPage.truncatedBy,
            after: after ?? 0,
            before: before ?? null,
          });
          if (
            payloadMode === "full" &&
            dbPage.fullPayloadsExact &&
            !page.truncation?.reasons.includes("model_payload")
          ) {
            const consumed = [{ sessionId, sequences: page.events.map((event) => event.sequence) }];
            await acknowledgeReads(consumed);
            await recordConsumedChildResults(consumed, extra);
          }
          return json(page);
        },
      ),
    );

    server.registerTool(
      "session_wait",
      {
        description: `Wait once for durable session changes, your pending machine input, or maxWaitSeconds (default ${SESSION_WAIT_DEFAULT_SECONDS}, max ${SESSION_WAIT_MAX_SECONDS}). This is an optional in-turn execution wait, not a prerequisite for wait_for_input. Pass targets with sessionId and afterSequence: the last consumed cursor, or 0. Never substitute session_get.lastSequence, which may include an unread completion. waitFor=change returns on turn lifecycle, settled answers, terminal commands, blockers, goal facts, or session control. waitFor=completion joins a child result: only a result-bearing final turn or blocker qualifies, not commentary, goal.completed, background commands, maintenance turns, or continuation segments. Neither mode wakes on raw deltas, progress commentary, or tool receipts. Each target contains up to ${SESSION_WAIT_EVENTS_PER_TARGET} bounded summaries, latestSequence (the next afterSequence), and hasMore. For omitted rows use session_events view=results after=latestSequence for final outcomes, or view=debug with explicit filters for diagnostics; the default conversation view does not contain execution records. Byte limits can leave events=[] with hasMore=true. ownPendingUpdates > 0 means input will arrive when your next turn is claimed: finish this turn, or use includeOwnPendingUpdates=false to keep waiting. timedOut=true means no matching change; liveFanout=false means the deadline re-check supplied durable truth without the live bus. Do not immediately repeat a timeout without new evidence; an unchanged session_get snapshot between waits is not new evidence. For long or uncertain waits, including a child that needs minutes, call wait_for_input once and end the turn: the child's terminal result wakes you and carries its final answer (payload.finalAnswer). Use meaningful user/task/Skill monitoring cadences when needed; an out-of-turn wait may span hours or days within its own limits.`,
        inputSchema: {
          targets: z4
            .array(
              z4.object({
                sessionId: z4.string().uuid(),
                afterSequence: z4.number().int().nonnegative(),
              }),
            )
            .min(1)
            .max(SESSION_WAIT_MAX_TARGETS),
          includeOwnPendingUpdates: z4
            .boolean()
            .optional()
            .describe(
              "Also return when your own session has pending machine input (default true).",
            ),
          waitFor: z4
            .enum(["change", "completion"])
            .optional()
            .describe(
              "change (default) returns on relevant activity; completion ignores messages, goal/progress, maintenance, and continuation segments until a result-bearing final turn or blocker.",
            ),
          maxWaitSeconds: z4.number().int().min(1).max(SESSION_WAIT_MAX_SECONDS).optional(),
          workspaceId: z4
            .string()
            .uuid()
            .optional()
            .describe(
              "Only for chats in another workspace, all targets in that one workspace: its id, from their links (/workspaces/<workspaceId>/sessions/<sessionId>). Reaches them when this session has full access, as the person who gave it; such a wait does not end early for your own pending input but reports it when it returns. Omit for this workspace.",
            ),
        },
      },
      inThisWorkspaceOr(
        "session_wait",
        async ({ targets, includeOwnPendingUpdates, waitFor, maxWaitSeconds }, extra) => {
          const distinct = new Set(targets.map((target) => target.sessionId));
          if (distinct.size !== targets.length) {
            throw new ToolArgumentError("session_wait targets must name distinct sessions");
          }
          // Authorize and resolve every target exactly as session_events does,
          // before any live-fanout subscription exists for it.
          for (const target of targets) {
            await authorizeFirstPartySession(deps, grant, target.sessionId, "session.events.read");
            await requireSession(deps.db, grant.workspaceId, target.sessionId);
          }
          const ownSessionId = includeOwnPendingUpdates === false ? null : callerSessionId;
          const targetEventTypes =
            waitFor === "completion"
              ? SESSION_WAIT_COMPLETION_EVENT_TYPES
              : SESSION_WAIT_EVENT_TYPES;
          // The API serves one transport per POST, so the worker's MCP cancel
          // notification never reaches this handler; the route binds the HTTP
          // request's abort to transport.close() (mcp/request-abort.ts), which
          // aborts `extra.signal` when the worker drops the call on Steer/Pause.
          // The deadline bounds the wait regardless. Direct handler invocation
          // (tests) may pass no extra at all.
          const signal: AbortSignal | undefined = extra?.signal;
          const workspaceId = grant.workspaceId;
          const incompleteWaitEvents = new Set<string>();
          // A NATS subscription is live fanout only; the durable session_events
          // read below is the authority. Bun.serve idleTimeout (255 s) and the
          // 60 s MCP client request timeout both exceed the 50 s cap.
          const result = await waitForSessionChanges({
            targets,
            ownSessionId,
            maxWaitMs: (maxWaitSeconds ?? SESSION_WAIT_DEFAULT_SECONDS) * 1_000,
            targetEventTypes,
            targetEventMatches:
              waitFor === "completion"
                ? sessionWaitCompletionEventMatches
                : sessionWaitChangeEventMatches,
            signal,
            source: {
              reauthorizeTargets: async (sessionIds) => {
                for (const targetSessionId of sessionIds) {
                  await authorizeFirstPartySession(
                    deps,
                    grant,
                    targetSessionId,
                    "session.events.read",
                  );
                }
              },
              readTargetEvents: async (target) => {
                const page = await listSessionEventPage(deps.db, workspaceId, target.sessionId, {
                  after: target.afterSequence,
                  direction: "after",
                  limit: SESSION_WAIT_EVENTS_PER_TARGET,
                  payloadMode: "full",
                  includeTypes: targetEventTypes,
                  // Progress notes must not fill the page ahead of the outcome.
                  excludeStreamedAssistantMessages: waitFor !== "completion",
                  maxBytes: SESSION_EVENT_MCP_MAX_BYTES * 4,
                });
                if (!page.fullPayloadsExact) {
                  for (const event of page.events) incompleteWaitEvents.add(event.id);
                }
                return { events: page.events, hasMore: page.hasMore };
              },
              readOwnPendingUpdateKinds:
                ownSessionId === null ? null : async () => await listOwnPendingKinds(ownSessionId),
              subscribe: (targetSessionId, onEvents) =>
                deps.bus.subscribe(workspaceId, targetSessionId, onEvents),
              subscribeRecovery: deps.bus.sessionEventDurableFanout
                ? (onRecovery) =>
                    deps.bus.sessionEventDurableFanout!.subscribeRecovery(() => onRecovery())
                : undefined,
            },
          });
          if (!result.aborted && !result.truncated) {
            const consumed = result.changed.map((target) => ({
              sessionId: target.sessionId,
              sequences: target.events
                .filter((event) => event.contentComplete && !incompleteWaitEvents.has(event.id))
                .map((event) => event.sequence),
            }));
            await acknowledgeReads(consumed);
            await recordConsumedChildResults(consumed, extra);
            if (result.ownPendingUpdates > 0 && ownSessionId !== null) {
              // The returned answer may be the pending input this result
              // counted; report what is still pending so the caller is not told
              // to end its turn only to receive the answer it already has.
              const pending = await listOwnPendingKinds(ownSessionId);
              if (pending.length !== result.ownPendingUpdates) {
                return json(withOwnPendingUpdateKinds(result, pending));
              }
            }
          }
          return json(result);
        },
        // A wait in another workspace runs there without this caller; add the
        // caller's own pending input once it returns.
        async (value, { includeOwnPendingUpdates }) => {
          if (includeOwnPendingUpdates === false || callerSessionId === null) return value;
          const result = value as SessionWaitResult;
          if (!Array.isArray(result?.changed) || typeof result.maxBytes !== "number") return value;
          const pending = await listOwnPendingKinds(callerSessionId);
          return pending.length > 0 ? withOwnPendingUpdateKinds(result, pending) : value;
        },
      ),
    );

    if (callerSessionId !== null) {
      const commandReadNotes =
        "Output larger than maxOutputBytes (default 16384) returns its start and its end, with the size of the omitted middle and a cursor to read it; a read with a cursor pages on from there (pass waitSeconds 0 to page without waiting), and the end cursor continues after the newest output. Output remains readable after the process exits. A terminal read observes completion and suppresses only its still-pending inbox notification; running reads and already claimed history are unchanged. A finished command's result, with its exit status and output, also reaches the session on its own, so there is no need to read only to learn that it finished. These execution-wait limits do not cap wait_for_input: use it for long out-of-turn waits, except pending Codemode calls require observation in the same live attempt. Neither tool sends stdin or cancels the command.";
      for (const toolName of ["command_read", "command_wait"] as const) {
        const multi = toolName === "command_wait";
        server.registerTool(
          toolName,
          {
            description: multi
              ? `Wait for background commands owned by the current session to finish, across sandbox and Connected Machine providers, then read them like command_read. Pass commandId, or commandIds (up to ${COMMAND_WAIT_MAX_COMMANDS}) with waitFor "all" (default) or "any", and optionally the cursor of each command. Returns when the commands finish or after waitSeconds (default ${COMMAND_WAIT_DEFAULT_SECONDS}, at most ${COMMAND_READ_MAX_WAIT_SECONDS}); new output alone does not end the wait. Returns each command's state, exit code and output; the output budget is shared across the commands. ${commandReadNotes}`
              : `Read a background command owned by the current session, across sandbox and Connected Machine providers. While it runs, waits for it to finish for up to waitSeconds (default ${COMMAND_READ_DEFAULT_SECONDS}, at most ${COMMAND_READ_MAX_WAIT_SECONDS}; pass 0 to read at once); new output alone does not end the wait. Returns state, exit code and output. ${commandReadNotes}`,
            inputSchema: {
              commandId: multi ? z4.string().uuid().optional() : z4.string().uuid(),
              ...(multi
                ? {
                    commandIds: z4
                      .array(z4.string().uuid())
                      .min(1)
                      .max(COMMAND_WAIT_MAX_COMMANDS)
                      .optional(),
                    waitFor: z4.enum(["all", "any"]).optional(),
                    cursors: z4
                      .array(z4.string().max(128))
                      .max(COMMAND_WAIT_MAX_COMMANDS)
                      .optional(),
                  }
                : {}),
              cursor: z4.string().max(128).optional(),
              waitSeconds: z4.number().int().min(0).max(COMMAND_READ_MAX_WAIT_SECONDS).optional(),
              maxOutputBytes: z4.number().int().min(4).max(COMMAND_OUTPUT_MAX_BYTES).optional(),
            },
          },
          async (args, extra) => {
            const { commandId, cursor, waitSeconds, maxOutputBytes } = args as {
              commandId?: string;
              cursor?: string;
              waitSeconds?: number;
              maxOutputBytes?: number;
            };
            const { commandIds, waitFor, cursors } = args as {
              commandIds?: string[];
              waitFor?: "all" | "any";
              cursors?: string[];
            };
            await authorizeFirstPartySession(deps, grant, callerSessionId, "session.events.read");
            const identity = {
              accountId: grant.accountId,
              workspaceId: grant.workspaceId,
              sessionId: callerSessionId,
            };
            // Durable checks after the first reauthorize at most once a
            // second, so a revoked caller stops waiting at its next recheck
            // however many commands it waits on.
            let authorizedAt = Date.now();
            const reauthorize = async () => {
              if (Date.now() - authorizedAt < 900) return;
              await authorizeFirstPartySession(deps, grant, callerSessionId, "session.events.read");
              authorizedAt = Date.now();
            };
            const isTerminal = async (id: string) => {
              await reauthorize();
              const command = await getSessionBackgroundCommand(deps.db, {
                ...identity,
                commandId: id,
              });
              if (!command)
                throw new ToolArgumentError("Background command not found in this session");
              return command.state === "exited" || command.state === "lost";
            };
            const readOutput = async (
              id: string,
              idCursor: string | undefined,
              budget: number | undefined,
            ) =>
              await readSessionBackgroundCommandOutput(deps.db, {
                ...identity,
                commandId: id,
                ...(idCursor === undefined ? {} : { cursor: idCursor }),
                ...(budget === undefined ? {} : { maxOutputBytes: budget }),
                // A read from the start returns the start and end of the
                // output; an explicit cursor pages on from there, so paging
                // through an omitted middle does not repeat the tail.
                headAndTail: idCursor === undefined,
              });
            const controls = {
              waitSeconds:
                waitSeconds ??
                (multi ? COMMAND_WAIT_DEFAULT_SECONDS : COMMAND_READ_DEFAULT_SECONDS),
              ...(maxOutputBytes === undefined ? {} : { maxOutputBytes }),
              ...(extra?.signal === undefined ? {} : { signal: extra.signal }),
              subscribe: (onEvents: Parameters<typeof deps.bus.subscribe>[2]) =>
                deps.bus.subscribe(grant.workspaceId, callerSessionId, onEvents),
              yieldTo: async () => await callerTurnSteerPending(callerSessionId),
            };
            if (commandIds === undefined && cursors === undefined) {
              if (commandId === undefined)
                throw new ToolArgumentError("Pass commandId or commandIds");
              // A malformed cursor fails before any wait.
              parseCommandOutputCursor(cursor, commandId);
              return json(
                await readCommandWithWait({
                  ...controls,
                  commandId,
                  isTerminal: async () => await isTerminal(commandId),
                  read: async () => {
                    await reauthorize();
                    return await readOutput(commandId, cursor, maxOutputBytes);
                  },
                }),
              );
            }
            const ids = [
              ...new Set([...(commandId === undefined ? [] : [commandId]), ...(commandIds ?? [])]),
            ];
            if (ids.length === 0) throw new ToolArgumentError("Pass commandId or commandIds");
            // Each cursor names its own command; match them up by that prefix.
            const cursorById = new Map<string, string>();
            for (const value of [...(cursor === undefined ? [] : [cursor]), ...(cursors ?? [])]) {
              const owner = ids.find((id) => value.startsWith(`${id}:`));
              if (owner === undefined)
                throw new ToolArgumentError(
                  "Each cursor must belong to one of the listed commands",
                );
              parseCommandOutputCursor(value, owner);
              cursorById.set(owner, value);
            }
            return json(
              await readCommandsWithWait({
                ...controls,
                commandIds: ids,
                ...(waitFor === undefined ? {} : { waitFor }),
                isTerminal,
                read: async (id, budget) => {
                  await reauthorize();
                  return await readOutput(id, cursorById.get(id), budget);
                },
              }),
            );
          },
        );
      }
    }
  }
}

function registerSessionCreateTool(
  server: McpServer,
  deps: ApiRouteDeps,
  grant: AccessGrant,
  can: (permission: Permission) => boolean,
  callerSessionId: string | null,
  sessionCreateVisible: boolean,
  childSelectableTools: readonly FirstPartyMcpToolName[],
  json: JsonResult,
  organizationAuthority: AccessGrantAuthorization | undefined,
  helpers: SessionToolHelpers,
): void {
  const { chatUrlFor } = helpers;
  if (can("sessions:create") && sessionCreateVisible) {
    server.registerTool(
      "session_create",
      {
        description:
          "Spawn a new agent session (a worker) only for a concrete, bounded subtask that can run independently and has a defined integration point in your current work. Delegation has setup and coordination overhead: by default, answer directly when the work takes only a few steps, and queue a related follow-up to a worker you already spawned with session_queue_message instead of spawning another. Explicit user requests and applicable Skill guidance for delegation, independent review, or fresh workers override that default within existing authority. After spawning work that needs minutes, once nothing else can advance, call wait_for_input and end the turn instead of alternating session_wait and session_get; no preliminary short wait or status recheck is required. The worker's terminal result wakes you and carries its final answer (payload.finalAnswer). Do not duplicate a child's implementation; independent review or comparison may intentionally examine the same subject with a distinct deliverable. Track the child and join its actual result before completing dependent work. Give the child a concise semantic title; if omitted, one is derived from its delegated goal or initial message. The child inherits this session's visibility, agent-access scope and end-user label; a private session can only create a same-owner private child, and memoryScope may only narrow this session's selector. Give a goal-bearing child its delegated objective. Its goal.rootConstraints may be an exact applicable subset of this accepted turn's frozen root constraints; omit that field to inherit all of them. Omit sandbox for the safe default: compatible children share the creator's box, while a different Sandbox Environment or machineTarget gets its own box. Use 'new' for deliberate isolation or {groupId} for a strict compatible sibling join. Put targetSandboxId and its optional workingDir together inside machineTarget; a machineTarget is always an own-box create even when the parent is backend none. Normally omit tools, mcpServers, and firstPartyMcpTools so the worker inherits this session's exact selections; specialize its task through initialMessage rather than a hand-written partial tool list. To create a worker that cannot start, message, or follow other sessions, use agent: { capabilities: { from: 'all', subagents: false } } and keep tool lists omitted; its final answer still reaches you automatically. Explicit tool arrays replace the inherited selection and are only for deliberate restrictions. To hand work to another agent of this workspace, give agentName (its name or id): the child runs with that agent's Instructions, Memory and Can use. Do not use a child-local depth override. Public REST/SDK callers retain advanced absolute depth and explicit shared-placement controls.",
        // `selfhosted` is reached through machineTarget, so it is not offered
        // as a bare backend choice.
        inputSchema: sessionCreateToolInput(
          childSelectableTools,
          servedSandboxBackends(deps.settings).filter((backend) => backend !== "selfhosted"),
          deps.settings.githubPersonalOauthEnabled,
          servedSandboxBackends(deps.settings).includes("compute") &&
            sandboxSizeOffered(deps.settings, "compute", "large"),
        ),
      },
      async (args) => {
        try {
          if (callerSessionId !== null) {
            await authorizeFirstPartySession(deps, grant, callerSessionId, "session.child.create");
          }
          const { machineTarget, title, projectId, agentName, ...request } = args;
          // Delegation by name: the child is a chat with that agent.
          let delegated: { agentId: string; instructions?: string } | null = null;
          // Its Memory's `slack_agent_chats`, added like an app chat's
          // addition. Only a chat created without a calling chat follows the
          // defaults and takes additions; a child sees only what its parent
          // sees.
          let delegatedFirstPartyAdditions: FirstPartyMcpToolName[] = [];
          // Whose agents the child may run, when not the grant's subject.
          let agentAccessSubjectId: string | undefined;
          if (agentName !== undefined) {
            // The child inherits the calling chat's privacy; its Memory
            // guidance must match what the knowledge tools will allow.
            const caller =
              callerSessionId !== null
                ? ((
                    await getSessionAgentMemoryState(deps.db, {
                      workspaceId: grant.workspaceId,
                      sessionId: callerSessionId,
                    })
                  )?.chat ?? null)
                : null;
            const resolved = await resolveDelegationAgent(
              deps,
              grant,
              grant.workspaceId,
              agentName,
              caller,
            );
            if (!resolved.ok) return agentDelegationFailureResult(resolved.code, resolved.message);
            const createRequest = request as {
              firstPartyMcpTools?: FirstPartyMcpToolName[];
              firstPartyMcpPermissions?: Permission[];
            };
            const listChatsTool =
              resolved.agent.memoryEnabled &&
              (await delegatedChatHasListChatsTool(deps, {
                workspaceId: grant.workspaceId,
                callerSessionId,
                requestedTools: createRequest.firstPartyMcpTools,
                requestedPermissions: createRequest.firstPartyMcpPermissions,
              }));
            const instructions = delegatedChatInstructions(resolved.agent, {
              instructions: request.instructions,
              ownerSubjectId: caller?.ownerSubjectId ?? grant.subjectId ?? null,
              private: caller?.private ?? false,
              slackDm: caller?.slackDm ?? false,
              memoryOff: request.memoryScope === "off" || (caller?.memoryOff ?? false),
              listChatsTool,
            });
            if (listChatsTool && callerSessionId === null) {
              delegatedFirstPartyAdditions = [AGENT_LIST_CHATS_TOOL];
            }
            delegated = {
              agentId: resolved.agent.id,
              ...(instructions !== undefined ? { instructions } : {}),
            };
            const agentSubject = delegationAgentSubject(grant, caller);
            if (agentSubject && agentSubject !== grant.subjectId) {
              agentAccessSubjectId = agentSubject;
            }
          }
          const rawRequest = {
            ...request,
            ...(delegated ?? {}),
            ...(projectId !== undefined ? { channelId: projectId } : {}),
            ...(machineTarget
              ? {
                  targetSandboxId: machineTarget.targetSandboxId,
                  ...(machineTarget.workingDir !== undefined
                    ? { workingDir: machineTarget.workingDir }
                    : {}),
                }
              : {}),
          };
          // Keep authorization above validation and let core parse the original
          // request. Only this preflight's failures are attributable to input;
          // arbitrary downstream schema failures retain the private fallback.
          const validation = CreateSessionRequest.safeParse(rawRequest);
          if (!validation.success) return sessionCreateValidationFailureResult(validation.error);
          const result = await createSessionForRequestWithOutcome(
            deps,
            grant,
            grant.workspaceId,
            rawRequest,
            undefined,
            title === undefined ? {} : { automaticTitleCandidate: title },
            {
              ...(agentAccessSubjectId ? { agentAccessSubjectId } : {}),
              ...(delegatedFirstPartyAdditions.length
                ? { firstPartyMcpToolAdditions: delegatedFirstPartyAdditions }
                : {}),
              ...(organizationAuthority ? { organizationAuthority } : {}),
            },
          );
          // Why a child that asked for a large sandbox did not get one.
          const largeOffered =
            "sandboxSize" in request &&
            request.sandboxSize === "large" &&
            result.session.sandboxSize !== "large"
              ? largeSandboxOfferedFor(deps.settings, request.sandboxBackend)
              : null;
          return json(
            sessionCreateMutationReceipt(
              result,
              Boolean(request.idempotencyKey),
              chatUrlFor(result.session.id),
              "sandboxSize" in request && request.sandboxSize === "large"
                ? {
                    offered: largeOffered ?? true,
                    planAllows: largeOffered
                      ? await organizationPlanAllowsLargeSandbox(deps.db, deps.settings, {
                          accountId: grant.accountId,
                          workspaceId: grant.workspaceId,
                        })
                      : true,
                  }
                : undefined,
            ),
          );
        } catch (error) {
          return orchestrationFailureResult("session_create", error, deps, grant);
        }
      },
    );
  }
}

function registerSessionControlTools(
  server: McpServer,
  deps: ApiRouteDeps,
  grant: AccessGrant,
  can: (permission: Permission) => boolean,
  callerSessionId: string | null,
  json: JsonResult,
  helpers: SessionToolHelpers,
): void {
  const { denialHint, inThisWorkspaceOr } = helpers;
  if (can("sessions:control")) {
    server.registerTool(
      "session_queue_message",
      {
        description:
          "Send a message to another session or agent: send messages to a worker you spawned, your parent or a peer session. Like a person's Queue in the chat, a session that is mid-turn gets the message only after its current turn ends, and it does not change what that session is doing now; an idle session starts its next turn with it. To change what a session is doing now, use session_steer instead. Message another agent only when it needs to act or answer: each message wakes it and costs it a turn, so do not send acknowledgements, thanks or unchanged status. When relaying a person's direction, quote their own words rather than restating them as a stricter or looser specification. To continue related work, by default queue a follow-up to a worker you already spawned instead of spawning a new one; it keeps its context. Explicit user requests and applicable Skill guidance for independent review or fresh workers override that default within existing authority. The result's summary says when the target gets it. Queued is not delivered: follow the returned updateId with session_message_status; another of the target's turns finishing does not prove it got your message. Do not send a message again while it is still queued; inspect blockers and report a stalled handoff if it cannot safely progress. Sessionless operator calls append a human/API prompt that queues the same way, and resource.id is its turn ID.",
        inputSchema: {
          sessionId: z4.string().uuid(),
          text: z4.string().min(1),
          idempotencyKey: z4.guid(),
          // Header-value rotation only. URL/name/tool settings are immutable
          // after create; core enforces mcp_servers:attach on this field.
          mcpCredentialUpdates: z4.array(SessionMcpCredentialUpdateInput).optional(),
          workspaceId: workspaceIdToolInput(),
        },
      },
      inThisWorkspaceOr(
        "session_queue_message",
        async ({ sessionId: targetSessionId, text, idempotencyKey, mcpCredentialUpdates }) => {
          try {
            await authorizeFirstPartySession(deps, grant, targetSessionId, "session.append");
            if (callerSessionId !== null) {
              if ((mcpCredentialUpdates?.length ?? 0) > 0) {
                throw new HTTPException(422, {
                  message: "internal session updates cannot change MCP credentials",
                });
              }
              const result = await sendAgentSessionMessage(
                deps,
                exactAgentCommandContext(grant, callerSessionId),
                { targetSessionId, text, idempotencyKey },
              );
              return json(
                agentSessionInputReceipt({
                  operation: "session_queue_message",
                  targetSessionId,
                  updateId: result.updateId,
                  readAt: result.readAt,
                  replay: result.replay,
                  timestamp: result.receipt.createdAt.toISOString(),
                }),
              );
            }
            const { accepted, turn, replay, routing, waitsForMachineOwner } =
              await acceptSessionUserMessageWithOutcome(
                deps,
                grant,
                grant.workspaceId,
                targetSessionId,
                {
                  text,
                  delivery: "send",
                  origin: "operator",
                  clientEventId: idempotencyKey,
                  mcpCredentialUpdates: (mcpCredentialUpdates ?? []).map((update) =>
                    SessionMcpCredentialUpdateInput.parse(update),
                  ),
                },
              );
            return json(
              mcpMutationReceipt({
                operation: "session_queue_message",
                committed: true,
                outcome: replay ? "replayed" : "queued",
                changed: !replay,
                summary: operatorSessionInputSummary({ routing, replay }),
                resource: {
                  type: "session_turn",
                  id: turn.id,
                  version: turn.version,
                  state: turn.status,
                },
                relatedResources: [
                  { type: "session", id: targetSessionId },
                  {
                    type: "session_event",
                    id: accepted.id,
                    state: accepted.type,
                  },
                ],
                timestamp: accepted.occurredAt,
                idempotency: { status: replay ? "replayed" : "applied" },
                ...(waitsForMachineOwner ? { warnings: [WAITS_FOR_MACHINE_OWNER_WARNING] } : {}),
                nextAction: {
                  tool: "session_get",
                  arguments: { sessionId: targetSessionId },
                },
              }),
            );
          } catch (error) {
            return orchestrationFailureResult(
              "session_queue_message",
              error,
              deps,
              grant,
              denialHint,
            );
          }
        },
      ),
    );

    server.registerTool(
      "session_pause",
      {
        description:
          "Pause the selected session workstream, including descendants. From an agent, pausing an ancestor also pauses this caller; it cannot then issue its own Resume. Do not use ancestor Pause merely to prevent concurrent edits. Waiting prompts stay saved and inert until Resume. To abandon or replace a sub-chat instead, set stop: its work is cancelled and its goal paused, and nothing waits for Resume.",
        inputSchema: {
          sessionId: z4.string().uuid(),
          idempotencyKey: z4.guid(),
          reason: z4.string().min(1).max(500).optional(),
          stop: z4.boolean().optional(),
          workspaceId: workspaceIdToolInput(),
        },
      },
      inThisWorkspaceOr("session_pause", async ({ sessionId, idempotencyKey, reason, stop }) => {
        if (callerSessionId !== null) {
          const controlled = await controlAgentSessionWorkstream(
            deps,
            exactAgentCommandContext(grant, callerSessionId, "first_party_mcp"),
            {
              targetSessionId: sessionId,
              action: stop ? "stop" : "pause",
              idempotencyKey,
              reason: reason ?? (stop ? "agent_mcp_stop" : "agent_mcp_pause"),
            },
          );
          const effectiveControl = projectEffectiveControlForRelatedAccess(
            serializeEffectiveSessionControl(controlled.control),
            sessionId,
            controlled.authorization?.relatedSessionAccess ?? "root",
          );
          return json(
            sessionControlMutationReceipt({
              operation: "session_pause",
              sessionId,
              state: effectiveControl.state,
              receiptId: controlled.receipt.id,
              timestamp: controlled.receipt.createdAt.toISOString(),
              outcome: controlled.outcome,
              interruptionCount: controlled.interruptionCount,
              ...(stop ? { stopped: true } : {}),
            }),
          );
        }
        const controlled = await controlHumanSessionWorkstreamWithOutcome(
          deps,
          {
            accountId: grant.accountId,
            workspaceId: grant.workspaceId,
            sessionId,
            subjectId: grant.subjectId,
            authorizationSurface: "first_party_mcp",
          },
          {
            action: stop ? "stop" : "pause",
            clientEventId: idempotencyKey,
            ...(reason ? { reason } : {}),
          },
        );
        return json(
          sessionControlMutationReceipt({
            operation: "session_pause",
            sessionId,
            state: controlled.response.effectiveControl.state,
            receiptId: controlled.response.receipt.id,
            timestamp: controlled.response.receipt.createdAt,
            outcome: controlled.outcome,
            interruptionCount: controlled.response.interruptionCount,
            ...(stop ? { stopped: true } : {}),
          }),
        );
      }),
    );

    server.registerTool(
      "session_resume",
      {
        description:
          "Resume the selected session workstream through older parent/workspace pauses. This creates no message.",
        inputSchema: {
          sessionId: z4.string().uuid(),
          idempotencyKey: z4.guid(),
          reason: z4.string().min(1).max(500).optional(),
          workspaceId: workspaceIdToolInput(),
        },
      },
      inThisWorkspaceOr("session_resume", async ({ sessionId, idempotencyKey, reason }) => {
        if (callerSessionId !== null) {
          const controlled = await controlAgentSessionWorkstream(
            deps,
            exactAgentCommandContext(grant, callerSessionId, "first_party_mcp"),
            {
              targetSessionId: sessionId,
              action: "resume",
              idempotencyKey,
              reason: reason ?? "agent_mcp_resume",
            },
          );
          const effectiveControl = projectEffectiveControlForRelatedAccess(
            serializeEffectiveSessionControl(controlled.control),
            sessionId,
            controlled.authorization?.relatedSessionAccess ?? "root",
          );
          return json(
            sessionControlMutationReceipt({
              operation: "session_resume",
              sessionId,
              state: effectiveControl.state,
              receiptId: controlled.receipt.id,
              timestamp: controlled.receipt.createdAt.toISOString(),
              outcome: controlled.outcome,
              interruptionCount: controlled.interruptionCount,
            }),
          );
        }
        const controlled = await controlHumanSessionWorkstreamWithOutcome(
          deps,
          {
            accountId: grant.accountId,
            workspaceId: grant.workspaceId,
            sessionId,
            subjectId: grant.subjectId,
            authorizationSurface: "first_party_mcp",
          },
          {
            action: "resume",
            clientEventId: idempotencyKey,
            ...(reason ? { reason } : {}),
          },
        );
        return json(
          sessionControlMutationReceipt({
            operation: "session_resume",
            sessionId,
            state: controlled.response.effectiveControl.state,
            receiptId: controlled.response.receipt.id,
            timestamp: controlled.response.receipt.createdAt,
            outcome: controlled.outcome,
            interruptionCount: controlled.response.interruptionCount,
          }),
        );
      }),
    );

    server.registerTool(
      "session_steer",
      {
        description:
          "Change what another session or agent (a worker you spawned, your parent or a peer) is doing now. Like a person's Steer in the chat, it gets your instruction at its next step, after its current tool calls finish, and the instruction replaces its current direction. A paused session is resumed; a session with no turn running starts one. To add information without changing what a session is doing now, use session_queue_message instead. When relaying a person's direction, quote their own words rather than restating them as a stricter or looser specification. A newer steer replaces an older one the target has not received yet. The Agent Steer is a typed machine input shown in the target queue/timeline and durably retained in model history; it never impersonates a human prompt. Follow the returned updateId with session_message_status. Sessionless operator calls append a human/API steer and resource.id is its turn ID.",
        inputSchema: {
          sessionId: z4.string().uuid(),
          instruction: z4.string().min(1),
          idempotencyKey: z4.guid(),
          workspaceId: workspaceIdToolInput(),
        },
      },
      inThisWorkspaceOr("session_steer", async ({ sessionId, instruction, idempotencyKey }) => {
        try {
          if (callerSessionId === null) {
            await authorizeFirstPartySession(deps, grant, sessionId, "session.steer");
            const { accepted, turn, replay, routing, waitsForMachineOwner } =
              await acceptSessionUserMessageWithOutcome(deps, grant, grant.workspaceId, sessionId, {
                text: instruction,
                delivery: "steer",
                origin: "operator",
                clientEventId: idempotencyKey,
              });
            return json(
              mcpMutationReceipt({
                operation: "session_steer",
                committed: true,
                outcome: replay ? "replayed" : "steered",
                changed: !replay,
                summary: operatorSessionInputSummary({ routing, replay }),
                resource: {
                  type: "session_turn",
                  id: turn.id,
                  version: turn.version,
                  state: turn.status,
                },
                relatedResources: [
                  { type: "session", id: sessionId },
                  { type: "session_event", id: accepted.id, state: accepted.type },
                ],
                timestamp: accepted.occurredAt,
                idempotency: { status: replay ? "replayed" : "applied" },
                ...(waitsForMachineOwner ? { warnings: [WAITS_FOR_MACHINE_OWNER_WARNING] } : {}),
                nextAction: { tool: "session_get", arguments: { sessionId } },
              }),
            );
          }
          const result = await steerAgentSession(
            deps,
            exactAgentCommandContext(grant, callerSessionId, "first_party_mcp"),
            { targetSessionId: sessionId, instruction, idempotencyKey },
          );
          return json(
            agentSessionInputReceipt({
              operation: "session_steer",
              targetSessionId: sessionId,
              updateId: result.updateId,
              readAt: result.readAt,
              replay: result.replay,
              timestamp: result.receipt.createdAt.toISOString(),
            }),
          );
        } catch (error) {
          return orchestrationFailureResult("session_steer", error, deps, grant, denialHint);
        }
      }),
    );

    if (callerSessionId !== null) {
      server.registerTool(
        "session_human_input_respond",
        {
          description:
            "Answer (or skip, when the request allows it) a structured human-input request that another session is blocked on, typically a worker you spawned after a `child_requires_action` update named its requestId and questions. The person is shown the same question, and the first answer wins. Answer when you can from your task context; leave questions only a person can answer (decisions, preferences, credentials, approvals) to the person, and never answer a question meant for the person on their behalf. Tool approvals and questions marked humanOnly are decided by humans only and cannot be answered here. An accepted response is recorded as an agent answer and resumes that session's blocked turn. If the result reports alreadyAnswered, someone answered first and your answer was not used; do not answer again.",
          inputSchema: {
            sessionId: z4.string().uuid(),
            requestId: z4.string().uuid(),
            response: SubmitHumanInputResponseRequest,
            idempotencyKey: z4.guid(),
          },
        },
        async ({ sessionId, requestId, response, idempotencyKey }) => {
          await authorizeFirstPartySession(deps, grant, sessionId, "session.human_input.write");
          const context = exactAgentCommandContext(grant, callerSessionId, "first_party_mcp");
          // Secret questions take a {{secret:...}} reference in `values` or a
          // generate spec in secretAnswers; a raw value is refused (AC-7).
          const { response: parsedResponse, secretAnswers: rawSecretAnswers } = splitSecretAnswers(
            SubmitHumanInputResponseRequest.parse(response),
            undefined,
          );
          let accepted: Awaited<ReturnType<typeof acceptSessionHumanInputResponse>>;
          try {
            const secretAnswers = prepareSecretAnswers(deps.settings, rawSecretAnswers, "agent");
            if (secretAnswers.some((answer) => answer.saveTo === "user")) {
              throw new SecretAnswerRejectedError(
                "An agent cannot save to Only me; use saveTo task or workspace.",
              );
            }
            accepted = await acceptSessionHumanInputResponse(deps.db, {
              accountId: grant.accountId,
              workspaceId: grant.workspaceId,
              sessionId,
              requestId,
              response: parsedResponse,
              ...(secretAnswers.length
                ? {
                    secretAnswers,
                    secretWriteContext: attemptSecretWriteContext({
                      kind: "attempt",
                      accountId: grant.accountId,
                      workspaceId: grant.workspaceId,
                      sessionId: context.callerSessionId,
                      turnId: context.callerTurnId,
                      attemptId: context.callerAttemptId,
                      executionGeneration: context.callerExecutionGeneration,
                    }),
                  }
                : {}),
              respondedBy: `agent_attempt:${context.callerAttemptId}`,
              respondedByKind: "agent_attempt",
              clientEventId: idempotencyKey,
            });
          } catch (error) {
            if (error instanceof HumanInputResponseValidationError) {
              throw new ToolRefusal(`human-input response rejected: ${error.message}`, {
                cause: error,
              });
            }
            if (error instanceof SecretAnswerRejectedError) {
              throw new ToolRefusal(`human-input response rejected: ${error.message}`, {
                cause: error,
              });
            }
            const vaultError = isVaultError(error) ? error : vaultErrorFromDatabase(error);
            if (vaultError) {
              const message = `human-input response rejected: ${vaultError.code}: ${vaultError.message}`;
              throw isVaultRefusalCode(vaultError.code)
                ? new ToolRefusal(message, { cause: error })
                : new Error(message, { cause: error });
            }
            throw error;
          }
          if (accepted.action === "not_found") {
            throw new ToolArgumentError("human-input request not found");
          }
          await publishDurableSessionEvents(
            deps.bus,
            grant.workspaceId,
            sessionId,
            accepted.events,
          );
          if (accepted.workflowWakeRevision !== null) {
            await deps.workflowClient.signalApprovalDecision({
              accountId: grant.accountId,
              workspaceId: grant.workspaceId,
              sessionId,
              eventId: accepted.events[0]?.id ?? requestId,
              workflowId: `session-${sessionId}`,
              workflowWakeRevision: accepted.workflowWakeRevision,
            });
          }
          if (accepted.action === "conflict") {
            throw new ToolRefusal("human-input request is not currently actionable");
          }
          if (accepted.action === "completed" && accepted.settledBy === "earlier_response") {
            // Lost the first-writer race (or the request had already expired
            // or been cancelled): a clear non-error result, so the agent does
            // not retry or assume its answer was used.
            const winner = accepted.request.respondedBy ?? "";
            const winnerPayload = accepted.event.payload as { respondedByKind?: unknown } | null;
            // The kind the winning response recorded; older rows fall back to
            // the responder string.
            const winnerKind =
              typeof winnerPayload?.respondedByKind === "string"
                ? winnerPayload.respondedByKind
                : winner.startsWith("agent_attempt:")
                  ? "agent_attempt"
                  : winner.startsWith("system:")
                    ? "system"
                    : "human";
            const answeredBy =
              accepted.request.status === "expired" || winnerKind === "system"
                ? "system"
                : winner === `agent_attempt:${context.callerAttemptId}`
                  ? "you"
                  : winnerKind === "agent_attempt"
                    ? "agent"
                    : winnerKind === "api"
                      ? "api"
                      : "person";
            const answeredByText =
              answeredBy === "person"
                ? "a person"
                : answeredBy === "agent"
                  ? "another agent"
                  : answeredBy === "api"
                    ? "an API client"
                    : answeredBy === "you"
                      ? "your earlier call"
                      : "the system";
            const state = accepted.request.status;
            return json(
              mcpMutationReceipt({
                operation: "session_human_input_respond",
                committed: true,
                outcome: "unchanged",
                changed: false,
                resource: { type: "session_human_input_request", id: requestId, state },
                relatedResources: [{ type: "session", id: sessionId }],
                timestamp: accepted.request.respondedAt ?? new Date().toISOString(),
                idempotency: { status: "applied" },
                facts: {
                  alreadyAnswered: true,
                  answeredBy,
                  outcome: accepted.request.response?.outcome ?? state,
                },
                warnings: [
                  state === "answered" || state === "skipped"
                    ? `Already ${state} by ${answeredByText}; this answer was not used. Do not answer again.`
                    : `This request is already ${state}; this answer was not used. Do not answer again.`,
                ],
                nextAction: { tool: "session_get", arguments: { sessionId } },
              }),
            );
          }
          return json(
            mcpMutationReceipt({
              operation: "session_human_input_respond",
              committed: true,
              outcome: accepted.action === "completed" ? "replayed" : "updated",
              changed: accepted.events.length > 0,
              resource: {
                type: "session_human_input_request",
                id: requestId,
                state: accepted.request.status,
              },
              relatedResources: [{ type: "session", id: sessionId }],
              timestamp: accepted.request.respondedAt ?? new Date().toISOString(),
              idempotency: {
                status: accepted.action === "completed" ? "replayed" : "applied",
              },
              facts: { outcome: accepted.request.response?.outcome ?? null },
              nextAction: { tool: "session_get", arguments: { sessionId } },
            }),
          );
        },
      );
    }

    server.registerTool(
      "set_other_session_title",
      {
        description: `Name a chat other than this one, by its session_id, or set its description and avatar. A title is a concise 3-7 word topic label with the same rules as set_session_title, unless the person gave the name. ${SESSION_PROFILE_TOOL_GUIDANCE}`,
        inputSchema: {
          session_id: z4.string().uuid(),
          title: z4.string().min(1).max(200).optional(),
          ...sessionProfileToolInputShape,
        },
      },
      async ({ session_id, ...input }) => {
        await authorizeFirstPartySession(deps, grant, session_id, "session.title.write");
        await requireSession(deps.db, grant.workspaceId, session_id);
        return json(await setSessionProfileFromTool(deps, grant, session_id, input));
      },
    );

    server.registerTool(
      "session_set_model",
      {
        description:
          "Switch a session's model and reasoning effort for its future turns. Omit sessionId to switch this chat, for example when the person asks for a faster or smarter model: pick a sensible model from list_models, then tell them which model the chat uses now, that it applies from their next message, and that they can switch back by asking you or with the model chooser. Does not send a message, resume a paused session, wake an idle session, change latency mode, or rewrite already accepted turns/scheduled occurrences. Older queued turns keep their settings but cannot undo this choice when they start. Reuse the exact idempotencyKey for retries; session_get detail=full reads current effective defaults.",
        inputSchema: {
          sessionId: z4
            .string()
            .uuid()
            .optional()
            .describe("The session to change; omit it for this chat."),
          model: z4.string().min(1).max(512),
          reasoningEffort: z4.enum(["none", "minimal", "low", "medium", "high", "xhigh", "max"]),
          idempotencyKey: z4.string().uuid(),
        },
      },
      async ({ sessionId: requestedSessionId, ...request }) => {
        const sessionId = requestedSessionId ?? callerSessionId;
        if (!sessionId) {
          return {
            isError: true,
            content: [{ type: "text", text: "Pass the sessionId of the session to change." }],
          };
        }
        const result = await setSessionModel(deps, grant, sessionId, request, "first_party_mcp");
        return json(
          mcpMutationReceipt({
            operation: "session_set_model",
            committed: true,
            outcome: result.replay ? "replayed" : "updated",
            changed: !result.replay,
            resource: { type: "session", id: sessionId },
            relatedResources: [
              { type: "session_command_receipt", id: result.receiptId },
              { type: "session_event", id: result.eventId },
            ],
            timestamp: result.timestamp,
            idempotency: { status: result.replay ? "replayed" : "applied" },
            facts: {
              model: result.model,
              reasoningEffort: result.reasoningEffort,
              latencyMode: result.latencyMode,
              effectiveFrom: result.effectiveFrom,
              // The turn that was waiting for subscription capacity continues on this model now.
              ...(result.releasedCapacityWaitTurnId
                ? { capacityWaitingTurnContinuesNow: result.releasedCapacityWaitTurnId }
                : {}),
            },
            nextAction: { tool: "session_get", arguments: { sessionId, detail: "full" } },
          }),
        );
      },
    );
  }
}

function registerWorkspaceOrchestrationTools(
  server: McpServer,
  deps: ApiRouteDeps,
  grant: AccessGrant,
  can: (permission: Permission) => boolean,
  callerSessionId: string | null,
  sessionCreateVisible: boolean,
  childSelectableTools: readonly FirstPartyMcpToolName[],
  json: JsonResult,
  // Set only while this session has full access: how its session tools reach
  // a chat in another workspace.
  sessionAdminReach: SessionAdminReach | null = null,
  // Proves organization powers a created chat gives its agent (see McpServerOptions).
  organizationAuthority?: AccessGrantAuthorization,
): void {
  const helpers = createSessionToolHelpers(deps, grant, callerSessionId, sessionAdminReach);
  registerSessionTargetTools(server, deps, grant, can, callerSessionId, json);
  registerSessionReadTools(server, deps, grant, can, callerSessionId, json, helpers);
  registerSessionCreateTool(
    server,
    deps,
    grant,
    can,
    callerSessionId,
    sessionCreateVisible,
    childSelectableTools,
    json,
    organizationAuthority,
    helpers,
  );
  registerSessionControlTools(server, deps, grant, can, callerSessionId, json, helpers);
}

function registerProjectTools(
  server: McpServer,
  deps: ApiRouteDeps,
  grant: AccessGrant,
  can: (permission: Permission) => boolean,
  json: JsonResult,
): void {
  const projectIdSchema = z4.string().uuid();
  const nameSchema = z4.string().trim().min(1).max(80);
  const descriptionSchema = z4.string().max(2000);
  if (can("sessions:read")) {
    server.registerTool(
      "project_list",
      {
        description:
          "List workspace-shared projects in sidebar order (pinned first). Projects group sessions in the user's sidebar; they do not change execution or access. Use before creating a project to reuse an existing group.",
        inputSchema: {},
      },
      async () => json({ projects: await listChannels(deps.db, grant.workspaceId) }),
    );
    server.registerTool(
      "project_get",
      {
        description:
          "Read one workspace project: name, description, avatar, pin state and order. Use sessions_list with projectId to find its visible sessions.",
        inputSchema: { projectId: projectIdSchema },
      },
      async ({ projectId }) => {
        const project = await getChannel(deps.db, grant.workspaceId, projectId);
        if (!project) throw new ToolArgumentError("Project not found");
        return json({ project });
      },
    );
  }
  if (can("sessions:create")) {
    server.registerTool(
      "project_create",
      {
        description: `Create a workspace-shared sidebar group for related sessions. A project is organizational metadata, not a repository, working directory, or inherited agent configuration. ${PROJECT_AVATAR_TOOL_GUIDANCE}`,
        inputSchema: {
          name: nameSchema,
          description: descriptionSchema.optional(),
          avatar: AvatarInput,
        },
      },
      async ({ name, description, avatar }) => {
        const exactAvatar = await projectAvatarFromToolInput(deps, grant, avatar);
        // A project made in an Only me chat is Only me, so that chat fits it.
        const audience = await resolveNewProjectAudience({
          db: deps.db,
          settings: deps.settings,
          grant,
          requested: undefined,
          sourceSessionId: projectSourceSessionId(grant),
        });
        return json({
          project: await createChannel(deps.db, {
            accountId: grant.accountId,
            workspaceId: grant.workspaceId,
            name,
            description: description ?? null,
            avatar: exactAvatar ?? null,
            createdBy: grant.subjectId,
            audience,
          }),
        });
      },
    );
    server.registerTool(
      "project_update",
      {
        description: `Rename, describe, set the avatar of, or pin/unpin a workspace project. Its name, description, avatar and pin state are shared by everyone in the workspace. Omitted fields stay unchanged; null clears the description. ${PROJECT_AVATAR_TOOL_GUIDANCE}`,
        inputSchema: {
          projectId: projectIdSchema,
          name: nameSchema.optional(),
          description: descriptionSchema.nullable().optional(),
          avatar: AvatarInput,
          pinned: z4.boolean().optional(),
        },
      },
      async ({ projectId, avatar, ...update }) => {
        const exactAvatar = await projectAvatarFromToolInput(deps, grant, avatar);
        const project = await updateChannel(deps.db, grant.workspaceId, projectId, {
          ...update,
          ...(exactAvatar !== undefined ? { avatar: exactAvatar } : {}),
        });
        if (!project) throw new ToolArgumentError("Project not found");
        return json({ project });
      },
    );
    server.registerTool(
      "project_reorder",
      {
        description:
          "Replace the shared sidebar project order. Pass every current project ID exactly once, from project_list. Pinned projects still appear first. If projects changed, list again before retrying.",
        inputSchema: { projectIds: z4.array(projectIdSchema).min(1).max(200) },
      },
      async ({ projectIds }) => {
        const projects = await reorderChannels(deps.db, grant.workspaceId, projectIds);
        if (!projects)
          throw new ToolRefusal(
            "Projects changed or order is invalid; call project_list and retry",
          );
        return json({ projects });
      },
    );
    server.registerTool(
      "project_delete",
      {
        description:
          "Delete a workspace-shared project. Its sessions are preserved and become unfiled; no running work is stopped.",
        inputSchema: { projectId: projectIdSchema },
      },
      async ({ projectId }) => {
        if (!(await deleteChannel(deps.db, grant.workspaceId, projectId)))
          throw new ToolArgumentError("Project not found");
        return json({ ok: true, projectId });
      },
    );
  }
  if (can("sessions:control")) {
    server.registerTool(
      "session_set_project",
      {
        description:
          "File a session into a workspace project, or pass projectId=null to unfile it. Projects group root sessions in the user's sidebar. Filing changes organization only, not visibility, instructions, runtime, or history.",
        inputSchema: { sessionId: z4.string().uuid(), projectId: projectIdSchema.nullable() },
      },
      async ({ sessionId, projectId }) => {
        await authorizeFirstPartySession(deps, grant, sessionId, "session.control");
        await requireSession(deps.db, grant.workspaceId, sessionId);
        if (
          !(await setSessionChannel(deps.db, {
            workspaceId: grant.workspaceId,
            sessionId,
            channelId: projectId,
          }))
        )
          throw new ToolArgumentError("Session not found");
        return json({ ok: true, sessionId, projectId });
      },
    );
  }
}

type CapabilitySetupProjection =
  | { status: "ready"; action: null; detail: string }
  | {
      status: "authorization_required";
      action: "connect" | "add_credentials" | "enable";
      detail: string;
      /**
       * `not_enabled`: the connector isn't turned on here, and the person
       * already has their one own login for it, which its card uses here
       * without a new sign-in. Absent for an ordinary first connection.
       */
      reason?: "not_enabled";
    }
  | { status: "unavailable"; action: null; detail: string };

/** One account of a catalog entry that stopped working, as the agent reads it. */
type CapabilityReconnectAccount = {
  connectionId: string;
  account: string;
  ownership: "personal" | "workspace";
  stoppedWorkingOn: string;
  /** A card in this chat can reconnect it (it was added in this workspace). */
  reconnectHere: boolean;
};

/**
 * The person's own and the workspace's accounts for this entry that stopped
 * working (the provider rejected the saved sign-in). Matched by provider and
 * MCP endpoint. Entries this deployment cannot connect have none to offer.
 */
function capabilityReconnectCandidates(
  item: CapabilityCatalogItem,
  inventory: readonly ConnectionNeedingReconnect[],
): ConnectionNeedingReconnect[] {
  if (inventory.length === 0 || item.kind !== "mcp" || deploymentCannotConnect(item)) return [];
  return connectionsNeedingReconnectFor(inventory, {
    providerDomain: item.connectionRef?.providerDomain ?? capabilityProviderDomain(item),
    mcpUrl: item.mcpUrl ?? item.endpointUrl,
  });
}

/**
 * The accounts a reconnect card can be for, by connectionId, so the agent can
 * choose one without another catalog search (which it may not have).
 */
function reconnectChoices(
  item: Pick<CapabilityCatalogItem, "name">,
  candidates: readonly ConnectionNeedingReconnect[],
): string {
  const here = candidates.filter((candidate) => candidate.addedHere);
  if (here.length === 0)
    return `No account of ${item.name} that stopped working can be reconnected from this workspace.`;
  const listed = here
    .map(
      (candidate) =>
        `${capabilityReconnectAccountLabel(item, candidate)} (connectionId ${candidate.connectionId})`,
    )
    .join("; ");
  return `Pass the connectionId of the one to reconnect: ${listed}.`;
}

function capabilityReconnectAccountLabel(
  item: Pick<CapabilityCatalogItem, "name">,
  candidate: ConnectionNeedingReconnect,
): string {
  return candidate.ownership === "personal"
    ? `the person's ${item.name} account ${candidate.account}`
    : `the workspace's shared ${item.name} account ${candidate.account}`;
}

/**
 * Name the accounts that stopped working in the entry's setup, so the agent
 * can tell the person what happened and offer the card that reconnects that
 * same account, instead of a first-time Connect that cannot fix it.
 */
function withCapabilityReconnectSetup(
  item: CapabilityCatalogItem,
  setup: CapabilitySetupProjection,
  candidates: readonly ConnectionNeedingReconnect[],
): CapabilitySetupProjection & { reconnect?: CapabilityReconnectAccount[] } {
  if (candidates.length === 0) return setup;
  const here = candidates.filter((candidate) => candidate.addedHere);
  const lines = candidates.map((candidate) => {
    const label = capabilityReconnectAccountLabel(item, candidate);
    const stopped = `${label.charAt(0).toUpperCase()}${label.slice(1)} was connected but stopped working on ${connectionReconnectDay(candidate.since)}: its sign-in expired or was revoked, so it needs reconnecting.`;
    return candidate.addedHere
      ? stopped
      : `${stopped} It was added in another workspace, so a card here can't reconnect it; the person reconnects it from Connections in the workspace where it was added.`;
  });
  const guidance =
    here.length === 0
      ? "Tell the person plainly that it stopped working and where to reconnect it."
      : `Tell the person plainly that it was connected and stopped working. capability_authorization_request posts a card that reconnects that same account${
          here.length > 1 ? "; pass the connectionId of the one the task needs" : ""
        }. Once reconnected, it works from the person's next message.`;
  const reconnectText = `${lines.join(" ")} ${guidance}`;
  return {
    ...setup,
    // Once the account is known to be broken, that is the whole story unless
    // another account is ready; then both are true.
    detail: setup.status === "ready" ? `${setup.detail} ${reconnectText}` : reconnectText,
    reconnect: candidates.map((candidate) => ({
      connectionId: candidate.connectionId,
      account: candidate.account,
      ownership: candidate.ownership,
      stoppedWorkingOn: connectionReconnectDay(candidate.since),
      reconnectHere: candidate.addedHere,
    })),
  };
}

function registerCapabilityDiscoveryTools(
  server: McpServer,
  deps: ApiRouteDeps,
  grant: AccessGrant,
  sessionId: string,
  json: JsonResult,
): void {
  const signedTools = grant.metadata?.["firstPartyMcpTools"];
  const secretsSelected = Array.isArray(signedTools) && signedTools.includes("secret_search");
  // The card tool comes with workspace connectors as well as with workspace
  // administration, so an agent may have it without the admin-only catalog
  // search: its description then names only where else capability IDs come from.
  const catalogSelected =
    !Array.isArray(signedTools) || signedTools.includes("capability_catalog_search");
  const connectCardLead = catalogSelected
    ? "Show a Connect card in this chat for a suitable capability returned by capability_catalog_search with setup.nextAction. "
    : "Show a Connect card in this chat for something the person must connect for the task, by the capability ID a tool result or notice names, or one named below. ";
  const catalog = () =>
    buildCapabilityCatalog({
      db: deps.db,
      workspaceId: grant.workspaceId,
      settings: deps.settings,
      subjectId: grant.subjectId,
    });
  const authorize = async () => {
    await authorizeFirstPartySession(deps, grant, sessionId, "session.first_party_mcp.call");
  };
  // A turn's notice, tool discovery's unavailableSources and tool receipts
  // name a source by the id it runs under (a connector's server, an account
  // route, an installed integration's instance), not by its capability id.
  // The card tool takes either: the source's id finds the entry that sets it
  // up. Read only when the id is no catalog entry.
  const capabilitySource = async (
    sourceId: string,
    listed: readonly CapabilityCatalogItem[],
  ): Promise<CapabilitySource | undefined> => {
    const connector = await sourceConnector(sourceId, () =>
      getSessionTurnMcpAccountBindings(
        deps.db,
        grant.workspaceId,
        sessionId,
        exactAgentCommandContext(grant, sessionId).callerTurnId,
      ),
    );
    if (!connector) return undefined;
    const source =
      capabilityForSourceId(connector.serverId, listed, []) ??
      capabilityForSourceId(
        connector.serverId,
        listed,
        (await integrationDefinitionSetupContext(deps, grant, sessionId)).instances,
      );
    return source && connector.connectionId
      ? { ...source, connectionId: connector.connectionId }
      : source;
  };
  // Agent-only setup entries next to the workspace catalog: GitHub, Connected
  // Machine and the reviewed integration definitions this workspace can connect.
  const recommendations = () =>
    nativeConnectionCapabilityRecommendations({
      connectedMachines: deps.settings.sandboxSelfhostedEnabled,
      personalGitHub: deps.settings.githubPersonalOauthEnabled,
      personalGitHubAllRepositories: deps.settings.githubPersonalAllRepositoriesEnabled,
      browserExtension: browserExtension(deps.settings),
      integrationDefinitions: connectableIntegrationDefinitions(deps.settings, grant.workspaceId),
      ...(deps.settings.microsoftDynamicsClientId?.trim() &&
      deps.settings.microsoftDynamicsClientSecret?.trim()
        ? { microsoftDynamics: true }
        : {}),
    });
  // Indexed marketplace plugins: a person installs one from its card.
  // Without public Skill sources, a plugin that imports Skills is offered only
  // once installed: its install would be refused.
  const plugins = () => marketplacePluginCapabilityItems(deps.db, grant.workspaceId, deps.settings);
  // Connections that exist but stopped working: the workspace's shared ones
  // and those of the person this agent acts for. Read only for MCP entries and
  // never used to select credentials; a failed read just names none.
  const reconnectInventory = async (
    items: readonly CapabilityCatalogItem[],
  ): Promise<ConnectionNeedingReconnect[]> => {
    if (!items.some((item) => item.kind === "mcp")) return [];
    try {
      const subjectId = await actingHumanSubjectId();
      return await listConnectionsNeedingReconnect(deps.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        subjectId: subjectId ?? null,
        integrationBackends: await nangoBackendsFor(deps.db, deps.settings),
      });
    } catch {
      return [];
    }
  };
  // The human this agent acts for, as their own connections see them.
  const actingHumanSubjectId = async (): Promise<string | null | undefined> =>
    exactAgentAttemptClaims(grant)
      ? (await requireLiveAgentAttemptAuthorization(deps.db, grant, sessionId))
          .initiatingHumanSubjectId
      : grant.principalKind === "service" || grant.principalKind === "api_key"
        ? null
        : grant.subjectId;
  // For each OAuth connector not turned on here, the person's one own login
  // for its endpoint (the card's rule), by capability ID: the card offers to
  // use it here without a new sign-in. Read only for such entries and never
  // used to select credentials; a failed read names none.
  const ownLoginsToUseHere = async (
    items: readonly CapabilityCatalogItem[],
  ): Promise<Map<string, string>> => {
    const found = new Map<string, string>();
    const connectors = items.filter(
      (item) =>
        item.kind === "mcp" &&
        !item.enabled &&
        item.authKind === "oauth2" &&
        Boolean(item.mcpUrl ?? item.endpointUrl),
    );
    if (connectors.length === 0) return found;
    try {
      const subjectId = await actingHumanSubjectId();
      if (!subjectId) return found;
      const logins = (
        await listOwnConnectionMetadata(deps.db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId,
          subjectId,
          reach: "anywhere",
        })
      ).filter((login) => login.kind === "oauth2" && login.status === "active");
      for (const item of connectors) {
        const endpoint = item.mcpUrl ?? item.endpointUrl;
        const matching = logins.filter((login) => login.metadata.mcpUrl === endpoint);
        if (matching.length === 1)
          found.set(item.id, connectionAccountLabel(matching[0]!, item.name));
      }
    } catch {
      return found;
    }
    return found;
  };

  // Installation is workspace metadata; an enabled personal MCP is usable only
  // when its tools actually made it into this caller's immutable attempt catalog.
  // This is a readiness projection, never credential resolution or a new grant.
  // A built-in integration the organization's policy leaves out has no card:
  // its connection would be refused, so the agent says it is turned off.
  // `namedInstance`: the runtime id of the one integration instance the agent
  // named; a reviewed definition's setup then answers for that account alone.
  const projectSetups = async (
    items: CapabilityCatalogItem[],
    namedInstance?: string,
  ): Promise<CapabilitySetupProjection[]> => {
    const [setups, policy, ownLogins] = await Promise.all([
      projectSetupsAllowed(items, namedInstance),
      items.some(builtInIntegrationPolicyApplies)
        ? readOrganizationIntegrationPolicyForServing(deps.db, {
            accountId: grant.accountId,
          }).catch(() => null)
        : null,
      ownLoginsToUseHere(items),
    ]);
    return setups.map((setup, index) => {
      const item = items[index]!;
      const turnedOff = policy ? builtInIntegrationTurnedOffDetail(item, policy) : null;
      if (turnedOff && setup.status !== "ready")
        return { status: "unavailable", action: null, detail: turnedOff };
      const account = ownLogins.get(item.id);
      if (account && setup.status === "authorization_required" && setup.action === "connect")
        return {
          status: "authorization_required",
          action: "connect",
          reason: "not_enabled",
          detail: `${item.name} isn't turned on in this workspace yet, but the person already has their own ${item.name} login (${account}). Its card offers to use that login here, with no new sign-in, and turns ${item.name} on here for each person's own account. If the person may not turn it on here, the card says so and a workspace admin has to turn it on.`,
        };
      return setup;
    });
  };
  const projectSetupsAllowed = async (
    items: CapabilityCatalogItem[],
    namedInstance?: string,
  ): Promise<CapabilitySetupProjection[]> => {
    const availableServerIds = new Set<string>();
    const availableFirstPartyTools = new Set<string>();
    const acceptedServerIds = new Set<string>();
    let accountSelectionKnown = false;
    let chatIncludes = (_serverId: string) => true;
    if (
      items.some(
        (item) =>
          (item.enabled && (item.connectionRef || item.surfaceType === "first_party_fiken")) ||
          item.surfaceType === "integration_definition",
      )
    ) {
      const claims = exactAgentCommandContext(grant, sessionId);
      chatIncludes = chatToolSelectionIncludes(
        await getSession(deps.db, grant.workspaceId, sessionId),
      );
      const attemptCatalog = await getAttemptToolCatalog(deps.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        attemptId: claims.callerAttemptId,
      });
      if (
        attemptCatalog?.sessionId === sessionId &&
        attemptCatalog.turnId === claims.callerTurnId &&
        attemptCatalog.executionGeneration === claims.callerExecutionGeneration
      ) {
        for (const entry of attemptCatalog.entries) {
          availableServerIds.add(entry.identity.serverId);
          if (entry.identity.serverId === "opengeni")
            availableFirstPartyTools.add(entry.identity.toolName);
        }
        const bindings = await getSessionTurnMcpAccountBindings(
          deps.db,
          grant.workspaceId,
          sessionId,
          claims.callerTurnId,
        );
        accountSelectionKnown = bindings !== null;
        const readiness = capabilityAccountReadiness(availableServerIds, bindings);
        for (const id of readiness.available) availableServerIds.add(id);
        for (const id of readiness.accepted) acceptedServerIds.add(id);
      }
    }
    // One read of the person's integration accounts and this chat's tool
    // selection for every definition item.
    const allInstances = items.some((item) => item.surfaceType === "integration_definition")
      ? await integrationDefinitionSetupContext(deps, grant, sessionId)
      : null;
    const integrationContext =
      allInstances && namedInstance
        ? {
            ...allInstances,
            instances: allInstances.instances.filter(
              (instance) => instance.serverId === namedInstance,
            ),
          }
        : allInstances;
    return await Promise.all(
      items.map((item) =>
        item.id === EXCEL_ADDIN_CAPABILITY_ID
          ? excelAddinSetup(deps, grant, sessionId)
          : item.id === PERSONAL_GITHUB_CAPABILITY_ID
            ? personalGitHubSetup(deps, grant, sessionId)
            : item.kind === "plugin"
              ? pluginCapabilitySetup(item)
              : item.surfaceType === "integration_definition"
                ? integrationDefinitionSetup(item, integrationContext!, availableServerIds)
                : capabilitySetupProjection(
                    deps,
                    grant.workspaceId,
                    item,
                    availableServerIds,
                    acceptedServerIds,
                    accountSelectionKnown,
                    availableFirstPartyTools,
                    new Set((grant.metadata?.firstPartyMcpTools as string[] | undefined) ?? []),
                    chatIncludes,
                  ),
      ),
    );
  };
  // The workspace's Dynamics environments with this caller's setup for each.
  const dynamicsEnvironmentSetups = async (items?: readonly CapabilityCatalogItem[]) => {
    const environments = microsoftDynamicsEnvironments(items ?? (await catalog()).items);
    if (environments.length === 0) return [];
    const setups = await projectSetups(environments);
    return environments.map((item, index) => ({ item, setup: setups[index]! }));
  };
  // The generic Dynamics entry reflects environments already here, so an agent
  // is not told to ask for an address of an environment that is connected.
  // `catalogItems`: the workspace catalog when the caller already read it.
  const setupProjections = async (
    items: CapabilityCatalogItem[],
    catalogItems?: readonly CapabilityCatalogItem[],
    namedInstance?: string,
  ) => {
    const setups = await projectSetups(items, namedInstance);
    const index = items.findIndex((item) => item.id === MICROSOFT_DYNAMICS_CAPABILITY_ID);
    if (index === -1 || setups[index]!.status === "unavailable") return setups;
    const fromEnvironments = microsoftDynamicsSetupFromEnvironments(
      await dynamicsEnvironmentSetups(catalogItems),
    );
    if (fromEnvironments) setups[index] = fromEnvironments;
    return setups;
  };

  server.registerTool(
    "capability_catalog_search",
    {
      description:
        "Find integrations in the reviewed workspace catalog when the user asks to add one or needed access is missing. Search by integration name or task outcome; names are matched with typo tolerance, and a match with approximate: true matched only by a near spelling. Matches with kind plugin are plugins: bundles of Skills and MCP servers that the person installs for the workspace from the card. Results describe setup status and provide setup.nextAction when human setup can be requested. Use available tools directly for ready candidates. When matches is empty, suggestions lists the closest catalog names: check whether one is what the user meant (or ask) before saying an integration does not exist. This reads metadata only and does not connect or authorize anything.",
      inputSchema: {
        query: z4.string().min(1).max(500),
        limit: z4.number().int().min(1).max(20).optional(),
      },
    },
    async ({ query, limit }) => {
      await authorize();
      const [current, pluginItems] = await Promise.all([catalog(), plugins()]);
      // One service is offered once: a registry entry that duplicates a
      // built-in integration this deployment offers is left out.
      const candidates = withoutBuiltInIntegrationDuplicates([
        ...current.items,
        ...recommendations(),
        ...pluginItems,
      ]);
      const ranked = searchCapabilityCatalogItems(candidates, query, limit ?? 8);
      // A plugin installs for the whole workspace. When the catalogue also
      // offers one of its MCP servers as a connection, its setup names that
      // connection for requests about the person's own account. Matches and
      // their order are unchanged.
      const pluginEndpoints = new Set(
        ranked.flatMap(({ item }) =>
          item.kind === "plugin" && !item.enabled ? pluginMcpEndpointKeys(item) : [],
        ),
      );
      const connections =
        pluginEndpoints.size === 0
          ? []
          : [
              ...new Map(
                candidates
                  .filter((item) => {
                    if (item.kind !== "mcp" || !capabilityCatalogItemIsTrustedForExposure(item))
                      return false;
                    const key = mcpConnectionEndpointKey(item.mcpUrl ?? item.endpointUrl);
                    return key !== null && pluginEndpoints.has(key);
                  })
                  .map((item) => [item.id, item] as const),
              ).values(),
            ];
      const [projected, inventory] = await Promise.all([
        setupProjections([...ranked.map(({ item }) => item), ...connections], current.items),
        reconnectInventory(ranked.map(({ item }) => item)),
      ]);
      const setups = projected.slice(0, ranked.length);
      const usableConnections = connections.filter(
        (_, index) => projected[ranked.length + index]!.status !== "unavailable",
      );
      for (const [index, { item }] of ranked.entries()) {
        // A plugin that is only a built-in the organization turned off keeps
        // that answer: it has no card.
        if (item.kind !== "plugin" || item.enabled || setups[index]!.status === "unavailable")
          continue;
        const endpoints = new Set(pluginMcpEndpointKeys(item));
        setups[index] = pluginCapabilitySetup(
          item,
          usableConnections
            .filter((connection) =>
              endpoints.has(mcpConnectionEndpointKey(connection.mcpUrl ?? connection.endpointUrl)!),
            )
            .map((connection) => ({ capabilityId: connection.id, name: connection.name })),
        );
      }
      // A service the person can already use comes before a same-category
      // one they would still have to connect, unless the query names it.
      const order = connectedFirstCatalogMatchOrder(
        ranked,
        setups.map((setup) => setup.status === "ready"),
      );
      const matches = order.map((index) => {
        const { item, matchedOn, approximate } = ranked[index]!;
        const setup = withCapabilityReconnectSetup(
          item,
          setups[index]!,
          capabilityReconnectCandidates(item, inventory),
        );
        return {
          capabilityId: item.id,
          name: item.name,
          description: item.description,
          kind: item.kind,
          source: item.source,
          category: item.category,
          tags: item.tags.slice(0, 16),
          providerDomain: item.providerDomain,
          authKind: item.authKind,
          tier: item.tier,
          matchedOn,
          approximate,
          setup: {
            ...setup,
            requiredVariables: capabilityRequiredVariables(item),
            ...connectInputsOf(item, setup),
            nextAction:
              setup.status === "authorization_required" ||
              setup.reconnect?.some((account) => account.reconnectHere)
                ? { toolName: "capability_authorization_request", capabilityId: item.id }
                : null,
          },
        };
      });
      // A miss must not read as "this integration does not exist" while the
      // workspace catalog has entries: return the closest names, clearly
      // labelled as suggestions rather than matches.
      const suggestions =
        matches.length === 0
          ? suggestCapabilityCatalogItems(candidates, query, 5).map(({ item, similarity }) => ({
              capabilityId: item.id,
              name: item.name,
              kind: item.kind,
              source: item.source,
              providerDomain: item.providerDomain,
              similarity,
            }))
          : [];
      return json({
        query,
        matches,
        suggestions,
        ...(suggestions.length > 0
          ? {
              note: "No catalog entry matched this query. suggestions are the closest names in this workspace catalog, not matches; check whether one is what the user meant before concluding the integration does not exist.",
            }
          : {}),
      });
    },
  );

  server.registerTool(
    "capability_authorization_request",
    {
      description:
        (deps.settings.githubPersonalOauthEnabled
          ? connectCardLead +
            "Supply its capability ID and a brief rationale explaining how it helps the task; no separate confirmation is needed before showing the card. Requesting setup needs no integration-management permission and grants no access. The authenticated human completes setup through the card; never ask them to paste credentials into chat. Do not request another card for the same pending setup, or for a candidate reported ready or unavailable. GitHub App (api:github-app), Your GitHub (api:github-personal) and Connected Machine (api:connected-machine) are exceptions: when already connected their card is still shown, listing repositories or machines the person can use in this chat. For 'connect my GitHub' or 'do it as me' use api:github-personal; for 'install the GitHub app' use api:github-app. Use api:connected-machine when the person should connect their own computer: the card gives them a one-line connect command and the " +
            browserExtension(deps.settings).name +
            " Chrome extension link; never paste an enroll token into the chat yourself."
          : connectCardLead +
            "Supply its capability ID and a brief rationale explaining how it helps the task; no separate confirmation is needed before showing the card. Requesting setup needs no integration-management permission and grants no access. The authenticated human completes setup through the card; never ask them to paste credentials into chat. Do not request another card for the same pending setup, or for a candidate reported ready or unavailable. GitHub App (api:github-app) and Connected Machine (api:connected-machine) are exceptions: when already connected their card is still shown, listing repositories or machines the person can use in this chat. Use api:connected-machine when the person should connect their own computer: the card gives them a one-line connect command and the " +
            browserExtension(deps.settings).name +
            " Chrome extension link; never paste an enroll token into the chat yourself.") +
        (secretsSelected
          ? ' For a single password, API key or code for a service with no connector here, ask with a kind: "secret" question in request_human_input instead; you get a saved reference back.'
          : ""),
      inputSchema: {
        capabilityId: z4.string().min(1).max(512),
        rationale: z4.string().min(1).max(2000),
        connectionId: z4
          .string()
          .uuid()
          .optional()
          .describe(
            "When setup.reconnect lists accounts that stopped working: the connectionId of the one to reconnect. The card then reconnects that same account.",
          ),
        inputs: z4
          .record(z4.string().min(1).max(64), z4.string().max(2048))
          .optional()
          .describe(
            "When setup.connectInputs lists values the card asks for: those the person already gave, by id. The card shows them filled in.",
          ),
      },
    },
    async ({ capabilityId, rationale, connectionId, inputs }, extra) => {
      // No values is the same as no inputs.
      const suppliedInputs = inputs && Object.keys(inputs).length > 0 ? inputs : undefined;
      await authorize();
      // Tool discovery shows a card for a search that clearly names one
      // integration; it shows that card at most once per chat.
      const fromDiscovery = extra?._meta?.[TOOL_DISCOVERY_CARD_META_KEY] === true;
      const current = await catalog();
      // What the card's message adds about connections already here.
      let alsoHere = "";
      // The agent's inputs chose an existing connection instead of a card field.
      let inputsConsumed = false;
      // The agent's inputs name a connection not here yet: the card asks for
      // it even when another connection of the entry is ready.
      let anotherConnection = false;
      const listed = [...current.items, ...recommendations()];
      // A source named by the id it runs under: its entry, and the account
      // it names, which setup answers for instead of a sibling account.
      let namedSource: CapabilitySource | undefined;
      let item =
        listed.find((candidate) => candidate.id === capabilityId) ??
        (await marketplacePluginCapabilityItem(
          deps.db,
          grant.workspaceId,
          capabilityId,
          deps.settings,
        ));
      if (!item) {
        namedSource = await capabilitySource(capabilityId, listed);
        item = namedSource?.item;
      }
      if (!item || !capabilityCatalogItemIsTrustedForExposure(item)) {
        throw new ToolArgumentError("Unknown or untrusted capability; search the catalog again.");
      }
      // A registry entry for a service this deployment connects through its
      // built-in integration gets the built-in's card.
      item = builtInIntegrationDuplicated(item, listed) ?? item;
      // Each Dynamics connection is one customer environment. An environment
      // already here answers for the generic entry: ready when this caller can
      // use it, else its own card (which needs no address) when it is the only
      // one. Otherwise the card needs the environment's address, which only
      // the person knows.
      if (item.id === MICROSOFT_DYNAMICS_CAPABILITY_ID) {
        const [own] = await projectSetups([item]);
        if (own?.status === "unavailable")
          return json({
            capabilityId: item.id,
            status: "unavailable",
            cardShown: false,
            message: own.detail,
          });
        const environments = await dynamicsEnvironmentSetups(current.items);
        const fromEnvironments = microsoftDynamicsSetupFromEnvironments(environments);
        // Inputs that name an environment already here answer with that
        // environment. Inputs that name another one, or can't be used, get
        // the card that asks for it.
        const named = suppliedInputs
          ? capabilityConnectEndpoint(item.surfaceType, suppliedInputs)
          : null;
        const namedHere =
          named && "endpointUrl" in named
            ? environments.find(
                ({ item: environment }) =>
                  (environment.mcpUrl ?? environment.endpointUrl) === named.endpointUrl,
              )
            : undefined;
        if (namedHere) {
          item = namedHere.item;
          inputsConsumed = true;
        } else if (suppliedInputs) {
          anotherConnection = true;
        } else {
          if (fromEnvironments?.status === "ready")
            return json({
              capabilityId: item.id,
              status: "ready",
              cardShown: false,
              message: fromEnvironments.detail,
            });
          // The only environment this person can still connect needs no
          // address.
          const connectable = environments.filter(
            ({ setup }) => setup.status === "authorization_required",
          );
          if (connectable.length === 1) item = connectable[0]!.item;
          else if (fromEnvironments) alsoHere = ` ${fromEnvironments.detail}`;
        }
      }
      const [[projected], inventory] = await Promise.all([
        setupProjections([item], undefined, namedSource?.instanceServerId),
        reconnectInventory([item]),
      ]);
      if (!projected) throw new Error("Capability setup projection is unavailable.");
      const setup: CapabilitySetupProjection =
        anotherConnection && projected.status === "ready"
          ? { status: "authorization_required", action: "connect", detail: projected.detail }
          : projected;
      // An account of this entry that stopped working is reconnected in place:
      // a first-time Connect cannot replace it. The agent names the one the
      // task needs; without a name, the only one here is used while no
      // account is ready for this turn.
      const candidates = capabilityReconnectCandidates(item, inventory);
      let reconnect: ConnectionNeedingReconnect | undefined;
      // The account a named source runs as is the one to reconnect.
      const namedReconnect = namedSource?.connectionId
        ? candidates.find((candidate) => candidate.connectionId === namedSource!.connectionId)
        : undefined;
      if (connectionId !== undefined) {
        reconnect = candidates.find((candidate) => candidate.connectionId === connectionId);
        if (!reconnect)
          throw new ToolArgumentError(
            `That connectionId is not an account of ${item.name} that stopped working. ${reconnectChoices(item, candidates)}`,
          );
      } else if (namedReconnect) {
        reconnect = namedReconnect;
      } else if (setup.status !== "ready") {
        const here = candidates.filter((candidate) => candidate.addedHere);
        if (here.length > 1)
          throw new ToolArgumentError(
            `Several ${item.name} accounts stopped working. ${reconnectChoices(item, here)}`,
          );
        reconnect = here[0];
      }
      if (reconnect && !reconnect.addedHere)
        throw new ToolRefusal(
          `${reconnect.account} was added in another workspace, so a card here can't reconnect it. Tell the person to reconnect it from Connections in the workspace where it was added.`,
        );
      // GitHub is the one capability whose card stays useful once connected:
      // it lists the shared repositories with a "Use" action that attaches one
      // to this chat, so a ready GitHub still gets its card.
      const githubCardWhenReady =
        setup.status === "ready" &&
        (item.id === "api:github-app" || item.id === PERSONAL_GITHUB_CAPABILITY_ID);
      // The machine card likewise lists connected machines with "Use in this
      // chat" and can connect another, so it is shown when machines exist too.
      const machineCardWhenReady =
        setup.status === "ready" && item.id === CONNECTED_MACHINE_CAPABILITY_ID;
      if (setup.status === "ready" && !githubCardWhenReady && !machineCardWhenReady && !reconnect) {
        return json({
          capabilityId: item.id,
          status: "ready",
          cardShown: false,
          message: setup.detail,
        });
      }
      if (setup.status === "unavailable" && !reconnect) {
        return json({
          capabilityId: item.id,
          status: "unavailable",
          cardShown: false,
          message: setup.detail,
        });
      }
      // The card offers only what the person's own grant can finish, by the
      // same rule. When it says they can't connect here, the agent must not
      // send them to it. The person is the human this agent acts for, with
      // the access their chat has: what their sign-in could do when they sent
      // this turn's message, or their latest one here for a turn the platform
      // started (an embed's token narrows it, and their own workspace counts
      // without a membership), else their membership. Without either there is
      // nothing to say beyond the card.
      const person = await connectingPersonGrant(deps.db, grant, sessionId);
      const memberIntegrationSetup =
        person === null
          ? undefined
          : await withOrganizationIntegrationPolicyFence(
              deps.db,
              { accountId: grant.accountId, workspaceId: grant.workspaceId },
              async (_tx, policy) => policy.personalIntegrationSetup,
            ).catch(() => undefined);
      const personCannotConnect =
        person !== null &&
        inChatCapabilitySetup(person, item.id, item, memberIntegrationSetup).kind === "unavailable";
      // A card for a new connection asks for the entry's connect-time inputs,
      // filled in with what the agent passed when that is usable.
      const declaredInputs = reconnect ? null : capabilityConnectInputs(item.surfaceType);
      const supplied = declaredInputs && suppliedInputs ? suppliedInputs : null;
      const suppliedEndpoint = supplied
        ? capabilityConnectEndpoint(item.surfaceType, supplied)
        : null;
      const cardInputs = declaredInputs?.map((input) => {
        const value = supplied?.[input.id]?.trim();
        return {
          ...input,
          ...(value && suppliedEndpoint && "endpointUrl" in suppliedEndpoint ? { value } : {}),
        };
      });
      const { eventId, alreadyShown } = await appendCapabilityCardEvent(deps, grant, sessionId, {
        item,
        action: reconnect ? "connect" : (setup.action ?? "connect"),
        rationale,
        ...(reconnect ? { reconnect } : {}),
        ...(cardInputs ? { inputs: cardInputs } : {}),
        // Tool discovery's card is not posted again until the person writes.
        // A model call always posts: a card whose state changed (a machine
        // just connected) is worth showing again.
        ...(fromDiscovery ? { once: "since_latest_message" as const } : {}),
      });
      // Every result says whether a card is in the chat, so a caller can
      // never report one that was not shown. A card already there keeps the
      // status and guidance it would have had, and says it was not reposted.
      const shown = { cardShown: eventId !== null, ...(alreadyShown ? { alreadyShown } : {}) };
      const inputsUnused =
        suppliedInputs && !declaredInputs && !inputsConsumed
          ? " The inputs you passed were not used: this card asks for none."
          : "";
      const posted = (body: { message: string } & Record<string, unknown>) =>
        json({
          ...body,
          message: `${
            alreadyShown
              ? `${body.message.replace(" was posted", " is already in this chat")} It was not posted again.`
              : body.message
          }${inputsUnused}`,
        });
      if (reconnect) {
        return posted({
          capabilityId: item.id,
          status: "authorization_requested",
          action: "connect",
          connectionId: reconnect.connectionId,
          eventId,
          ...shown,
          message: personCannotConnect
            ? `The card was posted, but this person can't reconnect ${item.name} from here: their access doesn't allow it, and the card tells them so. Tell them ${reconnect.account} stopped working on ${connectionReconnectDay(reconnect.since)} and that whoever manages this app has to reconnect it. Nothing is reconnected.`
            : `The card to reconnect ${capabilityReconnectAccountLabel(item, reconnect)} was posted. It signs in again to that same account, which stopped working on ${connectionReconnectDay(reconnect.since)}; nothing is reconnected yet. Tell the person plainly that it stopped working and that the card reconnects it. It works from their next message after reconnecting.`,
        });
      }
      if (machineCardWhenReady) {
        return posted({
          capabilityId: item.id,
          status: "ready",
          eventId,
          ...shown,
          message: connectedMachineCardReadyMessage(
            await personConnectedMachines(deps, grant, sessionId),
            browserExtensionForAgents(deps.settings),
          ),
        });
      }
      if (githubCardWhenReady) {
        return posted({
          capabilityId: item.id,
          status: "ready",
          eventId,
          ...shown,
          message:
            item.id === PERSONAL_GITHUB_CAPABILITY_ID
              ? `${setup.detail} The Your GitHub card is in this chat: the person can choose which repositories the agent may use as them.`
              : `${setup.detail} The GitHub card is in this chat: the person picks a repository with its "Use" button, which attaches it to this chat.`,
        });
      }
      // The connector isn't on here, and its card uses the person's own login.
      const notEnabled =
        setup.status === "authorization_required" && setup.reason === "not_enabled";
      return posted({
        capabilityId: item.id,
        status: "authorization_requested",
        action: setup.action,
        ...(notEnabled ? { reason: "not_enabled" } : {}),
        eventId,
        ...shown,
        message: personCannotConnect
          ? item.kind === "plugin"
            ? `The card was posted, but this person can't install the ${item.name} plugin: installing plugins needs permission to manage this workspace's plugins, and the card tells them so. Don't ask them to use the card. Tell them a workspace admin has to install it. Nothing is installed.`
            : `The card was posted, but this person can't connect ${item.name} from here: their access doesn't allow it, and the card tells them so. Don't ask them to use the card or sign in. Tell them that whoever manages this app has to allow it first. Nothing is connected.`
          : notEnabled
            ? `The card was posted. ${item.name} isn't turned on in this workspace yet; the card offers to use the person's existing ${item.name} login here, with no new sign-in, and turns ${item.name} on here for each person's own account. Nothing is turned on yet. Don't ask them to sign in again. If the card says only an admin can turn it on, tell them a workspace admin has to turn ${item.name} on. ${SETUP_CARD_CONTINUES}`
            : item.id === CONNECTED_MACHINE_CAPABILITY_ID
              ? "The Connected Machine card was posted. It shows the person what to do, so do not describe its buttons or steps; nothing is connected yet. Do not paste an enroll token into the chat."
              : item.id === EXCEL_ADDIN_CAPABILITY_ID
                ? "The Excel add-in card was posted with its install link and steps, so do not repeat them; no workbook is connected yet. excel_run works once the person opens the add-in in their workbook."
                : declaredInputs
                  ? `The card was posted. It asks the person for the ${declaredInputs.map((input) => input.label.toLowerCase()).join(" and ")}, then signs them in; nothing is connected yet.${suppliedEndpoint && "problem" in suppliedEndpoint ? ` What you passed was not filled in: ${suppliedEndpoint.problem}` : ""} ${SETUP_CARD_CONTINUES}${alsoHere}`
                  : item.surfaceType === "integration_definition"
                    ? integrationDefinitionCardPostedMessage(item)
                    : item.kind === "plugin"
                      ? `The ${item.name} plugin card was posted. The person reviews what it adds and installs it for the workspace; nothing is installed yet. Once they do, its Skills are yours from your next turn, and its MCP servers may still need connecting: search the catalog for them then.`
                      : `The recommendation was posted for human confirmation. No access has been granted yet. ${SETUP_CARD_CONTINUES}`,
      });
    },
  );

  server.registerTool(
    "custom_mcp_setup_request",
    {
      description:
        "Prepare a remote HTTPS MCP connection when the person has the missing key. Search the catalog first and reuse available connections. Use only an endpoint supplied by the user or reliable documentation. For API-key or bearer auth, include explicit personal/workspace ownership and the complete non-secret mcpSetup (matching name and endpointUrl, fixed non-secret headers, secret references with any prefix/suffix, and labeled secret fields). The inline card asks only for those secret values; never put credentials in these tool arguments or chat. If you already have the key and delegated connections:read, connections:write and capabilities:manage, use environmentCodemodeClient().sessionRequest with the native /v1/workspaces/site-host/connect/attempts begin/advance lifecycle and the same mcpSetup; supply values only in that protected credential request, not a tool call. No human card is needed for that authorized path. Omit ownership/mcpSetup for a legacy server-review or OAuth setup. Posting this card does not contact or connect the server.",
      inputSchema: {
        name: z4.string().trim().min(1).max(256),
        endpointUrl: z4
          .string()
          .url()
          .max(2048)
          .refine((url) => {
            // An unreadable Dynamics address is answered with what to paste instead.
            if (microsoftDynamicsMcpEndpoint(url) || microsoftDynamicsAddressProblem(url))
              return true;
            const parsed = new URL(url);
            return (
              parsed.protocol === "https:" &&
              !parsed.username &&
              !parsed.password &&
              !parsed.hash &&
              !parsed.search
            );
          }),
        rationale: z4.string().trim().min(1).max(2000),
        ownership: z4.enum(["personal", "workspace"]).optional(),
        mcpSetup: z4
          .object({
            name: z4.string().trim().min(1).max(256),
            endpointUrl: z4.string().url().max(2048),
            headers: z4
              .array(
                z4.union([
                  z4
                    .object({
                      name: z4.string().min(1).max(256),
                      value: z4.string().min(1).max(16_384),
                    })
                    .strict(),
                  z4
                    .object({
                      name: z4.string().min(1).max(256),
                      secret: z4.string().min(1).max(64),
                      prefix: z4.string().max(16_384).optional(),
                      suffix: z4.string().max(16_384).optional(),
                    })
                    .strict(),
                ]),
              )
              .min(1)
              .max(32),
            secretFields: z4
              .array(
                z4
                  .object({
                    id: z4.string().min(1).max(64),
                    label: z4.string().min(1).max(256),
                  })
                  .strict(),
              )
              .max(32),
          })
          .strict()
          .optional(),
      },
    },
    async ({ name, endpointUrl: suppliedEndpointUrl, rationale, ownership, mcpSetup }) => {
      await authorize();
      // A Dynamics environment address becomes its connection endpoint and
      // signs in through Microsoft; say plainly when this deployment can't.
      const dynamics = microsoftDynamicsMcpEndpoint(suppliedEndpointUrl);
      const addressProblem = dynamics ? null : microsoftDynamicsAddressProblem(suppliedEndpointUrl);
      if (
        dynamics ||
        addressProblem ||
        (name.trim().toLowerCase() === MICROSOFT_DYNAMICS_CONNECTION_NAME.toLowerCase() &&
          looksLikeMicrosoftDynamicsPage(suppliedEndpointUrl))
      ) {
        const unavailable = microsoftDynamicsSetupProblem(
          deps.settings,
          dynamics?.product ?? null,
          addressProblem,
        );
        if (unavailable) return json({ status: "unavailable", message: unavailable });
      }
      const endpointUrl = dynamics
        ? dynamics.mcpUrl
        : mcpSetup
          ? suppliedEndpointUrl
          : canonicalMcpEndpointUrl(suppliedEndpointUrl);
      if (dynamics) mcpSetup = undefined;
      const payload = ToolAuthNeededPayload.parse({
        serverId: "opengeni",
        toolName: "custom_mcp_setup_request",
        providerDomain: new URL(endpointUrl).hostname,
        reason: "missing_connection",
        setupRequest: {
          kind: "mcp",
          name,
          endpointUrl,
          rationale,
          ...(ownership ? { ownership } : {}),
          ...(mcpSetup ? { mcpSetup } : {}),
        },
      });
      const current = await catalog();
      const candidates = current.items.filter(
        (item) => item.kind === "mcp" && item.endpointUrl === endpointUrl && !item.stale,
      );
      // Workspace is the default scope in public connection projections. Match
      // scope before choosing a catalog entry; one endpoint can have both.
      const existing = mcpSetup
        ? candidates.find(
            (item) =>
              item.connectionRef &&
              (item.connectionRef.subjectScope ?? "workspace") ===
                (ownership === "personal" ? "subject" : "workspace"),
          )
        : candidates[0];
      const setup =
        existing?.enabled && mcpSetup ? (await setupProjections([existing]))[0] : undefined;
      // A missing tool does not establish that the saved key is missing. Keep
      // unknown discovery failures distinct from an actual connect request.
      const reusablePrepared = setup && setup.status !== "authorization_required";
      if (existing && (!mcpSetup || reusablePrepared)) {
        return json({
          status: "already_in_catalog",
          capabilityId: existing.id,
          ...(setup ? { setup } : {}),
          message: "Use the catalog authorization flow for this server instead.",
        });
      }
      const claims = exactAgentCommandContext(grant, sessionId);
      const appended = await appendAndPublishTurnEventsFenced(
        deps.db,
        deps.bus,
        grant.workspaceId,
        sessionId,
        claims.callerTurnId,
        claims.callerExecutionGeneration,
        claims.callerAttemptId,
        withConnectionCardNotice([{ type: "tool.auth_needed" as const, payload }]),
      );
      if (!appended.accepted) {
        throw new ToolRefusal("The calling turn was replaced before the setup request committed.");
      }
      return json({
        status: "setup_requested",
        eventId: appended.events[0]?.id ?? null,
        message: mcpSetup
          ? `The prepared connection card was posted. The person enters only the missing key in its protected fields. No server was added or contacted. ${SETUP_CARD_CONTINUES}`
          : `The human review card was posted. No server was added or contacted. ${SETUP_CARD_CONTINUES}`,
      });
    },
  );
}

/**
 * "Your GitHub" readiness for the person this agent acts for. Connected means
 * ready (the card still shows, with its repository chooser); otherwise only
 * that person can connect, from the card.
 */
async function personalGitHubSetup(
  deps: ApiRouteDeps,
  grant: AccessGrant,
  sessionId: string,
): Promise<CapabilitySetupProjection> {
  return personalGitHubSetupProjection(
    await personalGitHubStatusForGrant(deps, grant, sessionId, null).catch(() => null),
  );
}

async function capabilitySetupProjection(
  deps: ApiRouteDeps,
  workspaceId: string,
  item: CapabilityCatalogItem,
  availableServerIds: ReadonlySet<string>,
  acceptedServerIds: ReadonlySet<string>,
  accountSelectionKnown: boolean,
  availableFirstPartyTools: ReadonlySet<string>,
  selectedFirstPartyTools: ReadonlySet<string>,
  chatIncludes: (serverId: string) => boolean = () => true,
): Promise<CapabilitySetupProjection> {
  // The rule the Capabilities page uses to hide such entries: no card could
  // finish a connection this deployment cannot start.
  if (deploymentCannotConnect(item)) {
    return {
      status: "unavailable",
      action: null,
      detail:
        item.runtime.notes ??
        "New connections to this integration are not available on this deployment.",
    };
  }
  if (item.id === MICROSOFT_DYNAMICS_CAPABILITY_ID) {
    return {
      status: "authorization_required",
      action: "connect",
      detail: MICROSOFT_DYNAMICS_SETUP_DETAIL,
    };
  }
  if (item.surfaceType === "first_party_onepassword") {
    // 1Password is connected and its vaults linked in Settings > Secrets; the
    // agent reaches linked vaults through secret references, not tools.
    return item.enabled
      ? {
          status: "ready",
          action: null,
          detail:
            "1Password is connected. Its linked vaults are available through secret references and the secrets tools.",
        }
      : {
          status: "authorization_required",
          action: "connect",
          detail:
            "Connect a 1Password service account and choose its vaults through the protected setup form.",
        };
  }
  if (item.surfaceType === "first_party_fiken") {
    if (!item.enabled || item.metadata.connectionStatus !== "active") {
      return {
        status: "authorization_required",
        action: "connect",
        detail:
          item.metadata.connectionStatus === "needs_reauth"
            ? "The workspace Fiken connection needs reconnection."
            : "Connect Fiken through the protected setup form.",
      };
    }
    const selected = FIRST_PARTY_MCP_TOOL_NAMES.filter(
      (name) => name.startsWith("fiken_") && selectedFirstPartyTools.has(name),
    );
    if (selected.length === 0) {
      return {
        status: "authorization_required",
        action: "enable",
        detail:
          "Fiken is connected, but its tools are not selected for this conversation. Ask the user to add its tools through the setup card, then send a new message.",
      };
    }
    if (selected.some((name) => availableFirstPartyTools.has(name))) {
      return {
        status: "ready",
        action: null,
        detail: "Fiken is connected and has tools available in this turn.",
      };
    }
    return {
      status: "unavailable",
      action: null,
      detail:
        "Fiken is connected, but its selected tools are unavailable in this execution. Check tool permissions and setup before retrying; reconnection is not required by this status.",
    };
  }
  if (item.id === CONNECTED_MACHINE_CAPABILITY_ID) {
    if (!deps.settings.sandboxSelfhostedEnabled) {
      return {
        status: "unavailable",
        action: null,
        detail: "Connected Machines are not enabled on this deployment.",
      };
    }
    const enrolled = await listEnrollments(deps.db, workspaceId, { status: "active" });
    if (enrolled.length > 0) {
      return {
        status: "ready",
        action: null,
        // sandboxes_list is a workspace admin tool; the card lists them too.
        detail: selectedFirstPartyTools.has("sandboxes_list")
          ? "Machines are connected to this workspace; sandboxes_list shows which are online."
          : "Machines are connected to this workspace.",
      };
    }
    return {
      status: "authorization_required",
      action: "connect",
      detail:
        "No machine is connected yet. The person copies a one-line connect command from the chat card and runs it on their machine.",
    };
  }
  if (item.id === "api:github-app" || item.surfaceType === "first_party_github") {
    const missing = githubAppMissingSettings(deps.settings);
    if (missing.length > 0) {
      return {
        status: "unavailable",
        action: null,
        detail:
          deps.settings.productAccessMode === "managed"
            ? "GitHub is not available on this deployment."
            : `The operator must configure the GitHub App first (${missing.join(", ")}).`,
      };
    }
    const installations = await listWorkspaceGitHubInstallationBindings(deps, workspaceId);
    if (githubBindingStatus(true, installations) === "bound") {
      return {
        status: "ready",
        action: null,
        detail: "GitHub is connected and ready.",
      };
    }
    return {
      status: "authorization_required",
      action: "connect",
      detail: "A GitHub owner must approve an installation and repository allowlist.",
    };
  }
  if (item.surfaceType === "codex_apps") {
    return item.enabled
      ? {
          status: "ready",
          action: null,
          detail: "Codex Apps is connected and ready.",
        }
      : {
          status: "authorization_required",
          action: "connect",
          detail: "A workspace admin must designate an authorized Codex Apps subscription.",
        };
  }
  if (item.enabled && item.connectionRef) {
    if (item.runtime.mcpServerId && availableServerIds.has(item.runtime.mcpServerId)) {
      return {
        status: "ready",
        action: null,
        detail: "This capability has tools available in this turn.",
      };
    }
    if (item.runtime.mcpServerId && !chatIncludes(item.runtime.mcpServerId)) {
      return {
        status: "unavailable",
        action: null,
        detail:
          "This integration is enabled, but this chat's tool selection leaves it out. Include it in the chat's tools, then send a new message. This does not mean the account is disconnected; do not request reconnection based on missing tools alone.",
      };
    }
    if (
      !accountSelectionKnown ||
      (item.runtime.mcpServerId && acceptedServerIds.has(item.runtime.mcpServerId))
    ) {
      return {
        status: "unavailable",
        action: null,
        detail:
          "This integration's tools are unavailable in this execution. Check its connection or setup failure before requesting reconnection; missing tools alone do not establish an authorization failure.",
      };
    }
    return {
      status: "authorization_required",
      action: "connect",
      detail:
        "This integration is enabled in the workspace, but no account was selected for this execution. Connect or select an account available to the sender, then send a new message.",
    };
  }
  if (item.enabled) {
    return {
      status: "ready",
      action: null,
      detail: "This capability is already enabled.",
    };
  }
  if (!item.runtime.available) {
    return {
      status: "unavailable",
      action: null,
      detail: item.runtime.notes ?? "This catalog entry has no executable runtime adapter.",
    };
  }
  if (item.authKind === "oauth2" || item.surfaceType === "first_party_social") {
    return {
      status: "authorization_required",
      action: "connect",
      detail: "The user must confirm the provider domain and complete sign-in.",
    };
  }
  if (item.authKind === "api_key" || item.authModel?.toLowerCase().includes("key")) {
    return {
      status: "authorization_required",
      action: "add_credentials",
      detail: "The user must provide the required credential through the protected setup form.",
    };
  }
  return {
    status: "authorization_required",
    action: "enable",
    detail: "A workspace admin must review and enable this capability.",
  };
}

/**
 * Post a capability Connect card in the calling turn. The card carries identity
 * and rationale only; the authenticated person completes setup through it.
 */
async function appendCapabilityCardEvent(
  deps: ApiRouteDeps,
  grant: AccessGrant,
  sessionId: string,
  input: {
    item: CapabilityCatalogItem;
    action: "connect" | "add_credentials" | "enable";
    rationale: string;
    toolName?: string;
    /** The account that stopped working which this card reconnects. */
    reconnect?: ConnectionNeedingReconnect;
    /** The connect-time inputs the card asks for, with the agent's values. */
    inputs?: NonNullable<ToolAuthNeededPayload["capability"]>["inputs"];
    /**
     * Post the card only when no current card of the same kind for the
     * capability is already shown in this turn, or (`since_latest_message`)
     * since the person's latest message; `alreadyShown` then names that card.
     */
    once?: "turn" | "since_latest_message";
  },
): Promise<{ eventId: string | null; alreadyShown: boolean }> {
  const { item } = input;
  const claims = exactAgentCommandContext(grant, sessionId);
  const payload = capabilityCardPayload(item, input);
  if (input.once) {
    const once = await appendTurnCapabilityCardOnce(
      deps.db,
      grant.workspaceId,
      sessionId,
      claims.callerTurnId,
      claims.callerExecutionGeneration,
      claims.callerAttemptId,
      item.id,
      { type: "tool.auth_needed", payload },
      null,
      { sinceLatestMessage: input.once === "since_latest_message" },
    );
    await publishDurableSessionEvents(deps.bus, grant.workspaceId, sessionId, once.events);
    if (!once.accepted) {
      throw new ToolRefusal(
        "The calling turn was replaced before the authorization request committed.",
      );
    }
    return {
      eventId: once.existingEventId ?? once.events[0]?.id ?? null,
      alreadyShown: once.existingEventId !== null,
    };
  }
  const appended = await appendAndPublishTurnEventsFenced(
    deps.db,
    deps.bus,
    grant.workspaceId,
    sessionId,
    claims.callerTurnId,
    claims.callerExecutionGeneration,
    claims.callerAttemptId,
    withConnectionCardNotice([{ type: "tool.auth_needed" as const, payload }]),
  );
  if (!appended.accepted) {
    throw new ToolRefusal(
      "The calling turn was replaced before the authorization request committed.",
    );
  }
  return { eventId: appended.events[0]?.id ?? null, alreadyShown: false };
}

/** The `tool.auth_needed` payload that renders a capability card in the chat. */
function capabilityCardPayload(
  item: CapabilityCatalogItem,
  input: {
    action: "connect" | "add_credentials" | "enable";
    rationale: string;
    toolName?: string;
    reconnect?: Pick<ConnectionNeedingReconnect, "connectionId" | "ownership">;
    inputs?: NonNullable<ToolAuthNeededPayload["capability"]>["inputs"];
  },
): ToolAuthNeededPayload {
  return ToolAuthNeededPayload.parse({
    serverId: item.runtime.mcpServerId ?? "opengeni",
    toolName: input.toolName ?? "capability_authorization_request",
    providerDomain: capabilityProviderDomain(item),
    // A card for an account that stopped working reconnects that exact
    // connection; every other card is a first connection.
    ...(input.reconnect
      ? {
          reason: "refresh_failed",
          connectionId: input.reconnect.connectionId,
          connectionSubjectScope:
            input.reconnect.ownership === "personal" ? "subject" : "workspace",
        }
      : { reason: "missing_connection" }),
    capability: {
      id: item.id,
      name: item.name,
      kind: item.kind,
      source: item.source,
      action: input.action,
      rationale: input.rationale,
      requiredVariables: capabilityRequiredVariables(item),
      ...(input.inputs?.length ? { inputs: input.inputs } : {}),
    },
  });
}

function capabilityRequiredVariables(item: CapabilityCatalogItem): string[] {
  const variableSet = item.metadata.variableSet;
  if (!variableSet || typeof variableSet !== "object" || Array.isArray(variableSet)) return [];
  const required = (variableSet as Record<string, unknown>).requiredVariables;
  return Array.isArray(required)
    ? required.filter((name): name is string => typeof name === "string").slice(0, 64)
    : [];
}

function capabilityProviderDomain(item: CapabilityCatalogItem): string {
  if (item.providerDomain?.trim()) return item.providerDomain.trim();
  for (const candidate of [item.homepageUrl, item.endpointUrl, item.mcpUrl]) {
    if (!candidate) continue;
    try {
      return new URL(candidate).hostname;
    } catch {
      // Continue to the local, non-provider fallback below.
    }
  }
  return "opengeni.local";
}

/**
 * The human this agent acts for, as personal GitHub sees them: the initiating
 * person of the exact live attempt (never the session creator), or the caller
 * itself for a direct human grant. Null when no person started this work.
 */
async function personalGitHubPersonForGrant(
  db: ApiRouteDeps["db"],
  grant: AccessGrant,
  sessionId: string | null,
): Promise<PersonalGitHubPerson | null> {
  const isAgentAttempt = Boolean(exactAgentAttemptClaims(grant));
  if (isAgentAttempt && !sessionId) return null;
  return await resolvePersonalGitHubPerson({
    grant,
    isAgentAttempt,
    loadInitiator: async () =>
      (await requireLiveAgentAttemptAuthorization(db, grant, sessionId!))
        .initiatingHumanSubjectId ?? null,
    loadSenderGrant: async () => await connectingPersonGrant(db, grant, sessionId!),
  });
}

/** The person's own GitHub identity for the status tool and its setup card. */
async function personalGitHubStatusForGrant(
  deps: ApiRouteDeps,
  grant: AccessGrant,
  sessionId: string | null,
  requestOrigin: string | null | undefined,
): Promise<PersonalGitHubIdentityStatus> {
  return await personalGitHubIdentityStatus({
    enabled: deps.settings.githubPersonalOauthEnabled,
    workspaceId: grant.workspaceId,
    baseUrl: personalGitHubConsoleBaseUrl({
      webBaseUrl: deps.settings.webBaseUrl,
      publicOrigin: canonicalPublicOrigin(deps.settings.publicBaseUrl),
      requestOrigin,
    }),
    workflowOffered: personalGitHubOffersWorkflowScope(deps.settings),
    person: deps.settings.githubPersonalOauthEnabled
      ? await personalGitHubPersonForGrant(deps.db, grant, sessionId)
      : null,
    loadConnection: async (subjectId) =>
      canonicalPersonalGitHubConnection(
        await listPersonalGitHubConnections(deps, {
          workspaceId: grant.workspaceId,
          subjectId,
        }),
      ),
    loadRepositoryChoice: async (subjectId, connection) => {
      const state = await getPersonalGitHubRepositorySelectionState(deps.db, {
        accountId: grant.accountId,
        originWorkspaceId: connection.workspaceId,
        subjectId,
        connectionId: connection.id,
      });
      if (!state) return null;
      return {
        repositoryCount: state.repositories.length,
        // A mode saved while the deployment allowed it is not used once it no longer does.
        allRepositoriesAccess: deps.settings.githubPersonalAllRepositoriesEnabled
          ? (state.allRepositoriesAccess ?? null)
          : null,
      };
    },
  });
}

function registerGitHubConnectTool(
  server: McpServer,
  deps: ApiRouteDeps,
  grant: AccessGrant,
  options: McpServerOptions,
  sessionId: string | null,
  json: JsonResult,
): void {
  server.registerTool(
    "github_connect_link",
    {
      description: deps.settings.githubPersonalOauthEnabled
        ? `Report both GitHub identities and their setup links. ${githubIdentitiesGuidance(deps.settings.githubPersonalAllRepositoriesEnabled)} The personal field covers the person's own account: connected, login${deps.settings.githubPersonalAllRepositoriesEnabled ? ", repositoryCount (their chosen list) and allRepositories" : " and repositoryCount"}, or connectUrl to give them when it is not connected (manageUrl opens their repository chooser).${deps.settings.githubPersonalAllRepositoriesEnabled ? " When allRepositories.enabled, any repository the person can reach on GitHub is usable as them up to allRepositories.access, without choosing it first." : ""} The other fields are the workspace's GitHub app: truthful workspace binding status, installations, and for a caller with github:manage a fresh installUrl (also linkUrl) to install it on another organization or account. ${GITHUB_APP_SETTINGS_GUIDANCE} When unclear, explain the difference in one or two sentences. On personal repositories mounted in a managed sandbox, git and gh act as the person; elsewhere use github_personal__* tools. Never returns tokens.`
        : `Report truthful GitHub App workspace binding status and, for a human grant with github:manage, return the fresh GitHub owner-consent link. ${GITHUB_APP_SETTINGS_GUIDANCE} Server App configuration alone is never reported as a usable binding. Personal GitHub sign-in is not enabled on this deployment (personal.status is disabled).`,
      inputSchema: {},
    },
    async () => {
      const { settings } = deps;
      const personal = await personalGitHubStatusForGrant(
        deps,
        grant,
        sessionId,
        options.requestOrigin,
      ).catch(
        // The App status stays useful when the personal read fails.
        (): PersonalGitHubIdentityStatus => ({
          enabled: settings.githubPersonalOauthEnabled,
          connected: null,
          status: "unknown",
          login: null,
          repositoryCount: null,
          allRepositories: null,
          connectUrl: null,
          manageUrl: null,
          note: "Your GitHub status could not be read right now; try again.",
        }),
      );
      const missing = githubAppMissingSettings(settings);
      const slug = settings.githubAppSlug?.trim() || null;
      const setupMode = settings.productAccessMode === "managed" ? "platform" : "operator";
      const settingsUrl = githubSettingsUrl(
        personalGitHubConsoleBaseUrl({
          webBaseUrl: settings.webBaseUrl,
          publicOrigin: canonicalPublicOrigin(settings.publicBaseUrl),
          requestOrigin: options.requestOrigin,
        }),
        grant.workspaceId,
      );
      if (missing.length > 0 || !slug) {
        return json({
          configured: false,
          status: "disabled",
          setupMode,
          appSlug: setupMode === "operator" ? slug : null,
          installUrl: null,
          linkUrl: null,
          settingsUrl: null,
          missing: setupMode === "operator" ? missing : [],
          personal,
        });
      }
      const installations = await listWorkspaceGitHubInstallationBindings(deps, grant.workspaceId);
      const status = githubBindingStatus(true, installations);
      const baseUrl = githubBrowserBaseUrl(settings, options.requestOrigin);
      const state =
        baseUrl && hasPermission(grant.permissions, "github:manage")
          ? createSignedState(deps.githubStateSecret, {
              accountId: grant.accountId,
              workspaceId: grant.workspaceId,
              intent: "installation_authority",
              ...githubBrowserGrantClaims(settings, grant),
            })
          : null;
      const connectUrl = state
        ? `${baseUrl}/v1/workspaces/${grant.workspaceId}/github/connect?state=${encodeURIComponent(state)}`
        : null;
      const installationViews = installations.map((installation) => ({
        ...installation,
        configureUrl:
          state && baseUrl
            ? `${baseUrl}/v1/workspaces/${grant.workspaceId}/github/installations/${installation.installationId}/configure?state=${encodeURIComponent(state)}`
            : null,
      }));
      return json({
        configured: true,
        status,
        setupMode,
        appSlug: setupMode === "operator" ? slug : null,
        installUrl: connectUrl,
        linkUrl: connectUrl,
        settingsUrl,
        installations: installationViews,
        missing: [],
        personal,
      });
    },
  );
}

/**
 * Project one allowlisted GitHub App repository into the resource an agent or
 * scheduled task attaches. Every listed repository is in the workspace
 * allowlist, public or private, so every resource carries the stable ids
 * that mint the scoped installation token; a bare URI would clone anonymously
 * and could never push.
 */
export function repositoryWithScheduledTaskResource(
  repository: GitHubRepository,
): GitHubRepository & { resource: ResourceRef } {
  return { ...repository, resource: githubRepositoryResourceRef(repository) };
}

function boundedMcpLimit(limit: number | undefined): number {
  if (!limit || !Number.isFinite(limit)) {
    return 100;
  }
  return Math.min(500, Math.max(1, Math.floor(limit)));
}

function boundedRigHistoryLimit(limit: number | undefined): number {
  if (!limit || !Number.isFinite(limit)) return 20;
  return Math.min(100, Math.max(1, Math.floor(limit)));
}

function boundedSessionEventMcpLimit(limit: number | undefined): number {
  if (!limit || !Number.isFinite(limit)) return 40;
  return Math.min(250, Math.max(1, Math.floor(limit)));
}

const SESSION_DISCOVERY_DEFAULT_LIMIT = 20;
const SESSION_DISCOVERY_MAX_LIMIT = 100;
const SESSION_DISCOVERY_TEXT_CHARS = 600;
const SESSION_DISCOVERY_PREVIEW_MAX_BYTES = 16_384;
const SESSION_DISCOVERY_PREVIEW_OMISSION_REASON = "aggregatePreviewBudget" as const;
const SESSION_DISCOVERY_PAGE_MAX_BYTES = 128_000;
const SESSION_DISCOVERY_PREVIEW_DRILL_DOWN_TOOL = "session_events" as const;
const SESSION_DISCOVERY_PREVIEW_DRILL_DOWN_BASE_INPUT = {
  view: "debug",
  direction: "before",
  limit: 1,
  mode: "monitoring",
  payloadMode: "summary",
} as const;

function sessionDiscoveryPreviewDrillDownInput(sessionId: string, type: SessionEventType) {
  return {
    sessionId,
    includeTypes: [type],
    ...SESSION_DISCOVERY_PREVIEW_DRILL_DOWN_BASE_INPUT,
  };
}

function boundedSessionDiscoveryLimit(limit: number | undefined): number {
  if (!limit || !Number.isFinite(limit)) return SESSION_DISCOVERY_DEFAULT_LIMIT;
  return Math.min(SESSION_DISCOVERY_MAX_LIMIT, Math.max(1, Math.floor(limit)));
}

export function encodeSessionDiscoveryCursor(cursor: SessionDiscoveryCursor): string {
  if (BigInt(cursor.snapshotRevision) >= 1n << 64n) {
    // Compact positional envelope keeps even relevance/Site cursors inside the
    // existing 512-character tool input. No PostgreSQL snapshot is embedded.
    return Buffer.from(
      JSON.stringify([
        5,
        cursor.orderBy,
        cursor.sortRank,
        cursor.sortRevision,
        cursor.sortAt,
        cursor.id,
        cursor.snapshotAt,
        cursor.snapshotRevision,
        cursor.updatedAfter,
        cursor.filterHash,
        cursor.originSiteId ?? null,
      ]),
      "utf8",
    ).toString("base64url");
  }
  const relevance = cursor.orderBy === "relevance";
  return Buffer.from(
    JSON.stringify({
      v: cursor.originSiteId ? 4 : relevance ? 3 : 2,
      ...(cursor.originSiteId ? { originSiteId: cursor.originSiteId } : {}),
      orderBy: cursor.orderBy,
      ...(relevance ? { sortRank: cursor.sortRank, filterHash: cursor.filterHash } : {}),
      sortRevision: cursor.sortRevision,
      sortAt: cursor.sortAt,
      id: cursor.id,
      snapshotAt: cursor.snapshotAt,
      snapshotRevision: cursor.snapshotRevision,
      updatedAfter: cursor.updatedAfter,
    }),
    "utf8",
  ).toString("base64url");
}

const SESSION_DISCOVERY_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/;
const SESSION_DISCOVERY_REVISION = /^(?:0|[1-9]\d*)$/;
/** A machine target given by its sandboxes_list id (not "session"/"default"). */
const UUID_TARGET = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const SESSION_DISCOVERY_REVISION_MAX = (1n << 65n) - 1n;
const SESSION_DISCOVERY_UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function normalizeSessionDiscoveryTimestamp(value: string, label: string): string {
  if (!SESSION_DISCOVERY_TIMESTAMP.test(value) || Number.isNaN(new Date(value).getTime())) {
    throw new ToolArgumentError(`sessions_list ${label} must be an ISO UTC date-time`);
  }
  // Preserve up to six fractional digits. Converting through JS Date would
  // discard PostgreSQL microseconds and can skip equal-millisecond rows.
  return value;
}

function normalizeSessionDiscoveryRevision(value: string, label: string): string {
  if (!SESSION_DISCOVERY_REVISION.test(value)) {
    throw new ToolArgumentError(`sessions_list ${label} must be a decimal activity revision`);
  }
  const revision = BigInt(value);
  if (revision > SESSION_DISCOVERY_REVISION_MAX) {
    throw new ToolArgumentError(
      `sessions_list ${label} exceeds the database activity revision range`,
    );
  }
  return revision.toString();
}

export function decodeSessionDiscoveryCursor(value: string): SessionDiscoveryCursor {
  try {
    let decoded = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    if (Array.isArray(decoded) && decoded[0] === 5 && decoded.length === 11) {
      const [
        ,
        orderBy,
        sortRank,
        sortRevision,
        sortAt,
        id,
        snapshotAt,
        snapshotRevision,
        updatedAfter,
        filterHash,
        originSiteId,
      ] = decoded;
      if (
        (orderBy !== "relevance" && (sortRank !== null || filterHash !== null)) ||
        (originSiteId !== null &&
          (typeof originSiteId !== "string" || !SESSION_DISCOVERY_UUID.test(originSiteId)))
      ) {
        throw new ToolArgumentError("invalid cursor fields");
      }
      decoded = {
        v: originSiteId ? 4 : orderBy === "relevance" ? 3 : 2,
        orderBy,
        sortRevision,
        sortAt,
        id,
        snapshotAt,
        snapshotRevision,
        updatedAfter,
        ...(orderBy === "relevance" ? { sortRank, filterHash } : {}),
        ...(originSiteId ? { originSiteId } : {}),
      };
    }
    const parsed = decoded as {
      v?: unknown;
      orderBy?: unknown;
      sortRevision?: unknown;
      sortAt?: unknown;
      createdAt?: unknown;
      id?: unknown;
      snapshotAt?: unknown;
      snapshotRevision?: unknown;
      updatedAfter?: unknown;
      sortRank?: unknown;
      filterHash?: unknown;
      originSiteId?: unknown;
    };
    if (
      parsed.v === undefined &&
      typeof parsed.createdAt === "string" &&
      typeof parsed.id === "string" &&
      SESSION_DISCOVERY_UUID.test(parsed.id)
    ) {
      const createdAt = normalizeSessionDiscoveryTimestamp(
        parsed.createdAt,
        "legacy cursor createdAt",
      );
      return {
        orderBy: "createdAt",
        sortRank: null,
        sortRevision: "0",
        sortAt: createdAt,
        id: parsed.id,
        snapshotAt: createdAt,
        snapshotRevision: "0",
        updatedAfter: null,
        filterHash: null,
      };
    }
    // The timestamp-fenced v1 format was never safe for updated-order
    // continuation. Preserve rolling compatibility only for creation cursors,
    // whose immutable ordering does not need an activity revision.
    if (
      parsed.v === 1 &&
      parsed.orderBy === "createdAt" &&
      typeof parsed.sortAt === "string" &&
      typeof parsed.snapshotAt === "string" &&
      parsed.updatedAfter === null &&
      typeof parsed.id === "string" &&
      SESSION_DISCOVERY_UUID.test(parsed.id)
    ) {
      return {
        orderBy: "createdAt",
        sortRank: null,
        sortRevision: "0",
        sortAt: normalizeSessionDiscoveryTimestamp(parsed.sortAt, "cursor sortAt"),
        id: parsed.id,
        snapshotAt: normalizeSessionDiscoveryTimestamp(parsed.snapshotAt, "cursor snapshotAt"),
        snapshotRevision: "0",
        updatedAfter: null,
        filterHash: null,
      };
    }
    const isV2 = parsed.v === 2;
    const isV3 = parsed.v === 3;
    const isV4 = parsed.v === 4;
    const relevance = parsed.orderBy === "relevance";
    if (
      (!isV2 && !isV3 && !isV4) ||
      (isV4 &&
        (typeof parsed.originSiteId !== "string" ||
          !SESSION_DISCOVERY_UUID.test(parsed.originSiteId) ||
          !["createdAt", "updatedAt", "relevance"].includes(parsed.orderBy as string))) ||
      (isV2 && parsed.orderBy !== "createdAt" && parsed.orderBy !== "updatedAt") ||
      (isV3 && parsed.orderBy !== "relevance") ||
      typeof parsed.sortRevision !== "string" ||
      typeof parsed.sortAt !== "string" ||
      typeof parsed.snapshotAt !== "string" ||
      typeof parsed.snapshotRevision !== "string" ||
      (parsed.updatedAfter !== null && typeof parsed.updatedAfter !== "string") ||
      typeof parsed.id !== "string" ||
      !SESSION_DISCOVERY_UUID.test(parsed.id)
    ) {
      throw new ToolArgumentError("invalid cursor fields");
    }
    if (
      relevance &&
      (!Number.isSafeInteger(parsed.sortRank) ||
        (parsed.sortRank as number) < 0 ||
        typeof parsed.filterHash !== "string" ||
        !/^[0-9a-f]{64}$/.test(parsed.filterHash))
    ) {
      throw new ToolArgumentError("invalid relevance cursor fields");
    }
    if (!relevance && (parsed.sortRank !== undefined || parsed.filterHash !== undefined)) {
      throw new ToolArgumentError("chronological cursor cannot carry relevance fields");
    }
    const sortAt = normalizeSessionDiscoveryTimestamp(parsed.sortAt, "cursor sortAt");
    const snapshotAt = normalizeSessionDiscoveryTimestamp(parsed.snapshotAt, "cursor snapshotAt");
    const sortRevision = normalizeSessionDiscoveryRevision(
      parsed.sortRevision,
      "cursor sortRevision",
    );
    if (BigInt(sortRevision) >= 1n << 64n) {
      throw new ToolArgumentError(
        "cursor sortRevision exceeds the database activity revision range",
      );
    }
    const snapshotRevision = normalizeSessionDiscoveryRevision(
      parsed.snapshotRevision,
      "cursor snapshotRevision",
    );
    const normalizedUpdatedAfter =
      parsed.updatedAfter === null
        ? null
        : normalizeSessionDiscoveryRevision(parsed.updatedAfter, "cursor updatedAfter");
    if (normalizedUpdatedAfter !== null && parsed.orderBy !== "updatedAt") {
      throw new ToolArgumentError("incremental cursor requires updatedAt order");
    }
    if (parsed.orderBy === "createdAt" && (sortRevision !== "0" || snapshotRevision !== "0")) {
      throw new ToolArgumentError("creation cursor cannot carry activity revisions");
    }
    const orderBy: SessionDiscoveryOrderBy = relevance
      ? "relevance"
      : (parsed.orderBy as "createdAt" | "updatedAt");
    return {
      orderBy,
      sortRank: relevance ? (parsed.sortRank as number) : null,
      sortRevision,
      sortAt,
      id: parsed.id,
      snapshotAt,
      snapshotRevision,
      updatedAfter: normalizedUpdatedAfter,
      filterHash: relevance ? (parsed.filterHash as string) : null,
      ...(isV4 ? { originSiteId: parsed.originSiteId as string } : {}),
    };
  } catch {
    throw new ToolArgumentError("sessions_list cursor is invalid");
  }
}

export function capSessionDiscoveryCompactPage(
  page: Awaited<ReturnType<typeof listSessionDiscoverySummaries>>,
  options: {
    includeLastMessage?: boolean;
    includeRelatedWork?: boolean;
    chatUrl?: (sessionId: string) => string | null;
  } = {},
  maxBytes = SESSION_DISCOVERY_PAGE_MAX_BYTES,
) {
  let previewBytes = 0;
  const projected = page.sessions.map((session) => {
    const chatUrl = options.chatUrl?.(session.id) ?? null;
    const row = {
      ...compactSessionMcpListRow(session, options.includeRelatedWork),
      ...(chatUrl ? { chatUrl } : {}),
      ...(options.includeLastMessage && session.queuedPromptCount > 0
        ? { queuedPromptCount: session.queuedPromptCount }
        : {}),
    };
    if (!options.includeLastMessage) return row;
    const preview = capSessionDiscoveryText(
      session.latestMessage?.preview ?? null,
      600,
      session.latestMessage?.previewOriginalChars,
    );
    if (!session.latestMessage) return row;
    const bytes = Buffer.byteLength(preview.text ?? "", "utf8");
    const omitted = previewBytes + bytes > SESSION_DISCOVERY_PREVIEW_MAX_BYTES;
    if (!omitted) previewBytes += bytes;
    return {
      ...row,
      latestMessage: {
        type: session.latestMessage.type,
        ...(omitted
          ? {
              previewOmitted: true,
              previewOmissionReason: SESSION_DISCOVERY_PREVIEW_OMISSION_REASON,
              previewDrillDownTool: SESSION_DISCOVERY_PREVIEW_DRILL_DOWN_TOOL,
              previewDrillDownInput: sessionDiscoveryPreviewDrillDownInput(
                session.id,
                session.latestMessage.type,
              ),
            }
          : {
              preview: preview.text,
              ...(preview.truncated ? { previewTruncated: true } : {}),
            }),
      },
    };
  });
  let kept = projected;
  const build = () => {
    const dropped = kept.length < projected.length;
    const last = page.sessions[kept.length - 1];
    const cursor =
      dropped && last
        ? {
            orderBy: page.orderBy,
            sortRank: last.sortRank,
            sortRevision: last.sortRevision,
            sortAt: last.sortAt,
            id: last.id,
            snapshotAt: page.snapshotAt,
            snapshotRevision: page.snapshotRevision,
            updatedAfter: page.updatedAfter,
            filterHash: page.filterHash,
            ...(page.originSiteId ? { originSiteId: page.originSiteId } : {}),
          }
        : page.nextCursor;
    return {
      sessions: kept,
      total: page.total,
      nextCursor: cursor ? encodeSessionDiscoveryCursor(cursor) : null,
      ...(page.orderBy === "updatedAt" ? { updatedThrough: page.updatedThrough } : {}),
      ...(dropped
        ? {
            responseTruncated: true,
            truncationReason: `response exceeded ${maxBytes} bytes; continue with nextCursor`,
          }
        : {}),
    };
  };
  let result = build();
  while (Buffer.byteLength(JSON.stringify(result, null, 2), "utf8") > maxBytes && kept.length > 1) {
    kept = kept.slice(0, -1);
    result = build();
  }
  if (Buffer.byteLength(JSON.stringify(result, null, 2), "utf8") > maxBytes) {
    throw new RangeError(`sessions_list compact metadata exceeds its ${maxBytes}-byte envelope`);
  }
  return result;
}

export function capSessionDiscoveryPage(
  page: Awaited<ReturnType<typeof listSessionDiscoverySummaries>>,
  includeLastMessage: boolean,
  options: { chatUrl?: (sessionId: string) => string | null } = {},
) {
  const projected = page.sessions.map((session) => {
    const chatUrl = options.chatUrl?.(session.id) ?? null;
    const title = capSessionDiscoveryText(session.title, 200, session.titleOriginalChars);
    const goal = session.goal
      ? capSessionDiscoveryText(
          session.goal.text,
          SESSION_DISCOVERY_TEXT_CHARS,
          session.goal.textOriginalChars,
        )
      : null;
    const preview = includeLastMessage
      ? capSessionDiscoveryText(
          session.latestMessage?.preview ?? null,
          SESSION_DISCOVERY_TEXT_CHARS,
          session.latestMessage?.previewOriginalChars,
        )
      : null;
    const blocker = session.effectiveControl.primaryBlocker;
    const blockerDisplayName = blocker
      ? capSessionDiscoveryText(blocker.displayName, 200, blocker.displayNameOriginalChars)
      : null;
    return {
      id: session.id,
      ...(chatUrl ? { chatUrl } : {}),
      ...(session.channelId ? { projectId: session.channelId } : {}),
      title: title.text,
      titleTruncated: title.truncated,
      visibility: session.visibility,
      ...(session.archived ? { archived: true } : {}),
      parentSessionId: session.parentSessionId,
      isRoot: session.parentSessionId === null,
      status: session.status,
      pause: {
        state: session.effectiveControl.state,
        additionalBlockerCount: session.effectiveControl.additionalBlockerCount,
        source: blocker
          ? {
              kind: blocker.kind,
              ...(blocker.sessionId ? { sessionId: blocker.sessionId } : {}),
              displayName: blockerDisplayName!.text,
              displayNameTruncated: blockerDisplayName!.truncated,
            }
          : null,
      },
      goal: session.goal
        ? {
            status: session.goal.status,
            summary: goal!.text,
            summaryTruncated: goal!.truncated,
          }
        : null,
      queuedPromptCount: session.queuedPromptCount,
      children: session.treeStats,
      relatedWork: session.workDiscovery,
      ...(includeLastMessage
        ? {
            latestMessage: session.latestMessage
              ? {
                  type: session.latestMessage.type,
                  preview: preview!.text,
                  previewTruncated: preview!.truncated,
                }
              : null,
          }
        : {}),
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
    };
  });

  // The database order is already the useful discovery order. Spend the
  // separate preview budget in that order so the first page retains previews
  // for the most relevant rows and later rows remain discoverable by status.
  let budgetBytes = 0;
  const budgeted = includeLastMessage
    ? projected.map((session) => {
        const latestMessage = session.latestMessage;
        if (!latestMessage || latestMessage.preview === null) return session;
        const candidateBytes = Buffer.byteLength(latestMessage.preview, "utf8");
        if (budgetBytes + candidateBytes <= SESSION_DISCOVERY_PREVIEW_MAX_BYTES) {
          budgetBytes += candidateBytes;
          return session;
        }
        return {
          ...session,
          latestMessage: {
            ...latestMessage,
            preview: null,
            previewOmitted: true,
            previewOmissionReason: SESSION_DISCOVERY_PREVIEW_OMISSION_REASON,
            previewDrillDownTool: SESSION_DISCOVERY_PREVIEW_DRILL_DOWN_TOOL,
            previewDrillDownInput: sessionDiscoveryPreviewDrillDownInput(
              session.id,
              latestMessage.type,
            ),
          },
        };
      })
    : projected;

  let kept = budgeted;
  const build = () => {
    const previewBytes = includeLastMessage
      ? kept.reduce(
          (total, session) =>
            total +
            (session.latestMessage?.preview === null || !session.latestMessage
              ? 0
              : Buffer.byteLength(session.latestMessage.preview, "utf8")),
          0,
        )
      : 0;
    const previewOmittedCount = includeLastMessage
      ? kept.filter((session) => {
          const latestMessage = session.latestMessage;
          return (
            latestMessage != null &&
            "previewOmitted" in latestMessage &&
            latestMessage.previewOmitted === true
          );
        }).length
      : 0;
    const lastKept = kept.at(-1);
    const droppedForByteCap = kept.length < projected.length;
    const sourceLast = lastKept
      ? page.sessions.find((session) => session.id === lastKept.id)
      : undefined;
    const nextCursor = droppedForByteCap
      ? sourceLast
        ? encodeSessionDiscoveryCursor({
            orderBy: page.orderBy,
            sortRank: sourceLast.sortRank,
            sortRevision: sourceLast.sortRevision,
            sortAt: sourceLast.sortAt,
            id: sourceLast.id,
            snapshotAt: page.snapshotAt,
            snapshotRevision: page.snapshotRevision,
            updatedAfter: page.updatedAfter,
            filterHash: page.filterHash,
            ...(page.originSiteId ? { originSiteId: page.originSiteId } : {}),
          })
        : null
      : page.nextCursor
        ? encodeSessionDiscoveryCursor(page.nextCursor)
        : null;
    const result = {
      sessions: kept,
      total: page.total,
      hasMore: page.hasMore || droppedForByteCap,
      nextCursor,
      orderBy: page.orderBy,
      snapshotAt: page.snapshotAt,
      snapshotRevision: page.snapshotRevision,
      updatedAfter: page.updatedAfter,
      updatedThrough: page.updatedThrough,
      ...(includeLastMessage
        ? {
            latestMessagePreviewBudget: {
              bytes: previewBytes,
              maxBytes: SESSION_DISCOVERY_PREVIEW_MAX_BYTES,
              omittedCount: previewOmittedCount,
              truncated: previewOmittedCount > 0,
              omissionReason:
                previewOmittedCount > 0 ? SESSION_DISCOVERY_PREVIEW_OMISSION_REASON : null,
              drillDownTool: SESSION_DISCOVERY_PREVIEW_DRILL_DOWN_TOOL,
              drillDownInput: {
                includeTypes: ["user.message", "agent.message.completed"] as const,
                ...SESSION_DISCOVERY_PREVIEW_DRILL_DOWN_BASE_INPUT,
              },
            },
          }
        : {}),
      responseTruncated: droppedForByteCap,
      ...(droppedForByteCap
        ? {
            truncationReason: `response exceeded ${SESSION_DISCOVERY_PAGE_MAX_BYTES} bytes; continue with nextCursor`,
          }
        : {}),
      bytes: 0,
      maxBytes: SESSION_DISCOVERY_PAGE_MAX_BYTES,
    };
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const measured = Buffer.byteLength(JSON.stringify(result, null, 2), "utf8");
      if (result.bytes === measured) break;
      result.bytes = measured;
    }
    return result;
  };

  let result = build();
  while (result.bytes > SESSION_DISCOVERY_PAGE_MAX_BYTES && kept.length > 1) {
    kept = kept.slice(0, -1);
    result = build();
  }
  if (result.bytes > SESSION_DISCOVERY_PAGE_MAX_BYTES) {
    throw new RangeError(
      `sessions_list metadata exceeds its ${SESSION_DISCOVERY_PAGE_MAX_BYTES}-byte envelope`,
    );
  }
  return result;
}

function parseMcpDate(raw: string, label: string): Date {
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) {
    throw new ToolArgumentError(`${label} must be an ISO date-time`);
  }
  return date;
}

async function withMcpEffectivePolicy(
  deps: ApiRouteDeps,
  workspaceId: string,
  subjectId: string,
  session: Session,
): Promise<Session> {
  // Share projection metadata only within this authorized full-detail response.
  const workspaceRead = requireWorkspace(deps.db, workspaceId);
  void workspaceRead.catch(() => undefined);
  const [policy, effectiveToolsContext] = await Promise.all([
    workspaceSessionToolPolicyContext(
      deps.db,
      workspaceId,
      deps.settings,
      subjectId,
      workspaceRead,
    ),
    workspaceSessionEffectiveToolsContext(deps, workspaceId, subjectId, [session], workspaceRead),
  ]);
  return sessionWithEffectiveToolPolicy(
    session,
    policy.workspaceServerIds,
    policy.workspaceDefaultServerIds,
    effectiveToolsContext,
  );
}
