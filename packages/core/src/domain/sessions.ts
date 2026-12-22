import { assertMcpCredentialContentFlowAllowed } from "./mcp-credential-content-flow";
import { authorizeTeamsConversationAdmission } from "../application/teams-private-session";
import type {
  SessionLineage,
  SessionLineageWithoutSkills,
  SessionSkillsRead,
  TeamsConversationProof,
} from "@opengeni/db";
import type {
  BillingOrigin,
  SessionPromptDelivery,
  SteerSessionMessageDelivery,
} from "@opengeni/contracts";
import {
  sessionAgentFieldNamesOrgAgent,
  WORKSPACE_KEY_ACCOUNT_LITERAL_PERMISSIONS,
} from "@opengeni/contracts";
import {
  assertOrgAgentApprovalPolicyNarrows,
  prepareOrgAgentSessionCreate,
  refuseOrgAgentChatMachine,
  type PreparedOrgAgentSessionCreate,
} from "./org-agents";
import { messageNamedRepositoryResources } from "./message-named-repositories";
import {
  isDirectModelId,
  MESSAGE_DICTATIONS_METADATA_KEY,
  MESSAGE_TIME_ZONE_METADATA_KEY,
  messageDictationIds,
  messageSentByPerson,
  ModelPolicyRefusedError,
  ModelUnavailableError,
  normalizeMessageTimeZone,
} from "@opengeni/contracts";
import {
  CLAUDE_SUBSCRIPTION_PROVIDER_ID,
  isClaudeSubscriptionModelId,
  isClaudeSubscriptionProviderId,
} from "@opengeni/contracts/claude-subscription-model-ids";
import {
  authorizationHoldsOrganizationPermission,
  hasLiteralPermission,
  requireAgentOrganizationPermissionsHeld,
  requireExplicitPermissionDelegation,
} from "../access";
import { acceptSessionFileAttachments } from "@opengeni/db";
import { knowledgeContextForAccess } from "./knowledge";
import { unattendedRequestGoal } from "./unattended-request-goal";
import {
  getSessionEvent,
  getSessionRetryReceiptInTransaction,
  meetingSummarySessionScope,
  setSessionModelInTransaction,
  withWorkspaceSessionActivityRls,
  retryFailedSessionInTransaction,
  SessionRetryConflictError,
} from "@opengeni/db";
import type {
  SessionAvatar,
  SessionRetryRequest,
  SessionRetryResponse,
  SessionTurnSurface,
} from "@opengeni/contracts";
import { resolveTurnSurface } from "../turn-surface";
import { resolveTurnBillingOrigin } from "../billing-origin";
import { turnAppActionGrant } from "../app-action-turn-grant";
import { recordTurnAppActionGrant } from "@opengeni/db";
import {
  recordSessionCreated,
  recordUserMessageAccepted,
  type ProductUsageMetricsSink,
} from "../product-usage-metrics";
import { saveAgentLearningSettings } from "@opengeni/db";
import { resolveSandboxPlanStandingInWorkspace } from "@opengeni/db";
import { withSessionRlsActorContext } from "@opengeni/db";
import { teamsOrganizationAgentIdFromSubject } from "@opengeni/db";
import {
  fileOwnerContextForAccess,
  fileOwnerContextForAgent,
  inProcessFileOwnerContext,
} from "./file-owner";
import { assertSessionIsNotImported } from "@opengeni/db";
import { CODEX_MODEL_ID_PREFIX, isCodexBilledModel } from "@opengeni/codex";
import {
  currentSiteSessionOrigin,
  sessionCreationMetadata,
  SITE_ORIGIN_METADATA_KEY,
} from "../site-session-origin";

import { currentHostSessionUsageLimit } from "../host-session-usage-limit";
import { measureSessionStartPhase, type SessionStartObservability } from "./session-start-timing";
import {
  requireDeveloperSetupDelegatedPermissions,
  requireDeveloperSetupDelegatablePermissions,
  developerSetupCredentialRestricted,
  withDeveloperSetupCredentialRestriction,
} from "../developer-setup-credential-ceiling";

import {
  CLAUDE_CONNECTION_KINDS,
  claudeProviderId,
  canonicalizeConfiguredModelId,
  resolveModelProviderForTurn,
  configuredAllowedModels,
  withCodexCatalogProvider,
  ORGANIZATION_GATEWAY_MODEL_ID_PREFIX,
  ORGANIZATION_OPENROUTER_MODEL_ID_PREFIX,
  ORGANIZATION_OPPER_MODEL_ID_PREFIX,
  ORGANIZATION_AZURE_OPENAI_PROVIDER_ID,
  ORGANIZATION_OPENAI_PROVIDER_ID,
  organizationDirectModelProviderOf,
  organizationCompatibleConnectionIdOf,
  WORKSPACE_OPPER_MODEL_ID_PREFIX,
  allowedFirstPartyMcpToolsForSession,
  resolveSessionFirstPartyMcpTools,
  deploymentUnavailableFirstPartyMcpTools,
  currentSandboxBackendFor,
  sandboxBackendServed,
  sandboxSizeOffered,
  sandboxResourceClassForPlanTier,
  unservedSandboxBackendMessage,
  resolveFirstPartyMcpToolPolicy,
  policyChargesCreditsForModel,
  policyPredecessorIdsForModel,
  policyProviderIdForModel,
  resolveTurnExecutionPolicyV1,
  TurnExecutionPolicyModelUnavailableError,
  UnsupportedLatencyModeError,
  WORKSPACE_GATEWAY_MODEL_ID_PREFIX,
  WORKSPACE_OPENROUTER_MODEL_ID_PREFIX,
  XAI_SUBSCRIPTION_MODEL_ID_PREFIX,
  codeSearchDeploymentPolicy,
  agentConfigDeploymentPolicy,
  antigravityProductModelId,
  antigravitySubscriptionOffersModel,
  type Settings,
} from "@opengeni/config";
import type { CodeSearchDeploymentPolicy } from "@opengeni/contracts/code-search";
import {
  agentConfigAddedFirstPartyMcpTools,
  intersectVaultPolicies,
  resolveAgentConfigUpdate,
  VAULT_POLICY_ALL,
  type AgentConfigCreator,
  type ResolvedAgentCapabilities,
  type ResolvedAgentConfig,
  type UpdateSessionAgentRequest,
  type VaultPolicy,
} from "@opengeni/contracts";
import {
  AUTOMATIC_SESSION_TITLE_FALLBACK,
  CreateSessionRequest,
  DEFAULT_FIRST_PARTY_MCP_PERMISSIONS,
  DEFAULT_FIRST_PARTY_MCP_TOOLS,
  currentAgentLearningToolSelection,
  DraftTimelineAnnotations,
  FIRST_PARTY_MCP_TOOL_NAMES,
  renamedFirstPartyMcpToolSuccessor,
  OPENGENI_SLACK_BOT_SESSION_METADATA_KEY,
  SessionSkills,
  resolveBundledSkillSelection,
  bundledSkillSelectionForAgentConfig,
  SessionSpawnDenial,
  ServiceTurnInitiator,
  ServiceTurnInitiatorContext,
  evaluateWorkspaceModelPolicy,
  normalizeAutomaticSessionTitle,
  resolveWorkspaceSessionToolDefaults,
  resolveWorkspaceDefaultExecutionTarget,
  machineCanBeWorkspaceDefault,
  SessionTargetMachineOfflineError,
  metadataWithTurnExecutionPolicyV1,
  readTurnExecutionPolicyV1,
  stableJson,
  type AccessGrant,
  type ComposerDraft,
  type CreateSessionResponse,
  type GoalSpec,
  type FirstPartyMcpToolName,
  type McpPersonalConnectionDelegation,
  type McpConnectionAccountBinding,
  type ConnectionAccountIntent,
  type McpConnectionAccountSelection,
  type Permission,
  type PersonalResourceAttachmentIntent,
  type ReasoningEffort,
  type ResourceRef,
  type Session,
  type SessionAgentAccess,
  type SessionCommandReceipt,
  type SessionScopeSubjectId,
  type SessionMemoryScope,
  type SessionSkill,
  type SessionEvent,
  SessionMcpApprovalPolicy,
  SetSessionModelRequest,
  type SetSessionModelSettingsRequest,
  type SessionMcpCredentialUpdateInput,
  type SessionMcpServerInput,
  type SessionMcpServerMetadata,
  type SessionMcpApprovalPolicyTarget,
  type SubmittedTimelineAnnotation,
  type TimelineAnnotation,
  type UpdateSessionMcpApprovalPolicyResponse,
  type UpdateSessionToolPolicyRequest,
  type UpdateSessionSkillsRequest,
  type SessionAuthorizationPort,
  type SessionAuthorizationSurface,
  type SessionToolPolicy,
  type SessionTurn,
  type SessionPromptRouting,
  type SessionGoalSnapshot,
  type ToolRef,
  type TurnInitiator,
  type TurnInitiatorContext,
  type TurnExecutionPolicyV1,
  type XaiProviderAccountAuthoritySnapshotV1,
  type ClaudeProviderAccountAuthoritySnapshotV1,
} from "@opengeni/contracts";
import {
  createSession,
  createSessionWithIdempotencyKeyResult,
  canonicalSessionCommandHash,
  frozenInitiatorForCommandActor,
  getComposerDraftInTransaction,
  encryptEnvironmentValue,
  getAnySessionInGroup,
  getEnrollment,
  getChannel,
  getRig,
  getWorkspaceDefaultRigId,
  listDistinctRigVersionIdsInGroup,
  listInstalledPortableSkills,
  listEnabledMcpCapabilityServers,
  resolveMcpApprovalRecommendation,
  getSandbox,
  getSession,
  getSessionModelGate,
  getInitializedSessionCreateReplay,
  getSessionGoal,
  getSessionAuthorityProjection,
  SessionIdConflictError,
  NewSessionDraftConflictError,
  getWorkspaceControlEvent,
  getSessionLineage,
  getSessionTurn,
  getSessionTurnInitiatingHumanSubjectId,
  sameTurnSender,
  readTurnBillingOrigin,
  getSessionTurnForAttempt,
  getSessionTurnPersonalConnectionDelegations,
  getSessionTurnXaiProviderAccountAuthoritySnapshot,
  getSessionTurnClaudeProviderAccountAuthoritySnapshot,
  getWorkspaceModelPolicy,
  requireWorkspace,
  initializeSessionStartAtomically,
  discardUninitializedSessionShell,
  listSessionTurns,
  listSessionMcpServersForChildInheritance,
  requireSession,
  setActiveSandbox,
  replaySubmittedHumanPromptFromBoundaryReceipt,
  submitHumanPromptInTransaction,
  appendSessionEventsWithLockedSessionUpdate,
  updateSessionTitleWithEvent,
  updateSessionProfileWithEvent,
  setSessionKeepLive,
  type SetSessionKeepLiveResult,
  setSessionUnattendedSetting,
  endSessionUnattendedDefault,
  type SetSessionUnattendedResult,
  withWorkspaceSubjectSessionActivityRls,
  type CreateSessionMcpServerInput,
  type Database,
  type FrozenTurnInitiator,
  type UpdateSessionMcpServerCredentialsInput,
  QueueCommandConflictError,
  SessionRepositoryRemovedError,
  AgentCommandAuthorityError,
  runIdempotentPersistenceTransaction,
  SessionSpawnDeniedDbError,
  SessionControlConflictError,
  SessionToolPolicyVersionConflictError,
  SessionCreateIdempotencyConflictError,
  PersonalResourceAttachmentAcceptanceError,
  workspaceControlRequestLockTimeoutMs,
  WorkspaceControlBusyError,
  type SessionCommandActor,
  type NewSessionDraftSnapshot,
  comparableNewSessionDraftOptions,
} from "@opengeni/db";
import {
  publishDurableSessionEvents,
  publishDurableWorkspaceControlEvent,
  type EventBus,
} from "@opengeni/events";
import { HTTPException } from "hono/http-exception";
import {
  hasPermission,
  requirePermission,
  workspaceSettingsAuthorized,
  type AccessGrantAuthorization,
} from "../access";
import { externalCreationMetadata } from "./external-creation-attribution";
import { withPersonCreatorLabel } from "./session-creator-label";
import { resolveMemberExecutionDefault } from "./member-execution-defaults";
import { prepareExternalLinkTurnAdmission } from "../application/external-link-work-admission";
import { externalContinuationCommitAuthorizer } from "../application/external-continuation";

import { recordWorkspaceUsage, requireLimit } from "../billing/limits";
import {
  applyInitialSessionUsageLimit,
  requireSessionUsageLimitAllows,
  SessionUsageLimitHttpError,
  sessionUsageLimitsProducerEnabled,
  sessionUsageLimitWriteActorForAccess,
} from "../session-usage-limits";
import { recordSessionUsageLimitEvent } from "../session-usage-limit-metrics";
import type {
  AcceptSessionUserMessageDependencies,
  ApiRouteDeps,
  SessionWorkflowClient,
} from "../dependencies";
import {
  grantHasAgentAttemptAuthority,
  requireLiveAgentAttemptAuthorization,
  requireSessionAuthorization,
  SessionAuthorizationDeniedError,
} from "../session-authorization";
import { assertNativeMcpConnectionRef } from "./native-mcp-connection-admission";
import {
  preflightCreateTimeSandboxTarget,
  swapActiveSandbox,
  type FleetContext,
} from "../sandbox/fleet";
import { managedSessionGroupBackend } from "../sandbox/runtime-settings";
import {
  isWorkspaceCustomModelId,
  lockActiveCustomModelForAdmission,
  resolveWorkspaceCatalogSettings,
  workspaceCustomModelReference,
  type WorkspaceCustomModelReference,
} from "../model-catalog";
import {
  resolveDefaultSessionModel,
  resolveCallerWorkspaceModelSelections,
  admissibleWorkspaceModel,
  fitInheritedReasoningEffort,
} from "../default-session-model";
import { settingsWithEnabledCapabilityMcpServers } from "./capabilities";
import {
  personalWorkspaceExtensionMcpServers,
  personalWorkspaceExtensionSubject,
  lapsedPersonalCarriedConnectors,
  type LapsedCarriedConnector,
} from "./personal-workspace-connectors";
import { ConnectionAccountSelectionError } from "./connection-account-selection-error";
import {
  applySessionAgentConfigWriteThrough,
  newSessionKnowledgeSearchTools,
  newSessionOpeningTools,
  legacySessionAgentCapabilities,
  resolveSessionAgentConfigForCreate,
  withAgentConfigHttpErrors,
} from "./agent-config-resolution";
import {
  resolveSessionToolPolicy,
  workspaceSessionToolPolicyDefaultServerIdsFor,
} from "./session-tool-policy";
import { validateSubmittedTimelineAnnotations } from "./timeline-annotations";
import { requireEnvironmentEncryption } from "./encryption-key";
import {
  freezeConnectionAccounts,
  personalConnectionDelegationSourceForGrant,
  type OmittedConnectionAccount,
} from "./personal-connection-delegations";
import { reportOmittedConnectionAccounts } from "./connections-needing-reconnect";
import { hasReservedOpenGeniSlackBotSessionMetadata } from "./slack-bot";
import { agentSetupChatPermissions } from "./agent-setups";
import { requirePersonalWorkspaceOpenToNewWork } from "../application/organization-privacy";
import {
  requireVerifiedOwningUser,
  requireManagedHumanPrivateSessionCreate,
} from "../application/session-tenancy";
import {
  assertToolRefsSubset,
  availableToolRefs,
  isOptionalGitHubAppRepositoryResource,
  mergeToolRefs,
  mergeToolRefEager,
  normalizeResources,
  validateFileResources,
  validateGitHubRepositorySelection,
  validateToolRefs,
  withWorkspaceDefaultMcpTools,
} from "./resources";
import {
  agentPersonalGitHubRepositoryServices,
  resolveAgentPersonalGitHubRepositoryResources,
} from "./agent-personal-github-resources";

/** Every delivery a message admission accepts (Send, Steer and the Steer route's). */
type MessageDelivery = SessionPromptDelivery | SteerSessionMessageDelivery;

/** `add_or_send` is a Send with a mark: it shares Send's permission, receipt and limits. */
const deliveryIsSend = (delivery: MessageDelivery): boolean =>
  delivery === "send" || delivery === "add_or_send";

const reservedSessionMcpServerIds = new Set(["opengeni", "files", "docs", "codex_apps"]);
const maxSessionMcpCredentialHeaders = 16;
const maxSessionMcpCredentialHeaderValueLength = 4096;
// Keep the durable snapshot below the shared event-preview array boundary so
// the generic lossy projection cannot silently rewrite this audit fact.
const maxToolPolicyAuditRefs = 40;

function withoutExcludedMcpServers(
  tools: ToolRef[],
  excludedIds: readonly string[] = [],
): ToolRef[] {
  const excluded = new Set(excludedIds);
  return tools.filter((tool) => tool.id === "opengeni" || !excluded.has(tool.id));
}

function defaultPolicyExclusions(
  ids: readonly string[] = [],
): Pick<SessionToolPolicy, "excludedMcpServerIds"> {
  const sorted = [...new Set(ids)].filter((id) => id !== "opengeni").sort();
  if (sorted.length > 64 || sorted.some((id) => id.length > 200 || !/^[A-Za-z0-9_-]+$/.test(id))) {
    throw new HTTPException(422, {
      message: "connector exclusions must contain at most 64 valid MCP server IDs",
    });
  }
  return sorted.length ? { excludedMcpServerIds: sorted } : {};
}

function isCatalogOverlayModel(modelId: string | null | undefined): boolean {
  return (
    (modelId != null && isDirectModelId(modelId)) ||
    modelId?.startsWith(WORKSPACE_GATEWAY_MODEL_ID_PREFIX) === true ||
    modelId?.startsWith(WORKSPACE_OPENROUTER_MODEL_ID_PREFIX) === true ||
    modelId?.startsWith(ORGANIZATION_GATEWAY_MODEL_ID_PREFIX) === true ||
    modelId?.startsWith(ORGANIZATION_OPENROUTER_MODEL_ID_PREFIX) === true ||
    modelId?.startsWith(WORKSPACE_OPPER_MODEL_ID_PREFIX) === true ||
    modelId?.startsWith(ORGANIZATION_OPPER_MODEL_ID_PREFIX) === true ||
    organizationDirectModelProviderOf(modelId) !== null ||
    organizationCompatibleConnectionIdOf(modelId) !== null ||
    (modelId != null && isClaudeSubscriptionModelId(modelId)) ||
    CLAUDE_CONNECTION_KINDS.some((kind) =>
      ["workspace", "organization"].some((scope) =>
        modelId?.startsWith(claudeProviderId(kind, scope as "workspace" | "organization") + "/"),
      ),
    )
  );
}
// RFC 9110 field-name token characters.
const sessionMcpCredentialHeaderName = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;

async function requireAtomicPersonalResourceAttachment(
  deps: Pick<ApiRouteDeps, "db">,
  authorization: AccessGrantAuthorization | undefined,
  workspaceId: string,
  intent: PersonalResourceAttachmentIntent | undefined,
  existingSession: boolean,
): Promise<void> {
  if (!intent) return;
  if (!authorization) {
    throw new HTTPException(403, {
      message: "Personal resources require the owning managed-human session.",
    });
  }
  try {
    requireVerifiedOwningUser(authorization, workspaceId);
  } catch (error) {
    throw new HTTPException(403, {
      message: "Personal resources require the owning managed-human session.",
      cause: error,
    });
  }
  if (existingSession && intent.expectedAuthorityEpoch === undefined) {
    throw new HTTPException(422, {
      message: "Personal-resource attachment requires expectedAuthorityEpoch.",
    });
  }
}

/** Transport-neutral typed denial raised only after its audit row committed. */
export class SessionSpawnDeniedError extends Error {
  readonly denial: SessionSpawnDenial;

  constructor(denial: SessionSpawnDenial) {
    super(sessionSpawnDeniedMessage(denial));
    this.name = "SessionSpawnDeniedError";
    this.denial = denial;
  }
}

/**
 * A session's effective first-party selection as a ceiling for narrowing:
 * the stored selection (or the deployment default for a legacy null) under
 * the deployment ceiling, with the resume counterpart of pause authority the
 * runtime already grants to existing sessions.
 */
export function effectiveFirstPartyMcpToolCeiling(
  stored: readonly FirstPartyMcpToolName[] | null | undefined,
  policy: {
    default: readonly FirstPartyMcpToolName[];
    allowed: readonly FirstPartyMcpToolName[];
  },
): Set<FirstPartyMcpToolName> {
  const allowed = new Set(currentAgentLearningToolSelection(policy.allowed));
  const ceiling = new Set(
    currentAgentLearningToolSelection(stored ?? policy.default).filter((tool) => allowed.has(tool)),
  );
  if (ceiling.has("goal_pause") && allowed.has("goal_resume")) ceiling.add("goal_resume");
  return ceiling;
}

/**
 * Resolve per-session first-party tool visibility without consulting
 * authorization. Top-level omission snapshots the complete runtime default;
 * child omission snapshots the parent's exact effective selection. Explicit
 * [] is authoritative and must never widen. An explicit child selection may
 * only narrow the parent's effective selection: a session that was handed a
 * reduced catalog cannot spawn a child that sees more than it does. A
 * top-level explicit selection keeps only the deployment ceiling (checked by
 * the caller) because there is no creator selection to narrow.
 */
export function resolveFirstPartyMcpToolsForCreate(
  requested: FirstPartyMcpToolName[] | undefined,
  parentStored: FirstPartyMcpToolName[] | null | undefined,
  policy: {
    default: readonly FirstPartyMcpToolName[];
    allowed: readonly FirstPartyMcpToolName[];
  } = {
    default: DEFAULT_FIRST_PARTY_MCP_TOOLS,
    allowed: FIRST_PARTY_MCP_TOOL_NAMES,
  },
): FirstPartyMcpToolName[] {
  if (requested !== undefined) {
    // Check the caller's own names, before legacy aliases expand them.
    requireDeploymentFirstPartyMcpTools(
      requested,
      policy.allowed,
      [],
      "Omit firstPartyMcpTools to inherit the effective selection.",
    );
    requested = currentAgentLearningToolSelection(requested);
    if (parentStored !== undefined) {
      const parentCeiling = effectiveFirstPartyMcpToolCeiling(parentStored, policy);
      const widened = requested.find((tool) => !parentCeiling.has(tool));
      if (widened) {
        throw new HTTPException(403, {
          message: `child first-party MCP tools may only narrow the parent session selection: ${widened}`,
        });
      }
    }
    return [...requested];
  }
  const allowed = new Set(currentAgentLearningToolSelection(policy.allowed));
  const inherited = parentStored === undefined ? policy.default : (parentStored ?? policy.default);
  return currentAgentLearningToolSelection(inherited).filter((tool) => allowed.has(tool));
}

/**
 * An explicit first-party tool selection is a promise, not a best-effort
 * default: a tool the deployment disables fails the request, naming every such
 * tool and the allowed set, instead of silently shrinking the selection.
 * `retained` names tools the caller may echo from its stored selection; those
 * stay deployment-filtered like any default, so a later policy change never
 * blocks an unrelated edit.
 * A tool's old name from before a one-to-one rename stands for its successor,
 * so clients built against an older contract keep working.
 */
export function requireDeploymentFirstPartyMcpTools(
  requested: readonly FirstPartyMcpToolName[],
  allowed: readonly FirstPartyMcpToolName[],
  retained: Iterable<FirstPartyMcpToolName> = [],
  hint = "",
): void {
  const permitted = new Set([...allowed, ...retained]);
  const disallowed = [
    ...new Set(
      requested.filter((tool) => {
        if (permitted.has(tool)) return false;
        const successor = renamedFirstPartyMcpToolSuccessor(tool);
        return successor === undefined || !permitted.has(successor);
      }),
    ),
  ];
  if (disallowed.length > 0) {
    throw new HTTPException(422, {
      message: `first-party MCP tools are disabled by deployment policy: ${disallowed.join(", ")}. Allowed tools: ${allowed.join(", ") || "(none)"}.${hint ? ` ${hint}` : ""}`,
    });
  }
}

function sessionSpawnDeniedMessage(denial: SessionSpawnDenial): string {
  if (denial.code === "nested_agent_depth_override_forbidden") {
    return `requested nested-agent depth limit ${denial.requestedMaxNestedAgentDepthOverride ?? "unknown"} exceeds inherited limit ${denial.effectiveMaxNestedAgentDepth}; only a workspace admin can raise it`;
  }
  return `nested-agent depth ${denial.attemptedDepth} exceeds effective limit ${denial.effectiveMaxNestedAgentDepth} (current parent depth ${denial.currentDepth})`;
}

export function sessionSpawnDenialEnvelope(error: SessionSpawnDeniedError) {
  return {
    error: {
      code: error.denial.code,
      message: error.message,
      details: { denial: error.denial },
    },
  } as const;
}

type ValidatedSessionMcpServers = {
  runtimeServers: Settings["mcpServers"];
  dbServers: CreateSessionMcpServerInput[];
  metadata: SessionMcpServerMetadata[];
};

export type FrozenCreationInitiator = {
  initiator?: TurnInitiator;
  context?: TurnInitiatorContext;
  actor?: Extract<SessionCommandActor, { type: "agent_attempt" }>;
};

/** Attribution is immutable accepted-work data, never the current request principal. */
export function initiatingHumanForAllowance(
  frozen: Pick<FrozenTurnInitiator, "initiator" | "initiatingHumanSubjectId">,
): string | null {
  const subjectId =
    frozen.initiatingHumanSubjectId === undefined
      ? frozen.initiator.kind === "subject"
        ? frozen.initiator.subjectId
        : null
      : frozen.initiatingHumanSubjectId;
  // Older accepted API-key turns used the subject initiator kind. They are
  // still service-funded work, not a human member's allowance.
  return subjectId?.startsWith("api_key:") ? null : subjectId;
}

function serviceInitiatorForGrant(grant: AccessGrant): {
  initiator: ServiceTurnInitiator;
  context: ServiceTurnInitiatorContext;
} | null {
  if (!grant.serviceInitiator) {
    if (grant.serviceInitiatorContext) {
      throw new HTTPException(403, {
        message: "service initiator context requires a signed service initiator",
      });
    }
    return null;
  }
  const initiator = ServiceTurnInitiator.safeParse(grant.serviceInitiator);
  if (!initiator.success) {
    throw new HTTPException(403, {
      message: "a delegated command initiator must be a bounded service principal",
    });
  }
  const context = ServiceTurnInitiatorContext.safeParse(grant.serviceInitiatorContext ?? {});
  if (!context.success) {
    throw new HTTPException(403, {
      message: "delegated service initiator context is invalid or reserved",
    });
  }
  const callerTurnId = grant.metadata?.["turnId"];
  const callerAttemptId = grant.metadata?.["attemptId"];
  const callerExecutionGeneration = grant.metadata?.["executionGeneration"];
  if (
    callerTurnId !== undefined ||
    callerAttemptId !== undefined ||
    callerExecutionGeneration !== undefined
  ) {
    throw new HTTPException(403, {
      message: "a service initiator cannot replace an exact agent-attempt initiator",
    });
  }
  return {
    initiator: initiator.data,
    context: context.data,
  };
}

export function creationInitiatorForGrant(grant: AccessGrant): FrozenCreationInitiator {
  const serviceInitiator = serviceInitiatorForGrant(grant);
  const callerSessionId = grant.metadata?.["sessionId"];
  const callerTurnId = grant.metadata?.["turnId"];
  const callerAttemptId = grant.metadata?.["attemptId"];
  const callerExecutionGeneration = grant.metadata?.["executionGeneration"];
  const hasCallerTurnClaim =
    callerTurnId !== undefined ||
    callerAttemptId !== undefined ||
    callerExecutionGeneration !== undefined;
  if (hasCallerTurnClaim) {
    if (
      typeof callerSessionId !== "string" ||
      typeof callerTurnId !== "string" ||
      typeof callerAttemptId !== "string" ||
      typeof callerExecutionGeneration !== "number" ||
      !Number.isSafeInteger(callerExecutionGeneration) ||
      callerExecutionGeneration < 1
    ) {
      throw new HTTPException(403, {
        message: "caller attempt claims are incomplete",
      });
    }
    const actor = {
      type: "agent_attempt",
      sessionId: callerSessionId,
      turnId: callerTurnId,
      attemptId: callerAttemptId,
      executionGeneration: callerExecutionGeneration,
    } as const;
    // The DB create transaction validates this exact attempt and derives the
    // inherited subject under the same locks as the child-session insert.
    return { actor };
  }
  if (serviceInitiator) {
    return serviceInitiator;
  }
  if (
    grant.principalKind === "service" ||
    grant.principalKind === "api_key" ||
    grant.principalKind === "configured_key"
  ) {
    return {
      initiator: {
        kind: "service",
        subjectId: grant.subjectId,
        ...(grant.subjectLabel ? { label: grant.subjectLabel } : {}),
      },
      context: {},
    };
  }
  return {
    initiator: {
      kind: "subject",
      subjectId: grant.subjectId,
      ...(grant.subjectLabel ? { label: grant.subjectLabel } : {}),
    },
    context: {},
  };
}

export function normalizedSessionMcpCredentialHeaders(
  headers: Record<string, string> | undefined,
): Record<string, string> {
  if (!headers) {
    return {};
  }
  const entries = Object.entries(headers)
    .map(([name, value]) => [name.trim(), value] as const)
    .filter(([name]) => name.length > 0);
  if (entries.length > maxSessionMcpCredentialHeaders) {
    throw new HTTPException(422, {
      message: `a session MCP server supports at most ${maxSessionMcpCredentialHeaders} credential headers`,
    });
  }
  const seen = new Set<string>();
  for (const [name, value] of entries) {
    if (!sessionMcpCredentialHeaderName.test(name)) {
      throw new HTTPException(422, {
        message: `invalid credential header name: ${name}`,
      });
    }
    const lower = name.toLowerCase();
    if (seen.has(lower)) {
      throw new HTTPException(422, {
        message: `duplicate credential header name: ${name}`,
      });
    }
    seen.add(lower);
    if (value.length === 0 || value.length > maxSessionMcpCredentialHeaderValueLength) {
      throw new HTTPException(422, {
        message: `credential header ${name} must be 1-${maxSessionMcpCredentialHeaderValueLength} characters`,
      });
    }
    // RFC 9110 §5.5: field values are HTAB / printable characters.
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u0008\u000A-\u001F\u007F]/.test(value)) {
      throw new HTTPException(422, {
        message: `credential header ${name} contains forbidden control characters`,
      });
    }
  }
  return Object.fromEntries(entries);
}

function mcpServerConfigFromInput(server: SessionMcpServerInput): Settings["mcpServers"][number] {
  return {
    id: server.id,
    ...(server.name ? { name: server.name } : {}),
    url: server.url,
    ...(server.allowedTools ? { allowedTools: server.allowedTools } : {}),
    ...(server.timeoutMs ? { timeoutMs: server.timeoutMs } : {}),
    cacheToolsList: server.cacheToolsList ?? false,
    ...(server.requireApproval !== undefined ? { requireApproval: server.requireApproval } : {}),
    ...(server.connectionRef ? { connectionRef: server.connectionRef } : {}),
    origin: "customer",
  };
}

function mcpServerConfigFromStoredInput(
  server: CreateSessionMcpServerInput,
): Settings["mcpServers"][number] {
  return {
    id: server.id,
    ...(server.name ? { name: server.name } : {}),
    url: server.url,
    ...(server.allowedTools ? { allowedTools: server.allowedTools } : {}),
    ...(server.timeoutMs ? { timeoutMs: server.timeoutMs } : {}),
    cacheToolsList: server.cacheToolsList ?? false,
    ...(server.requireApproval != null ? { requireApproval: server.requireApproval } : {}),
    ...(server.connectionRef ? { connectionRef: server.connectionRef } : {}),
    origin: "customer",
  };
}

function mcpServerConfigFromMetadata(
  server: SessionMcpServerMetadata,
): Settings["mcpServers"][number] {
  return {
    id: server.id,
    ...(server.name ? { name: server.name } : {}),
    url: server.url,
    cacheToolsList: false,
    requireApproval: server.requireApproval,
    ...(server.connectionRef ? { connectionRef: server.connectionRef } : {}),
    origin: "customer",
  };
}

function settingsWithSessionMcpServerConfigs(
  settings: Settings,
  servers: Settings["mcpServers"],
): Settings {
  if (servers.length === 0) {
    return settings;
  }
  const sessionIds = new Set(servers.map((server) => server.id));
  return {
    ...settings,
    mcpServers: [...settings.mcpServers.filter((server) => !sessionIds.has(server.id)), ...servers],
  };
}

export function settingsWithSessionMcpServerMetadata(
  settings: Settings,
  servers: SessionMcpServerMetadata[],
): Settings {
  return settingsWithSessionMcpServerConfigs(settings, servers.map(mcpServerConfigFromMetadata));
}

/**
 * Settings that include the servers a chat will attach, so its tool selection
 * may name them, as a session create's does. Validate the servers separately.
 */
export function settingsWithSessionMcpServerInputs(
  settings: Settings,
  servers: Array<Omit<SessionMcpServerInput, "headers">>,
): Settings {
  return settingsWithSessionMcpServerConfigs(settings, servers.map(mcpServerConfigFromInput));
}

/** Session-create MCP server validation, shared by automations that start chats. */
export function validateSessionMcpServersForCreate(
  settings: Settings,
  grant: AccessGrant,
  servers: SessionMcpServerInput[],
  /** An organization agent's own servers: attached without `mcp_servers:attach`. */
  preauthorizedServerIds?: ReadonlySet<string>,
): ValidatedSessionMcpServers {
  if (servers.length === 0) {
    return { runtimeServers: [], dbServers: [], metadata: [] };
  }
  if (!preauthorizedServerIds || servers.some((server) => !preauthorizedServerIds.has(server.id))) {
    requirePermission(grant, "mcp_servers:attach");
  }
  const encryptionKey = servers.some((server) => Object.keys(server.headers ?? {}).length > 0)
    ? requireEnvironmentEncryption(settings)
    : null;
  const existingIds = new Set(settings.mcpServers.map((server) => server.id));
  const seenIds = new Set<string>();
  const runtimeServers: Settings["mcpServers"] = [];
  const dbServers: CreateSessionMcpServerInput[] = [];
  const metadata: SessionMcpServerMetadata[] = [];
  for (const server of servers) {
    assertNativeMcpConnectionRef(server.connectionRef);
    if (seenIds.has(server.id)) {
      throw new HTTPException(422, {
        message: `duplicate session MCP server id: ${server.id}`,
      });
    }
    seenIds.add(server.id);
    if (reservedSessionMcpServerIds.has(server.id) || existingIds.has(server.id)) {
      throw new HTTPException(422, {
        message: `MCP server id already exists: ${server.id}`,
      });
    }
    const headers = normalizedSessionMcpCredentialHeaders(server.headers);
    const headersEncrypted = Object.fromEntries(
      Object.entries(headers).map(([name, value]) => [
        name,
        encryptEnvironmentValue(encryptionKey!, value),
      ]),
    );
    runtimeServers.push(mcpServerConfigFromInput(server));
    dbServers.push({
      id: server.id,
      name: server.name ?? null,
      url: server.url,
      allowedTools: server.allowedTools ?? null,
      timeoutMs: server.timeoutMs ?? null,
      cacheToolsList: server.cacheToolsList ?? false,
      requireApproval: server.requireApproval ?? null,
      connectionRef: server.connectionRef ?? null,
      headersEncrypted,
    });
    metadata.push({
      id: server.id,
      name: server.name ?? null,
      url: server.url,
      headerNames: Object.keys(headersEncrypted).sort(),
      credentialVersion: 1,
      requireApproval: server.requireApproval ?? false,
      connectionRef: server.connectionRef ?? null,
    });
  }
  return { runtimeServers, dbServers, metadata };
}

function validateInheritedSessionMcpServersForCreate(
  servers: CreateSessionMcpServerInput[],
): ValidatedSessionMcpServers {
  if (servers.length === 0) {
    return { runtimeServers: [], dbServers: [], metadata: [] };
  }
  const seenIds = new Set<string>();
  for (const server of servers) {
    if (seenIds.has(server.id)) {
      throw new HTTPException(422, {
        message: `duplicate inherited session MCP server id: ${server.id}`,
      });
    }
    seenIds.add(server.id);
    if (reservedSessionMcpServerIds.has(server.id)) {
      throw new HTTPException(422, {
        message: `reserved inherited session MCP server id: ${server.id}`,
      });
    }
  }
  // A newly enabled deployment/workspace capability may now reuse an id that
  // belonged to this parent attachment first. Preserve the parent's existing
  // session-overlay precedence instead of making child creation depend on a
  // later workspace setting; settingsWithSessionMcpServerConfigs performs that
  // same overlay for ordinary parent turns.
  return {
    runtimeServers: servers.map(mcpServerConfigFromStoredInput),
    dbServers: servers.map((server) => ({
      ...server,
      headersEncrypted: { ...(server.headersEncrypted ?? {}) },
    })),
    metadata: servers.map((server) => ({
      id: server.id,
      name: server.name ?? null,
      url: server.url,
      headerNames: Object.keys(server.headersEncrypted ?? {}).sort(),
      credentialVersion: 1,
      requireApproval: server.requireApproval ?? false,
      connectionRef: server.connectionRef ?? null,
    })),
  };
}

export function validateSessionMcpCredentialUpdates(input: {
  settings: Settings;
  grant: AccessGrant;
  session: Session;
  updates: SessionMcpCredentialUpdateInput[];
}): UpdateSessionMcpServerCredentialsInput[] {
  if (input.updates.length === 0) {
    return [];
  }
  requirePermission(input.grant, "mcp_servers:attach");
  const encryptionKey = requireEnvironmentEncryption(input.settings);
  const knownIds = new Set(input.session.mcpServers.map((server) => server.id));
  const seenIds = new Set<string>();
  const encryptedUpdates = input.updates.map((update) => {
    if (seenIds.has(update.id)) {
      throw new HTTPException(422, {
        message: `duplicate session MCP credential update id: ${update.id}`,
      });
    }
    seenIds.add(update.id);
    if (!knownIds.has(update.id)) {
      throw new HTTPException(422, {
        message: `unknown session MCP server id: ${update.id}`,
      });
    }
    const headers = normalizedSessionMcpCredentialHeaders(update.headers);
    return {
      id: update.id,
      headersEncrypted: Object.fromEntries(
        Object.entries(headers).map(([name, value]) => [
          name,
          encryptEnvironmentValue(encryptionKey, value),
        ]),
      ),
    };
  });
  return encryptedUpdates;
}

/** A connector account a turn runs without, recorded in its metadata. */
type ConnectionAccountGap = { serverId: string; connectionId: string | null; reason: string };

/** Picked accounts left out at admission, as turn gaps (never their account details). */
/**
 * Picks for a lapsed carried connector are left out of the turn's own
 * resolution but stay in its saved intent, so a continuation after the
 * account is reconnected binds only what the person picked, never every
 * eligible account.
 */
function withLapsedConnectorPicks(
  intent: ConnectionAccountIntent | null,
  picks: readonly McpConnectionAccountSelection[] | undefined,
  lapsed: readonly LapsedCarriedConnector[],
): ConnectionAccountIntent | null {
  if (!intent || !picks?.length || lapsed.length === 0) return intent;
  assertOwnLapsedConnectorPicks(picks, lapsed);
  const kept = picks.filter(
    (pick) =>
      lapsed.some((omitted) => omitted.serverId === pick.serverId) &&
      !intent.selections.some((selection) => selection.serverId === pick.serverId),
  );
  return kept.length ? { ...intent, selections: [...intent.selections, ...kept] } : intent;
}

/**
 * A pick for a lapsed carried connector is kept only when it names one of the
 * person's own accounts for that connector; anything else is refused exactly
 * as a pick for a running connector would be.
 */
function assertOwnLapsedConnectorPicks(
  picks: readonly McpConnectionAccountSelection[] | undefined,
  lapsed: readonly LapsedCarriedConnector[],
): void {
  const refused = (picks ?? []).flatMap((pick) => {
    const connector = lapsed.find((omitted) => omitted.serverId === pick.serverId);
    if (!connector || connector.ownAccountIds.includes(pick.connectionId)) return [];
    return [
      {
        serverId: pick.serverId,
        connectionId: pick.connectionId,
        reason: lapsed.some((other) => other.ownAccountIds.includes(pick.connectionId))
          ? ("account_mismatch" as const)
          : ("account_not_visible" as const),
      },
    ];
  });
  if (refused.length > 0)
    throw new ConnectionAccountSelectionError(
      "An attached connector account is unavailable. Review its connection settings.",
      { version: 1, reason: "selected_account_unavailable", accounts: refused },
    );
}

/** Left-out connectors as recorded on the turn, without the account list. */
function lapsedAsOmitted(lapsed: readonly LapsedCarriedConnector[]): OmittedConnectionAccount[] {
  return lapsed.map(({ ownAccountIds: _ownAccountIds, ...omitted }) => omitted);
}

function connectionAccountGaps(
  omitted: readonly OmittedConnectionAccount[],
): ConnectionAccountGap[] {
  return omitted
    .slice(0, 32)
    .map(({ serverId, connectionId, reason }) => ({ serverId, connectionId, reason }));
}

export type CreateSessionOutcome = {
  session: CreateSessionResponse;
  /** The committed create/start effect represented by this request. */
  outcome: "created" | "repaired" | "replayed";
  /** Backward-compatible replay flag for existing entity-oriented callers. */
  replay: boolean;
  /** True when the request created/repaired start state or committed a new wake revision. */
  changed: boolean;
};

export type CreateSessionRequestOutcome = CreateSessionOutcome & {
  /** Billing telemetry is recorded after the committed session start. */
  usageRecording: "recorded" | "failed";
};

type AgentChildSessionCreatePresentation = {
  /** Model-authored title candidate from the first-party `session_create` tool.
   * This is deliberately separate from the public REST request contract. */
  automaticTitleCandidate?: string | null;
};

/** Trusted entry-point options for creating a session outside the REST body. */
export type SessionCreateRequestOptions = {
  /** Internal durable Teams inbox proof; never accepted from a REST request body. */
  teamsConversation?: TeamsConversationProof;
  /**
   * Product surface when the entry point knows it (for example Slack or an
   * in-process embedding host). Omitted derives it from the grant.
   */
  surface?: SessionTurnSurface;
  /**
   * Who pays (`BillingOrigin`) when the entry point knows it, for example a
   * schedule's frozen origin. Omitted derives it (see resolveTurnBillingOrigin).
   */
  billingOrigin?: BillingOrigin;
  /**
   * Agent-configuration creator kind (renderer default and default-config
   * policy). Omitted derives `slack` from a Slack surface, else the public API.
   */
  agentConfigCreator?: AgentConfigCreator;
  /**
   * Built-in tools to guarantee on top of the defaults a new session follows,
   * for an entry point whose sessions need their own tools (a chat surface's
   * read tools). Ignored when the request names an explicit built-in list.
   * Trusted entry points only; not part of the public create request.
   */
  firstPartyMcpToolAdditions?: readonly FirstPartyMcpToolName[];
  /**
   * Whose agents the new chat may be bound to, when that is not the grant's
   * subject: the owner of the Only me chat that delegates (an Only me
   * automation's run acts as a service, yet its chat is its owner's). The
   * database still requires an Only me agent's chat to be Only me. Trusted
   * entry points only; not part of the public create request.
   */
  agentAccessSubjectId?: string;
  /**
   * The caller's resolved authorization, for entry points that create without
   * passing it as the request authorization (the first-party MCP tool). Used
   * only to prove organization powers the new chat's agent receives; it
   * changes nothing else about the create. Trusted entry points only.
   */
  organizationAuthority?: AccessGrantAuthorization;
};

const AGENT_CHILD_AUTOMATIC_TITLE_CONTEXT_KEY = "agentChildAutomaticTitle" as const;

/** @internal Exported for the keyed-create repair regression. */
export function freezeAgentChildAutomaticTitleInCreatorContext(
  context: TurnInitiatorContext | undefined,
  title: string | null | undefined,
): TurnInitiatorContext | undefined {
  return title ? { ...(context ?? {}), [AGENT_CHILD_AUTOMATIC_TITLE_CONTEXT_KEY]: title } : context;
}

/** @internal Keyed repair must use the committed winner, not the retry payload. */
export function initialAutomaticTitleForSessionStart(
  session: Pick<Session, "createdByContext">,
  requestedTitle: string | null | undefined,
): string | null {
  const frozenTitle = session.createdByContext[AGENT_CHILD_AUTOMATIC_TITLE_CONTEXT_KEY];
  return typeof frozenTitle === "string" ? frozenTitle : (requestedTitle ?? null);
}

function automaticTitleForAgentChildCreate(
  presentation: AgentChildSessionCreatePresentation,
  goal: GoalSpec | null | undefined,
  initialMessage: string | null | undefined,
): string | null {
  for (const candidate of [presentation.automaticTitleCandidate, goal?.text, initialMessage]) {
    if (typeof candidate !== "string") continue;
    const normalized = normalizeAutomaticSessionTitle(candidate);
    if (normalized && normalized !== AUTOMATIC_SESSION_TITLE_FALLBACK) return normalized;
  }
  return null;
}

/** Vault IDs are compared as lowercase text in SQL. */
function lowercaseVaultPolicy(policy: VaultPolicy): VaultPolicy {
  return policy.mode === "all"
    ? { mode: "all" }
    : { mode: "selected", vaultIds: [...new Set(policy.vaultIds.map((id) => id.toLowerCase()))] };
}

export async function createAndStartSessionWithOutcome(input: {
  initialAgentLearning?: import("@opengeni/contracts").AgentLearningOverrides | undefined;
  requestedSessionId?: string;
  db: Database;
  bus: EventBus;
  workflowClient: Pick<SessionWorkflowClient, "wakeSessionWorkflow">;
  /** Internal database-only composition seam. The exact session shell and this
   * linkage commit together before its first event/turn can be initialized. */
  beforeCreateCommit?: (tx: Database, sessionId: string) => Promise<void>;
  /** `beforeCreateCommit` rechecks external continuation authority under the
   * organization membership lock; the create takes it up front, before any
   * workspace or session lock, in the same mode the recheck uses (a shared
   * hold is never upgraded). */
  organizationMembershipFence?: "shared" | "exclusive";
  /** Backend-only accepted-work composition. Recheck live caller authority
   * here before capturing; session-shell authorization may have happened in
   * an earlier transaction. Called only for a newly inserted initial turn. */
  captureInitialTurnAuthority?: (tx: Database, sessionId: string, turnId: string) => Promise<void>;
  /** Internal replay identity; the verified caller must also capture authority.
   * Supplying selection metadata alone never grants runtime use. */

  /** The custom workspace model was frozen by an earlier accepted boundary or
   * inherited from an existing session, so retirement must not invalidate it. */
  retainWorkspaceGatewayModel?: boolean;
  /** Provider-neutral successor to retainWorkspaceGatewayModel. */
  retainWorkspaceCustomModel?: boolean;
  /** The selected workspace Gateway product is backed by a mutable custom row,
   * rather than deployment-curated Gateway membership. */
  workspaceGatewayCustomModel?: boolean;
  /** Provider-neutral successor to workspaceGatewayCustomModel. */
  workspaceCustomModel?: boolean;
  accountId: string;
  workspaceId: string;
  visibility?: "user_private" | "workspace_shared";
  /** Internal proof for the built-in meeting summary; see `@opengeni/db` createSession. */
  meetingSummary?: { recordingId: string; ownerSubjectId: string };
  initialMessage: string;
  /** Content-free product surface the create request entered through. */
  surface?: SessionTurnSurface | null;
  /** Funding origin frozen on the initial turn (`BillingOrigin`). */
  billingOrigin?: BillingOrigin | null;
  /**
   * Live product usage counters: a newly created session (never a replay)
   * counts once, and its initial user message once unless deferred.
   */
  metrics?: ProductUsageMetricsSink | null;
  /** Optional content-free child spans; never a lifecycle dependency. */
  startupObservability?: SessionStartObservability | null;
  /**
   * Runs the post-commit live fanout and immediate workflow wake. Defaults to
   * starting them without waiting; the create returns once acceptance commits.
   */
  schedulePostCommit?: (task: () => Promise<void>) => void;
  /** Create the session shell without an initial user event/agent turn. */
  deferInitialTurn?: boolean;
  modelContext?: string | null;
  /** The IANA zone of the person sending the initial message; unresolvable names are ignored. */
  timeZone?: string | null;
  /**
   * Tools the opening context is for, already narrowed to the session's own
   * selection; frozen in the initial turn's metadata (see newSessionOpeningTools).
   */
  openingTools?: readonly string[];
  resources: ResourceRef[];
  skills?: SessionSkill[];
  bundledSkillIds?: import("@opengeni/contracts").BundledSkillId[] | undefined;
  tools: ToolRef[];
  // Public admission always supplies provenance; optional keeps internal
  // callers that predate durable tool-policy provenance source-compatible
  // during the rolling deploy.
  toolPolicy: SessionToolPolicy;
  clientEventId?: string;
  model: string;
  reasoningEffort: Settings["openaiReasoningEffort"];
  /** Session default Fast/standard; mirrored into metadata when set. */
  latencyMode?: "standard" | "priority" | "fast" | "ultrafast";
  /** No person answers during the task; frozen in the session metadata. */
  unattended?: boolean;
  /** The agent (agents.id) the chat starts with, at its current revision. */
  boundAgentId?: string;
  /** Whose agents count for `boundAgentId`, when not the creator (`subjectId`). */
  boundAgentSubjectId?: string;
  /** The organization agent version the chat runs (`sessions.agent_version`). */
  boundOrgAgent?: {
    agentId: string;
    version: number;
    promptVersion: number;
    overrides: Record<string, { agent: unknown; chat: unknown }> | null;
  };
  turnExecutionPolicy: TurnExecutionPolicyV1;
  sandboxBackend: Settings["sandboxBackend"];
  metadata: Record<string, unknown>;
  createdBy?: TurnInitiator;
  createdByContext?: TurnInitiatorContext;
  createdByActor?: Extract<SessionCommandActor, { type: "agent_attempt" }> | null;
  // The rig + frozen active rig version resolved at create (M3). Both null ⇒ a
  // rig-less session (byte-for-byte today's behavior). Frozen here so a later
  // rig promote never moves an existing session's version.
  rigId?: string | null;
  rigVersionId?: string | null;
  // The workspace channel the session is filed under (rail organization only;
  // resolved workspace-scoped by the caller). Null/omitted ⇒ unfiled (inbox).
  channelId?: string | null;
  goal?: GoalSpec | null;
  /** Trusted sensitive-safe automatic title for an agent-created child. The
   * atomic initializer commits the row mutation and `session.title_set`. */
  initialAutomaticTitle?: string | null;
  // Per-session agent persona/system instructions (org-visible metadata, not a
  // secret). Persisted on the session row and composed system-level AFTER the
  // workspace agentInstructions at turn time; never emitted as a timeline event.
  // Null/omitted ⇒ the session carries none.
  instructions?: string | null;
  // Immutable normalized prompt-policy role. This never derives from a
  // workspace membership role; null retains the bounded metadata.role fallback.
  policyRole?: string | null;
  // Validated against the creating grant before this is called.
  firstPartyMcpPermissions?: Permission[] | null;
  // Model-visible first-party tool names. Authorization remains controlled by
  // firstPartyMcpPermissions and the target resource checks.
  firstPartyMcpTools: FirstPartyMcpToolName[];
  // Frozen agent configuration (migration 0559), already resolved and written
  // through to tools/firstPartyMcpTools by the caller. Omitted/null = legacy.
  agentConfig?: ResolvedAgentConfig | null;
  // Vault narrowing for this session (0739), already intersected with the
  // agent configuration's policy. Omitted = no narrowing.
  vaultPolicy?: VaultPolicy;
  // Agent-access scope, opaque end-user label, and typed Memory selector
  // (migration 0427), already resolved against the parent by the caller.
  // Omitted keeps the workspace defaults for internal lifecycle callers.
  agentAccess?: SessionAgentAccess;
  scopeSubjectId?: SessionScopeSubjectId | null;
  memoryScope?: SessionMemoryScope;
  // Encrypted DB rows plus matching safe metadata for create-time per-session
  // MCP servers. Metadata is the only shape emitted in events/responses.
  mcpServers?: CreateSessionMcpServerInput[];
  mcpApprovalPolicies?: Record<string, SessionMcpApprovalPolicy>;
  sessionMcpServers?: SessionMcpServerMetadata[];
  personalConnectionDelegations?: McpPersonalConnectionDelegation[];
  mcpAccountBindings?: McpConnectionAccountBinding[] | null;
  /** The creator's account intent, carried by work that continues the first turn. */
  connectionAccountIntent?: ConnectionAccountIntent | null;
  /** Picked accounts the first message runs without because they stopped working. */
  initialConnectionAccountGaps?: ConnectionAccountGap[];
  initialPersonalResourceAttachmentIntent?: PersonalResourceAttachmentIntent | null;
  xaiProviderAccountAuthoritySnapshot?: XaiProviderAccountAuthoritySnapshotV1;
  claudeProviderAccountAuthoritySnapshot?: ClaudeProviderAccountAuthoritySnapshotV1;
  // The manager session spawning this worker (a worker-signed sessionId claim
  // on the creating grant); null for direct API creates and scheduled runs.
  // When set, the worker's terminal-for-now transitions wake this parent.
  parentSessionId?: string | null;
  // Deployment code_search policy for freezing a new root session's decision.
  // Omitted falls back to the policy the process installed at boot.
  codeSearchDeploymentPolicy?: CodeSearchDeploymentPolicy;
  // Workspace-scoped CREATE idempotency key. When present, a double-fire with
  // the same key (sequential retry OR concurrent race) collapses to a single
  // session. Every caller repairs or re-delivers the winner's one atomic start;
  // the durable initializer prevents duplicate events or turns.
  createIdempotencyKey?: string | null;
  // Exact explicit installed-Skill selection. The database stores this only as
  // keyed-create identity; runtime behavior comes from the frozen Skill content.
  selectedInstalledSkillIds?: string[];
  // The shared-sandbox group this session's box joins (addendum 05 §D). Null/
  // omitted ⇒ a singleton group (the new row's own id, today's 1:1 behavior); a
  // shared/{groupId} spawn passes the resolved group so both run in ONE box.
  sandboxGroupId?: string | null;
  // The OS axis of the session's box (sessions.sandbox_os). Omitted ⇒ the
  // "linux" default; set only for a machine-targeted top-level create, where the
  // targeted machine's enrollment OS is threaded in so the row + resume path +
  // OS-labeling surfaces honestly reflect the machine.
  sandboxOs?: Session["sandboxOs"];
  /** "large": the session's box is the larger size. Omitted: standard. */
  sandboxSize?: Session["sandboxSize"];
  // Create-time machine targeting (A-2a, RACE-FREE): the enrolled machine (a
  // sandbox id) to run this session on. When set, target liveness is preflighted
  // before insertion, then the active-sandbox pointer is authority-checked and
  // seeded (epoch-fenced) in the SAME transaction as the session row. The FIRST
  // turn therefore routes to the chosen machine, while an invalid/unowned/offline
  // target fails the create (422) without leaving a queued session shell.
  // `workingDir` (optional) is the path/cwd base the chosen machine runs under,
  // seeded alongside the pointer through the epoch-fenced CAS.
  seedTargetSandbox?: {
    sandboxId: string;
    settings: Settings;
    workingDir?: string | null;
    resourceSubjectId?: string | null;
  } | null;
  // Exact actor-private pre-session draft represented by this create. The
  // initializer consumes it only after the first durable runnable unit commits.
  consumeNewSessionDraft?: {
    subjectId: string;
    expectedRevision: number;
    expectedSnapshot: NewSessionDraftSnapshot;
    acceptedSelection: {
      channelId: string | null;
      targetSandboxId: string | null;
      workingDir: string | null;
    };
  } | null;
  rememberNewSessionSelection?: {
    subjectId: string;
    acceptedSelection: {
      channelId: string | null;
      targetSandboxId: string | null;
      workingDir: string | null;
    };
  } | null;
  // A child may lower its inherited nested-agent depth limit freely; increases
  // are authorized by the caller's workspace:admin grant and checked again by
  // the database admission transaction.
  maxNestedAgentDepthOverride?: number | null;
  allowNestedAgentDepthIncrease?: boolean;
  subjectId?: string | null;
}): Promise<CreateSessionOutcome> {
  const frozenBundledSkillIds = bundledSkillSelectionForAgentConfig(
    input.bundledSkillIds,
    input.agentConfig,
  );
  if (frozenBundledSkillIds !== input.bundledSkillIds) {
    input = { ...input, bundledSkillIds: frozenBundledSkillIds };
  }
  const sessionMetadata = metadataWithTurnExecutionPolicyV1(
    {
      ...input.metadata,
      model: input.model,
      reasoningEffort: input.reasoningEffort,
      ...(input.latencyMode !== undefined ? { latencyMode: input.latencyMode } : {}),
    },
    input.turnExecutionPolicy,
  );
  const frozenCreatedByContext = freezeAgentChildAutomaticTitleInCreatorContext(
    input.createdByContext,
    input.initialAutomaticTitle,
  );
  const requiresActiveWorkspaceCustomModel =
    (input.workspaceCustomModel === true || input.workspaceGatewayCustomModel === true) &&
    input.retainWorkspaceCustomModel !== true &&
    input.retainWorkspaceGatewayModel !== true;
  const seedTargetForNewSession = input.seedTargetSandbox ?? null;
  const preflightTarget = seedTargetForNewSession
    ? await preflightCreateTimeSandboxTarget(
        {
          db: input.db,
          settings: seedTargetForNewSession.settings,
          bus: input.bus,
        },
        {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          ...(seedTargetForNewSession.resourceSubjectId
            ? { subjectId: seedTargetForNewSession.resourceSubjectId }
            : {}),
        },
        seedTargetForNewSession.sandboxId,
        seedTargetForNewSession.workingDir ?? null,
      )
    : null;
  // A known machine that is merely offline is refused in words a person can
  // act on, naming the machine (typed, so clients can word it themselves).
  const targetMachineOffline =
    preflightTarget && !preflightTarget.ok && preflightTarget.offlineMachineName
      ? new SessionTargetMachineOfflineError(
          seedTargetForNewSession!.sandboxId,
          preflightTarget.offlineMachineName,
        )
      : null;
  const targetPreflightFailureMessage =
    preflightTarget && !preflightTarget.ok
      ? (targetMachineOffline?.message ??
        `cannot target sandbox ${seedTargetForNewSession!.sandboxId}: ${preflightTarget.reason}`)
      : null;
  let targetSeededBeforeCreateCommit = false;
  const beforeCreateCommit =
    requiresActiveWorkspaceCustomModel ||
    input.beforeCreateCommit ||
    preflightTarget ||
    targetPreflightFailureMessage
      ? async (tx: Database, sessionId: string, context?: { created: boolean }): Promise<void> => {
          // A committed keyed replay already crossed this fence when its shell
          // was first accepted. Revalidate only the transaction inserting a new
          // session, while still running caller linkage on every replay.
          if (targetPreflightFailureMessage && context?.created !== false) {
            throw new HTTPException(422, {
              message: targetPreflightFailureMessage,
              ...(targetMachineOffline ? { cause: targetMachineOffline } : {}),
            });
          }
          if (requiresActiveWorkspaceCustomModel && context?.created !== false) {
            const reference: WorkspaceCustomModelReference =
              input.turnExecutionPolicy.providerId === ORGANIZATION_AZURE_OPENAI_PROVIDER_ID ||
              input.turnExecutionPolicy.providerId === ORGANIZATION_OPENAI_PROVIDER_ID
                ? {
                    scope: "organization",
                    providerKind:
                      input.turnExecutionPolicy.providerId === ORGANIZATION_OPENAI_PROVIDER_ID
                        ? "openai"
                        : "azure_openai",
                    upstreamModelId: input.turnExecutionPolicy.upstreamModelId,
                  }
                : {
                    // The canonical Claude subscription provider admits like
                    // the organization list (its admission reads every
                    // connection serving the workspace).
                    scope:
                      input.turnExecutionPolicy.providerId.startsWith("organization-") ||
                      input.turnExecutionPolicy.providerId === CLAUDE_SUBSCRIPTION_PROVIDER_ID
                        ? ("organization" as const)
                        : ("workspace" as const),
                    providerKind:
                      (isClaudeSubscriptionProviderId(input.turnExecutionPolicy.providerId)
                        ? ("claude_subscription" as const)
                        : CLAUDE_CONNECTION_KINDS.find(
                            (kind) =>
                              claudeProviderId(kind) === input.turnExecutionPolicy.providerId ||
                              claudeProviderId(kind, "workspace") ===
                                input.turnExecutionPolicy.providerId,
                          )) ??
                      (input.turnExecutionPolicy.providerId.includes("openrouter")
                        ? ("openrouter" as const)
                        : input.turnExecutionPolicy.providerId.endsWith("-opper")
                          ? ("opper" as const)
                          : ("vercel_gateway" as const)),
                    upstreamModelId: input.turnExecutionPolicy.upstreamModelId,
                  };
            const active = await lockActiveCustomModelForAdmission(tx, {
              accountId: input.accountId,
              workspaceId: input.workspaceId,
              reference,
              claudeAuthority: { sessionId },
            });
            if (!active) {
              throw modelUnavailableHttpException(input.model);
            }
          }
          if (preflightTarget?.ok && context?.created !== false) {
            const seeded = await setActiveSandbox(tx, {
              accountId: input.accountId,
              workspaceId: input.workspaceId,
              sessionId,
              targetSandboxId: preflightTarget.targetSandboxId,
              expectedEpoch: 0,
              ...(seedTargetForNewSession?.resourceSubjectId
                ? { subjectId: seedTargetForNewSession.resourceSubjectId }
                : {}),
              workingDir: preflightTarget.workingDir,
            });
            if (!seeded.swapped) {
              throw new HTTPException(422, {
                message: `cannot target sandbox ${seedTargetForNewSession!.sandboxId}: target authority changed during session creation`,
              });
            }
            targetSeededBeforeCreateCommit = true;
          }
          await input.beforeCreateCommit?.(tx, sessionId);
        }
      : undefined;
  // Keyed creation is intentionally handled only by the database admission
  // transaction below. Its workspace/key lock replays either the successful
  // session or the committed denial atomically; an application-side lookup
  // cannot serialize those two source tables against an older writer.
  if (input.createIdempotencyKey) {
    const keyedResult = await measureSessionStartPhase(
      input.startupObservability,
      "shell_insert",
      () =>
        createSessionWithIdempotencyKeyResult(input.db, {
          ...(input.requestedSessionId ? { requestedSessionId: input.requestedSessionId } : {}),
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          visibility: input.visibility ?? "workspace_shared",
          ...(input.meetingSummary ? { meetingSummary: input.meetingSummary } : {}),
          initialMessage: input.initialMessage,
          initialModelContext: input.modelContext ?? null,
          resources: input.resources,
          skills: input.skills ?? [],
          bundledSkillIds: input.bundledSkillIds,
          tools: input.tools,
          toolPolicy: input.toolPolicy,
          metadata: sessionMetadata,
          initialAgentLearning: input.initialAgentLearning,

          ...(input.createdBy ? { createdBy: input.createdBy } : {}),
          ...(frozenCreatedByContext ? { createdByContext: frozenCreatedByContext } : {}),
          createdByActor: input.createdByActor ?? null,
          model: input.model,
          reasoningEffort: input.reasoningEffort,
          latencyMode: input.latencyMode ?? "standard",
          sandboxBackend: input.sandboxBackend,
          rigId: input.rigId ?? null,
          rigVersionId: input.rigVersionId ?? null,
          channelId: input.channelId ?? null,
          firstPartyMcpPermissions: input.firstPartyMcpPermissions ?? null,
          firstPartyMcpTools: input.firstPartyMcpTools,
          ...(input.agentConfig !== undefined ? { agentConfig: input.agentConfig } : {}),
          instructions: input.instructions ?? null,
          ...(input.boundAgentId
            ? {
                agent: {
                  id: input.boundAgentId,
                  ...(input.boundAgentSubjectId ? { subjectId: input.boundAgentSubjectId } : {}),
                },
              }
            : {}),
          ...(input.boundOrgAgent ? { orgAgent: input.boundOrgAgent } : {}),
          ...(input.unattended ? { unattended: true } : {}),
          ...(input.vaultPolicy ? { vaultPolicy: input.vaultPolicy } : {}),
          policyRole: input.policyRole ?? null,
          ...(input.agentAccess ? { agentAccess: input.agentAccess } : {}),
          ...(input.scopeSubjectId !== undefined ? { scopeSubjectId: input.scopeSubjectId } : {}),
          ...(input.memoryScope ? { memoryScope: input.memoryScope } : {}),
          parentSessionId: input.parentSessionId ?? null,
          createIdempotencyKey: input.createIdempotencyKey!,
          selectedInstalledSkillIds: input.selectedInstalledSkillIds ?? [],
          sandboxGroupId: input.sandboxGroupId ?? null,
          ...(input.sandboxOs ? { sandboxOs: input.sandboxOs } : {}),
          ...(input.sandboxSize ? { sandboxSize: input.sandboxSize } : {}),
          mcpServers: input.mcpServers ?? [],
          mcpApprovalPolicies: input.mcpApprovalPolicies ?? {},
          personalConnectionDelegations: input.personalConnectionDelegations ?? [],
          mcpAccountBindings: input.mcpAccountBindings ?? null,
          connectionAccountIntent: input.connectionAccountIntent ?? null,
          initialPersonalResourceAttachmentIntent:
            input.initialPersonalResourceAttachmentIntent ?? null,
          ...(input.xaiProviderAccountAuthoritySnapshot
            ? {
                initialXaiProviderAccountAuthoritySnapshot:
                  input.xaiProviderAccountAuthoritySnapshot,
              }
            : {}),
          ...(input.claudeProviderAccountAuthoritySnapshot
            ? {
                initialClaudeProviderAccountAuthoritySnapshot:
                  input.claudeProviderAccountAuthoritySnapshot,
              }
            : {}),
          maxNestedAgentDepthOverride: input.maxNestedAgentDepthOverride ?? null,
          allowNestedAgentDepthIncrease: input.allowNestedAgentDepthIncrease ?? false,
          subjectId: input.subjectId ?? null,
          ...(beforeCreateCommit ? { beforeCreateCommit } : {}),
          ...(input.organizationMembershipFence
            ? { organizationMembershipFence: input.organizationMembershipFence }
            : {}),
        }),
    ).catch((error: unknown) => {
      throw repositoryRemovedHttpError(error);
    });
    if (keyedResult.denied) {
      throw new SessionSpawnDeniedError(SessionSpawnDenial.parse(keyedResult.denial));
    }
    const { session: keyed, created } = keyedResult;
    if (!created) {
      const persistedPolicy = readTurnExecutionPolicyV1(keyed.metadata);
      const finished = await finishCreatedSessionShell(
        keyed.temporalWorkflowId
          ? {
              ...input,
              seedTargetSandbox: null,
              ...(persistedPolicy.kind === "valid"
                ? { turnExecutionPolicy: persistedPolicy.policy }
                : {}),
            }
          : {
              ...input,
              ...(persistedPolicy.kind === "valid"
                ? { turnExecutionPolicy: persistedPolicy.policy }
                : {}),
            },
        keyed,
        "keyed",
      );
      return {
        session: finished.session,
        outcome: finished.changed ? "repaired" : "replayed",
        replay: !finished.changed,
        changed: finished.changed,
      };
    }
    // A keyed shell whose start fails for an unknown reason stays durable: a
    // retry with the same key repairs it with the parameters it was first
    // accepted with. A start the server refused is discarded instead.
    const finished = await finishCreatedSessionShell(
      targetSeededBeforeCreateCommit ? { ...input, seedTargetSandbox: null } : input,
      keyed,
      "keyed",
    );
    recordCreatedSessionUsage(input);
    return {
      session: finished.session,
      outcome: "created",
      replay: false,
      changed: true,
    };
  }
  let session: Session;
  try {
    session = await measureSessionStartPhase(input.startupObservability, "shell_insert", () =>
      createSession(input.db, {
        ...(input.requestedSessionId ? { requestedSessionId: input.requestedSessionId } : {}),
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        visibility: input.visibility ?? "workspace_shared",
        ...(input.meetingSummary ? { meetingSummary: input.meetingSummary } : {}),
        initialMessage: input.initialMessage,
        initialModelContext: input.modelContext ?? null,
        resources: input.resources,
        skills: input.skills ?? [],
        bundledSkillIds: input.bundledSkillIds,
        tools: input.tools,
        toolPolicy: input.toolPolicy,
        metadata: sessionMetadata,
        initialAgentLearning: input.initialAgentLearning,
        ...(input.createdBy ? { createdBy: input.createdBy } : {}),

        ...(frozenCreatedByContext ? { createdByContext: frozenCreatedByContext } : {}),
        createdByActor: input.createdByActor ?? null,
        model: input.model,
        reasoningEffort: input.reasoningEffort,
        latencyMode: input.latencyMode ?? "standard",
        sandboxBackend: input.sandboxBackend,
        rigId: input.rigId ?? null,
        rigVersionId: input.rigVersionId ?? null,
        channelId: input.channelId ?? null,
        firstPartyMcpPermissions: input.firstPartyMcpPermissions ?? null,
        firstPartyMcpTools: input.firstPartyMcpTools,
        ...(input.agentConfig !== undefined ? { agentConfig: input.agentConfig } : {}),
        instructions: input.instructions ?? null,
        ...(input.boundAgentId
          ? {
              agent: {
                id: input.boundAgentId,
                ...(input.boundAgentSubjectId ? { subjectId: input.boundAgentSubjectId } : {}),
              },
            }
          : {}),
        ...(input.boundOrgAgent ? { orgAgent: input.boundOrgAgent } : {}),
        ...(input.unattended ? { unattended: true } : {}),
        ...(input.vaultPolicy ? { vaultPolicy: input.vaultPolicy } : {}),
        policyRole: input.policyRole ?? null,
        ...(input.agentAccess ? { agentAccess: input.agentAccess } : {}),
        ...(input.scopeSubjectId !== undefined ? { scopeSubjectId: input.scopeSubjectId } : {}),
        ...(input.memoryScope ? { memoryScope: input.memoryScope } : {}),
        parentSessionId: input.parentSessionId ?? null,
        ...(input.codeSearchDeploymentPolicy
          ? { codeSearchDeploymentPolicy: input.codeSearchDeploymentPolicy }
          : {}),
        sandboxGroupId: input.sandboxGroupId ?? null,
        ...(input.sandboxOs ? { sandboxOs: input.sandboxOs } : {}),
        ...(input.sandboxSize ? { sandboxSize: input.sandboxSize } : {}),
        mcpServers: input.mcpServers ?? [],
        mcpApprovalPolicies: input.mcpApprovalPolicies ?? {},
        personalConnectionDelegations: input.personalConnectionDelegations ?? [],
        mcpAccountBindings: input.mcpAccountBindings ?? null,
        connectionAccountIntent: input.connectionAccountIntent ?? null,
        initialPersonalResourceAttachmentIntent:
          input.initialPersonalResourceAttachmentIntent ?? null,
        ...(input.xaiProviderAccountAuthoritySnapshot
          ? {
              initialXaiProviderAccountAuthoritySnapshot: input.xaiProviderAccountAuthoritySnapshot,
            }
          : {}),
        ...(input.claudeProviderAccountAuthoritySnapshot
          ? {
              initialClaudeProviderAccountAuthoritySnapshot:
                input.claudeProviderAccountAuthoritySnapshot,
            }
          : {}),
        maxNestedAgentDepthOverride: input.maxNestedAgentDepthOverride ?? null,
        allowNestedAgentDepthIncrease: input.allowNestedAgentDepthIncrease ?? false,
        subjectId: input.subjectId ?? null,
        ...(beforeCreateCommit ? { beforeCreateCommit } : {}),
        ...(input.organizationMembershipFence
          ? { organizationMembershipFence: input.organizationMembershipFence }
          : {}),
      }),
    );
  } catch (error) {
    if (error instanceof SessionSpawnDeniedDbError) {
      throw new SessionSpawnDeniedError(SessionSpawnDenial.parse(error.denial));
    }
    throw repositoryRemovedHttpError(error);
  }
  const finished = await finishCreatedSessionShell(
    targetSeededBeforeCreateCommit ? { ...input, seedTargetSandbox: null } : input,
    session,
    "unkeyed",
  );
  recordCreatedSessionUsage(input);
  return {
    session: finished.session,
    outcome: "created",
    replay: false,
    changed: true,
  };
}

/**
 * Start a committed shell, discarding it when the start fails before the first
 * event or turn commits and the caller could not resume it: always for an
 * unkeyed shell, and for a keyed shell when the server refused the start (the
 * request is answered with a 4xx). A refused start would only be refused again,
 * so a keyed retry recreates the session and gets the same answer, and a
 * corrected request may reuse its requested session id. A keyed shell whose
 * start failed for any other reason stays for its retry to repair. A shell that
 * did initialize (including an outcome-unknown commit) is kept.
 */
async function finishCreatedSessionShell(
  input: Parameters<typeof finishStartSession>[0],
  session: Session,
  key: "keyed" | "unkeyed",
): Promise<Awaited<ReturnType<typeof finishStartSession>>> {
  try {
    return await finishStartSession(input, session);
  } catch (error) {
    if (key === "keyed" && !sessionStartRefused(error)) throw error;
    try {
      await discardUninitializedSessionShell(input.db, {
        accountId: session.accountId,
        workspaceId: session.workspaceId,
        sessionId: session.id,
        discardKeyed: key === "keyed",
      });
    } catch {
      // The original start failure is the actionable error; a shell that
      // cannot be discarded now is no worse than before this cleanup ran.
    }
    throw error;
  }
}

/**
 * A start failure that is a definite decision rather than an outage: an HTTP
 * 4xx, or a typed refusal `createSessionForRequest` answers with one. Its
 * initializer transaction rolled back, so nothing of the start committed.
 */
function sessionStartRefused(error: unknown): boolean {
  return (
    (error instanceof HTTPException && error.status >= 400 && error.status < 500) ||
    error instanceof PersonalResourceAttachmentAcceptanceError ||
    error instanceof AgentCommandAuthorityError ||
    error instanceof NewSessionDraftConflictError
  );
}

function recordCreatedSessionUsage(input: {
  metrics?: ProductUsageMetricsSink | null;
  surface?: SessionTurnSurface | null;
  createdBy?: TurnInitiator;
  parentSessionId?: string | null;
  deferInitialTurn?: boolean;
}): void {
  recordSessionCreated(input.metrics, {
    surface: input.surface,
    createdByKind: input.createdBy?.kind ?? "service",
    parentSessionId: input.parentSessionId,
  });
  if (!input.deferInitialTurn) {
    recordUserMessageAccepted(input.metrics, { surface: input.surface });
  }
}

/** Backward-compatible entity-returning create path used by existing callers. */
export async function createAndStartSession(
  input: Parameters<typeof createAndStartSessionWithOutcome>[0],
): Promise<CreateSessionResponse> {
  return (await createAndStartSessionWithOutcome(input)).session;
}

/**
 * Complete or repair the post-insert half of {@link createAndStartSession}.
 * All durable initial state is installed by one idempotent transaction; every
 * caller may then advance and deliver the coalesced wake revision without
 * duplicating the goal, events, or first turn.
 */
async function finishStartSession(
  input: {
    db: Database;
    bus: EventBus;
    workflowClient: Pick<SessionWorkflowClient, "wakeSessionWorkflow">;
    startupObservability?: SessionStartObservability | null;
    schedulePostCommit?: (task: () => Promise<void>) => void;
    initialMessage: string;
    captureInitialTurnAuthority?: (
      tx: Database,
      sessionId: string,
      turnId: string,
    ) => Promise<void>;
    deferInitialTurn?: boolean;
    surface?: SessionTurnSurface | null;
    billingOrigin?: BillingOrigin | null;
    modelContext?: string | null;
    timeZone?: string | null;
    openingTools?: readonly string[];
    initialConnectionAccountGaps?: ConnectionAccountGap[];
    resources: ResourceRef[];
    tools: ToolRef[];
    toolPolicy: SessionToolPolicy;
    clientEventId?: string;
    model: string;
    reasoningEffort: Settings["openaiReasoningEffort"];
    turnExecutionPolicy: TurnExecutionPolicyV1;
    sandboxBackend: Settings["sandboxBackend"];
    goal?: GoalSpec | null;
    initialAutomaticTitle?: string | null;
    sessionMcpServers?: SessionMcpServerMetadata[];
    seedTargetSandbox?: {
      sandboxId: string;
      settings: Settings;
      workingDir?: string | null;
      resourceSubjectId?: string | null;
    } | null;
    consumeNewSessionDraft?: {
      subjectId: string;
      expectedRevision: number;
      expectedSnapshot: NewSessionDraftSnapshot;
      acceptedSelection: {
        channelId: string | null;
        targetSandboxId: string | null;
        workingDir: string | null;
      };
    } | null;
    rememberNewSessionSelection?: {
      subjectId: string;
      acceptedSelection: {
        channelId: string | null;
        targetSandboxId: string | null;
        workingDir: string | null;
      };
    } | null;
  },
  session: Session,
): Promise<{ session: CreateSessionResponse; changed: boolean }> {
  // Create-time machine targeting (A-2a): seed the active-sandbox pointer BEFORE
  // the atomic initial turn transaction, so the FIRST turn routes to the chosen
  // machine. Home backend and active route are independent: a backend:none
  // session has no managed home but may still attach a valid Connected Machine.
  // swapActiveSandbox does
  // the same ownership+liveness validation as the live swap; an invalid/unowned/
  // offline target FAILS the create (422) — never a silent fall-back to the box.
  if (input.seedTargetSandbox) {
    const ctx: FleetContext = {
      accountId: session.accountId,
      workspaceId: session.workspaceId,
      sessionId: session.id,
      sessionBackend: session.sandboxBackend,
      sessionGroupId: session.sandboxGroupId,
      ...(input.seedTargetSandbox.resourceSubjectId
        ? { subjectId: input.seedTargetSandbox.resourceSubjectId }
        : {}),
    };
    const seeded = await swapActiveSandbox(
      {
        db: input.db,
        settings: input.seedTargetSandbox.settings,
        bus: input.bus,
      },
      ctx,
      input.seedTargetSandbox.sandboxId,
      // The working dir is committed in the SAME epoch-fenced CAS that seeds the
      // pointer, so the first turn routes to the machine AND lands in working_dir.
      input.seedTargetSandbox.workingDir ?? null,
    );
    if (!seeded.swapped) {
      throw new HTTPException(422, {
        message: `cannot target sandbox ${input.seedTargetSandbox.sandboxId}: ${seeded.reason ?? "target is not attachable"}`,
      });
    }
  }
  const initialTimeZone = normalizeMessageTimeZone(input.timeZone);
  const started = await measureSessionStartPhase(input.startupObservability, "initialize", () =>
    initializeSessionStartAtomically(input.db, {
      accountId: session.accountId,
      workspaceId: session.workspaceId,
      sessionId: session.id,
      ...(input.captureInitialTurnAuthority
        ? {
            captureInitialTurnAuthority: (tx: Database, turnId: string) =>
              input.captureInitialTurnAuthority!(tx, session.id, turnId),
          }
        : {}),
      ...(input.clientEventId ? { clientEventId: input.clientEventId } : {}),
      reasoningEffortFallback: input.reasoningEffort,
      turnExecutionPolicy: input.turnExecutionPolicy,
      ...(initialTimeZone ? { initialTimeZone } : {}),
      ...(input.openingTools?.length ? { initialOpeningTools: [...input.openingTools] } : {}),
      ...(input.initialConnectionAccountGaps?.length
        ? { initialConnectionAccountGaps: input.initialConnectionAccountGaps }
        : {}),
      surface: input.surface ?? null,
      billingOrigin: input.billingOrigin ?? null,
      createdEventPayload: {
        toolPolicy: input.toolPolicy,
        ...(input.sessionMcpServers?.length ? { mcpServers: input.sessionMcpServers } : {}),
      },
      goal: input.goal
        ? {
            text: input.goal.text,
            ...(input.goal.successCriteria !== undefined
              ? { successCriteria: input.goal.successCriteria }
              : {}),
            ...(input.goal.rootConstraints !== undefined
              ? { rootConstraints: input.goal.rootConstraints }
              : {}),
            ...(input.goal.reportRequirements !== undefined
              ? { reportRequirements: input.goal.reportRequirements }
              : {}),
            ...(input.goal.maxAutoContinuations !== undefined
              ? { maxAutoContinuations: input.goal.maxAutoContinuations }
              : {}),
            ...(input.goal.mutationPolicy !== undefined
              ? { mutationPolicy: input.goal.mutationPolicy }
              : {}),
          }
        : null,
      initialAutomaticTitle: initialAutomaticTitleForSessionStart(
        session,
        input.initialAutomaticTitle,
      ),
      consumeNewSessionDraft: input.consumeNewSessionDraft ?? null,
      rememberNewSessionSelection: input.rememberNewSessionSelection ?? null,
      deferInitialTurn: input.deferInitialTurn === true,
    }),
  );
  // Initialization committed the initial turn, events and wake outbox together:
  // that commit is the acceptance. Live fanout and the immediate workflow wake
  // only shorten propagation; durable replay and the wake outbox recover them.
  // Start both before the response read, so start latency is unchanged, but
  // never wait on them: a stalled Temporal or NATS delays the run, not the caller.
  scheduleSessionStartPostCommit(input, session, {
    events: started.events,
    temporalWorkflowId: started.temporalWorkflowId,
    wakeRevision: started.workflowWakeRevision,
  });
  const persisted = await measureSessionStartPhase(
    input.startupObservability,
    "session_reload",
    () => requireSession(input.db, session.workspaceId, session.id),
  );
  const initialTurnId =
    started.turn?.id ??
    (await listSessionTurns(input.db, session.workspaceId, session.id, 1))[0]?.id ??
    null;
  return {
    session: { ...persisted, initialTurnId },
    changed: started.changed,
  };
}

/**
 * Deliver a committed session start's live events and immediate workflow wake
 * after the request returns. Both are replayable: SSE replays the event log and
 * the wake outbox keeps the revision until the worker claims the turn, so a
 * failure here is logged, never returned to a caller whose work was accepted.
 */
function scheduleSessionStartPostCommit(
  input: {
    bus: EventBus;
    workflowClient: Pick<SessionWorkflowClient, "wakeSessionWorkflow">;
    startupObservability?: SessionStartObservability | null;
    schedulePostCommit?: (task: () => Promise<void>) => void;
  },
  session: Pick<Session, "accountId" | "workspaceId" | "id">,
  started: {
    events: SessionEvent[];
    temporalWorkflowId: string;
    wakeRevision: number | null;
  },
): void {
  const { wakeRevision } = started;
  if (started.events.length === 0 && wakeRevision === null) return;
  const task = async () => {
    await Promise.all([
      (async () => {
        if (started.events.length === 0) return;
        try {
          await measureSessionStartPhase(input.startupObservability, "event_fanout", () =>
            publishDurableSessionEvents(input.bus, session.workspaceId, session.id, started.events),
          );
        } catch {
          console.warn("[sessions] start event fanout failed; durable rows remain replayable", {
            errorClass: "PromptEventFanoutOperationError",
            errorCode: "session_start_event_fanout_failed",
            origin: "core",
          });
        }
      })(),
      (async () => {
        if (wakeRevision === null) return;
        try {
          await measureSessionStartPhase(input.startupObservability, "workflow_wake", () =>
            input.workflowClient.wakeSessionWorkflow({
              accountId: session.accountId,
              workspaceId: session.workspaceId,
              sessionId: session.id,
              workflowId: started.temporalWorkflowId,
              wakeRevision,
            }),
          );
        } catch {
          console.warn("[sessions] start workflow wake failed; durable outbox will retry", {
            errorClass: "WorkflowWakeOperationError",
            errorCode: "session_workflow_wake_failed",
            origin: "core",
          });
        }
      })(),
    ]);
  };
  const schedulePostCommit =
    input.schedulePostCommit ??
    ((pending: () => Promise<void>) => {
      void pending();
    });
  try {
    schedulePostCommit(task);
  } catch {
    console.warn("[sessions] start post-commit scheduling failed; durable recovery remains", {
      errorClass: "PromptPostCommitScheduleError",
      errorCode: "session_start_post_commit_schedule_failed",
      origin: "core",
    });
  }
}

export function workflowIdForSession(sessionId: string): string {
  return `session-${sessionId}`;
}

/**
 * The one 422 for a model that is not selectable in the live catalog (retired,
 * removed, or never offered). The message keeps its historical text; the typed
 * cause lets the API envelope add `details.code: "model_unavailable"` so
 * clients can ask for another model instead of offering a futile retry.
 */
export function modelUnavailableHttpException(model: string): HTTPException {
  const cause = new ModelUnavailableError(model);
  return new HTTPException(422, { message: cause.message, cause });
}

/**
 * Reject an explicit model that the host does not expose. The set of usable
 * models is the union surfaced by `configuredAllowedModels` (the built-in
 * provider's allow-list plus every registry provider's ids); a `model` outside
 * it cannot be resolved to a provider at run time, so we fail the request at
 * the API edge with 422 rather than enqueuing a turn the worker can't honor.
 *
 * `model` is the effective value selected by the caller's boundary. Top-level
 * omission resolves the new-chat default (`resolveDefaultSessionModel`);
 * child-session omission inherits the worker-signed calling turn before
 * reaching this helper. Centralized here
 * so every model-carrying choke point
 * (create-session, user-message/turn-accept, queued-turn update, and
 * scheduled-task agentConfig — a scheduled task is a session the worker runs
 * later) and the MCP surfaces that share them validate identically and cannot
 * drift.
 */
export function canonicalConfiguredModel(
  settings: Settings,
  model: string | null | undefined,
): string | null | undefined {
  if (model === null || model === undefined) {
    return model;
  }
  const canonicalModel = canonicalizeConfiguredModelId(settings, model);
  if (canonicalModel.startsWith("antigravity/")) {
    // One level's id, as earlier releases stored it, names its family's model.
    if (antigravitySubscriptionOffersModel(settings, canonicalModel))
      return antigravityProductModelId(canonicalModel);
    throw modelUnavailableHttpException(model);
  }
  if (
    canonicalModel.startsWith(CODEX_MODEL_ID_PREFIX) &&
    settings.resolvedCodexModelsJson !== undefined
  ) {
    if (
      settings.codexSubscriptionEnabled &&
      configuredAllowedModels(withCodexCatalogProvider(settings)).includes(canonicalModel)
    ) {
      return canonicalModel;
    }
    throw modelUnavailableHttpException(model);
  }
  if (configuredAllowedModels(settings).includes(canonicalModel)) {
    return canonicalModel;
  }
  // Codex subscription models (codex/<slug>) are injected per-workspace by the
  // worker overlay at turn time, so they are never in the deployment-global
  // allow-list. Accept them at the edge when the feature is enabled — the picker
  // only surfaces them for a connected workspace, and the worker enforces the
  // actual connection (an unconnected workspace fails the turn with a clear
  // "no Codex subscription connected" error rather than a misleading 422 here).
  if (settings.codexSubscriptionEnabled && canonicalModel.startsWith(CODEX_MODEL_ID_PREFIX)) {
    return canonicalModel;
  }
  // SuperGrok subscription models are also discovered per workspace rather
  // than stored in the deployment-global allow-list. Connection availability
  // is enforced by the workspace policy and worker; this edge guard only needs
  // to admit the product-model namespace when the feature is enabled.
  if (
    settings.supergrokSubscriptionEnabled &&
    canonicalModel.startsWith(XAI_SUBSCRIPTION_MODEL_ID_PREFIX)
  ) {
    return canonicalModel;
  }
  throw modelUnavailableHttpException(model);
}

export function assertConfiguredModel(settings: Settings, model: string | null | undefined): void {
  canonicalConfiguredModel(settings, model);
}

/** These routes need the exact turn's frozen personal authority, not a
 * workspace-level prediction made before the message transaction. */
function requiresAcceptedSubscriptionFunding(model: string): boolean {
  return model.startsWith(CODEX_MODEL_ID_PREFIX) || model.startsWith("antigravity/");
}

/**
 * True when running `productModelId` on this session must first convert its
 * Codex remote_v2 context to portable form. Any model may run on any session:
 * the worker rebuilds portable context from stored history before the first
 * non-Codex turn and keeps the session portable from then on.
 */
export function sessionNeedsPortableModelSwitch(
  session: Pick<Session, "codexCompactionMode">,
  productModelId: string | null | undefined,
): boolean {
  if (productModelId === null || productModelId === undefined) return false;
  if (session.codexCompactionMode !== "remote_v2") return false;
  return !isCodexBilledModel(productModelId);
}

/**
 * Reject a model the WORKSPACE's model policy blocks, at the same choke points
 * as assertConfiguredModel — a 422 at the edge instead of a queued turn the
 * worker's authoritative post-resolution gate would fail. `model` is the
 * EFFECTIVE value the caller is about to persist: pass the explicit value at
 * message/turn-update/scheduled-task edges (omitted inherits an
 * already-validated stored default), but at session CREATION pass the
 * effective model: an omitted model stamps the resolved default onto the
 * session, and under a restricted policy that default may be exactly the
 * provider the policy exists to block.
 */
export async function assertWorkspaceModelPolicyAllows(
  db: Database,
  settings: Settings,
  workspaceId: string,
  model: string | null | undefined,
): Promise<void> {
  if (model === null || model === undefined) {
    return;
  }
  const canonicalModel = canonicalConfiguredModel(settings, model);
  if (canonicalModel === null || canonicalModel === undefined) {
    return;
  }
  const policy = await getWorkspaceModelPolicy(db, workspaceId);
  if (!policy) {
    return;
  }
  const providerId = policyProviderIdForModel(settings, canonicalModel);
  const verdict = evaluateWorkspaceModelPolicy(policy, {
    providerId,
    modelId: canonicalModel,
    chargesCredits: policyChargesCreditsForModel(settings, canonicalModel),
    predecessorModelIds: () => policyPredecessorIdsForModel(settings, canonicalModel),
  });
  if (!verdict.allowed) {
    const message =
      verdict.reason === "credits"
        ? `model "${canonicalModel}" uses credits, which are turned off in this workspace. Choose a model paid by a subscription or API key, or ask a workspace admin to turn credits back on`
        : verdict.reason === "provider"
          ? `model "${canonicalModel}" is not allowed by this workspace's model policy: provider "${providerId}" is not in the allowed providers`
          : `model "${canonicalModel}" is not allowed by this workspace's model policy`;
    // Typed, so a refused new chat can say which rule in words a person reads.
    throw new HTTPException(422, {
      message,
      cause: new ModelPolicyRefusedError(canonicalModel, verdict.reason, message),
    });
  }
}

export async function requireQueuedTurnForApi(
  db: Database,
  workspaceId: string,
  sessionId: string,
  turnId: string,
): Promise<SessionTurn> {
  const turn = await getSessionTurn(db, workspaceId, turnId);
  if (!turn || turn.sessionId !== sessionId) {
    throw new HTTPException(404, { message: "session turn not found" });
  }
  if (turn.status !== "queued") {
    throw new HTTPException(409, {
      message: `turn is ${turn.status}; only queued turns can be changed`,
    });
  }
  return turn;
}

/**
 * Appends a `user.message` to an existing session and enqueues the resulting
 * turn, merging requested resources/tools into the session and waking the
 * workflow. Shared by the public events route and the first-party MCP
 * `session_queue_message` tool so the two surfaces cannot drift. Callers own
 * resource/tool validation and the per-message usage limit before calling.
 */
type PostUserMessageTurnResult = {
  accepted: SessionEvent;
  turn: SessionTurn;
  draft: ComposerDraft | null;
  receipt: SessionCommandReceipt;
  routing: SessionPromptRouting;
  interruptionCount: number;
  /** It waits for the owner of the personal machine the chat runs on. */
  waitsForMachineOwner: boolean;
  replay: boolean;
};

type PostUserMessageTurnInput = {
  db: Database;
  bus: EventBus;
  workflowClient: Pick<SessionWorkflowClient, "wakeSessionWorkflow">;
  settings: Settings;
  accountId: string;
  workspaceId: string;
  sessionId: string;
  text: string;
  annotations?: TimelineAnnotation[];
  modelContext?: string | null;
  /** The sender's IANA zone, frozen in the accepted turn's metadata. */
  timeZone?: string | null;
  /** The dictations this message was spoken as, frozen in the accepted turn's metadata. */
  dictationRecordingIds?: readonly string[] | null;
  resources: ResourceRef[];
  /** Actor-owned resources used only for the exact durable-draft fence. */
  composerDraftResources?: ResourceRef[];
  model?: string | null;
  reasoningEffort?: Settings["openaiReasoningEffort"] | null;
  latencyMode?: "standard" | "priority" | "fast" | "ultrafast" | null;
  clientEventId?: string;
  mcpCredentialUpdates?: UpdateSessionMcpServerCredentialsInput[];
  personalConnectionDelegations?: McpPersonalConnectionDelegation[];
  mcpAccountBindings?: McpConnectionAccountBinding[] | null;
  /** The sender's account intent, carried by work that continues this turn. */
  connectionAccountIntent?: ConnectionAccountIntent | null;
  /** Picked accounts the message runs without because they stopped working. */
  connectionAccountGaps?: ConnectionAccountGap[];

  captureTurnAuthority?: (tx: Database, turnId: string) => Promise<void>;
  /**
   * How the prompt transaction holds the organization-membership fence,
   * ahead of the tenancy fence and the canonical prefix. Membership lifecycle
   * writers hold it exclusively, so either mode orders the message against
   * every membership change. "shared" requires every taker inside the
   * transaction (captureTurnAuthority included) to take it shared too.
   * Defaults to exclusive when captureTurnAuthority is set, none otherwise.
   */
  organizationMembershipFence?: "shared" | "exclusive";
  personalResourceAttachment?: PersonalResourceAttachmentIntent;
  delivery?: MessageDelivery;
  origin?: "human" | "operator";
  /** Content-free product surface the request entered through. */
  surface?: SessionTurnSurface | null;
  /** Funding origin of the sender, frozen on the turn (`BillingOrigin`). */
  billingOrigin?: BillingOrigin | null;
  actor?: string;
  actorLabel?: string;
  commandActor?: SessionCommandActor;
  controlEtag?: string | null;
  expectedDraftRevision?: number | null;
  boundaryRequestHash?: string;
  reasoningEffortFallback?: Settings["openaiReasoningEffort"];
  turnExecutionPolicy: TurnExecutionPolicyV1;
  recordAgentRunUsage?: boolean;
  schedulePostCommit?: (task: () => Promise<void>) => void;
};

function finalizePostUserMessageTurn(
  input: Pick<
    PostUserMessageTurnInput,
    | "db"
    | "bus"
    | "workflowClient"
    | "accountId"
    | "workspaceId"
    | "sessionId"
    | "delivery"
    | "schedulePostCommit"
  >,
  result: Awaited<ReturnType<typeof submitHumanPromptInTransaction>>,
): PostUserMessageTurnResult {
  const { db, bus, workflowClient, accountId, workspaceId, sessionId } = input;
  const postCommitTask = async () => {
    await Promise.all([
      (async () => {
        try {
          await publishDurableSessionEvents(bus, workspaceId, sessionId, result.events);
          if (result.workspaceControlEventId) {
            const controlEvent = await getWorkspaceControlEvent(
              db,
              workspaceId,
              result.workspaceControlEventId,
            );
            if (!controlEvent) {
              throw new Error(
                `Committed workspace control event disappeared: ${result.workspaceControlEventId}`,
              );
            }
            await publishDurableWorkspaceControlEvent(bus, workspaceId, controlEvent);
          }
        } catch {
          console.warn("[sessions] prompt event fanout failed; durable rows remain replayable", {
            errorClass: "PromptEventFanoutOperationError",
            errorCode: "session_prompt_event_fanout_failed",
            origin: "core",
          });
        }
      })(),
      (async () => {
        try {
          await workflowClient.wakeSessionWorkflow({
            accountId,
            workspaceId,
            sessionId,
            workflowId: result.turn.temporalWorkflowId,
            wakeRevision: result.wakeRevision,
            // `steer_or_send` asks for the interruption only when the server
            // resolved it to a Steer.
            ...((input.delivery ?? "send") === "steer" ||
            (input.delivery === "steer_or_send" && result.routing === "accepted_for_steering") ||
            result.interruptionCount > 0
              ? { interruptionRequested: true }
              : {}),
          });
        } catch {
          console.warn("[sessions] workflow wake failed; durable outbox will retry", {
            errorClass: "WorkflowWakeOperationError",
            errorCode: "session_workflow_wake_failed",
            origin: "core",
          });
        }
      })(),
    ]);
  };
  const schedulePostCommit =
    input.schedulePostCommit ??
    ((task: () => Promise<void>) => {
      void task();
    });
  try {
    schedulePostCommit(postCommitTask);
  } catch {
    console.warn("[sessions] prompt post-commit scheduling failed; durable recovery remains", {
      errorClass: "PromptPostCommitScheduleError",
      errorCode: "session_prompt_post_commit_schedule_failed",
      origin: "core",
    });
  }
  return {
    accepted: result.accepted,
    turn: result.turn,
    receipt: {
      id: result.receipt.id,
      action: result.receipt.action,
      operationKey: result.receipt.operationKey,
      targetSessionId: result.receipt.targetSessionId,
      targetTurnId: result.receipt.targetTurnId,
      appliedControlRevision: result.receipt.appliedControlRevision,
      appliedQueueVersion: result.receipt.appliedQueueVersion,
      appliedTurnVersion: result.receipt.appliedTurnVersion,
      appliedDraftRevision: result.receipt.appliedDraftRevision,
      createdAt: result.receipt.createdAt.toISOString(),
    },
    routing: result.routing,
    draft: result.draft
      ? {
          revision: result.draft.revision,
          text: result.draft.text,
          annotations: DraftTimelineAnnotations.parse(result.draft.annotations),
          resources: result.draft.resources as ResourceRef[],
          model: result.draft.model,
          reasoningEffort: result.draft.reasoningEffort as ReasoningEffort,
          latencyMode: result.draft.latencyMode as ComposerDraft["latencyMode"],
          policyFollowsSession: result.draft.policyFollowsSession,
          sourceTurnId: result.draft.sourceTurnId,
          sourceTurnVersion: result.draft.sourceTurnVersion,
          updatedAt: result.draft.updatedAt.toISOString(),
        }
      : null,
    interruptionCount: result.interruptionCount,
    waitsForMachineOwner: result.waitsForMachineOwner,
    replay: result.replay,
  };
}

export async function postUserMessageTurn(
  input: PostUserMessageTurnInput,
): Promise<PostUserMessageTurnResult> {
  const { db, settings, accountId, workspaceId, sessionId } = input;
  const requestedModel = canonicalConfiguredModel(settings, input.model ?? null) ?? null;
  const requestedReasoningEffort = input.reasoningEffort ?? null;
  // A message sent from a Site page records which Site (and version) on its turn.
  const siteOrigin = currentSiteSessionOrigin();
  // The sender's zone is frozen with the turn so claim renders its local time
  // once, from durable data, and history replays it byte for byte.
  const timeZone = normalizeMessageTimeZone(input.timeZone);
  const dictationRecordingIds = messageDictationIds({
    [MESSAGE_DICTATIONS_METADATA_KEY]: input.dictationRecordingIds ?? [],
  });
  const turnMetadata = {
    ...(siteOrigin ? { [SITE_ORIGIN_METADATA_KEY]: siteOrigin } : {}),
    ...(timeZone ? { [MESSAGE_TIME_ZONE_METADATA_KEY]: timeZone } : {}),
    ...(dictationRecordingIds.length > 0
      ? { [MESSAGE_DICTATIONS_METADATA_KEY]: dictationRecordingIds }
      : {}),
    ...(input.connectionAccountGaps?.length
      ? { connectionAccountGaps: input.connectionAccountGaps.slice(0, 32) }
      : {}),
  };
  // Reject an explicit per-message model the host does not expose; an omitted
  // model inherits the session's model downstream (always a configured id).
  assertConfiguredModel(settings, requestedModel);
  const sessionForModelGate = await getSessionModelGate(db, workspaceId, sessionId);
  if (!sessionForModelGate) throw new Error(`Session not found: ${sessionId}`);
  // Acceptance already froze this policy before resource/credential validation.
  // A different turn starting meanwhile must not change the model we gate here.
  const effectiveModelForGate =
    input.turnExecutionPolicy?.productModelId ?? requestedModel ?? sessionForModelGate.model;
  const freshWorkspaceCustomModel =
    requestedModel !== null &&
    isWorkspaceCustomModelId(settings, requestedModel) &&
    requestedModel !== sessionForModelGate.model
      ? requestedModel
      : null;
  await assertWorkspaceModelPolicyAllows(db, settings, workspaceId, effectiveModelForGate);
  const operationKey = input.clientEventId ?? crypto.randomUUID();
  let result;
  try {
    result = await runIdempotentPersistenceTransaction(
      {
        stage: "session.prompt.submit",
        eventTypes: ["user.message", "turn.queued", "session.status.changed"],
        maxAttempts: 3,
      },
      async () =>
        await withWorkspaceSubjectSessionActivityRls(
          db,
          workspaceId,
          input.actor ?? accountId,
          (scoped) =>
            submitHumanPromptInTransaction(scoped, {
              accountId,
              workspaceId,
              sessionId,
              subjectId: input.actor ?? accountId,
              ...(input.actorLabel ? { subjectLabel: input.actorLabel } : {}),
              actor: input.commandActor ?? {
                type: "human",
                subjectId: input.actor ?? accountId,
              },
              operationKey,
              ...(input.boundaryRequestHash
                ? { boundaryRequestHash: input.boundaryRequestHash }
                : {}),
              delivery: input.delivery ?? "send",
              controlEtag: input.controlEtag ?? null,
              expectedDraftRevision: input.expectedDraftRevision ?? null,
              text: input.text,
              annotations: input.annotations ?? [],
              modelContext: input.modelContext ?? null,
              resources: input.resources,
              ...(input.composerDraftResources
                ? { composerDraftResources: input.composerDraftResources }
                : {}),
              model: requestedModel,
              reasoningEffort: requestedReasoningEffort,
              latencyMode: input.latencyMode ?? null,
              reasoningEffortFallback:
                input.reasoningEffortFallback ?? settings.openaiReasoningEffort,
              turnExecutionPolicy: input.turnExecutionPolicy,
              source: input.origin === "operator" ? "api" : "user",
              surface: input.surface ?? null,
              billingOrigin: input.billingOrigin ?? null,
              ...(input.recordAgentRunUsage !== undefined
                ? { recordAgentRunUsage: input.recordAgentRunUsage }
                : {}),
              personalConnectionDelegations: input.personalConnectionDelegations ?? [],
              mcpAccountBindings: input.mcpAccountBindings ?? null,
              connectionAccountIntent: input.connectionAccountIntent ?? null,
              ...(Object.keys(turnMetadata).length > 0 ? { turnMetadata } : {}),

              ...(input.captureTurnAuthority
                ? { captureTurnAuthority: input.captureTurnAuthority }
                : {}),
              ...(input.personalResourceAttachment
                ? {
                    personalResourceAttachment: input.personalResourceAttachment,
                  }
                : {}),
              mcpCredentialUpdates: input.mcpCredentialUpdates ?? [],
              ...(freshWorkspaceCustomModel
                ? {
                    beforeFreshPromptCommit: async (
                      tx: Database,
                      { claudeProviderAccountAuthoritySnapshot, claudeAcceptedSource },
                    ): Promise<void> => {
                      const reference = workspaceCustomModelReference(
                        settings,
                        freshWorkspaceCustomModel,
                      );
                      if (!reference) {
                        throw new Error("workspace custom model reference disappeared");
                      }
                      const active = await lockActiveCustomModelForAdmission(tx, {
                        accountId,
                        workspaceId,
                        reference,
                        claudeAuthority: {
                          authoritySnapshot: claudeProviderAccountAuthoritySnapshot,
                          ...(claudeAcceptedSource ? { acceptedSource: claudeAcceptedSource } : {}),
                        },
                      });
                      if (!active) {
                        throw modelUnavailableHttpException(freshWorkspaceCustomModel);
                      }
                    },
                  }
                : {}),
              controlLockTimeoutMs: workspaceControlRequestLockTimeoutMs(),
            }),
          undefined,
          "shared",
          // Linked-actor capture reauthorizes under the organization-membership
          // lock; take it before the tenancy fence and the canonical prefix.
          input.organizationMembershipFence ?? (input.captureTurnAuthority ? "exclusive" : false),
        ),
    );
  } catch (error) {
    if (error instanceof WorkspaceControlBusyError) {
      // Bounded control-prefix wait expired before any write; the request may
      // be retried. The API layer renders the retryable 503 envelope.
      throw error;
    }
    if (error instanceof PersonalResourceAttachmentAcceptanceError) {
      throw new HTTPException(
        error.kind === "invalid" ? 422 : error.kind === "forbidden" ? 403 : 409,
        { message: error.message, cause: error },
      );
    }
    if (error instanceof SessionRepositoryRemovedError) throw repositoryRemovedHttpError(error);
    if (
      error instanceof QueueCommandConflictError ||
      error instanceof SessionControlConflictError
    ) {
      throw new HTTPException(409, { message: error.message });
    }
    if (error instanceof Error && error.message.includes("cancelled")) {
      throw new HTTPException(409, { message: error.message });
    }
    if (error instanceof Error && error.message.startsWith("Unknown session MCP server")) {
      throw new HTTPException(422, { message: error.message });
    }
    throw error;
  }
  return finalizePostUserMessageTurn(input, result);
}

/**
 * A person removed the repository from the chat; an agent cannot attach it
 * again (to the chat or to a child it creates). Other errors pass through.
 */
function repositoryRemovedHttpError(error: unknown): unknown {
  return error instanceof SessionRepositoryRemovedError
    ? new HTTPException(403, { message: error.message, cause: error })
    : error;
}

/**
 * Full create-session flow shared by `POST /sessions` and the first-party MCP
 * `session_create` tool: payload validation, resource/tool
 * checks, usage limits, session start, and usage recording. `rawPayload` is
 * the unparsed request body so absent-vs-empty execution-context fields keep
 * their meaning: a child inherits repositories (never files), tools, and MCP
 * servers from its trusted immediate parent when omitted; explicit arrays
 * (including []) win. A
 * top-level create with omitted tools applies workspace-default capability MCPs.
 */
export function resolveChildGoalFromAcceptedSnapshot(
  goal: GoalSpec,
  parentGoalSnapshot: SessionGoalSnapshot,
): GoalSpec {
  const inheritedRootConstraints =
    parentGoalSnapshot.state === "none" ? [] : parentGoalSnapshot.rootConstraints;
  const requestedRootConstraints = goal.rootConstraints;
  if (
    requestedRootConstraints?.some((constraint) => !inheritedRootConstraints.includes(constraint))
  ) {
    throw new Error(
      "child goal rootConstraints must be an exact subset of the calling turn's frozen root constraints",
    );
  }
  return {
    ...goal,
    rootConstraints: requestedRootConstraints ?? inheritedRootConstraints,
  };
}

export function resolveSessionCreateVisibility(input: {
  requestedVisibility: "private" | "workspace";
  visibilityProvided: boolean;
  parentVisibility: "user_private" | "workspace_shared" | null;
}): "user_private" | "workspace_shared" {
  if (input.parentVisibility === "user_private") {
    if (input.visibilityProvided && input.requestedVisibility !== "private") {
      throw new Error("A private parent cannot create a workspace-visible child");
    }
    return "user_private";
  }
  if (input.parentVisibility === "workspace_shared") {
    if (input.visibilityProvided && input.requestedVisibility === "private") {
      throw new Error("A workspace-visible parent cannot create a private child");
    }
    return "workspace_shared";
  }
  return input.requestedVisibility === "private" ? "user_private" : "workspace_shared";
}

export type SessionCreateScope = {
  agentAccess: SessionAgentAccess;
  scopeSubjectId: SessionScopeSubjectId | null;
  memoryScope: SessionMemoryScope;
};

const AGENT_ACCESS_WIDTH: Record<SessionAgentAccess, number> = {
  session: 0,
  user: 1,
  workspace: 2,
};

const MEMORY_SCOPE_WIDTH: Record<SessionMemoryScope, number> = {
  off: 0,
  user: 2,
  workspace: 3,
};

/**
 * Resolve a new session's agent-access scope, end-user label, and Memory
 * selector (migration 0427). A top-level request takes its own values. An
 * agent-created child inherits every omitted value from its trusted parent
 * and may only NARROW an explicit one: agent access workspace > user >
 * session, memory workspace > user > session > off, and the label must equal
 * the parent's. Widening is a 403 because the parent's declared reach is a
 * security boundary the child's own request cannot cross; a memory `user`
 * selector without a label is a 422 in either position.
 */
export function resolveSessionCreateScope(input: {
  requested: {
    agentAccess: SessionAgentAccess;
    agentAccessProvided: boolean;
    scopeSubjectId: SessionScopeSubjectId | null;
    endUserProvided: boolean;
    memoryScope: SessionMemoryScope;
    memoryScopeProvided: boolean;
  };
  parent: SessionCreateScope | null;
}): SessionCreateScope {
  const { requested, parent } = input;
  let resolved: SessionCreateScope;
  if (!parent) {
    resolved = {
      agentAccess: requested.agentAccess,
      scopeSubjectId: requested.scopeSubjectId,
      memoryScope: requested.memoryScope,
    };
  } else {
    const agentAccess = requested.agentAccessProvided ? requested.agentAccess : parent.agentAccess;
    if (AGENT_ACCESS_WIDTH[agentAccess] > AGENT_ACCESS_WIDTH[parent.agentAccess]) {
      throw new HTTPException(403, {
        message: "child agent access may only narrow the parent session",
      });
    }
    if (requested.endUserProvided) {
      const same =
        requested.scopeSubjectId !== null &&
        parent.scopeSubjectId !== null &&
        requested.scopeSubjectId === parent.scopeSubjectId;
      if (!same) {
        throw new HTTPException(403, {
          message: "child end-user label must equal the parent session label",
        });
      }
    }
    const memoryScope = requested.memoryScopeProvided ? requested.memoryScope : parent.memoryScope;
    if (MEMORY_SCOPE_WIDTH[memoryScope] > MEMORY_SCOPE_WIDTH[parent.memoryScope]) {
      throw new HTTPException(403, {
        message: "child memory scope may only narrow the parent session",
      });
    }
    resolved = { agentAccess, scopeSubjectId: parent.scopeSubjectId, memoryScope };
  }
  if (resolved.memoryScope === "user" && resolved.scopeSubjectId === null) {
    throw new HTTPException(422, { message: 'memoryScope "user" requires an authenticated user' });
  }
  return resolved;
}

async function resolveWorkspaceModelBoundarySettings(
  deps: Pick<ApiRouteDeps, "db" | "settings" | "catalogSourceSettings">,
  grant: AccessGrant,
  workspaceId: string,
  modelIds: readonly (string | null | undefined)[],
  retainedProductModelId?: string | null,
): Promise<Settings> {
  const retainedCatalogModel = isCatalogOverlayModel(retainedProductModelId);
  if (deps.catalogSourceSettings) {
    // The adapter already resolved one exact workspace catalog snapshot for
    // this request. Preserve it for fresh selections, but an existing session
    // may name a retired custom model that the active-only adapter snapshot
    // intentionally omitted. Re-open only the unoverlaid source for that
    // retention lookup; never feed the synthetic workspace provider back
    // through deployment validation.
    if (!retainedCatalogModel) return deps.settings;
  }
  const needsWorkspaceResolution =
    deps.settings.modelCatalogSource === "database" || modelIds.some(isCatalogOverlayModel);
  if (!needsWorkspaceResolution) return deps.settings;
  return (
    await resolveWorkspaceCatalogSettings(deps.db, deps.catalogSourceSettings ?? deps.settings, {
      accountId: grant.accountId,
      workspaceId,
      ...(retainedProductModelId !== undefined ? { retainedProductModelId } : {}),
    })
  ).settings;
}

/** Explicit recovery, never a new prompt or a Pause/Resume command. */
export async function retryFailedSession(
  deps: ApiRouteDeps,
  grant: AccessGrant,
  workspaceId: string,
  sessionId: string,
  request: SessionRetryRequest,
): Promise<SessionRetryResponse> {
  requirePermission(grant, "sessions:control");
  await requireSessionAuthorization(deps, grant, {
    sessionId,
    operation: "session.control",
    surface: "core",
  });
  const replay = await withWorkspaceSubjectSessionActivityRls(
    deps.db,
    workspaceId,
    grant.subjectId,
    async (db) =>
      await getSessionRetryReceiptInTransaction(db, {
        workspaceId,
        sessionId,
        subjectId: grant.subjectId,
        request,
      }),
  );
  if (replay) return replay;
  const session = await requireSession(deps.db, workspaceId, sessionId);
  // A retry is a new model request: a reached task usage limit refuses it.
  await requireSessionUsageLimitAllows(
    deps.db,
    { accountId: grant.accountId, workspaceId, sessionId, runtime: true },
    { sink: deps.observability, boundary: "send" },
  );
  const failure = await getSessionEvent(deps.db, workspaceId, request.failureEventId);
  if (!failure || failure.sessionId !== sessionId)
    throw new SessionRetryConflictError("RETRY_STALE_FAILURE", "The failure event is unavailable");
  const turn = failure?.turnId ? await getSessionTurn(deps.db, workspaceId, failure.turnId) : null;
  const retainedModel = turn?.model ?? session.model;
  const settings = await resolveWorkspaceModelBoundarySettings(
    deps,
    grant,
    workspaceId,
    [request.model ?? retainedModel],
    retainedModel,
  );
  const model = canonicalConfiguredModel(settings, request.model ?? retainedModel)!;
  await assertWorkspaceModelPolicyAllows(deps.db, settings, workspaceId, model);
  const executionPolicy = withDeveloperSetupCredentialRestriction(
    resolveTurnExecutionPolicyV1(settings, {
      modelId: model,
      requestedModelId: request.model ?? null,
      modelSource: request.model === undefined ? "session" : "explicit",
      reasoningEffort: request.reasoningEffort ?? turn?.reasoningEffort ?? session.reasoningEffort,
      reasoningSource: request.reasoningEffort === undefined ? "session" : "explicit",
      latencyMode: request.latencyMode ?? turn?.latencyMode ?? session.latencyMode,
      latencyModeSource: request.latencyMode === undefined ? "session" : "explicit",
    }),
    { grant, trustedMetadata: [session.metadata, turn?.metadata] },
  );
  await requireLimit(
    { ...deps, settings },
    {
      accountId: grant.accountId,
      workspaceId,
      initiatingHumanSubjectId: turn
        ? initiatingHumanForAllowance({
            initiator: turn.initiator,
            initiatingHumanSubjectId: await getSessionTurnInitiatingHumanSubjectId(
              deps.db,
              workspaceId,
              turn.id,
            ),
          })
        : null,
      action: "agent_run:create",
      quantity: 1,
      model,
      // A retry runs the failed turn again, billed as that turn was.
      ...(turn
        ? {
            acceptedTurn: { sessionId: session.id, turnId: turn.id },
            billingOrigin:
              (await readTurnBillingOrigin(deps.db, {
                accountId: grant.accountId,
                workspaceId,
                turnId: turn.id,
              })) ?? "app",
          }
        : {}),
    },
  );
  const result = await runIdempotentPersistenceTransaction(
    {
      stage: "session.retry",
      eventTypes: ["turn.recovery.requested", "session.status.changed"],
      maxAttempts: 3,
    },
    async () =>
      await withWorkspaceSubjectSessionActivityRls(
        deps.db,
        workspaceId,
        grant.subjectId,
        async (db) =>
          await retryFailedSessionInTransaction(db, {
            accountId: grant.accountId,
            workspaceId,
            sessionId,
            subjectId: grant.subjectId,
            request,
            executionPolicy,
          }),
      ),
  );
  // Fanout and workflow dispatch are reconstructible after the durable commit.
  // Never report an admitted retry as failed because one notification is down.
  void Promise.all([
    deps.workflowClient.requestSessionWorkflowWakeDispatch(),
    (async () => {
      const events = await Promise.all(
        result.eventIds.map((id) => getSessionEvent(deps.db, workspaceId, id)),
      );
      await publishDurableSessionEvents(
        deps.bus,
        workspaceId,
        sessionId,
        events.filter((event): event is SessionEvent => event !== null),
      );
    })(),
  ]).catch(() => {
    console.warn("[sessions] retry notification failed; durable recovery remains", {
      errorCode: "session_retry_notification_failed",
    });
  });
  return { outcome: result.outcome, turnId: result.turnId, failureEventId: result.failureEventId };
}

async function withSessionCreateUsageRecording(input: {
  deps: ApiRouteDeps;
  grant: AccessGrant;
  workspaceId: string;
  startMode: "realtime" | "standard" | undefined;
  origin: "system" | "user";
  createOutcome: CreateSessionOutcome;
}): Promise<CreateSessionRequestOutcome> {
  let usageRecording: CreateSessionRequestOutcome["usageRecording"] = "recorded";
  if (input.startMode !== "realtime") {
    try {
      await recordWorkspaceUsage(input.deps, {
        accountId: input.grant.accountId,
        workspaceId: input.workspaceId,
        subjectId: input.grant.subjectId,
        eventType: "agent_run.created",
        quantity: 1,
        unit: "run",
        sourceResourceType: "session",
        sourceResourceId: input.createOutcome.session.id,
        sessionId: input.createOutcome.session.id,
        initiator: input.createOutcome.session.createdBy,
        initiatorContext: input.createOutcome.session.createdByContext,
        origin: input.origin,
        idempotencyKey: `agent_run.created:${input.workspaceId}:${input.createOutcome.session.id}`,
      });
    } catch (error) {
      usageRecording = "failed";
      reportSessionUsageRecordingFailure(error);
    }
  }
  return { ...input.createOutcome, usageRecording };
}

/** Whether an organization's plan lets its boxes be large: a Free or unpaid
 * organization gets the unpaid resource class, whose boxes are always
 * standard. A failed read counts as not allowed, so a create is never refused
 * over it and the session is standard. */
export async function organizationPlanAllowsLargeSandbox(
  db: ApiRouteDeps["db"],
  settings: Pick<Settings, "subscriptionPlansEnabled">,
  input: { accountId: string; workspaceId: string },
): Promise<boolean> {
  try {
    const standing = await resolveSandboxPlanStandingInWorkspace(db, input);
    return (
      sandboxResourceClassForPlanTier(standing.tier, {
        paidHistory: standing.paidHistory,
        subscriptionPlansEnabled: settings.subscriptionPlansEnabled,
      }) !== "unpaid"
    );
  } catch {
    return false;
  }
}

async function createSessionForRequestInFileScope(
  unresolvedDeps: ApiRouteDeps,
  grant: AccessGrant,
  workspaceId: string,
  rawPayload: unknown,
  authorization?: AccessGrantAuthorization,
  agentChildPresentation?: AgentChildSessionCreatePresentation,
  requestOptions: SessionCreateRequestOptions = {},
): Promise<CreateSessionRequestOutcome> {
  // An organization agent becomes an ordinary create body here; every other
  // create skips this and keeps today's path unchanged.
  const orgAgent: PreparedOrgAgentSessionCreate | null =
    rawPayload !== null &&
    typeof rawPayload === "object" &&
    !Array.isArray(rawPayload) &&
    sessionAgentFieldNamesOrgAgent((rawPayload as Record<string, unknown>)["agent"])
      ? await prepareOrgAgentSessionCreate(
          {
            db: unresolvedDeps.db,
            settings: unresolvedDeps.settings,
            observability: unresolvedDeps.observability ?? null,
          },
          grant,
          workspaceId,
          rawPayload as Record<string, unknown>,
          {
            // The organization key's own agents:manage (held literally; never
            // implied by workspace:admin, and never the end user's stated
            // membership). An end user acting through that key counts here: the
            // session proxy drops browser-sent organization agent fields, so
            // they come only from the product's `createSession` hook.
            manageAgents: authorizationHoldsOrganizationPermission(authorization, "agents:manage"),
            // Who may read the organization's agents learns why an existing
            // one can't run here; everyone else gets the generic not found.
            readAgents: authorizationHoldsOrganizationPermission(authorization, "agents:read"),
          },
        )
      : null;
  if (orgAgent) rawPayload = orgAgent.payload;
  const payload = CreateSessionRequest.parse(rawPayload);

  // A tool whose backing workload this deployment does not run is dropped, not
  // rejected: a client echoing a full catalog must not fail on a deployment fact.
  if (payload.firstPartyMcpTools) {
    const unavailable = deploymentUnavailableFirstPartyMcpTools(unresolvedDeps.settings);
    payload.firstPartyMcpTools = payload.firstPartyMcpTools.filter(
      (tool) => !unavailable.has(tool),
    );
  }
  // Read before any await: the Site scope is request-local provenance.
  const surface = resolveTurnSurface({
    grant,
    authorization,
    requested: requestOptions.surface,
  });
  // Who pays for this chat's work: frozen on its first turn, inherited after.
  const billingOrigin = await resolveTurnBillingOrigin(unresolvedDeps.db, {
    grant,
    authorization,
    // A Teams conversation is a bot set up in the app.
    requestedOrigin:
      requestOptions.billingOrigin ?? (requestOptions.teamsConversation ? "app" : undefined),
    requestedSurface: requestOptions.surface,
  });
  payload.metadata = sessionCreationMetadata(payload.metadata);
  const creationMetadata = externalCreationMetadata(payload.metadata, authorization, grant);
  // The create holds the organization-membership fence shared (below), so
  // the recheck reads under it in shared mode and never upgrades it.
  const externalCommitAuthorizer = externalContinuationCommitAuthorizer(authorization, {
    membershipFence: "shared",
  });
  const teamsProof = requestOptions.teamsConversation;
  if (teamsProof && grant.metadata?.["sessionId"]) {
    throw new HTTPException(403, { message: "teams_private_session_proof_invalid" });
  }
  const teamsCommitAuthorizer = teamsProof
    ? await authorizeTeamsConversationAdmission(unresolvedDeps, grant, {
        workspaceId,
        sessionId: payload.requestedSessionId,
        initialMessage: payload.initialMessage ?? "",
        creating: true,
        privateCreate: payload.visibility === "private",
        // A 1:1 chat is Only me, except one an organization agent runs in
        // its own workspace for someone outside it.
        personal:
          payload.visibility === "private" ||
          teamsOrganizationAgentIdFromSubject(grant.subjectId) !== null,
        proof: teamsProof,
      })
    : undefined;
  const externalBeforeCreateCommit = teamsCommitAuthorizer
    ? async (tx: Database) => {
        await teamsCommitAuthorizer(tx);
        await externalCommitAuthorizer?.(tx);
      }
    : externalCommitAuthorizer;

  if (hasReservedOpenGeniSlackBotSessionMetadata(payload.metadata)) {
    throw new HTTPException(422, {
      message: `${OPENGENI_SLACK_BOT_SESSION_METADATA_KEY} is reserved for scheduler routing`,
    });
  }
  // What the first message may do through app actions, frozen with its turn.
  // Computed from the request's own grant once it is valid.
  const initialAppActionGrant = turnAppActionGrant({
    grant,
    authorization,
    delegatedSignInChangesEnabled:
      unresolvedDeps.settings.delegatedSignInAppActionChangesEnabled === true,
    workspaceSettings:
      authorization !== undefined &&
      (await workspaceSettingsAuthorized(unresolvedDeps, authorization, workspaceId)),
  });
  const db = unresolvedDeps.db;
  const visibilityProvided = hasOwnProperty(rawPayload, "visibility");
  if (
    payload.visibility === "private" &&
    !grant.metadata?.["sessionId"] &&
    !teamsCommitAuthorizer
  ) {
    if (!authorization) {
      throw new HTTPException(403, {
        message: "managed human session required",
      });
    }
    await requireManagedHumanPrivateSessionCreate(unresolvedDeps, authorization, workspaceId);
    // Who can read a session and who can use a sandbox are separate: an
    // Only-me session may join a sandbox group the creator can already see.
    // Its own records stay scoped to its audience; files on the box are as
    // shared as the box.
  }
  // Parent linkage and execution-context inheritance come ONLY from the
  // worker-signed sessionId claim. A caller cannot nominate a parent in the
  // payload, so inheriting an existing repository/tool/credential snapshot does
  // not turn sessions:create into arbitrary cross-session read authority.
  const parentSessionId =
    typeof grant.metadata?.["sessionId"] === "string"
      ? (grant.metadata["sessionId"] as string)
      : null;
  if (parentSessionId) {
    try {
      await requireSessionAuthorization(unresolvedDeps, grant, {
        sessionId: parentSessionId,
        operation: "session.child.create",
        surface: "core",
      });
    } catch (error) {
      if (error instanceof SessionAuthorizationDeniedError) {
        throw new HTTPException(403, { message: error.message, cause: error });
      }
      throw error;
    }
  }
  // A new root chat needs the workspace open to new work: once the
  // organization turned Personal workspaces off, nobody starts one there.
  // Workers of an existing chat still start, so existing chats keep working.
  if (!parentSessionId) {
    await requirePersonalWorkspaceOpenToNewWork(unresolvedDeps, {
      accountId: grant.accountId,
      workspaceId,
    });
  }
  // a create-time usage limit belongs to a new ROOT task and only a
  // person or the trusted host may set it. Agents (including children, which
  // always share their root's limit) are rejected even when the value is null.
  let initialUsageLimitActor: ReturnType<typeof sessionUsageLimitWriteActorForAccess> | null = null;
  if (payload.usageLimitMicros !== undefined) {
    try {
      if (parentSessionId || !authorization) {
        throw new SessionUsageLimitHttpError(
          403,
          "session_usage_limit_forbidden",
          "Only a person or the application's server can set a task usage limit.",
        );
      }
      initialUsageLimitActor = sessionUsageLimitWriteActorForAccess(authorization);
    } catch (error) {
      recordSessionUsageLimitEvent(unresolvedDeps.observability, "create", "forbidden");
      throw error;
    }
  }
  if (
    payload.usageLimitMicros !== undefined &&
    payload.usageLimitMicros !== null &&
    !sessionUsageLimitsProducerEnabled(unresolvedDeps.settings)
  ) {
    recordSessionUsageLimitEvent(unresolvedDeps.observability, "create", "disabled");
    throw new SessionUsageLimitHttpError(
      422,
      "session_usage_limit_disabled",
      "Usage limits are not enabled on this server.",
    );
  }
  // The trusted server in this process (published Site runtime) may attach a
  // limit to a root session it creates as its own service principal, so the
  // limit is in place before the first model call. Requests cannot set it.
  const hostUsageLimit = currentHostSessionUsageLimit();
  const hostInitialUsageLimit =
    payload.usageLimitMicros === undefined &&
    !parentSessionId &&
    hostUsageLimit !== undefined &&
    hostUsageLimit.subjectId === grant.subjectId
      ? hostUsageLimit
      : null;
  if (hostInitialUsageLimit && !sessionUsageLimitsProducerEnabled(unresolvedDeps.settings)) {
    recordSessionUsageLimitEvent(unresolvedDeps.observability, "create", "disabled");
    throw new SessionUsageLimitHttpError(
      422,
      "session_usage_limit_disabled",
      "Usage limits are not enabled on this server.",
    );
  }
  // A task whose usage limit is reached cannot start more inference by
  // spawning another agent.
  if (parentSessionId) {
    await requireSessionUsageLimitAllows(
      db,
      { accountId: grant.accountId, workspaceId, sessionId: parentSessionId },
      { sink: unresolvedDeps.observability, boundary: "child_create" },
    );
  }
  const parentSession = parentSessionId ? await getSession(db, workspaceId, parentSessionId) : null;
  if (parentSessionId && !parentSession) {
    throw new HTTPException(404, {
      message: `parent session not found in workspace: ${parentSessionId}`,
    });
  }
  const workspace = await measureSessionStartPhase(
    unresolvedDeps.observability,
    "workspace_read",
    () => requireWorkspace(db, workspaceId),
  );
  const workspaceSessionToolDefaults = resolveWorkspaceSessionToolDefaults(workspace.settings);
  const parentAuthority = parentSession
    ? await getSessionAuthorityProjection(db, workspaceId, parentSession.id)
    : null;
  if (parentSession && !parentAuthority) {
    throw new HTTPException(403, {
      message: "parent session authority is unavailable",
    });
  }
  let effectiveVisibility: "user_private" | "workspace_shared";
  try {
    effectiveVisibility = resolveSessionCreateVisibility({
      requestedVisibility: payload.visibility,
      visibilityProvided,
      parentVisibility: parentAuthority?.visibility ?? null,
    });
  } catch (error) {
    throw new HTTPException(422, {
      message: error instanceof Error ? error.message : "invalid child visibility",
    });
  }
  let bundledSkillIds: import("@opengeni/contracts").BundledSkillId[] | undefined;
  try {
    bundledSkillIds = resolveBundledSkillSelection(
      payload.bundledSkillIds,
      parentSession?.bundledSkillIds,
    );
  } catch (error) {
    throw new HTTPException(422, {
      message: error instanceof Error ? error.message : "Invalid bundled Skill selection",
    });
  }
  // Agent-access/end-user/memory scope inherit and narrow exactly like
  // visibility: presence is read from the raw request because the Zod
  // defaults erase absent-vs-explicit, and the parent side comes from the
  // durable row rather than anything the caller sent.
  // A person's work started outside the app (Slack, Teams, a Personal
  // workspace grant, an API call for them) may carry no display label; freeze
  // the one the app would, so the sidebar never shows an id fragment.
  const grantCreationInitiator = creationInitiatorForGrant(grant);
  const labeledCreator = await withPersonCreatorLabel(db, grantCreationInitiator.initiator);
  const creationInitiator: FrozenCreationInitiator = labeledCreator
    ? { ...grantCreationInitiator, initiator: labeledCreator }
    : grantCreationInitiator;
  const scopeUser =
    creationInitiator.initiator?.kind === "subject" ? creationInitiator.initiator.subjectId : null;
  const sessionScope = resolveSessionCreateScope({
    requested: {
      agentAccess: payload.agentAccess,
      agentAccessProvided: hasOwnProperty(rawPayload, "agentAccess"),
      scopeSubjectId: scopeUser && /^(?:user:|external_user:)/u.test(scopeUser) ? scopeUser : null,
      endUserProvided: false,
      memoryScope: payload.memoryScope,
      memoryScopeProvided: hasOwnProperty(rawPayload, "memoryScope"),
    },
    parent: parentAuthority
      ? {
          agentAccess: parentAuthority.agentAccess,
          scopeSubjectId: parentAuthority.scopeSubjectId,
          memoryScope: parentAuthority.memoryScope,
        }
      : null,
  });
  // One frozen agent configuration for this session (null = exact legacy).
  // Resolved before keyed replay so a retry that resolves differently is a
  // conflict rather than a silent replay.
  const agentConfigCreator: AgentConfigCreator =
    requestOptions.agentConfigCreator ?? (requestOptions.surface === "slack" ? "slack" : "api");
  const agentResolution = resolveSessionAgentConfigForCreate({
    settings: unresolvedDeps.settings,
    creator: agentConfigCreator,
    request: payload.agent,
    instructions: payload.instructions,
    workspaceSettings: workspace.settings,
    parent: parentSession,
    goal: payload.goal != null,
  });
  const agentConfig = agentResolution.config;
  if (agentResolution.instructions !== undefined) {
    payload.instructions = agentResolution.instructions;
  }
  // Freeze what the agent configuration implies before keyed replay compares
  // it: a `"none"` agent omits the bundled guides unless the request lists them.
  bundledSkillIds = bundledSkillSelectionForAgentConfig(bundledSkillIds, agentConfig);
  const parentCallingTurn =
    parentSession && creationInitiator.actor
      ? await getSessionTurnForAttempt(
          db,
          workspaceId,
          parentSession.id,
          creationInitiator.actor.attemptId,
        )
      : null;
  if (
    creationInitiator.actor &&
    (!parentCallingTurn || parentCallingTurn.sessionId !== parentSession?.id)
  ) {
    throw new HTTPException(403, {
      message: "caller attempt does not belong to the parent session",
    });
  }
  const replayManagedHumanSubjectId = creationInitiator.actor
    ? (parentCallingTurn?.initiatingHumanSubjectId ??
      (parentCallingTurn?.initiator.kind === "subject"
        ? parentCallingTurn.initiator.subjectId
        : null))
    : authorization?.canonicalManagedHumanSession || grant.principalKind === "human_session"
      ? grant.subjectId
      : null;
  let retainedKeyedShellModel: string | null = null;
  let retainedKeyedShellReasoningEffort: Session["reasoningEffort"] | null = null;
  let retainedKeyedShellExecution: Session | null = null;
  if (
    payload.idempotencyKey &&
    (effectiveVisibility !== "user_private" || replayManagedHumanSubjectId !== null)
  ) {
    const createIdempotencyKey = payload.idempotencyKey;
    try {
      const initializedReplay = await measureSessionStartPhase(
        unresolvedDeps.observability,
        "idempotent_replay",
        () =>
          getInitializedSessionCreateReplay(db, {
            bundledSkillIds,
            accountId: grant.accountId,
            workspaceId,
            subjectId: replayManagedHumanSubjectId ?? grant.subjectId,
            ...(replayManagedHumanSubjectId
              ? { activeManagedHumanSubjectId: replayManagedHumanSubjectId }
              : {}),
            createIdempotencyKey,
            selectedInstalledSkillIds: payload.installedSkillIds ?? [],
            initialAgentLearning: payload.agentLearning,
            ...sessionScope,

            ...(payload.requestedSessionId
              ? { requestedSessionId: payload.requestedSessionId }
              : {}),
            visibility: effectiveVisibility,
            initialPersonalResourceAttachmentIntent: payload.personalResourceAttachment ?? null,
            deferInitialTurn: payload.startMode === "realtime",
            agentConfig,
            // The replay compares whether anyone answers the agent, so it
            // needs the retry's own setting.
            ...(payload.unattended === true ? { unattended: true } : {}),
          }),
      );
      if (initializedReplay) {
        if (initializedReplay.outcome === "denied") {
          throw new SessionSpawnDeniedError(SessionSpawnDenial.parse(initializedReplay.denial));
        }
        if (initializedReplay.outcome === "pending") {
          retainedKeyedShellModel = initializedReplay.session.model;
          retainedKeyedShellReasoningEffort = initializedReplay.session.reasoningEffort;
          retainedKeyedShellExecution = initializedReplay.session;
        } else {
          if (initializedReplay.workflowWakeRevision !== null) {
            // The replay recommitted its wake revision; like a first create,
            // the response waits for the commit, not for Temporal.
            scheduleSessionStartPostCommit(
              {
                bus: unresolvedDeps.bus,
                workflowClient: unresolvedDeps.workflowClient,
                ...(unresolvedDeps.schedulePromptPostCommit
                  ? { schedulePostCommit: unresolvedDeps.schedulePromptPostCommit }
                  : {}),
              },
              { accountId: grant.accountId, workspaceId, id: initializedReplay.session.id },
              {
                events: [],
                temporalWorkflowId: initializedReplay.temporalWorkflowId,
                wakeRevision: initializedReplay.workflowWakeRevision,
              },
            );
          }
          return await withSessionCreateUsageRecording({
            deps: unresolvedDeps,
            grant,
            workspaceId,
            startMode: payload.startMode,
            origin: creationInitiator.actor ? "system" : "user",
            createOutcome: {
              session: initializedReplay.session,
              outcome: initializedReplay.changed ? "repaired" : "replayed",
              replay: !initializedReplay.changed,
              changed: initializedReplay.changed,
            },
          });
        }
      }
    } catch (error) {
      if (error instanceof SessionIdConflictError) {
        throw new HTTPException(409, {
          message: "requested session id is already in use",
        });
      }
      if (error instanceof SessionCreateIdempotencyConflictError) {
        throw new HTTPException(409, { message: error.message, cause: error });
      }
      throw error;
    }
  }
  // An explicitly requested backend must be one this deployment serves. The
  // worker builds whatever provider the session row names, so accepting an
  // unserved value (for example `local` on a cloud deployment) would run the
  // box as processes on the worker host. Checked after keyed replay so a
  // retry of an already-initialized create still returns its session, and
  // before anything is inserted. A retry that finds its pending keyed shell
  // already storing the same backend passed this check when that row was
  // inserted, so it finishes that row rather than failing on a later config
  // change. Inherited/shared placements and the server-chosen defaults below
  // never read the caller's value unchecked.
  if (
    payload.sandboxBackend !== undefined &&
    retainedKeyedShellExecution?.sandboxBackend !== payload.sandboxBackend &&
    !sandboxBackendServed(unresolvedDeps.settings, payload.sandboxBackend)
  ) {
    throw new HTTPException(422, {
      message: unservedSandboxBackendMessage(unresolvedDeps.settings, payload.sandboxBackend),
    });
  }
  // A default applies only to a new root's own box. Explicit targets, explicit
  // backends, children, and shared groups retain their chosen placement. A
  // keyed shell already froze its route in the insert transaction: recovery
  // must keep that route even when a default has since changed. A person's own
  // default ("Your default machine") places the chats they start themselves
  // ahead of the workspace default; automations and agent-created chats follow
  // the workspace default, and an unusable personal choice falls back to it.
  // An organization agent chat never takes a person's own default: it can be
  // their Personal (Only me) machine.
  if (
    !parentSession &&
    !payload.targetSandboxId &&
    payload.sandboxBackend === undefined &&
    (payload.sandbox === undefined || payload.sandbox === "new")
  ) {
    const memberDefault =
      !retainedKeyedShellExecution &&
      !creationInitiator.actor &&
      !orgAgent &&
      replayManagedHumanSubjectId
        ? await resolveMemberExecutionDefault(db, unresolvedDeps.settings, {
            accountId: grant.accountId,
            workspaceId,
            subjectId: replayManagedHumanSubjectId,
          })
        : null;
    if (retainedKeyedShellExecution) {
      payload.sandboxBackend = retainedKeyedShellExecution.sandboxBackend;
      if (retainedKeyedShellExecution.activeSandboxId) {
        payload.targetSandboxId = retainedKeyedShellExecution.activeSandboxId;
        if (retainedKeyedShellExecution.workingDir) {
          payload.workingDir = retainedKeyedShellExecution.workingDir;
        }
      }
    } else if (memberDefault?.usable && memberDefault.target) {
      if (memberDefault.target.kind === "machine") {
        payload.targetSandboxId = memberDefault.target.targetSandboxId;
        // A machine brings its own environment; see the workspace default below.
        if (payload.rigId === undefined) payload.rigId = null;
      } else {
        payload.sandboxBackend = unresolvedDeps.settings.sandboxBackend;
      }
    } else {
      let target: ReturnType<typeof resolveWorkspaceDefaultExecutionTarget>;
      try {
        target = resolveWorkspaceDefaultExecutionTarget(workspace.settings);
      } catch {
        throw new HTTPException(422, {
          message:
            "The workspace default machine setting is invalid. Choose it again in workspace settings.",
        });
      }
      if (target?.kind === "machine") {
        const machine = await getSandbox(db, grant, target.targetSandboxId);
        if (
          !unresolvedDeps.settings.sandboxOwnershipEnabled ||
          !unresolvedDeps.settings.sandboxSelfhostedEnabled ||
          !machine ||
          machine.kind !== "selfhosted" ||
          !machineCanBeWorkspaceDefault(machine, workspace)
        ) {
          throw new HTTPException(422, {
            message:
              "Workspace default machine is unavailable. Choose another machine in workspace settings.",
          });
        }
        payload.targetSandboxId = target.targetSandboxId;
        // A machine brings its own environment. Do not also bind the implicit
        // managed-sandbox image/rig when the workspace chooses a machine.
        if (payload.rigId === undefined) payload.rigId = null;
      } else if (target?.kind === "managed") {
        if (["selfhosted", "none"].includes(unresolvedDeps.settings.sandboxBackend)) {
          throw new HTTPException(422, {
            message:
              "The workspace default requires a managed sandbox, which this deployment does not provide.",
          });
        }
        payload.sandboxBackend = unresolvedDeps.settings.sandboxBackend;
      }
    }
  }
  let settings = await measureSessionStartPhase(
    unresolvedDeps.observability,
    "model_catalog_initial",
    () =>
      resolveWorkspaceModelBoundarySettings(
        unresolvedDeps,
        grant,
        workspaceId,
        [payload.model],
        retainedKeyedShellModel,
      ),
  );
  let deps =
    settings === unresolvedDeps.settings
      ? unresolvedDeps
      : {
          ...unresolvedDeps,
          catalogSourceSettings: unresolvedDeps.catalogSourceSettings ?? unresolvedDeps.settings,
          settings,
        };
  const { bus, workflowClient, objectStorage } = deps;
  await requireAtomicPersonalResourceAttachment(
    deps,
    authorization,
    workspaceId,
    payload.personalResourceAttachment,
    false,
  );
  // A top-level create that names no model gets the resolved new-chat default
  // (the model of the agent it starts with when that agent has one, then the
  // saved workspace default, then a usable connected subscription, then the
  // credits default while the organization holds credits, then the deployment
  // default). Children still inherit their calling turn, never this default.
  // A keyed retry of a still-uninitialized shell keeps the default that shell
  // already persisted instead of resolving again.
  const resolvedDefault =
    parentSession || payload.model !== undefined
      ? null
      : retainedKeyedShellModel !== null && retainedKeyedShellReasoningEffort !== null
        ? { model: retainedKeyedShellModel, reasoningEffort: retainedKeyedShellReasoningEffort }
        : await measureSessionStartPhase(unresolvedDeps.observability, "default_model", () =>
            resolveDefaultSessionModel(db, settings, {
              accountId: grant.accountId,
              workspaceId,
              subjectId: grant.subjectId,
              workspaceSettings: workspace.settings,
              billingOrigin,
              // A chat started with an agent runs on the agent's own model
              // when it has one.
              agentId: payload.agentId ?? null,
            }),
          );
  const inheritedModel =
    parentCallingTurn?.model ??
    parentSession?.model ??
    resolvedDefault?.model ??
    settings.openaiModel;
  const effectiveModelId = payload.model ?? inheritedModel;
  const effectiveCatalogSettings = await measureSessionStartPhase(
    unresolvedDeps.observability,
    "model_catalog_effective",
    () =>
      resolveWorkspaceModelBoundarySettings(
        deps,
        grant,
        workspaceId,
        [effectiveModelId],
        parentSession ? inheritedModel : null,
      ),
  );
  if (effectiveCatalogSettings !== settings) {
    deps = {
      ...deps,
      catalogSourceSettings: deps.catalogSourceSettings ?? settings,
      settings: effectiveCatalogSettings,
    };
    settings = effectiveCatalogSettings;
  }
  // A headless single request gets its goal here, from the create itself,
  // instead of a model call. It is dropped below, never rejected, when the
  // session cannot carry a goal.
  const automaticGoal = unattendedRequestGoal({
    unattended: payload.unattended,
    goal: payload.goal,
    initialMessage: payload.initialMessage,
    hasParent: parentSession !== null,
    creator: agentConfigCreator,
    agentConfig,
  });
  let effectiveGoal = payload.goal ?? automaticGoal;
  if (parentSession && payload.goal) {
    try {
      effectiveGoal = resolveChildGoalFromAcceptedSnapshot(
        payload.goal,
        parentCallingTurn?.goalSnapshot ?? {
          state: "none",
          capturedAt: "unavailable",
        },
      );
    } catch (error) {
      throw new HTTPException(422, {
        message: error instanceof Error ? error.message : "invalid child goal root constraints",
      });
    }
  }
  const initialAutomaticTitle =
    parentSession && agentChildPresentation
      ? automaticTitleForAgentChildCreate(
          agentChildPresentation,
          effectiveGoal,
          payload.initialMessage,
        )
      : null;
  const personalResourceSubjectId = creationInitiator.actor
    ? (await requireLiveAgentAttemptAuthorization(db, grant, creationInitiator.actor.sessionId))
        .initiatingHumanSubjectId
    : grant.subjectId;
  const xaiProviderAccountAuthoritySnapshot =
    parentSession && creationInitiator.actor
      ? await getSessionTurnXaiProviderAccountAuthoritySnapshot(
          db,
          workspaceId,
          parentSession.id,
          creationInitiator.actor.turnId,
        )
      : undefined;
  const claudeProviderAccountAuthoritySnapshot =
    parentSession && creationInitiator.actor
      ? await getSessionTurnClaudeProviderAccountAuthoritySnapshot(
          db,
          workspaceId,
          parentSession.id,
          creationInitiator.actor.turnId,
        )
      : undefined;
  const connectionDelegationSource = personalConnectionDelegationSourceForGrant(grant);
  const inheritedPersonalConnectionDelegations =
    connectionDelegationSource.kind === "turn"
      ? await getSessionTurnPersonalConnectionDelegations(
          db,
          workspaceId,
          connectionDelegationSource.sessionId,
          connectionDelegationSource.turnId,
        )
      : null;
  const capabilityRuntimeSettings = await measureSessionStartPhase(
    unresolvedDeps.observability,
    "capability_settings",
    () =>
      settingsWithEnabledCapabilityMcpServers(
        db,
        workspaceId,
        settings,
        inheritedPersonalConnectionDelegations
          ? {
              personalConnectionDelegations: inheritedPersonalConnectionDelegations,
            }
          : { subjectId: grant.subjectId },
      ),
  );
  const sessionMcpServers = hasOwnProperty(rawPayload, "mcpServers")
    ? orgAgent
      ? validateSessionMcpServersForCreate(
          capabilityRuntimeSettings,
          grant,
          payload.mcpServers,
          orgAgent.agentServerIds,
        )
      : validateSessionMcpServersForCreate(capabilityRuntimeSettings, grant, payload.mcpServers)
    : parentSession
      ? validateInheritedSessionMcpServersForCreate(
          await listSessionMcpServersForChildInheritance(db, workspaceId, parentSession.id),
        )
      : validateSessionMcpServersForCreate(capabilityRuntimeSettings, grant, payload.mcpServers);
  if (hasOwnProperty(rawPayload, "mcpServers")) {
    // An Opengeni API key reads its organization: EU-only content stays in
    // EU-only workspaces.
    for (const server of payload.mcpServers) {
      await assertMcpCredentialContentFlowAllowed(db, {
        target: { accountId: grant.accountId, workspaceId },
        url: server.url,
        headers: server.headers,
      });
    }
  }
  const runtimeSettings = settingsWithSessionMcpServerConfigs(
    capabilityRuntimeSettings,
    sessionMcpServers.runtimeServers,
  );
  const requestedMcpPolicies =
    payload.mcpApprovalPolicies ?? parentSession?.mcpApprovalPolicies ?? {};
  const mcpApprovalPolicies: Record<string, SessionMcpApprovalPolicy> = {};
  if (Object.keys(requestedMcpPolicies).length > 0) {
    requirePermission(grant, "sessions:control");
    const ownServers = await listEnabledMcpCapabilityServers(db, workspaceId);
    // Include any connectors a Personal workspace carries for its owner: the
    // same enabled set the session runs with.
    const inheritedServers = [
      ...ownServers,
      ...(await personalWorkspaceExtensionMcpServers(db, {
        workspaceId,
        accountId: grant.accountId,
        subjectId: personalWorkspaceExtensionSubject(
          inheritedPersonalConnectionDelegations
            ? { personalConnectionDelegations: inheritedPersonalConnectionDelegations }
            : { subjectId: grant.subjectId },
        ),
        ownServers: [...settings.mcpServers, ...ownServers],
      })),
    ];
    for (const [id, policy] of Object.entries(requestedMcpPolicies)) {
      const inherited = inheritedServers.find((server) => server.id === id);
      if (!inherited || sessionMcpServers.runtimeServers.some((server) => server.id === id)) {
        throw new HTTPException(422, {
          message: `MCP approval policy must name an enabled inherited capability: ${id}${
            /^api_(openapi|graphql)_/.test(id)
              ? "; API Integration tool approval is set at install with autoApprovedTools"
              : ""
          }`,
        });
      }
      mcpApprovalPolicies[id] =
        resolveMcpApprovalRecommendation(policy, inherited.approvalFloor) ?? false;
    }
  }
  const submittedResources = normalizeResources(
    // An agent may name a repository as the person with just uri, ref and
    // connectionType; its own turn's Your GitHub delegation fills in the rest.
    await resolveAgentPersonalGitHubRepositoryResources({
      grant,
      workspaceId,
      settings,
      resources: hasOwnProperty(rawPayload, "resources")
        ? payload.resources
        : (parentSession?.resources.filter((resource) => resource.kind === "repository") ??
          payload.resources),
      turnDelegations: inheritedPersonalConnectionDelegations,
      services: agentPersonalGitHubRepositoryServices({
        db,
        settings,
        workspaceId,
        accountId: grant.accountId,
        githubPersonalFetch: unresolvedDeps.githubPersonalFetch,
      }),
    }),
  );
  // A repository the person's first message names is attached as if picked
  // (see messageNamedRepositoryResources); the draft fence below still
  // compares what was submitted.
  const resources = normalizeResources([
    ...submittedResources,
    ...(await messageNamedRepositoryResources(unresolvedDeps, {
      grant,
      workspaceId,
      text: payload.initialMessage,
      attached: submittedResources,
    })),
  ]);
  const inheritedOrSubmittedSkills = hasOwnProperty(rawPayload, "skills")
    ? payload.skills
    : (parentSession?.skills ?? payload.skills);
  const selectedInstalledSkillIds = payload.installedSkillIds ?? [];
  const selectedInstalledSkills: SessionSkill[] = [];
  if (selectedInstalledSkillIds.length > 0) {
    const installedSkills = await listInstalledPortableSkills(db, workspaceId, {
      includeSessionSelected: true,
    });
    const installedById = new Map(installedSkills.map((skill) => [skill.capabilityId, skill]));
    for (const capabilityId of selectedInstalledSkillIds) {
      const installed = installedById.get(capabilityId);
      if (!installed) {
        throw new HTTPException(422, {
          message: `Session-selected Skill is not installed in this workspace: ${capabilityId}`,
        });
      }
      if (installed.activationMode !== "session_selected") {
        throw new HTTPException(422, {
          message: `Installed Skill does not require explicit session selection: ${capabilityId}`,
        });
      }
      selectedInstalledSkills.push({
        name: installed.name,
        description: installed.description,
        files: installed.files.map((file) => ({ path: file.path, content: file.content })),
      });
    }
  }
  let skills: SessionSkill[];
  try {
    skills = SessionSkills.parse([...inheritedOrSubmittedSkills, ...selectedInstalledSkills]);
  } catch (error) {
    throw new HTTPException(422, {
      message: error instanceof Error ? error.message : "invalid session Skill selection",
    });
  }
  const toolsProvided = hasOwnProperty(rawPayload, "tools");
  if (toolsProvided && payload.excludedMcpServerIds !== undefined) {
    throw new HTTPException(422, {
      message: "connector exclusions require workspace-default tools",
    });
  }
  // Visibility became durable draft state after older clients had already
  // written rows without it. Compare it only when the create request supplied
  // the field explicitly; the parsed schema default must not manufacture a
  // mismatch for a legacy draft.
  const submittedTools = toolsProvided ? payload.tools : (parentSession?.tools ?? payload.tools);
  // The person's own connector carried into their Personal workspace whose
  // account stopped working is left out, as a lapsed account pick is, rather
  // than refusing the chat; any other unknown id is still refused below.
  const lapsedToolOmissions = await lapsedPersonalCarriedConnectors(db, {
    workspaceId,
    subjectId: grant.subjectId,
    accountId: grant.accountId,
    serverIds: submittedTools.flatMap((tool) =>
      tool.kind === "mcp" && !runtimeSettings.mcpServers.some((server) => server.id === tool.id)
        ? [tool.id]
        : [],
    ),
    ownServers: runtimeSettings.mcpServers,
  });
  // Only a person's own request may pick accounts for it; agent-created work
  // passes its picks through unchanged, so they're refused as usual below.
  const lapsedPickConnectors =
    connectionDelegationSource.kind === "subject" ? lapsedToolOmissions : [];
  assertOwnLapsedConnectorPicks(payload.connectionAccounts, lapsedPickConnectors);
  const lapsedToolIds = new Set(lapsedToolOmissions.map((omitted) => omitted.serverId));
  const isLapsedToolRef = (tool: ToolRef) => tool.kind === "mcp" && lapsedToolIds.has(tool.id);
  const runnableRequestedTools = validateToolRefs(
    submittedTools.filter((tool) => !isLapsedToolRef(tool)),
    runtimeSettings,
  );
  // The lapsed ref stays chosen in the stored tools, as a policy update keeps
  // it, so the chat gets it back once the account is reconnected; it is left
  // out only of this turn's runtime and account binding below.
  const requestedTools = lapsedToolIds.size
    ? [...runnableRequestedTools, ...submittedTools.filter(isLapsedToolRef)]
    : runnableRequestedTools;
  let selectedTools: ToolRef[];
  let toolPolicy: SessionToolPolicy;
  if (parentSession) {
    const parentTracksWorkspaceDefaults = parentSession.toolPolicy?.mode === "workspace_default";
    const parentEffective = withFirstPartyTools(
      parentTracksWorkspaceDefaults
        ? withWorkspaceDefaultMcpTools(
            availableToolRefs(parentSession.tools, runtimeSettings),
            settings,
            runtimeSettings,
            workspaceSessionToolDefaults,
          )
        : parentSession.tools,
      runtimeSettings,
    ).filter(
      (tool) =>
        tool.id === "opengeni" || !parentSession.toolPolicy.excludedMcpServerIds?.includes(tool.id),
    );
    if (toolsProvided) {
      // Every requested ref, a lapsed one included, must already be the
      // parent's: a lapsed ref counts as allowed only when the parent itself
      // keeps it chosen, so a child can't widen through a lapsed connector.
      assertToolRefsSubset(
        requestedTools,
        [
          ...parentEffective,
          ...parentSession.tools.filter(
            (tool) =>
              isLapsedToolRef(tool) &&
              !parentSession.toolPolicy.excludedMcpServerIds?.includes(tool.id),
          ),
        ],
        "child tools may only narrow the parent session tool policy",
      );
      selectedTools = requestedTools;
      toolPolicy = {
        mode: "explicit",
        inheritedFromSessionId: parentSession.id,
      };
    } else {
      selectedTools = parentEffective;
      toolPolicy = {
        mode: parentTracksWorkspaceDefaults ? "workspace_default" : "inherited",
        inheritedFromSessionId: parentSession.id,
        ...defaultPolicyExclusions(parentSession.toolPolicy.excludedMcpServerIds),
      };
    }
  } else if (toolsProvided) {
    selectedTools = requestedTools;
    toolPolicy = { mode: "explicit", inheritedFromSessionId: null };
  } else {
    selectedTools = withWorkspaceDefaultMcpTools(
      requestedTools,
      settings,
      capabilityRuntimeSettings,
      workspaceSessionToolDefaults,
    );
    toolPolicy = { mode: "workspace_default", inheritedFromSessionId: null };
  }
  if (!parentSession) {
    selectedTools = withSameRequestSessionMcpServerTools(
      selectedTools,
      sessionMcpServers.runtimeServers.map((server) => ({
        id: server.id,
        eager: payload.mcpServers.find((input) => input.id === server.id)?.eager,
      })),
    );
  }
  if (payload.excludedMcpServerIds !== undefined) {
    if (toolPolicy.mode !== "workspace_default") {
      throw new HTTPException(403, {
        message: "connector exclusions require workspace-default tools",
      });
    }
    toolPolicy = {
      ...toolPolicy,
      ...defaultPolicyExclusions([
        ...(toolPolicy.excludedMcpServerIds ?? []),
        ...payload.excludedMcpServerIds,
      ]),
    };
  }
  selectedTools = withoutExcludedMcpServers(selectedTools, toolPolicy.excludedMcpServerIds);
  if (agentConfig) {
    // Product refs survive a connectors-off configuration: servers attached to
    // this session, refs the request named, and a parent's explicit refs.
    const productServerIds = new Set<string>([
      ...sessionMcpServers.runtimeServers.map((server) => server.id),
      ...(toolsProvided ? payload.tools.map((tool) => tool.id) : []),
      ...(parentSession && parentSession.toolPolicy.mode !== "workspace_default"
        ? parentSession.tools.map((tool) => tool.id)
        : []),
    ]);
    const writeThrough = applySessionAgentConfigWriteThrough({
      config: agentConfig,
      firstPartyMcpTools: [],
      tools: selectedTools,
      toolPolicy,
      productServerIds,
      ...(toolsProvided && agentConfigCreator !== "slack"
        ? { explicitServerIds: payload.tools.map((tool) => tool.id) }
        : {}),
    });
    selectedTools = writeThrough.tools;
    toolPolicy = writeThrough.toolPolicy;
  }
  // The first-party MCP server is attached to EVERY session. Registration is
  // independently intersected with the exact model-visible selection and the
  // tool's permission/target authorization predicate, so attachment alone
  // exposes nothing.
  let tools = withFirstPartyTools(selectedTools, runtimeSettings);

  const captureLinkedAuthority = prepareExternalLinkTurnAdmission(authorization, {
    membershipFence: "shared",
  });
  const attachmentOwnerContext = await measureSessionStartPhase(
    unresolvedDeps.observability,
    "resource_validation",
    async () => {
      await validateGitHubRepositorySelection(db, workspaceId, resources);
      if (resources.some((resource) => resource.kind === "file") && !objectStorage) {
        throw new HTTPException(503, {
          message: "object storage is not configured",
        });
      }
      // The outer creation scope already established the caller's file actor.
      // Only attached files need a second live ownership read at validation.
      const ownerContext = !resources.some((resource) => resource.kind === "file")
        ? undefined
        : authorization
          ? await fileOwnerContextForAccess({ db }, authorization, "sessions:create")
          : grant.principalKind === "agent_attempt"
            ? await fileOwnerContextForAgent({ db }, grant, "sessions:create")
            : await inProcessFileOwnerContext({ db }, grant, payload.requestedSessionId, resources);
      await validateFileResources(
        db,
        grant.accountId,
        workspaceId,
        personalResourceSubjectId ?? grant.subjectId,
        resources,
        ownerContext,
      );
      return ownerContext;
    },
  );
  const attachmentOwner =
    attachmentOwnerContext?.privateFileOwnerSubjectId === grant.subjectId ? grant.subjectId : null;
  // RIG BINDING (M3). Resolve the rig this session rides — a UUID binds that
  // rig, null explicitly opts out, and omission inherits the workspace default
  // (workspaces.default_rig_id) — then FREEZE both the rig id and its currently-
  // ACTIVE version onto the row.
  // The session then rides that exact version for its whole life; a later
  // promote never moves it. Rig-less (both null) when neither resolves, which is
  // byte-for-byte today's behavior (zero extra work, zero row change).
  //   - An EXPLICIT unknown/inactive rigId is a caller error → 422.
  //   - A stale workspace-default rig (deleted → FK-nulled, or somehow with no
  //     active version) degrades SILENTLY to rig-less: an operator-side default
  //     must never brick every create in the workspace.
  const { frozenRigId, frozenRigVersionId } = await measureSessionStartPhase(
    unresolvedDeps.observability,
    "rig_binding",
    async () => {
      const requestedRigId =
        payload.rigId === undefined
          ? await getWorkspaceDefaultRigId(db, workspaceId)
          : payload.rigId;
      if (!requestedRigId) return { frozenRigId: null, frozenRigVersionId: null };
      const rig = await getRig(db, grant, requestedRigId);
      if (!rig || !rig.activeVersion) {
        if (payload.rigId) {
          throw new HTTPException(422, {
            message: rig
              ? `sandbox environment ${payload.rigId} has no active version to bind`
              : `unknown rigId: ${payload.rigId}`,
          });
        }
        // else: workspace-default fallback that no longer resolves → rig-less.
        return { frozenRigId: null, frozenRigVersionId: null };
      }
      return {
        frozenRigId: rig.id as string | null,
        frozenRigVersionId: rig.activeVersion.id as string | null,
      };
    },
  );
  // CHANNEL FILING. Pure rail organization: a UUID files the session into that
  // workspace channel, omission/null leaves it unfiled (inbox), or files a Site
  // conversation in its Site's project (the database decides). Resolved
  // workspace-scoped so a foreign channel id can never attach; an explicit
  // unknown channelId is a caller error → 422.
  let channelId: string | null = null;
  if (payload.channelId) {
    const channel = await getChannel(db, workspaceId, payload.channelId);
    if (!channel) {
      throw new HTTPException(422, {
        message: `unknown channelId: ${payload.channelId}`,
      });
    }
    // Only its owner sees an Only me project, and it holds only their own
    // Only me chats; the database leaves any other chat out of it.
    if (channel.visibility === "private" && effectiveVisibility !== "user_private") {
      throw new HTTPException(422, {
        message: "An Only me project holds only your own Only me chats.",
      });
    }
    channelId = channel.id;
  }
  // A spawned worker is causally part of the exact turn that created it. Omitted
  // model and reasoning fields therefore inherit that calling turn rather than the
  // deployment defaults. This is especially important for Codex subscription
  // managers: falling back to the deployment model would silently move a child
  // onto the Opengeni-credits billing path. Legacy session-bound grants without
  // exact attempt claims fall back to the parent session's persisted defaults.
  const model = canonicalConfiguredModel(settings, effectiveModelId);
  if (model === null || model === undefined) {
    throw new Error("effective session model unexpectedly resolved to null");
  }
  // Session creation persists the EFFECTIVE model — the explicit selection,
  // inherited calling-turn model, or deployment default — so the policy must
  // vet that effective value, not just explicit ones (a restricted workspace's
  // inherited/default-model session would otherwise be born blocked).
  await measureSessionStartPhase(unresolvedDeps.observability, "model_admission", async () => {
    await assertWorkspaceModelPolicyAllows(db, settings, workspaceId, model);
    // Direct creation is a fresh model selection. Child inheritance and keyed
    // repair preserve the existing accepted-model/authority rules.
    if (retainedKeyedShellModel === null && !parentSession) {
      const selections = await resolveCallerWorkspaceModelSelections(db, settings, {
        accountId: grant.accountId,
        workspaceId,
        subjectId: personalResourceSubjectId ?? grant.subjectId,
        ...(claudeProviderAccountAuthoritySnapshot
          ? { claudeAuthoritySnapshot: claudeProviderAccountAuthoritySnapshot }
          : {}),
      });
      if (!admissibleWorkspaceModel(selections, model)) {
        // Typed as unavailable (it is not selectable for this caller), so the
        // composer names it instead of showing this developer text.
        throw new HTTPException(422, {
          message: `model is not selectable: ${model}`,
          cause: new ModelUnavailableError(model),
        });
      }
    }
  });
  // An inherited effort belongs to another model (the parent's) or to no model
  // (the deployment default), so fit it to the model this session runs.
  const inheritedReasoningEffort = fitInheritedReasoningEffort(
    settings,
    model,
    parentCallingTurn?.reasoningEffort ??
      parentSession?.reasoningEffort ??
      resolvedDefault?.reasoningEffort ??
      settings.openaiReasoningEffort,
  );
  const reasoningEffort = payload.reasoningEffort ?? inheritedReasoningEffort;
  // A fresh session never implicitly opts into a faster, higher-cost tier.
  // This is a fresh-creation default only: replay/repair preserves persisted
  // policy, and follow-ups use the recipient session's own frozen settings.
  const latencyMode = payload.latencyMode ?? "standard";
  const expectedNewSessionDraftSnapshot: NewSessionDraftSnapshot | null =
    payload.expectedNewSessionDraftRevision !== undefined
      ? {
          text: payload.initialMessage ?? "",
          resources: submittedResources,
          tools: toolsProvided ? requestedTools : [],
          toolsProvided,
          model,
          reasoningEffort,
          latencyMode,
          // What this Send carried. After the create is accepted, the draft is
          // cleared only while it still holds this (or is still at the
          // revision the sender saw). Every draft option is also a create
          // field with the same name, so the request supplies the whole
          // comparable set without a hand-written entry per option.
          options: comparableNewSessionDraftOptions({
            ...payload,
            visibility: visibilityProvided ? payload.visibility : undefined,
          }),
        }
      : null;
  const inheritedFromParent = parentSession !== null;
  const turnExecutionPolicy = withDeveloperSetupCredentialRestriction(
    resolveTurnExecutionPolicyV1(settings, {
      modelId: model,
      requestedModelId: payload.model ?? null,
      modelSource:
        payload.model === undefined
          ? inheritedFromParent
            ? "continuation"
            : "deployment"
          : "explicit",
      reasoningEffort,
      reasoningSource:
        payload.reasoningEffort === undefined
          ? inheritedFromParent
            ? "continuation"
            : "deployment"
          : "explicit",
      latencyMode,
      latencyModeSource: payload.latencyMode === undefined ? "deployment" : "explicit",
    }),
    { grant, authorization, trustedMetadata: [parentSession?.metadata] },
  );
  // Parent linkage was resolved above, before context validation. A child with
  // no explicit permission override inherits the creating session's effective
  // grant instead of silently expanding to standalone worker defaults.
  // A session's first-party MCP token can carry a non-default permission set
  // (how an operator hands a manager-style session the orchestration tools),
  // but never one out-ranking its creator: every requested permission must be
  // held by the creating grant. A top-level omission keeps the deployment's
  // normal worker defaults. A child omission inherits its creator's exact
  // effective grant, preserving a host/operator's narrowed capability boundary
  // through the whole session tree.
  const parentFirstPartyMcpPermissions = parentSession
    ? [...(parentSession.firstPartyMcpPermissions ?? DEFAULT_FIRST_PARTY_MCP_PERMISSIONS)]
    : null;
  requireDeveloperSetupDelegatedPermissions(turnExecutionPolicy, payload.firstPartyMcpPermissions);
  if (
    parentFirstPartyMcpPermissions &&
    payload.firstPartyMcpPermissions?.some(
      (permission) => !hasPermission(parentFirstPartyMcpPermissions, permission),
    )
  ) {
    throw new HTTPException(403, {
      message: "child first-party MCP permissions may only narrow the parent session grant",
    });
  }
  // A worker-signed creator may itself carry less authority than its parent
  // session (for example a narrowly delegated spawn token). Inherit the
  // intersection in the shared canonical default order so null/default parent
  // policies cannot expand when runtime signing resolves them. Organization
  // powers are inherited only when the token carries them literally, so a
  // narrowed token leaves them out instead of refusing the child.
  let firstPartyMcpPermissions =
    payload.firstPartyMcpPermissions ??
    (parentFirstPartyMcpPermissions
      ? parentFirstPartyMcpPermissions.filter((permission) =>
          WORKSPACE_KEY_ACCOUNT_LITERAL_PERMISSIONS.includes(permission)
            ? hasLiteralPermission(grant.permissions, permission)
            : hasPermission(grant.permissions, permission),
        )
      : grant.permissionMode === "explicit"
        ? DEFAULT_FIRST_PARTY_MCP_PERMISSIONS.filter((permission) =>
            hasPermission(grant.permissions, permission),
          )
        : null);
  if (!parentSession) {
    // A ready-made agent's setup chat adds no automations itself (see
    // agentSetupChatPermissions); its children inherit the narrower set.
    const setupChatPermissions = agentSetupChatPermissions(
      creationMetadata,
      firstPartyMcpPermissions ??
        DEFAULT_FIRST_PARTY_MCP_PERMISSIONS.filter((permission) =>
          hasPermission(grant.permissions, permission),
        ),
    );
    firstPartyMcpPermissions =
      requireSetupChatPermissionsLeft(setupChatPermissions) ?? firstPartyMcpPermissions;
  }
  if (firstPartyMcpPermissions && firstPartyMcpPermissions.length === 0) {
    // An empty set would sign an unusable zero-permission token; the default
    // worker set is expressed by omitting the field.
    throw new HTTPException(422, {
      message:
        "firstPartyMcpPermissions must not be empty; omit it for the default worker permission set",
    });
  }
  requireExplicitPermissionDelegation(grant, firstPartyMcpPermissions ?? []);
  // A child keeps what its parent's agent literally holds (that was checked
  // when the parent got it) and the token creating it still carries literally;
  // anything else needs the caller's own grant. A token narrowed below its
  // chat's set never hands a child back what it lacks.
  requireAgentOrganizationPermissionsHeld(
    authorization ?? requestOptions.organizationAuthority,
    grant,
    (firstPartyMcpPermissions ?? []).filter(
      (permission) =>
        !parentFirstPartyMcpPermissions?.includes(permission) ||
        !hasLiteralPermission(grant.permissions, permission),
    ),
  );
  for (const permission of firstPartyMcpPermissions ?? []) {
    if (!hasPermission(grant.permissions, permission)) {
      throw new HTTPException(403, {
        message: `cannot grant first-party MCP permission beyond the creating grant: ${permission}`,
      });
    }
  }
  // A goal-bearing session with an explicit/effective permission set must
  // already carry goals:manage. Without it the worker cannot stop its own
  // continuation loop, but silently adding it would violate the child
  // authority contract: a child inherits or narrows its creator's exact grant
  // and never gains an unrequested permission. Top-level omission remains the
  // deployment's worker default, which includes the goal tools.
  if (
    effectiveGoal &&
    firstPartyMcpPermissions &&
    !firstPartyMcpPermissions.includes("goals:manage")
  ) {
    if (effectiveGoal === automaticGoal) effectiveGoal = undefined;
    else
      throw new HTTPException(422, {
        message:
          "goal-bearing sessions require goals:manage in the resulting first-party MCP permission set",
      });
  }
  // Tool visibility is independent from permission authority. A child that
  // omits the field inherits the parent's exact effective selection; a
  // top-level omission selects the workspace's exact default catalog (or the
  // deployment default when the workspace has not configured one).
  const deploymentFirstPartyMcpToolPolicy = resolveFirstPartyMcpToolPolicy(settings);
  const workspaceFirstPartyDefaults = workspaceSessionToolDefaults?.firstPartyMcpTools?.filter(
    (tool) => deploymentFirstPartyMcpToolPolicy.allowed.includes(tool),
  );
  const resolvedCreatorFirstPartyMcpTools = resolveFirstPartyMcpToolsForCreate(
    payload.firstPartyMcpTools,
    parentSession
      ? resolveSessionFirstPartyMcpTools(settings, parentSession, workspace.settings)
      : undefined,
    workspaceFirstPartyDefaults && !parentSession
      ? {
          ...deploymentFirstPartyMcpToolPolicy,
          default: workspaceFirstPartyDefaults,
        }
      : deploymentFirstPartyMcpToolPolicy,
  );
  // Capabilities only narrow the creator's exact legacy selection; "all" keeps it.
  const followsFirstPartyDefaults =
    payload.firstPartyMcpTools === undefined &&
    (!parentSession || parentSession.toolPolicy.firstPartyMode === "workspace_default");
  // A child following defaults keeps its parent's guaranteed additions; a
  // top-level session takes them from its trusted entry point.
  const firstPartyAdditions = followsFirstPartyDefaults
    ? (parentSession
        ? (parentSession.toolPolicy.firstPartyAdditions ?? [])
        : (requestOptions.firstPartyMcpToolAdditions ?? [])
      ).filter((tool) => deploymentFirstPartyMcpToolPolicy.allowed.includes(tool))
    : [];
  if (followsFirstPartyDefaults) {
    toolPolicy = {
      ...toolPolicy,
      firstPartyMode: "workspace_default",
      ...(firstPartyAdditions.length
        ? { firstPartyAdditions: [...new Set(firstPartyAdditions)] }
        : {}),
    };
  }
  const creatorFirstPartyMcpTools = firstPartyAdditions.length
    ? [...new Set([...resolvedCreatorFirstPartyMcpTools, ...firstPartyAdditions])]
    : resolvedCreatorFirstPartyMcpTools;
  const firstPartyMcpTools = applySessionAgentConfigWriteThrough({
    config: agentConfig,
    firstPartyMcpTools: creatorFirstPartyMcpTools,
    // Only an agent's own explicit list is checked strictly against the
    // capabilities: it reads the live tool catalog, so a conflict is its
    // mistake. An API or SDK client was built against a capability map that
    // grows (a tool can move under a capability it turns off), so its list is
    // narrowed to the capabilities like the default selection, never refused.
    // Slack computes its own baseline selection.
    explicitFirstPartyMcpTools:
      agentConfigCreator === "slack" || grant.principalKind !== "agent_attempt"
        ? undefined
        : payload.firstPartyMcpTools,
    tools: [],
    toolPolicy,
    productServerIds: [],
  }).firstPartyMcpTools;
  tools = newSessionKnowledgeSearchTools(
    tools,
    agentConfig,
    firstPartyMcpTools,
    settings.mcpServers,
  );
  const openingTools = newSessionOpeningTools(tools, firstPartyMcpTools, payload.modelContextTools);
  // Creation's stored tool snapshot can omit configured workspace defaults.
  // Freeze initial-turn accounts against the same executable policy as later
  // messages; explicit selections and exclusions remain exact.
  const connectionAccountTools = sessionToolsForConnectionAccounts({
    session: { tools: tools.filter((tool) => !isLapsedToolRef(tool)), toolPolicy },
    runtimeMcpServers: runtimeSettings.mcpServers,
    defaultMcpServerIds: workspaceSessionToolPolicyDefaultServerIdsFor(
      capabilityRuntimeSettings.mcpServers,
      workspace.settings,
    ),
  });
  const {
    personalConnectionDelegations,
    mcpAccountBindings,
    connectionAccountIntent: frozenConnectionAccountIntent,
    omittedSelections: omittedPicks,
  } = await measureSessionStartPhase(unresolvedDeps.observability, "connection_freeze", () =>
    freezeConnectionAccounts({
      db,
      accountId: grant.accountId,
      workspaceId,
      settings: runtimeSettings,
      tools: connectionAccountTools,
      resources,
      source: connectionDelegationSource,
      // Picks for a lapsed carried connector left out above go with it.
      authoritySelections: lapsedPickConnectors.length
        ? payload.connectionAccounts?.filter(
            (selection) =>
              !lapsedPickConnectors.some((omitted) => omitted.serverId === selection.serverId),
          )
        : payload.connectionAccounts,
      autoConnect: { settings: unresolvedDeps.settings },
      // An account picked from a list loaded earlier may have stopped
      // working since: start without it instead of refusing the message.
      unusableSelections: "omit",
    }),
  );
  const connectionAccountIntent = withLapsedConnectorPicks(
    frozenConnectionAccountIntent,
    payload.connectionAccounts,
    lapsedPickConnectors,
  );
  const omittedSelections = [...lapsedAsOmitted(lapsedToolOmissions), ...omittedPicks];
  if (effectiveGoal) {
    const missingGoalTools = ["goal_update", "goal_progress", "goal_complete", "goal_pause"].filter(
      (name) => !firstPartyMcpTools.includes(name as FirstPartyMcpToolName),
    );
    if (missingGoalTools.length > 0 && effectiveGoal === automaticGoal) {
      effectiveGoal = undefined;
    } else if (missingGoalTools.length > 0) {
      throw new HTTPException(422, {
        message: `goal-bearing sessions require first-party MCP tools: ${missingGoalTools.join(", ")}`,
      });
    }
  }
  // Parent linkage: a worker is linked to its manager ONLY from the
  // worker-signed sessionId claim on the creating grant — the manager
  // session's own id, signed into the delegated token by the worker and never
  // agent- or caller-controlled. A grant without that claim (a workspace API
  // key, any non-delegated grant) creates a parentless top-level session.
  //
  // We deliberately do NOT honor a caller-supplied parentSessionId: it would
  // let any sessions:create grant aim a worker at an arbitrary session's id so
  // its completion wake injects a user.message + queued turn into that session
  // without holding sessions:control on it (a cross-session write escalation).
  // The claim is the only trustworthy parent source.
  // Shared-sandbox placement (addendum 05 §D.2/§D.3, decision I10/OD-S1).
  //
  // The DEFAULT rule is context-dependent and resolved server-side from the
  // TRUSTED claim, never caller-supplied: when `sandbox` is omitted, a session
  // spawned FROM INSIDE a session (parentSessionId present ⇒ a worker-signed
  // sessionId claim) defaults to "shared" (join the creator's box); a top-level
  // create (no parent) defaults to "new" (a private singleton box). Explicit
  // values always win — except a named `targetSandboxId` is a different compute
  // home, not a share of the creator's box. Omission plus a machine target
  // therefore defaults to "new" so the honest-label selfhosted home can fire
  // (a backend:"none" parent has no box to share; inheriting "none" then 422s
  // at seed). Explicit shared/{groupId} plus a machine target is contradictory
  // and 422s rather than silently dropping the target.
  //
  // null sandboxGroupId ⇒ createSession seeds the new row's own id (singleton,
  // today's 1:1 behavior). A shared/{groupId} spawn inherits the box's backend
  // (it is literally the same box; the child cannot pick its own). Cross-
  // workspace sharing is forbidden by construction: getSession/
  // getAnySessionInGroup are RLS-workspace-scoped, so a foreign parent/group
  // returns null → 404; the group uuid is NOT an access boundary, the workspace
  // filter is (stress (e)).
  if (payload.targetSandboxId && payload.sandbox !== undefined && payload.sandbox !== "new") {
    throw new HTTPException(422, {
      message:
        "targetSandboxId requires an own sandbox (omit sandbox or pass 'new'); it cannot join a shared group",
    });
  }
  const sandboxChoice =
    payload.sandbox ?? (payload.targetSandboxId ? "new" : parentSessionId ? "shared" : "new");
  let sandboxGroupId: string | null = null;
  let inheritedBackend: Session["sandboxBackend"] | undefined;
  let inheritedSandboxOs: Session["sandboxOs"] | undefined;
  // The size of the box a shared spawn joins. A box keeps the size it was
  // created with, so every session of a group carries the group's size.
  let inheritedSandboxSize: NonNullable<Session["sandboxSize"]> | undefined;
  // A Free or unpaid organization's box is never large, so its sessions are
  // created standard and never split a box over size. Read only when a large
  // size is asked for where the deployment offers it.
  const planAllowsLarge =
    payload.sandboxSize === "large" && sandboxSizeOffered(settings, "compute", "large")
      ? await organizationPlanAllowsLargeSandbox(db, settings, {
          accountId: grant.accountId,
          workspaceId,
        })
      : false;
  // Whether this deployment can give this session on `backend` the large size.
  const largeSizeOffered = (backend: Session["sandboxBackend"]): boolean => {
    const managed = managedSessionGroupBackend(settings.sandboxBackend, backend);
    return managed !== null && sandboxSizeOffered(settings, managed, "large") && planAllowsLarge;
  };
  let inheritedActiveTarget: {
    sandboxId: string;
    workingDir: string | null;
  } | null = null;
  // Variable Sets no longer split boxes (W1 secrets delivery): user secrets are
  // resolved per command from `{{secret:…}}` references and never ride the box
  // manifest, so sessions with different selections share a box safely.
  // RIG-AWARE GROUPING (M3): the
  // box's rig-baked setup/tooling is fixed at cold-create, so a session joining a
  // shared box must ride the SAME frozen rig_version_id. A mismatch is a genuine
  // shared-state conflict (the box was set up for a different rig) — the INHERITED
  // default falls back to an own box, an EXPLICIT shared/{groupId} request 422s at
  // create rather than poisoning the first turn on the lease's rig-conflict guard.
  // null on either side = compatible (a rig-less session shares with a rig-less
  // box exactly as today); the boxless backend:'none' exemption is shared with the
  // env gate (no box state to conflict).
  const rigVersionMatchesGroup = (memberRigVersionId: string | null): boolean =>
    memberRigVersionId === frozenRigVersionId;
  if (sandboxChoice === "shared") {
    if (!parentSessionId) {
      throw new HTTPException(422, {
        message:
          "sandbox:'shared' requires a parent session (spawn from inside a session); use 'new' for a top-level create.",
      });
    }
    if (!parentSession) {
      throw new Error("trusted parent session was not resolved");
    }
    const parent = parentSession;
    const parentBoxed = parent.sandboxBackend !== "none";
    const parentSize = parent.sandboxSize ?? "standard";
    // An omitted `sandbox` with a size the creator's box does not have, which
    // an own box could have, means an own box at that size. A child naming
    // `sandbox` explicitly joins and keeps the box's size.
    const sizeSplit =
      payload.sandbox === undefined &&
      parentBoxed &&
      payload.sandboxSize !== undefined &&
      payload.sandboxSize !== parentSize &&
      (payload.sandboxSize === "standard" ||
        largeSizeOffered(payload.sandboxBackend ?? settings.sandboxBackend));
    let rigMismatch = parentBoxed && !rigVersionMatchesGroup(parent.rigVersionId ?? null);
    if (parentBoxed && !rigMismatch) {
      const memberRigVersionIds = await listDistinctRigVersionIdsInGroup(
        db,
        workspaceId,
        parent.sandboxGroupId,
      );
      rigMismatch = !memberRigVersionIds.every((memberRigVersionId) =>
        rigVersionMatchesGroup(memberRigVersionId),
      );
    }
    if (rigMismatch) {
      if (payload.sandbox === "shared") {
        // The caller explicitly asked to share while carrying a different rig —
        // surface the conflict at create time, not turn time.
        throw new HTTPException(422, {
          message:
            "sandbox:'shared' requires the same sandbox environment as the creator's box (setup is fixed at creation); omit sandbox or pass 'new' when selecting a different sandbox environment.",
        });
      }
      // Inherited default: deterministic separation on the genuine shared-state
      // conflict — the worker gets its own box (resolved like a top-level
      // create: payload.sandboxBackend, else the deployment default) and its
      // turn runs.
    } else if (!sizeSplit) {
      sandboxGroupId = parent.sandboxGroupId;
      inheritedBackend = parent.sandboxBackend;
      inheritedSandboxOs = parent.sandboxOs;
      inheritedSandboxSize = parentSize;
      // A Connected Machine route is session-local even when two sessions share
      // one logical sandbox group. Copy the trusted parent's exact active route
      // so an omitted child sandbox really does share the creator's current box
      // instead of creating a selfhosted row with no bound agent.
      inheritedActiveTarget = parent.activeSandboxId
        ? {
            sandboxId: parent.activeSandboxId,
            workingDir: parent.workingDir,
          }
        : null;
    }
  } else if (typeof sandboxChoice === "object") {
    const member = await getAnySessionInGroup(db, workspaceId, sandboxChoice.groupId);
    if (!member) {
      throw new HTTPException(404, {
        message: `sandbox group not found in workspace: ${sandboxChoice.groupId}`,
      });
    }
    if (member.sandboxBackend !== "none") {
      // Deterministic all-members check for the frozen rig version (M3): the
      // box's rig setup is fixed at creation, so every member must ride the rig
      // this create resolved (or the group is rig-less and so is this create).
      const memberRigVersionIds = await listDistinctRigVersionIdsInGroup(
        db,
        workspaceId,
        sandboxChoice.groupId,
      );
      if (
        !memberRigVersionIds.every((memberRigVersionId) =>
          rigVersionMatchesGroup(memberRigVersionId),
        )
      ) {
        throw new HTTPException(422, {
          message: `sandbox group ${sandboxChoice.groupId} uses a different sandbox environment (setup is fixed at creation); select the group's sandbox environment or omit sandbox for a separate box.`,
        });
      }
    }
    sandboxGroupId = sandboxChoice.groupId;
    inheritedBackend = member.sandboxBackend;
    inheritedSandboxOs = member.sandboxOs;
    inheritedSandboxSize = member.sandboxSize ?? "standard";
    // Naming the creator's own group is the explicit spelling of "shared".
    // The machine route is session-local, so copy the trusted parent's exact
    // route as the omitted default does; otherwise the child lands on the
    // group's managed box, a different filesystem from the creator's machine.
    if (parentSession && parentSession.sandboxGroupId === sandboxChoice.groupId) {
      inheritedActiveTarget = parentSession.activeSandboxId
        ? {
            sandboxId: parentSession.activeSandboxId,
            workingDir: parentSession.workingDir,
          }
        : null;
    }
  }
  // else "new": leave sandboxGroupId null → own singleton group (group ≡ id).
  // A working dir is only meaningful for a TARGETED machine (it is the chosen
  // box's path/cwd base). Present without a targetSandboxId is a malformed request
  // — reject it at the edge (mirrors the backend:'none' guard) rather than silently
  // dropping it, since the default group box has no working-dir seam yet.
  if (payload.workingDir !== undefined && !payload.targetSandboxId) {
    throw new HTTPException(422, {
      message:
        "workingDir requires targetSandboxId (it is the targeted machine's working directory)",
    });
  }
  // A registry-built selfhosted client is deliberately inert: it has no live
  // agent identity until a concrete Connected Machine is named. Reject an own
  // targetless home before persisting a session whose first turn can only fail.
  // Shared children retain their already-bound group through inheritedBackend.
  if (
    inheritedBackend === undefined &&
    !payload.targetSandboxId &&
    (payload.sandboxBackend ?? settings.sandboxBackend) === "selfhosted"
  ) {
    throw new HTTPException(422, {
      message: "selfhosted sessions require targetSandboxId; select an online Connected Machine",
    });
  }
  // Honest-label (Stage-D closure): a session TARGETED at a Connected
  // Machine (a selfhosted sandbox) runs machine-primary every turn, so its HOME
  // sandbox_backend must read "selfhosted" — not the deployment cloud default —
  // so the session row + first turn honestly reflect where the agent runs (the
  // Machines dashboard, the turn's warm-metering, and the file-download plane all
  // key off this). GUARDS: (1) only when not inheriting a shared box
  // (inheritedBackend undefined). Named targetSandboxId already 422s
  // shared/{groupId} and defaults omission to own-box above, so this check is a
  // backstop if those placement rules change; a shared spawn without a target
  // is still literally the creator's box and must NOT be relabeled; (2) only
  // when the target's kind is actually "selfhosted" — targetSandboxId also
  // accepts a first-class MODAL sandbox id (resolveTarget), which must never be
  // mislabeled. A not-found / non-selfhosted / modal target falls through to the
  // default; the seed swap in createAndStartSession still validates
  // ownership/liveness and 422s a bad target. (3) only when the feature flags
  // that make the worker actually take the machine-primary path are ON
  // (sandboxOwnershipEnabled + sandboxSelfhostedEnabled/routing) — otherwise the
  // worker ignores the active pointer and a home="selfhosted" turn would fall to
  // the registry client with no bound agentId and throw; with the flags off we
  // keep the cloud default and the machine layers as a (pre-honest-label) overlay.
  // sandbox_os (the OS axis the worker's group-box resume + the OS-labeling
  // surfaces key off) must ALSO reflect the targeted machine, not the "linux"
  // schema default — a session run on a macOS Connected Machine that labels
  // itself linux lies to those surfaces. Derived under the SAME guards as the
  // backend relabel; the enrollment (joined via the sandbox's enrollmentId)
  // carries the OS. enrollmentOsValues and the sessions.sandbox_os value set are
  // both ("linux","macos","windows"), so a known value maps 1:1; any other value
  // is left to the "linux" default (never write a value no reader understands).
  let machineHomeBackend: Session["sandboxBackend"] | undefined;
  let machineHomeOs: Session["sandboxOs"] | undefined;
  if (
    payload.targetSandboxId &&
    inheritedBackend === undefined &&
    settings.sandboxOwnershipEnabled &&
    settings.sandboxSelfhostedEnabled
  ) {
    const targetSandbox = await getSandbox(
      db,
      personalResourceSubjectId ? { ...grant, subjectId: personalResourceSubjectId } : grant,
      payload.targetSandboxId,
    );
    if (targetSandbox?.kind === "selfhosted") {
      machineHomeBackend = "selfhosted";
      if (targetSandbox.enrollmentId) {
        const enrollment = await getEnrollment(
          db,
          targetSandbox.workspaceId,
          targetSandbox.enrollmentId,
        );
        if (
          enrollment &&
          (enrollment.os === "macos" || enrollment.os === "windows" || enrollment.os === "linux")
        ) {
          machineHomeOs = enrollment.os;
        }
      }
    }
  }
  // A child of a chat stored on a removed backend (OpenSandbox) is created on
  // this deployment's backend, where its parent's next turn also runs.
  const effectiveSandboxBackend = currentSandboxBackendFor(
    settings,
    inheritedBackend ?? machineHomeBackend ?? payload.sandboxBackend ?? settings.sandboxBackend,
  );
  const effectiveSandboxOs = inheritedSandboxOs ?? machineHomeOs;
  // Never refuses a create: a size this deployment does not offer for the
  // session's box is the standard size.
  const effectiveSandboxSize =
    inheritedSandboxSize ??
    (payload.sandboxSize === "large" && largeSizeOffered(effectiveSandboxBackend)
      ? "large"
      : "standard");
  const effectiveSeedTarget = payload.targetSandboxId
    ? {
        sandboxId: payload.targetSandboxId,
        workingDir: payload.workingDir ?? null,
      }
    : inheritedActiveTarget;
  // A Personal (Only me) machine never runs an organization agent chat, named
  // on create or inherited by a worker, wherever the machine came from: the
  // request, a default, or the parent's box a worker joins.
  if (effectiveSeedTarget && (orgAgent || parentSession?.orgAgent)) {
    await refuseOrgAgentChatMachine(
      db,
      {
        accountId: grant.accountId,
        workspaceId,
        subjectId: personalResourceSubjectId ?? grant.subjectId ?? "",
      },
      effectiveSeedTarget.sandboxId,
    );
  }
  if (
    effectiveSandboxBackend === "selfhosted" &&
    effectiveSeedTarget === null &&
    managedSessionGroupBackend(settings.sandboxBackend, effectiveSandboxBackend) === null
  ) {
    throw new HTTPException(422, {
      message:
        "self-hosted execution runs on a Connected Machine, but no machine was selected or inherited; connect the parent session to a machine or provide machineTarget",
    });
  }
  if (payload.startMode !== "realtime" && !requiresAcceptedSubscriptionFunding(model)) {
    const frozenCreationInitiator = await measureSessionStartPhase(
      unresolvedDeps.observability,
      "initiator_freeze",
      () =>
        withWorkspaceSessionActivityRls(db, workspaceId, (scopedDb) =>
          frozenInitiatorForCommandActor(
            scopedDb,
            workspaceId,
            creationInitiator.actor ??
              (creationInitiator.initiator?.kind === "service"
                ? {
                    type: "service",
                    subjectId: creationInitiator.initiator.subjectId,
                    ...(creationInitiator.context ? { context: creationInitiator.context } : {}),
                  }
                : { type: "human", subjectId: creationInitiator.initiator!.subjectId }),
            grant.subjectLabel ?? creationInitiator.initiator?.label,
          ),
        ),
    );
    await measureSessionStartPhase(unresolvedDeps.observability, "allowance", () =>
      requireLimit(deps, {
        accountId: grant.accountId,
        workspaceId,
        initiatingHumanSubjectId: initiatingHumanForAllowance(frozenCreationInitiator),
        action: "agent_run:create",
        quantity: 1,
        model,
        billingOrigin,
      }),
    );
  }
  const initialLearning =
    payload.agentLearning && Object.keys(payload.agentLearning).length
      ? payload.agentLearning
      : null;
  const initialLearningContext =
    initialLearning && authorization
      ? await knowledgeContextForAccess(deps, authorization, "sessions:control")
      : null;
  if (initialLearning && initialLearningContext?.actor.kind !== "human") {
    throw new HTTPException(403, {
      message: "Chat learning settings require authenticated human session control",
    });
  }
  const initialLearningScope =
    effectiveVisibility === "user_private" || sessionScope.memoryScope === "user"
      ? ("personal" as const)
      : ("workspace" as const);
  const initialLearningActor = initialLearningContext?.actor;
  const initialUsageLimit =
    initialUsageLimitActor && payload.usageLimitMicros != null
      ? { actor: initialUsageLimitActor, limitMicros: payload.usageLimitMicros }
      : hostInitialUsageLimit
        ? {
            actor: { type: "host" as const, subjectId: hostInitialUsageLimit.subjectId },
            limitMicros: hostInitialUsageLimit.limitMicros,
          }
        : null;
  const applyInitialUsageLimit = initialUsageLimit
    ? async (tx: Database, sessionId: string) =>
        await applyInitialSessionUsageLimit(tx, {
          accountId: grant.accountId,
          workspaceId,
          sessionId,
          limitMicros: initialUsageLimit.limitMicros,
          actor: initialUsageLimit.actor,
          producerEnabled: sessionUsageLimitsProducerEnabled(unresolvedDeps.settings),
        })
    : null;
  const beforeCreateCommit =
    initialLearning && initialLearningContext && initialLearningActor?.kind === "human"
      ? async (tx: Database, sessionId: string) => {
          await externalBeforeCreateCommit?.(tx);
          await applyInitialUsageLimit?.(tx, sessionId);
          await saveAgentLearningSettings(
            tx,
            {
              ...initialLearningContext,
              actor: { ...initialLearningActor, settingsScopes: [initialLearningScope] },
            },
            {
              scope: initialLearningScope,
              source: { kind: "chat", id: sessionId },
              operationId: sessionId,
              expectedVersion: 0,
              settings: initialLearning,
            },
          );
        }
      : applyInitialUsageLimit
        ? async (tx: Database, sessionId: string) => {
            await externalBeforeCreateCommit?.(tx);
            await applyInitialUsageLimit(tx, sessionId);
          }
        : externalBeforeCreateCommit;
  let createOutcome: CreateSessionOutcome;
  try {
    createOutcome = await createAndStartSessionWithOutcome({
      ...(payload.requestedSessionId ? { requestedSessionId: payload.requestedSessionId } : {}),
      db,
      bus,
      workflowClient,
      ...(unresolvedDeps.schedulePromptPostCommit
        ? { schedulePostCommit: unresolvedDeps.schedulePromptPostCommit }
        : {}),
      codeSearchDeploymentPolicy: codeSearchDeploymentPolicy(deps.settings),
      accountId: grant.accountId,
      workspaceId,
      visibility: effectiveVisibility,
      initialMessage: payload.initialMessage ?? "",
      surface,
      billingOrigin,
      metrics: unresolvedDeps.observability ?? null,
      ...(unresolvedDeps.observability
        ? { startupObservability: unresolvedDeps.observability }
        : {}),
      deferInitialTurn: payload.startMode === "realtime",
      modelContext: payload.modelContext ?? null,
      timeZone: payload.timeZone ?? null,
      ...(openingTools.length ? { openingTools } : {}),
      resources,
      skills,
      bundledSkillIds,
      tools,
      toolPolicy,
      ...(payload.clientEventId ? { clientEventId: payload.clientEventId } : {}),
      model,
      reasoningEffort,
      latencyMode,
      turnExecutionPolicy,
      // A shared spawn inherits the box's backend; a caller-supplied
      // sandboxBackend on a shared spawn is ignored (it is the same box). A
      // machine-targeted create (top-level or own-box child) labels the home
      // "selfhosted" (machineHomeBackend), overriding the caller/deployment
      // default so the row matches where the session actually runs.
      sandboxBackend: effectiveSandboxBackend,
      // Mirror the backend relabel on the OS axis: a machine-targeted own-box
      // create carries a derived OS; shared spawns inherit the exact parent box.
      ...(effectiveSandboxOs ? { sandboxOs: effectiveSandboxOs } : {}),
      ...(effectiveSandboxSize === "large" ? { sandboxSize: effectiveSandboxSize } : {}),
      sandboxGroupId,
      metadata: creationMetadata ?? {},
      ...(beforeCreateCommit ? { beforeCreateCommit } : {}),
      // External continuation rechecks its authority under the membership
      // fence. It only reads there, so the create holds the fence shared:
      // ordered against every membership change (those writers hold it
      // exclusively) without queueing the organization's creates and
      // messages behind each other.
      ...(externalCommitAuthorizer ? { organizationMembershipFence: "shared" as const } : {}),

      ...(payload.startMode !== "realtime"
        ? {
            captureInitialTurnAuthority: async (
              tx: Database,
              sessionId: string,
              turnId: string,
            ) => {
              await captureLinkedAuthority?.(tx, sessionId, turnId);
              if (initialAppActionGrant)
                await recordTurnAppActionGrant(tx, {
                  accountId: grant.accountId,
                  workspaceId,
                  turnId,
                  grant: initialAppActionGrant,
                });
              if (requiresAcceptedSubscriptionFunding(model)) {
                await requireLimit(
                  { ...deps, db: tx },
                  {
                    accountId: grant.accountId,
                    workspaceId,
                    initiatingHumanSubjectId: await getSessionTurnInitiatingHumanSubjectId(
                      tx,
                      workspaceId,
                      turnId,
                    ),
                    action: "agent_run:create",
                    quantity: 1,
                    model,
                    billingOrigin,
                    acceptedTurn: { sessionId, turnId },
                  },
                );
              }
              if (attachmentOwner)
                await acceptSessionFileAttachments(tx, {
                  accountId: grant.accountId,
                  workspaceId,
                  sessionId,
                  turnId,
                  subjectId: attachmentOwner,
                  resources,
                });
            },
          }
        : {}),
      ...(creationInitiator.initiator ? { createdBy: creationInitiator.initiator } : {}),
      ...(creationInitiator.context ? { createdByContext: creationInitiator.context } : {}),
      createdByActor: creationInitiator.actor ?? null,
      // Frozen rig binding (M3): both null for a rig-less session (today's path).
      rigId: frozenRigId,
      rigVersionId: frozenRigVersionId,
      channelId,
      goal: effectiveGoal ?? null,
      initialAutomaticTitle,
      // Per-session persona instructions (already trimmed/validated by the
      // contracts schema). Persisted on the row; composed system-level at turn
      // time. Not surfaced as an event.
      instructions: payload.instructions ?? null,
      // The agent the chat starts with: its Instructions are a prompt layer
      // of their own, never copied into `instructions`.
      ...(payload.agentId
        ? {
            boundAgentId: payload.agentId,
            ...(requestOptions.agentAccessSubjectId
              ? { boundAgentSubjectId: requestOptions.agentAccessSubjectId }
              : {}),
          }
        : {}),
      ...(orgAgent
        ? {
            boundOrgAgent: {
              agentId: orgAgent.binding.agentId,
              version: orgAgent.binding.version,
              promptVersion: orgAgent.binding.promptVersion,
              overrides: orgAgent.binding.overrides,
            },
          }
        : {}),
      // No person answers during the task. Never inherited by a child.
      ...(payload.unattended === true ? { unattended: true } : {}),
      // Session and agent-config vault narrowing, intersected (AX-2). Ancestor
      // policies apply again whenever this session resolves a reference.
      vaultPolicy: intersectVaultPolicies(
        lowercaseVaultPolicy(payload.vaultPolicy ?? VAULT_POLICY_ALL),
        lowercaseVaultPolicy(payload.agent?.vaultPolicy ?? VAULT_POLICY_ALL),
      ),
      policyRole: payload.policyRole ?? null,
      agentAccess: sessionScope.agentAccess,
      scopeSubjectId: sessionScope.scopeSubjectId,
      memoryScope: sessionScope.memoryScope,
      firstPartyMcpPermissions,
      firstPartyMcpTools,
      agentConfig,
      mcpServers: sessionMcpServers.dbServers,
      mcpApprovalPolicies,
      sessionMcpServers: sessionMcpServers.metadata,
      personalConnectionDelegations,
      mcpAccountBindings,
      connectionAccountIntent,
      ...(omittedSelections.length
        ? { initialConnectionAccountGaps: connectionAccountGaps(omittedSelections) }
        : {}),
      initialPersonalResourceAttachmentIntent: payload.personalResourceAttachment ?? null,
      workspaceCustomModel: isWorkspaceCustomModelId(settings, model),
      retainWorkspaceCustomModel: parentSession !== null && model === inheritedModel,
      ...(xaiProviderAccountAuthoritySnapshot ? { xaiProviderAccountAuthoritySnapshot } : {}),
      ...(claudeProviderAccountAuthoritySnapshot ? { claudeProviderAccountAuthoritySnapshot } : {}),
      parentSessionId,
      createIdempotencyKey: payload.idempotencyKey ?? null,
      selectedInstalledSkillIds,
      initialAgentLearning: payload.agentLearning,
      maxNestedAgentDepthOverride: payload.maxNestedAgentDepth ?? null,
      allowNestedAgentDepthIncrease: hasPermission(grant.permissions, "workspace:admin"),
      subjectId: grant.subjectId,
      // Create-time machine targeting (A-2a): when a target sandbox is named, the
      // active-sandbox pointer is seeded race-free inside createAndStartSession
      // (after the row exists, before the first turn dispatches). Validation
      // (ownership/liveness) lives in swapActiveSandbox; an invalid target 422s.
      seedTargetSandbox: effectiveSeedTarget
        ? {
            sandboxId: effectiveSeedTarget.sandboxId,
            settings,
            workingDir: effectiveSeedTarget.workingDir,
            resourceSubjectId: personalResourceSubjectId,
          }
        : null,
      consumeNewSessionDraft:
        payload.expectedNewSessionDraftRevision !== undefined && payload.startMode !== "realtime"
          ? {
              subjectId: grant.subjectId,
              expectedRevision: payload.expectedNewSessionDraftRevision,
              expectedSnapshot: expectedNewSessionDraftSnapshot!,
              acceptedSelection: {
                channelId,
                targetSandboxId: payload.targetSandboxId ?? null,
                workingDir: payload.targetSandboxId ? (payload.workingDir ?? null) : null,
              },
            }
          : null,
      rememberNewSessionSelection:
        payload.expectedNewSessionDraftRevision !== undefined && payload.startMode === "realtime"
          ? {
              subjectId: grant.subjectId,
              acceptedSelection: {
                channelId,
                targetSandboxId: payload.targetSandboxId ?? null,
                workingDir: payload.targetSandboxId ? (payload.workingDir ?? null) : null,
              },
            }
          : null,
    });
  } catch (error) {
    if (error instanceof PersonalResourceAttachmentAcceptanceError) {
      throw new HTTPException(
        error.kind === "invalid" ? 422 : error.kind === "forbidden" ? 403 : 409,
        { message: error.message, cause: error },
      );
    }

    if (error instanceof AgentCommandAuthorityError) {
      throw new HTTPException(403, { message: error.message });
    }
    if (error instanceof SessionIdConflictError) {
      throw new HTTPException(409, {
        message: "requested session id is already in use",
      });
    }
    if (error instanceof NewSessionDraftConflictError) {
      throw new HTTPException(409, {
        message: error.message,
        cause: error,
      });
    }
    if (error instanceof SessionCreateIdempotencyConflictError) {
      throw new HTTPException(409, { message: error.message, cause: error });
    }
    throw error;
  }
  if (omittedSelections.length > 0 && createOutcome.outcome === "created")
    await reportOmittedConnectionAccounts(unresolvedDeps, {
      workspaceId,
      sessionId: createOutcome.session.id,
      turnId: createOutcome.session.initialTurnId,
      omitted: omittedSelections,
    });
  return await withSessionCreateUsageRecording({
    deps,
    grant,
    workspaceId,
    startMode: payload.startMode,
    origin: creationInitiator.actor ? "system" : "user",
    createOutcome,
  });
}

/** @internal Fixed public projection; the committed session outcome remains authoritative. */
export function reportSessionUsageRecordingFailure(_error: unknown): void {
  console.warn(
    "[sessions] usage recording failed after committed session create; returning committed outcome",
    {
      errorClass: "UsageRecordingError",
      errorCode: "session_create_usage_recording_failed",
      origin: "core",
    },
  );
}

/** Backward-compatible entity-returning request path for REST and core callers. */
export async function createSessionForRequest(
  deps: ApiRouteDeps,
  grant: AccessGrant,
  workspaceId: string,
  rawPayload: unknown,
  authorization?: AccessGrantAuthorization,
  requestOptions?: SessionCreateRequestOptions,
): Promise<CreateSessionResponse> {
  return (
    await createSessionForRequestWithOutcome(
      deps,
      grant,
      workspaceId,
      rawPayload,
      authorization,
      undefined,
      requestOptions,
    )
  ).session;
}

function sessionPromptBoundaryRequestHash(input: {
  delivery: MessageDelivery;
  controlEtag: string | null;
  expectedDraftRevision: number | null;
  text: string;
  annotations: SubmittedTimelineAnnotation[];
  modelContext: string | null;
  resources: ResourceRef[];
  composerDraftResources?: ResourceRef[];
  model: string | null;
  reasoningEffort: ReasoningEffort | null;
  latencyMode: "standard" | "priority" | "fast" | "ultrafast" | null;
  source: "user" | "api";
  mcpCredentialUpdates: SessionMcpCredentialUpdateInput[];
  connectionAccounts?: McpConnectionAccountSelection[];
  personalResourceAttachment?: PersonalResourceAttachmentIntent;
  commandActor: SessionCommandActor;
}): string {
  return `prompt-boundary-v1:${canonicalSessionCommandHash({
    delivery: input.delivery,
    controlEtag: input.controlEtag,
    expectedDraftRevision: input.expectedDraftRevision,
    text: input.text,
    annotations: input.annotations,
    modelContext: input.modelContext,
    resources: input.resources,
    composerDraftResourcesProvided: input.composerDraftResources !== undefined,
    composerDraftResources: input.composerDraftResources ?? [],
    model: input.model,
    reasoningEffort: input.reasoningEffort,
    latencyMode: input.latencyMode,
    source: input.source,
    mcpCredentialUpdates: input.mcpCredentialUpdates,
    connectionAccounts: input.connectionAccounts ?? [],
    personalResourceAttachment: input.personalResourceAttachment ?? null,
    ...(input.commandActor.type === "service"
      ? {
          serviceInitiator: {
            subjectId: input.commandActor.subjectId,
            subjectLabel: input.commandActor.subjectLabel ?? null,
            context: input.commandActor.context ?? {},
          },
        }
      : {}),
  })}`;
}

/**
 * Full accept-user-message flow shared by the `user.message` branch of
 * `POST /sessions/:id/events` and the first-party MCP `session_queue_message`
 * tool: resource/tool validation, usage limits, the locked append + turn
 * enqueue, and usage recording. `toolsProvided: false` durably preserves an
 * Tool selection is durable session state and never rides a follow-up prompt.
 */
async function acceptSessionUserMessageInFileScope(
  deps: AcceptSessionUserMessageDependencies,
  grant: AccessGrant,
  workspaceId: string,
  sessionId: string,
  input: {
    text: string;
    annotations?: SubmittedTimelineAnnotation[];
    modelContext?: string | null;
    resources?: ResourceRef[];
    /** Actor-owned resources used only for the exact durable-draft fence. */
    composerDraftResources?: ResourceRef[];
    model?: string | null;
    reasoningEffort?: ReasoningEffort | null;
    latencyMode?: "standard" | "priority" | "fast" | "ultrafast" | null;
    clientEventId?: string;
    mcpCredentialUpdates?: SessionMcpCredentialUpdateInput[];
    connectionAccounts?: McpConnectionAccountSelection[];
    delivery?: MessageDelivery;
    /** The sender's IANA zone as the client reported it; unresolvable names are ignored. */
    timeZone?: string | null;
    /** The dictations the sender's composer took into this chat for this message. */
    dictationRecordingIds?: readonly string[] | null;
    origin?: "human" | "operator";
    /**
     * Product surface when the entry point knows it (for example Slack or an
     * in-process embedding host). Omitted derives it from the grant.
     */
    surface?: SessionTurnSurface;
    /** Who pays, when the entry point knows it (see resolveTurnBillingOrigin). */
    billingOrigin?: BillingOrigin;
    controlEtag?: string | null;
    expectedDraftRevision?: number | null;
    personalResourceAttachment?: PersonalResourceAttachmentIntent;
    authorization?: AccessGrantAuthorization;
    /** Trusted Teams inbox reference; never populated from public JSON. */
    teamsConversation?: TeamsConversationProof;
  },
): Promise<{
  accepted: SessionEvent;
  turn: SessionTurn;
  draft: ComposerDraft | null;
  receipt: SessionCommandReceipt;
  routing: SessionPromptRouting;
  interruptionCount: number;
  waitsForMachineOwner: boolean;
  replay: boolean;
}> {
  const { db, bus, workflowClient, objectStorage } = deps;
  const teamsCommitAuthorizer = input.teamsConversation
    ? await authorizeTeamsConversationAdmission(deps, grant, {
        workspaceId,
        sessionId,
        initialMessage: input.text,
        proof: input.teamsConversation,
      })
    : undefined;

  // Who pays for this message's work, frozen on its turn.
  const billingOrigin = await resolveTurnBillingOrigin(db, {
    grant,
    authorization: input.authorization,
    // A Teams conversation is a bot set up in the app.
    requestedOrigin: input.billingOrigin ?? (input.teamsConversation ? "app" : undefined),
    requestedSurface: input.surface,
  });
  const promptInitiator = creationInitiatorForGrant(grant);
  const delegatedServiceInitiator =
    promptInitiator.initiator?.kind === "service"
      ? { initiator: promptInitiator.initiator, context: promptInitiator.context ?? {} }
      : null;
  const delivery = input.delivery ?? "send";
  const source = delegatedServiceInitiator || input.origin === "operator" ? "api" : "user";
  const commandActor: SessionCommandActor = delegatedServiceInitiator
    ? {
        type: "service",
        subjectId: delegatedServiceInitiator.initiator.subjectId,
        ...(delegatedServiceInitiator.initiator.label
          ? { subjectLabel: delegatedServiceInitiator.initiator.label }
          : {}),
        context: delegatedServiceInitiator.context,
      }
    : (promptInitiator.actor ?? { type: "human", subjectId: grant.subjectId });
  // `steer_or_send` may steer, so it needs Steer authority. `add_or_send`
  // never steers: it needs exactly what a Send needs.
  await requireSessionAuthorization(deps, grant, {
    sessionId,
    operation: deliveryIsSend(delivery) ? "session.append" : "session.steer",
    surface: "core",
  });
  const requestedResources = normalizeResources(input.resources ?? []);
  const composerDraftResources = input.composerDraftResources
    ? normalizeResources(input.composerDraftResources)
    : undefined;
  const timeZone = normalizeMessageTimeZone(input.timeZone);
  const boundaryRequestHash = input.clientEventId
    ? sessionPromptBoundaryRequestHash({
        delivery,
        controlEtag: input.controlEtag ?? null,
        expectedDraftRevision: input.expectedDraftRevision ?? null,
        text: input.text,
        annotations: input.annotations ?? [],
        modelContext: input.modelContext ?? null,
        resources: requestedResources,
        ...(composerDraftResources ? { composerDraftResources } : {}),
        model: input.model ?? null,
        reasoningEffort: input.reasoningEffort ?? null,
        latencyMode: input.latencyMode ?? null,
        source,
        mcpCredentialUpdates: input.mcpCredentialUpdates ?? [],
        ...(input.connectionAccounts ? { connectionAccounts: input.connectionAccounts } : {}),
        ...(input.personalResourceAttachment
          ? { personalResourceAttachment: input.personalResourceAttachment }
          : {}),
        // The sender's zone is deliberately not part of the request identity:
        // a retry that names another zone (or none) replays the original turn.
        commandActor,
      })
    : null;
  if (input.clientEventId && boundaryRequestHash) {
    const replay = await withWorkspaceSubjectSessionActivityRls(
      db,
      workspaceId,
      grant.subjectId,
      async (scopedDb) =>
        await replaySubmittedHumanPromptFromBoundaryReceipt(scopedDb, {
          workspaceId,
          sessionId,
          subjectId: grant.subjectId,
          actor: commandActor,
          operationKey: input.clientEventId!,
          delivery,
          boundaryRequestHash,
          expectedDraftRevision: input.expectedDraftRevision ?? null,
        }),
    );
    if (replay) {
      return finalizePostUserMessageTurn(
        {
          db,
          bus,
          workflowClient,
          accountId: grant.accountId,
          workspaceId,
          sessionId,
          delivery,
          ...(deps.schedulePromptPostCommit
            ? { schedulePostCommit: deps.schedulePromptPostCommit }
            : {}),
        },
        replay,
      );
    }
  }
  try {
    await requireAtomicPersonalResourceAttachment(
      deps,
      input.authorization,
      workspaceId,
      input.personalResourceAttachment,
      true,
    );
    // Hoisted above requireLimit so the codex-billed predicate can resolve the
    // turn's effective model (a follow-up turn inherits the session's model). A
    // pure read with no side effects.
    const existingSession = await requireSession(db, workspaceId, sessionId);
    assertSessionIsNotImported(existingSession);
    // a reached task usage limit refuses a fresh Send/Steer here,
    // after exact replays returned above and before any queue/interrupt write.
    await requireSessionUsageLimitAllows(
      db,
      { accountId: grant.accountId, workspaceId, sessionId, runtime: true },
      { sink: deps.observability, boundary: deliveryIsSend(delivery) ? "send" : "steer" },
    );
    const settings = await resolveWorkspaceModelBoundarySettings(
      deps,
      grant,
      workspaceId,
      [input.model ?? existingSession.model],
      existingSession.model,
    );
    if (settings !== deps.settings) {
      deps = {
        ...deps,
        catalogSourceSettings: deps.catalogSourceSettings ?? deps.settings,
        settings,
      };
    }
    const requestedModel = canonicalConfiguredModel(settings, input.model ?? null) ?? null;
    const effectiveModel =
      canonicalConfiguredModel(settings, requestedModel ?? existingSession.model) ?? null;
    if (effectiveModel === null) {
      throw new Error("effective follow-up model unexpectedly resolved to null");
    }
    await assertWorkspaceModelPolicyAllows(db, settings, workspaceId, requestedModel);
    const sessionReasoningEffort = existingSession.reasoningEffort;
    const effectiveReasoningEffort = input.reasoningEffort ?? sessionReasoningEffort;
    const sessionLatencyMode = existingSession.latencyMode;
    const effectiveLatencyMode = input.latencyMode ?? sessionLatencyMode;
    const turnExecutionPolicy = withDeveloperSetupCredentialRestriction(
      resolveTurnExecutionPolicyV1(settings, {
        modelId: effectiveModel,
        requestedModelId: input.model ?? null,
        modelSource: input.model == null ? "session" : "explicit",
        reasoningEffort: effectiveReasoningEffort,
        reasoningSource: input.reasoningEffort == null ? "session" : "explicit",
        latencyMode: effectiveLatencyMode,
        latencyModeSource: input.latencyMode == null ? "session" : "explicit",
      }),
      { grant, authorization: input.authorization, trustedMetadata: [existingSession.metadata] },
    );
    if (composerDraftResources) {
      const acceptedResources = new Set(requestedResources.map((resource) => stableJson(resource)));
      const unacceptedDraftResource = composerDraftResources.find(
        (resource) => !acceptedResources.has(stableJson(resource)),
      );
      if (unacceptedDraftResource) {
        throw new HTTPException(422, {
          message: "composer draft resources must be included in the accepted resource set",
        });
      }
    }
    // Repositories the message names are attached with it, as if picked
    // (see messageNamedRepositoryResources). The request's identity and its
    // draft fence stay what was submitted.
    const messageNamedResources = await messageNamedRepositoryResources(deps, {
      grant,
      workspaceId,
      text: input.text,
      attached: [...existingSession.resources, ...requestedResources],
      removed: existingSession.removedRepositories,
    });
    const admittedResources = messageNamedResources.length
      ? normalizeResources([...requestedResources, ...messageNamedResources])
      : requestedResources;
    const admittedDraftResources =
      composerDraftResources ?? (messageNamedResources.length ? requestedResources : undefined);
    const annotations = await validateSubmittedTimelineAnnotations(
      db,
      workspaceId,
      sessionId,
      input.annotations ?? [],
    );
    const admissionActor = commandActor;
    let frozenAdmissionInitiator = await withWorkspaceSessionActivityRls(
      db,
      workspaceId,
      (scopedDb) =>
        frozenInitiatorForCommandActor(scopedDb, workspaceId, admissionActor, grant.subjectLabel),
    );
    // Re-submitting a checked-out queue edit retains the original turn's
    // causal human when its own sender resubmits it, just as the locked
    // prompt transaction does. Anyone else's edit is their own message.
    // A queue edit resubmitted with `steer_or_send` is always a Send.
    if (delivery !== "steer" && input.expectedDraftRevision != null) {
      const draft = await withWorkspaceSubjectSessionActivityRls(
        db,
        workspaceId,
        grant.subjectId,
        async (scopedDb) =>
          await getComposerDraftInTransaction(scopedDb, {
            workspaceId,
            sessionId,
            subjectId: grant.subjectId,
          }),
      );
      if (draft?.revision === input.expectedDraftRevision && draft.sourceTurnId) {
        const sourceTurn = await getSessionTurn(db, workspaceId, draft.sourceTurnId);
        if (sourceTurn?.sessionId === sessionId) {
          const sourceInitiator = {
            initiator: sourceTurn.initiator,
            context: sourceTurn.initiatorContext,
            initiatingHumanSubjectId: await getSessionTurnInitiatingHumanSubjectId(
              db,
              workspaceId,
              sourceTurn.id,
            ),
          };
          if (sameTurnSender(sourceInitiator, frozenAdmissionInitiator)) {
            frozenAdmissionInitiator = sourceInitiator;
          }
        }
      }
    }
    if (!requiresAcceptedSubscriptionFunding(effectiveModel)) {
      await requireLimit(deps, {
        accountId: grant.accountId,
        workspaceId,
        initiatingHumanSubjectId: initiatingHumanForAllowance(frozenAdmissionInitiator),
        action: "agent_run:create",
        quantity: 1,
        model: effectiveModel,
        billingOrigin,
      });
    }
    if (requestedResources.some((resource) => resource.kind === "file") && !objectStorage) {
      throw new HTTPException(503, {
        message: "object storage is not configured",
      });
    }
    const attachmentOwnerContext = input.authorization
      ? await fileOwnerContextForAccess({ db }, input.authorization, "sessions:control")
      : grant.principalKind === "agent_attempt"
        ? await fileOwnerContextForAgent({ db }, grant, "sessions:control")
        : await inProcessFileOwnerContext({ db }, grant, sessionId, requestedResources);
    await validateFileResources(
      db,
      grant.accountId,
      workspaceId,
      grant.subjectId,
      requestedResources,
      attachmentOwnerContext,
    );
    // The chat's automatically attached repositories that later lose access
    // (the installation is removed, or the repository is taken out of it)
    // must not refuse every later message: the worker drops each one for
    // the turn and reports it as skipped. Repositories this message adds and
    // ones the person attached explicitly are still checked here.
    await validateGitHubRepositorySelection(db, workspaceId, [
      ...existingSession.resources.filter(
        (resource) => !isOptionalGitHubAppRepositoryResource(resource),
      ),
      ...admittedResources,
    ]);
    const mcpCredentialUpdates = validateSessionMcpCredentialUpdates({
      settings,
      grant,
      session: existingSession,
      updates: input.mcpCredentialUpdates ?? [],
    });
    const connectionDelegationSource = personalConnectionDelegationSourceForGrant(grant);
    const inheritedPersonalConnectionDelegations =
      connectionDelegationSource.kind === "turn"
        ? await getSessionTurnPersonalConnectionDelegations(
            db,
            workspaceId,
            connectionDelegationSource.sessionId,
            connectionDelegationSource.turnId,
          )
        : null;
    const capabilityRuntimeSettings = await settingsWithEnabledCapabilityMcpServers(
      db,
      workspaceId,
      settings,
      inheritedPersonalConnectionDelegations
        ? {
            personalConnectionDelegations: inheritedPersonalConnectionDelegations,
          }
        : { subjectId: grant.subjectId },
    );
    const runtimeSettings = settingsWithSessionMcpServerMetadata(
      capabilityRuntimeSettings,
      existingSession.mcpServers,
    );
    // A `workspace_default` session stores only its creation-time tool
    // snapshot and resolves the current workspace defaults at run time, so the
    // raw column is not the connector allow-list this follow-up executes with.
    // Freeze accounts against the same resolved list the composer and the
    // worker see.
    const connectionWorkspace = await requireWorkspace(db, workspaceId);
    const connectionAccountTools = sessionToolsForConnectionAccounts({
      session: existingSession,
      runtimeMcpServers: runtimeSettings.mcpServers,
      defaultMcpServerIds: workspaceSessionToolPolicyDefaultServerIdsFor(
        capabilityRuntimeSettings.mcpServers,
        connectionWorkspace.settings,
      ),
    });
    // A pick for the person's own carried connector whose account stopped
    // working (so this turn doesn't run it) is left out like the connector,
    // not refused, and kept in the intent (see withLapsedConnectorPicks).
    const lapsedPickOmissions =
      input.connectionAccounts?.length && connectionDelegationSource.kind === "subject"
        ? await lapsedPersonalCarriedConnectors(db, {
            workspaceId,
            subjectId: grant.subjectId,
            accountId: grant.accountId,
            serverIds: [
              ...new Set(
                input.connectionAccounts.flatMap((pick) =>
                  !connectionAccountTools.some(
                    (tool) => tool.kind === "mcp" && tool.id === pick.serverId,
                  ) &&
                  (existingSession.toolPolicy.mode === "workspace_default" ||
                    existingSession.tools.some(
                      (tool) => tool.kind === "mcp" && tool.id === pick.serverId,
                    ))
                    ? [pick.serverId]
                    : [],
                ),
              ),
            ],
            ownServers: runtimeSettings.mcpServers,
          })
        : [];
    assertOwnLapsedConnectorPicks(input.connectionAccounts, lapsedPickOmissions);
    const frozen = await freezeConnectionAccounts({
      db,
      accountId: grant.accountId,
      workspaceId,
      settings: runtimeSettings,
      tools: connectionAccountTools,
      resources: [...existingSession.resources, ...admittedResources],
      source: connectionDelegationSource,
      targetSessionId: sessionId,
      ...(input.connectionAccounts
        ? {
            authoritySelections: lapsedPickOmissions.length
              ? input.connectionAccounts.filter(
                  (pick) =>
                    !lapsedPickOmissions.some((omitted) => omitted.serverId === pick.serverId),
                )
              : input.connectionAccounts,
          }
        : {}),
      autoConnect: { settings: deps.settings },
      // The composer's account list is loaded when the chat opens, so a
      // picked account may have stopped working since (its sign-in
      // expired). Send without it instead of refusing the message; its
      // connector gets no other account, and the turn says it needs
      // reconnecting.
      unusableSelections: "omit",
    });
    const { personalConnectionDelegations, mcpAccountBindings } = frozen;
    const connectionAccountIntent = withLapsedConnectorPicks(
      frozen.connectionAccountIntent,
      input.connectionAccounts,
      lapsedPickOmissions,
    );
    const omittedSelections = [
      ...lapsedAsOmitted(lapsedPickOmissions),
      ...frozen.omittedSelections,
    ];

    // Every message of an organization holds its membership fence shared: it
    // only reads membership state (the linked recheck below reads in shared
    // mode too), so messages stay ordered against every membership change
    // without queueing behind each other.
    const captureLinkedAuthority = prepareExternalLinkTurnAdmission(input.authorization, {
      membershipFence: "shared",
    });
    const surface = resolveTurnSurface({
      grant,
      authorization: input.authorization,
      requested: input.surface,
    });
    // What this message may do through app actions, frozen with its turn.
    const appActionGrant = turnAppActionGrant({
      grant,
      authorization: input.authorization,
      delegatedSignInChangesEnabled: deps.settings.delegatedSignInAppActionChangesEnabled === true,
      workspaceSettings:
        input.authorization !== undefined &&
        (await workspaceSettingsAuthorized(deps, input.authorization, workspaceId)),
    });
    // A person writing in a chat an automation started is there to answer:
    // its unattended default ends before this turn can be claimed. An
    // explicit choice (the chat's switch or the API) stays.
    if (existingSession.unattended === true && messageSentByPerson({ source, surface })) {
      await endSessionUnattendedDefault(db, { workspaceId, sessionId: existingSession.id });
    }
    const {
      accepted,
      turn,
      draft,
      receipt,
      routing,
      interruptionCount,
      waitsForMachineOwner,
      replay,
    } = await postUserMessageTurn({
      db,
      bus,
      workflowClient,
      settings,
      accountId: grant.accountId,
      workspaceId,
      sessionId,
      text: input.text,
      annotations,
      modelContext: input.modelContext ?? null,
      resources: admittedResources,
      ...(admittedDraftResources ? { composerDraftResources: admittedDraftResources } : {}),
      model: input.model ?? null,
      reasoningEffort: input.reasoningEffort ?? null,
      latencyMode: input.latencyMode ?? null,
      reasoningEffortFallback: sessionReasoningEffort,
      turnExecutionPolicy,
      mcpCredentialUpdates,
      personalConnectionDelegations,
      mcpAccountBindings,
      connectionAccountIntent,
      ...(omittedSelections.length
        ? { connectionAccountGaps: connectionAccountGaps(omittedSelections) }
        : {}),
      ...(timeZone ? { timeZone } : {}),
      ...(input.dictationRecordingIds?.length
        ? { dictationRecordingIds: input.dictationRecordingIds }
        : {}),

      organizationMembershipFence: "shared",
      captureTurnAuthority: async (tx: Database, turnId: string) => {
        await teamsCommitAuthorizer?.(tx);
        await captureLinkedAuthority?.(tx, sessionId, turnId);
        if (appActionGrant)
          await recordTurnAppActionGrant(tx, {
            accountId: grant.accountId,
            workspaceId,
            turnId,
            grant: appActionGrant,
          });
        // The prompt transaction has frozen the exact authority at this
        // point. A refusal rolls back both prompt and receipt atomically.
        if (requiresAcceptedSubscriptionFunding(effectiveModel))
          await requireLimit(
            { ...deps, db: tx },
            {
              accountId: grant.accountId,
              workspaceId,
              initiatingHumanSubjectId: initiatingHumanForAllowance(frozenAdmissionInitiator),
              action: "agent_run:create",
              quantity: 1,
              model: effectiveModel,
              billingOrigin,
              acceptedTurn: { sessionId, turnId },
            },
          );
      },
      ...(input.personalResourceAttachment
        ? { personalResourceAttachment: input.personalResourceAttachment }
        : {}),
      delivery,
      origin: source === "api" ? "operator" : "human",
      surface,
      billingOrigin,
      actor: grant.subjectId,
      ...(grant.subjectLabel ? { actorLabel: grant.subjectLabel } : {}),
      commandActor,
      ...(boundaryRequestHash ? { boundaryRequestHash } : {}),
      ...(input.controlEtag !== undefined ? { controlEtag: input.controlEtag } : {}),
      ...(input.expectedDraftRevision !== undefined
        ? { expectedDraftRevision: input.expectedDraftRevision }
        : {}),
      ...(input.clientEventId ? { clientEventId: input.clientEventId } : {}),
      recordAgentRunUsage: true,
      ...(deps.schedulePromptPostCommit
        ? { schedulePostCommit: deps.schedulePromptPostCommit }
        : {}),
    });
    if (!replay) recordUserMessageAccepted(deps.observability, { surface });
    if (!replay && omittedSelections.length > 0)
      await reportOmittedConnectionAccounts(deps, {
        workspaceId,
        sessionId,
        turnId: turn.id,
        turnGeneration: turn.executionGeneration,
        omitted: omittedSelections,
      });
    return {
      accepted,
      turn,
      draft,
      receipt,
      routing,
      interruptionCount,
      waitsForMachineOwner,
      replay,
    };
  } catch (error) {
    if (input.clientEventId && boundaryRequestHash) {
      const replay = await withWorkspaceSubjectSessionActivityRls(
        db,
        workspaceId,
        grant.subjectId,
        async (scopedDb) =>
          await replaySubmittedHumanPromptFromBoundaryReceipt(scopedDb, {
            workspaceId,
            sessionId,
            subjectId: grant.subjectId,
            actor: commandActor,
            operationKey: input.clientEventId!,
            delivery,
            boundaryRequestHash,
            expectedDraftRevision: input.expectedDraftRevision ?? null,
            serializeOperation: true,
          }),
      );
      if (replay) {
        return finalizePostUserMessageTurn(
          {
            db,
            bus,
            workflowClient,
            accountId: grant.accountId,
            workspaceId,
            sessionId,
            delivery,
            ...(deps.schedulePromptPostCommit
              ? { schedulePostCommit: deps.schedulePromptPostCommit }
              : {}),
          },
          replay,
        );
      }
    }
    throw error;
  }
}

/** Backward-compatible entity-returning path used by existing REST callers. */
export async function acceptSessionUserMessage(
  deps: Parameters<typeof acceptSessionUserMessageWithOutcome>[0],
  grant: Parameters<typeof acceptSessionUserMessageWithOutcome>[1],
  workspaceId: Parameters<typeof acceptSessionUserMessageWithOutcome>[2],
  sessionId: Parameters<typeof acceptSessionUserMessageWithOutcome>[3],
  input: Parameters<typeof acceptSessionUserMessageWithOutcome>[4],
): Promise<{
  accepted: SessionEvent;
  turn: SessionTurn;
  receipt: SessionCommandReceipt;
  routing: SessionPromptRouting;
  interruptionCount: number;
  waitsForMachineOwner: boolean;
  replay: boolean;
}> {
  const { accepted, turn, receipt, routing, interruptionCount, waitsForMachineOwner, replay } =
    await acceptSessionUserMessageWithOutcome(deps, grant, workspaceId, sessionId, input);
  return { accepted, turn, receipt, routing, interruptionCount, waitsForMachineOwner, replay };
}

/**
 * Shared title-write path for the manual rename route AND both MCP tools
 * (set_session_title / set_other_session_title). The clobber guard lives in
 * the db `updateSessionTitle` UPDATE: an agent write is skipped when a user
 * title already pinned the session. On a real write we emit `session.title_set`
 * exactly like goal mutations emit their events; when nothing changed (agent
 * write blocked by the user lock) we emit nothing. Returns whether a write
 * happened so callers can avoid double work.
 */
export async function updateSessionTitle(
  deps: {
    db: Database;
    bus: EventBus;
    sessionAuthorization?: SessionAuthorizationPort | null;
  },
  grant: AccessGrant,
  sessionId: string,
  title: string,
  source: "user" | "agent",
): Promise<{
  updated: boolean;
  title: string | null;
  relatedSessionAccess: "target" | "root";
}> {
  const { db, bus } = deps;
  const authorization = await requireSessionAuthorization(deps, grant, {
    sessionId,
    operation: "session.title.write",
    surface: "core",
  });
  const workspaceId = grant.workspaceId;
  const result = await updateSessionTitleWithEvent(db, {
    workspaceId,
    sessionId,
    title,
    source,
  });
  if (result.events.length > 0) {
    await publishDurableSessionEvents(bus, workspaceId, sessionId, result.events);
  }
  return {
    updated: result.updated,
    title: result.title,
    relatedSessionAccess: authorization?.relatedSessionAccess ?? "root",
  };
}

/**
 * Rename a chat and change its description or avatar: the shared path for the
 * PATCH route and the agent's title tools. Only what is named changes.
 *
 * A rename through this path is a deliberate name, whoever makes it: the
 * agent's title is cleaned like any model-written title, then stored as a
 * chosen name, so automatic titling never replaces it. Only automatic titling
 * (which writes through `updateSessionTitle` directly) is kept off a chosen
 * name. An image avatar must already have been checked by the caller.
 */
export async function updateSessionProfile(
  deps: {
    db: Database;
    bus: EventBus;
    sessionAuthorization?: SessionAuthorizationPort | null;
  },
  grant: AccessGrant,
  sessionId: string,
  change: {
    title?: string | undefined;
    description?: string | null | undefined;
    avatar?: SessionAvatar | null | undefined;
  },
  source: "user" | "agent",
): Promise<{
  titleUpdated: boolean;
  profileUpdated: boolean;
  title: string | null;
  description: string | null;
  avatar: SessionAvatar | null;
  relatedSessionAccess: "target" | "root";
}> {
  let title: string | null = null;
  let titleUpdated = false;
  let relatedSessionAccess: "target" | "root" = "root";
  if (change.title !== undefined) {
    const name = source === "agent" ? normalizeAutomaticSessionTitle(change.title) : change.title;
    if (name !== null) {
      const result = await updateSessionTitle(deps, grant, sessionId, name, "user");
      title = result.title;
      titleUpdated = result.updated;
      relatedSessionAccess = result.relatedSessionAccess;
    }
  }
  if (change.description === undefined && change.avatar === undefined) {
    const current = await getSession(deps.db, grant.workspaceId, sessionId);
    return {
      titleUpdated,
      profileUpdated: false,
      title: title ?? current?.title ?? null,
      description: current?.description ?? null,
      avatar: current?.avatar ?? null,
      relatedSessionAccess,
    };
  }
  const authorization = await requireSessionAuthorization(deps, grant, {
    sessionId,
    operation: "session.title.write",
    surface: "core",
  });
  relatedSessionAccess = authorization?.relatedSessionAccess ?? relatedSessionAccess;
  const result = await updateSessionProfileWithEvent(deps.db, {
    workspaceId: grant.workspaceId,
    sessionId,
    ...(change.description !== undefined ? { description: change.description } : {}),
    ...(change.avatar !== undefined ? { avatar: change.avatar } : {}),
    source,
  });
  if (result.events.length > 0) {
    await publishDurableSessionEvents(deps.bus, grant.workspaceId, sessionId, result.events);
  }
  if (title === null) {
    title = (await getSession(deps.db, grant.workspaceId, sessionId))?.title ?? null;
  }
  return {
    titleUpdated,
    profileUpdated: result.updated,
    title,
    description: result.description,
    avatar: result.avatar,
    relatedSessionAccess,
  };
}

/**
 * Set or clear the session's keep-live exemption from the idle-session archive.
 * Archived sessions are read-only and reject the change.
 */
export async function setSessionRetention(
  deps: {
    db: Database;
    sessionAuthorization?: SessionAuthorizationPort | null;
  },
  grant: AccessGrant,
  sessionId: string,
  keepLive: boolean,
): Promise<{
  result: SetSessionKeepLiveResult;
  relatedSessionAccess: "target" | "root";
}> {
  const authorization = await requireSessionAuthorization(deps, grant, {
    sessionId,
    operation: "session.retention.write",
    surface: "core",
  });
  const result = await setSessionKeepLive(deps.db, {
    workspaceId: grant.workspaceId,
    sessionId,
    keepLive,
  });
  return { result, relatedSessionAccess: authorization?.relatedSessionAccess ?? "root" };
}

/**
 * Turn a chat's unattended mode on or off ("work without me") from its next
 * turn. An explicit choice: a person's later message does not change it.
 */
export async function setSessionUnattended(
  deps: {
    db: Database;
    sessionAuthorization?: SessionAuthorizationPort | null;
  },
  grant: AccessGrant,
  sessionId: string,
  unattended: boolean,
): Promise<{
  result: SetSessionUnattendedResult;
  relatedSessionAccess: "target" | "root";
}> {
  requirePermission(grant, "sessions:control");
  const authorization = await requireSessionAuthorization(deps, grant, {
    sessionId,
    operation: "session.tool_policy.write",
    surface: "core",
  });
  const result = await setSessionUnattendedSetting(deps.db, {
    workspaceId: grant.workspaceId,
    sessionId,
    unattended,
  });
  return { result, relatedSessionAccess: authorization?.relatedSessionAccess ?? "root" };
}

/**
 * Change the chat's model for future turns. A turn that is waiting for
 * subscription capacity moves onto the new model too and continues, because
 * switching away from a model without capacity is how the wait ends sooner.
 */
export async function setSessionModel(
  deps: Pick<
    ApiRouteDeps,
    "db" | "bus" | "settings" | "catalogSourceSettings" | "sessionAuthorization"
  > &
    Partial<Pick<ApiRouteDeps, "workflowClient">>,
  grant: AccessGrant,
  sessionId: string,
  request: SetSessionModelRequest &
    Partial<Pick<SetSessionModelSettingsRequest, "latencyMode" | "expected">>,
  surface: SessionAuthorizationSurface = "core",
) {
  requirePermission(grant, "sessions:control");
  const { latencyMode, expected, ...base } = request;
  // The MCP contract deliberately still rejects the REST-only fields.
  const input = SetSessionModelRequest.parse(surface === "first_party_mcp" ? request : base);
  const extended = latencyMode !== undefined || expected !== undefined;
  const authorization = await requireSessionAuthorization(deps, grant, {
    sessionId,
    operation: "session.model.write",
    surface,
  });
  const settings = await resolveWorkspaceModelBoundarySettings(deps, grant, grant.workspaceId, [
    input.model,
  ]);
  const model = extended
    ? canonicalizeConfiguredModelId(settings, input.model)
    : canonicalConfiguredModel(settings, input.model)!;
  if (!extended) {
    await assertWorkspaceModelPolicyAllows(deps.db, settings, grant.workspaceId, model);
  }
  const caller = authorization?.actor;
  const service = serviceInitiatorForGrant(grant);
  const actor: SessionCommandActor =
    caller?.kind === "agent_attempt"
      ? {
          type: "agent_attempt",
          sessionId: caller.callerSessionId,
          turnId: caller.turnId,
          attemptId: caller.attemptId,
          executionGeneration: caller.executionGeneration,
        }
      : service
        ? { type: "service", subjectId: service.initiator.subjectId, context: service.context }
        : { type: "human", subjectId: grant.subjectId };
  const capacityRelease = await capacityWaitReleaseForModelSwitch(deps, grant, settings, {
    sessionId,
    model,
    requestedModel: input.model,
    reasoningEffort: input.reasoningEffort,
    deferValidation: extended,
    ...(latencyMode !== undefined ? { latencyMode } : {}),
  });
  const result = await runIdempotentPersistenceTransaction(
    {
      stage: "session.model_settings",
      eventTypes: [
        "session.model_settings.updated",
        "turn.recovery.requested",
        "session.status.changed",
      ],
      maxAttempts: 3,
    },
    async () => {
      const write = async (tx: Parameters<typeof setSessionModelInTransaction>[0]) =>
        await setSessionModelInTransaction(tx, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId,
          sessionId,
          actor,
          operationKey: input.idempotencyKey,
          model,
          ...(extended ? { requestedModel: input.model } : {}),
          reasoningEffort: input.reasoningEffort,
          ...(latencyMode !== undefined ? { latencyMode } : {}),
          ...(expected !== undefined ? { expected } : {}),
          ...(capacityRelease ? { capacityRelease } : {}),
          validate: async (replacement) => {
            if (extended) {
              // A committed retry must not be rejected by a newer model policy,
              // and a failed comparison must return the locked current settings.
              canonicalConfiguredModel(settings, input.model);
              await assertWorkspaceModelPolicyAllows(tx, settings, grant.workspaceId, model);
            }
            try {
              // Validate fresh selection/provider and preserved latency exactly as
              // prompt admission does; never silently clamp requested settings.
              resolveTurnExecutionPolicyV1(settings, {
                modelId: model,
                requestedModelId: input.model,
                modelSource: "explicit",
                reasoningEffort: input.reasoningEffort,
                reasoningSource: "explicit",
                latencyMode: replacement.latencyMode,
                latencyModeSource: latencyMode === undefined ? "session" : "explicit",
              });
              if (latencyMode !== undefined) {
                const reasoning = resolveModelProviderForTurn(settings, model)!.model.capabilities
                  .reasoning;
                const allowed = reasoning.runnable ? reasoning.efforts : ["none"];
                if (!allowed.includes(replacement.reasoningEffort)) {
                  throw new Error(
                    `Reasoning effort ${replacement.reasoningEffort} is not runnable for model ${model} (allowed: ${allowed.join(", ")})`,
                  );
                }
              }
            } catch (error) {
              throw new HTTPException(422, {
                message: error instanceof Error ? error.message : "Invalid model settings",
                cause: error,
              });
            }
          },
        });
      return actor.type === "agent_attempt"
        ? await withWorkspaceSessionActivityRls(deps.db, grant.workspaceId, write)
        : await withWorkspaceSubjectSessionActivityRls(
            deps.db,
            grant.workspaceId,
            grant.subjectId,
            write,
          );
    },
  );
  const events = (
    await Promise.all(
      [result.eventId, ...result.releaseEventIds].map((id) =>
        getSessionEvent(deps.db, grant.workspaceId, id),
      ),
    )
  ).filter((event): event is SessionEvent => event !== null);
  if (events.length > 0) {
    await publishDurableSessionEvents(deps.bus, grant.workspaceId, sessionId, events);
  }
  if (result.releaseEventIds.length > 0) {
    // The durable wake is committed; this only skips the dispatcher's tick.
    void deps.workflowClient?.requestSessionWorkflowWakeDispatch?.()?.catch(() => {
      console.warn("[sessions] capacity release wake dispatch failed; durable wake remains", {
        errorCode: "session_capacity_release_wake_dispatch_failed",
      });
    });
  }
  return { sessionId, ...result, effectiveFrom: "future_turns" as const };
}

/**
 * The policy a capacity-waiting turn would run with on the new model, or null
 * when there is no such turn, the model is unchanged, or the new model is not
 * admissible for it now (then only future turns change).
 */
async function capacityWaitReleaseForModelSwitch(
  deps: Pick<ApiRouteDeps, "db" | "settings">,
  grant: AccessGrant,
  settings: Settings,
  input: {
    sessionId: string;
    model: string;
    requestedModel: string;
    reasoningEffort: SetSessionModelRequest["reasoningEffort"];
    latencyMode?: Session["latencyMode"];
    deferValidation: boolean;
  },
): Promise<{ turnId: string; executionPolicy: TurnExecutionPolicyV1 } | null> {
  const session = input.deferValidation
    ? await getSession(deps.db, grant.workspaceId, input.sessionId)
    : await requireSession(deps.db, grant.workspaceId, input.sessionId);
  if (!session?.activeTurnId) return null;
  const turn = await getSessionTurn(deps.db, grant.workspaceId, session.activeTurnId);
  if (
    !turn ||
    turn.activeAttemptId !== null ||
    (turn.status !== "waiting_capacity" && turn.status !== "recovering") ||
    turn.model === input.model
  ) {
    return null;
  }
  try {
    const executionPolicy = withDeveloperSetupCredentialRestriction(
      resolveTurnExecutionPolicyV1(settings, {
        modelId: input.model,
        requestedModelId: input.requestedModel,
        modelSource: "explicit",
        reasoningEffort: input.reasoningEffort,
        reasoningSource: "explicit",
        latencyMode: input.latencyMode ?? turn.latencyMode,
        latencyModeSource: input.latencyMode === undefined ? "session" : "explicit",
      }),
      { grant, trustedMetadata: [session.metadata, turn.metadata] },
    );
    // Moving the turn is a new model request, billed as that turn was.
    await requireLimit(
      { ...deps, settings },
      {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        initiatingHumanSubjectId: initiatingHumanForAllowance({
          initiator: turn.initiator,
          initiatingHumanSubjectId: await getSessionTurnInitiatingHumanSubjectId(
            deps.db,
            grant.workspaceId,
            turn.id,
          ),
        }),
        action: "agent_run:create",
        quantity: 1,
        model: input.model,
        acceptedTurn: { sessionId: session.id, turnId: turn.id },
        billingOrigin:
          (await readTurnBillingOrigin(deps.db, {
            accountId: grant.accountId,
            workspaceId: grant.workspaceId,
            turnId: turn.id,
          })) ?? "app",
      },
    );
    return { turnId: turn.id, executionPolicy };
  } catch (error) {
    if (error instanceof HTTPException) return null;
    // REST compares and checks replay under the lock before validating the
    // replacement. An optional capacity release must not preempt that result.
    if (
      input.deferValidation &&
      (error instanceof TurnExecutionPolicyModelUnavailableError ||
        error instanceof UnsupportedLatencyModeError)
    ) {
      return null;
    }
    throw error;
  }
}

/**
 * Update one existing session MCP server's approval policy. The database
 * serializes this write with attempt claim under the session lock: an already
 * claimed attempt retains its immutable snapshot, while the next claim captures
 * this value. No attempt is cancelled, restarted, or reinterpreted.
 */
export async function updateSessionMcpApprovalPolicy(
  deps: {
    db: Database;
    bus: EventBus;
    sessionAuthorization?: SessionAuthorizationPort | null;
  },
  grant: AccessGrant,
  sessionId: string,
  serverId: string,
  requireApproval: SessionMcpApprovalPolicy,
  authorization?: AccessGrantAuthorization,
): Promise<UpdateSessionMcpApprovalPolicyResponse> {
  const normalizedPolicy = SessionMcpApprovalPolicy.parse(requireApproval);
  await requireSessionAuthorization(deps, grant, {
    sessionId,
    operation: "session.mcp.approval_policy.write",
    surface: "core",
  });
  requirePermission(grant, "sessions:control");
  // An organization agent's own tool server: the chat may only ask first for more.
  await assertOrgAgentApprovalPolicyNarrows(deps, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    sessionId,
    serverId,
    requireApproval: normalizedPolicy,
    // The session proxy passes this route through from the browser, so an end
    // user acting through the organization key never inherits its
    // agents:manage here; the product's server (the key without an actor) can.
    manageAgents: authorizationHoldsOrganizationPermission(authorization, "agents:manage", {
      endUsers: false,
    }),
  });

  const outcome: { server?: SessionMcpApprovalPolicyTarget } = {};
  const events = await appendSessionEventsWithLockedSessionUpdate(
    deps.db,
    grant.workspaceId,
    sessionId,
    async (_session, context) => {
      const result = await context.updateSessionMcpApprovalPolicy(serverId, normalizedPolicy);
      if (!result.server) {
        throw new HTTPException(404, {
          message: "session MCP server not found",
        });
      }
      outcome.server = result.server;
      return {
        events: result.changed
          ? [
              {
                type: "session.mcp.approval_policy.updated" as const,
                payload: {
                  serverId,
                  effectiveFrom: "next_attempt",
                },
              },
            ]
          : [],
      };
    },
    { activity: "semantic" },
  );
  const updatedServer = outcome.server;
  if (!updatedServer) {
    throw new Error("session MCP approval policy update returned no server");
  }
  await publishDurableSessionEvents(deps.bus, grant.workspaceId, sessionId, events);
  return {
    server: updatedServer,
    effectiveFrom: "next_attempt",
  };
}

export function toolPolicyAuditSnapshot(
  session: Session,
  tools: ToolRef[],
  firstPartyMcpTools: FirstPartyMcpToolName[],
  policy = session.toolPolicy,
  firstPartyMcpPermissions?: readonly Permission[],
) {
  // Tool policy refs contain only public server ids and the optional/strict
  // execution mode; they never carry URLs, names, headers, credentials,
  // schemas, or arguments. The request is capped at 64 refs and the mandatory
  // first-party server can add one more, so the complete snapshot remains a
  // small bounded payload rather than silently dropping security-relevant
  // optional/strict changes.
  const allToolRefs = mergeToolRefs([], tools)
    .sort((left, right) => {
      // Keep the mandatory first-party authority visible even when the
      // bounded audit preview has to omit the middle of a large selection.
      const leftMandatory = left.kind === "mcp" && left.id === "opengeni";
      const rightMandatory = right.kind === "mcp" && right.id === "opengeni";
      if (leftMandatory !== rightMandatory) return leftMandatory ? -1 : 1;
      return `${left.kind}:${left.id}`.localeCompare(`${right.kind}:${right.id}`);
    })
    .map((tool) => ({
      kind: tool.kind,
      id: tool.id,
      ...(tool.optional === undefined ? {} : { optional: tool.optional }),
      ...(tool.eager === undefined ? {} : { eager: tool.eager }),
    }));
  const toolRefs = allToolRefs.slice(0, maxToolPolicyAuditRefs);
  return {
    mode: policy.mode,
    ...(policy.firstPartyMode ? { firstPartyMode: policy.firstPartyMode } : {}),
    ...(policy.firstPartyAdditions?.length
      ? { firstPartyAdditions: [...policy.firstPartyAdditions] }
      : {}),
    inheritedFromSessionId: policy.inheritedFromSessionId,
    ...(policy.excludedMcpServerIds?.length
      ? {
          excludedMcpServerIds: policy.excludedMcpServerIds.slice(0, maxToolPolicyAuditRefs),
          excludedMcpServerCount: policy.excludedMcpServerIds.length,
        }
      : {}),
    // IDs only: no MCP URLs, names, headers, credentials, schemas, or args.
    toolIds: [...toolRefs]
      .sort((left, right) => `${left.kind}:${left.id}`.localeCompare(`${right.kind}:${right.id}`))
      .map((tool) => tool.id),
    toolRefs,
    toolCount: allToolRefs.length,
    firstPartyMcpTools: [...firstPartyMcpTools].sort(),
    firstPartyMcpToolCount: firstPartyMcpTools.length,
    ...(firstPartyMcpPermissions
      ? { firstPartyMcpPermissions: [...firstPartyMcpPermissions].sort() }
      : {}),
    truncated:
      allToolRefs.length > toolRefs.length ||
      (policy.excludedMcpServerIds?.length ?? 0) > maxToolPolicyAuditRefs,
  };
}

/** Exact parent authority shared by tool-policy and agent-configuration writes. */
function sessionToolPolicyCeiling(
  session: Session,
  settings: Settings,
  runtimeSettings: Settings,
  workspaceDefaults: ReturnType<typeof resolveWorkspaceSessionToolDefaults>,
): { tools: ToolRef[]; firstPartyMcpTools: FirstPartyMcpToolName[] } {
  return {
    tools: withFirstPartyTools(
      session.toolPolicy.mode === "workspace_default"
        ? withWorkspaceDefaultMcpTools(
            availableToolRefs(session.tools, runtimeSettings),
            settings,
            runtimeSettings,
            workspaceDefaults,
          )
        : session.tools,
      runtimeSettings,
    ).filter(
      (tool) =>
        tool.id === "opengeni" || !session.toolPolicy.excludedMcpServerIds?.includes(tool.id),
    ),
    firstPartyMcpTools: resolveSessionFirstPartyMcpTools(settings, session, {
      sessionToolDefaults: workspaceDefaults,
    }),
  };
}

/**
 * A built-in meeting-summary chat keeps exactly its meeting tools for its
 * whole life (docs/recordings.md, "Built-in summary"); the database refuses
 * the same change.
 */
async function refuseMeetingSummaryToolChange(
  db: Database,
  workspaceId: string,
  sessionId: string,
): Promise<void> {
  if (await meetingSummarySessionScope(db, { workspaceId, sessionId })) {
    throw new HTTPException(409, {
      message: "A meeting notes chat keeps only its meeting tools.",
    });
  }
}

/**
 * A ready-made setup chat's set (agentSetupChatPermissions), refused when
 * nothing is left rather than falling back to the set asked for. Null for
 * any other chat.
 */
function requireSetupChatPermissionsLeft(permissions: Permission[] | null): Permission[] | null {
  if (permissions?.length === 0) {
    throw new HTTPException(422, {
      message:
        "A ready-made agent's setup chat can't use automation permissions or workspace:admin; include at least one other permission",
    });
  }
  return permissions;
}

/**
 * Replace the durable session tool policy. The target and its parent (when
 * present) are locked by the DB event-writer helper, and the update/event are
 * committed under one version-fenced transaction. An already claimed turn
 * keeps its immutable snapshot; the next attempt observes this policy.
 */
export async function updateSessionToolPolicy(
  deps: {
    db: Database;
    bus: EventBus;
    settings: Settings;
    sessionAuthorization?: SessionAuthorizationPort | null;
  },
  grant: AccessGrant,
  sessionId: string,
  request: UpdateSessionToolPolicyRequest,
  authorization?: AccessGrantAuthorization,
): Promise<Session> {
  await requireSessionAuthorization(deps, grant, {
    sessionId,
    operation: "session.tool_policy.write",
    surface: "core",
  });
  requirePermission(grant, "sessions:control");
  await refuseMeetingSummaryToolChange(deps.db, grant.workspaceId, sessionId);
  const agentAttemptCaller = grantHasAgentAttemptAuthority(grant);

  const existingSession = await requireSession(deps.db, grant.workspaceId, sessionId);
  // A new permission set never out-ranks the caller: the same delegation
  // rules as creating a session with that set. Parent, agent-narrowing and
  // goal checks run under the session lock below.
  let requestedFirstPartyMcpPermissions = request.firstPartyMcpPermissions
    ? [...new Set(request.firstPartyMcpPermissions)]
    : null;
  // A ready-made setup chat never gains automations later either.
  if (requestedFirstPartyMcpPermissions && !existingSession.parentSessionId) {
    requestedFirstPartyMcpPermissions =
      requireSetupChatPermissionsLeft(
        agentSetupChatPermissions(existingSession.metadata, requestedFirstPartyMcpPermissions),
      ) ?? requestedFirstPartyMcpPermissions;
  }
  if (requestedFirstPartyMcpPermissions) {
    requireDeveloperSetupDelegatablePermissions(
      developerSetupCredentialRestricted({
        grant,
        trustedMetadata: [existingSession.metadata],
      }),
      requestedFirstPartyMcpPermissions,
    );
    requireExplicitPermissionDelegation(grant, requestedFirstPartyMcpPermissions);
    for (const permission of requestedFirstPartyMcpPermissions) {
      if (!hasPermission(grant.permissions, permission)) {
        throw new HTTPException(403, {
          message: `cannot grant first-party MCP permission beyond the calling grant: ${permission}`,
        });
      }
    }
  }
  const sessionGoal = requestedFirstPartyMcpPermissions
    ? await getSessionGoal(deps.db, grant.workspaceId, sessionId)
    : null;
  if (
    requestedFirstPartyMcpPermissions &&
    sessionGoal !== null &&
    sessionGoal.status !== "completed" &&
    !hasPermission(requestedFirstPartyMcpPermissions, "goals:manage")
  ) {
    throw new HTTPException(422, {
      message:
        "goal-bearing sessions require goals:manage in the resulting first-party MCP permission set",
    });
  }
  const workspace = await requireWorkspace(deps.db, grant.workspaceId);
  const workspaceSessionToolDefaults = resolveWorkspaceSessionToolDefaults(workspace.settings);
  const capabilityRuntimeSettings = await settingsWithEnabledCapabilityMcpServers(
    deps.db,
    grant.workspaceId,
    deps.settings,
    { subjectId: grant.subjectId },
  );
  const runtimeSettings = settingsWithSessionMcpServerMetadata(
    capabilityRuntimeSettings,
    existingSession.mcpServers,
  );
  const explicitRequest = request.mode === "workspace_default" ? null : request;
  const requestedMode = explicitRequest ? "explicit" : "workspace_default";
  const connectorOnlyEdit =
    request.mode === "workspace_default" && request.excludedMcpServerIds !== undefined;
  const requestedExclusions =
    request.mode === "workspace_default" ? (request.excludedMcpServerIds ?? []) : [];
  const availableIds = new Set(runtimeSettings.mcpServers.map((server) => server.id));
  // The person's own carried connector whose account stopped working is kept
  // like a disconnected stored selection: chosen, but not run until reconnected.
  const lapsedCarriedIds = explicitRequest
    ? new Set(
        (
          await lapsedPersonalCarriedConnectors(deps.db, {
            workspaceId: grant.workspaceId,
            subjectId: grant.subjectId,
            accountId: grant.accountId,
            serverIds: explicitRequest.tools.flatMap((tool) =>
              tool.kind === "mcp" && !availableIds.has(tool.id) ? [tool.id] : [],
            ),
            ownServers: runtimeSettings.mcpServers,
          })
        ).map((omitted) => omitted.serverId),
      )
    : new Set<string>();
  const explicitRequestedTools = explicitRequest
    ? (() => {
        // A disconnected stored selection remains policy truth, not executable
        // authority. Preserve exact existing refs while validating every new or
        // changed ref against the current runtime registry.
        const retainedUnavailableRefs = explicitRequest.tools.filter(
          (tool) =>
            !availableIds.has(tool.id) &&
            (existingSession.tools.some((existing) => stableJson(existing) === stableJson(tool)) ||
              (tool.kind === "mcp" && lapsedCarriedIds.has(tool.id))),
        );
        const retainedIds = new Set(retainedUnavailableRefs.map((tool) => tool.id));
        const validatedCurrentRefs = validateToolRefs(
          explicitRequest.tools.filter((tool) => !retainedIds.has(tool.id)),
          runtimeSettings,
        );
        const validatedTools = explicitRequest.tools.filter(
          (tool) =>
            retainedUnavailableRefs.includes(tool) ||
            validatedCurrentRefs.some((validated) => validated.id === tool.id),
        );
        const validatedIds = new Set(validatedTools.map((tool) => `${tool.kind}:${tool.id}`));
        const unknown = explicitRequest.tools.find(
          (tool) => !validatedIds.has(`${tool.kind}:${tool.id}`),
        );
        if (unknown) {
          throw new HTTPException(422, {
            message: `unknown MCP server id: ${unknown.id}`,
          });
        }
        return withFirstPartyTools(validatedTools, runtimeSettings);
      })()
    : null;
  const deploymentFirstPartyMcpToolPolicy = resolveFirstPartyMcpToolPolicy(deps.settings);
  // Echoing the session's stored catalog (or create defaults) can include a
  // tool the deployment later removed. Runtime already strips those; failing
  // the whole connector save would block unrelated MCP toggles. A newly added
  // disabled tool, however, is explicit intent and fails rather than vanishing.
  if (explicitRequest) {
    requireDeploymentFirstPartyMcpTools(
      explicitRequest.firstPartyMcpTools,
      deploymentFirstPartyMcpToolPolicy.allowed,
      [
        // A session without a stored selection was shown the unfiltered defaults.
        ...(existingSession.firstPartyMcpTools ??
          deps.settings.defaultFirstPartyMcpTools ??
          DEFAULT_FIRST_PARTY_MCP_TOOLS),
        ...(workspaceSessionToolDefaults?.firstPartyMcpTools ?? []),
        ...(existingSession.toolPolicy.firstPartyAdditions ?? []),
      ],
    );
  }
  const explicitRequestedFirstPartyTools = explicitRequest
    ? allowedFirstPartyMcpToolsForSession(deps.settings, explicitRequest.firstPartyMcpTools)
    : null;
  const workspaceDefaultTools = withFirstPartyTools(
    withWorkspaceDefaultMcpTools(
      [],
      deps.settings,
      capabilityRuntimeSettings,
      workspaceSessionToolDefaults,
    ),
    runtimeSettings,
  );
  const workspaceDefaultFirstPartyTools = [
    ...(workspaceSessionToolDefaults?.firstPartyMcpTools?.filter((tool) =>
      deploymentFirstPartyMcpToolPolicy.allowed.includes(tool),
    ) ?? deploymentFirstPartyMcpToolPolicy.default),
  ];
  const events = await appendSessionEventsWithLockedSessionUpdate(
    deps.db,
    grant.workspaceId,
    sessionId,
    async (session, context) => {
      const currentVersion = session.toolPolicyVersion ?? 1;
      if (request.expectedVersion !== currentVersion) {
        throw new SessionToolPolicyVersionConflictError(currentVersion);
      }

      let nextTools: ToolRef[];
      let nextFirstPartyMcpTools: FirstPartyMcpToolName[];
      let nextPolicy: SessionToolPolicy;
      // Guaranteed additions belong to the session, not to one tool choice: an
      // explicit edit stops applying them and a reset to defaults restores them.
      const sessionFirstPartyAdditions = session.toolPolicy.firstPartyAdditions?.length
        ? { firstPartyAdditions: [...session.toolPolicy.firstPartyAdditions] }
        : {};
      if (session.parentSessionId) {
        const parent = await context.getLockedSession(session.parentSessionId);
        if (!parent) {
          throw new HTTPException(409, {
            message: "parent session is no longer available",
          });
        }
        const parentTracksWorkspaceDefaults = parent.toolPolicy?.mode === "workspace_default";
        const { tools: parentEffective, firstPartyMcpTools: parentFirstPartyMcpTools } =
          sessionToolPolicyCeiling(
            parent,
            deps.settings,
            runtimeSettings,
            workspaceSessionToolDefaults,
          );
        if (requestedMode === "workspace_default") {
          if (!parentTracksWorkspaceDefaults) {
            throw new HTTPException(403, {
              message:
                "a child may adopt workspace defaults only while its parent tracks workspace defaults",
            });
          }
          nextTools = parentEffective;
          nextFirstPartyMcpTools = parentFirstPartyMcpTools;
          nextPolicy = {
            mode: "workspace_default",
            inheritedFromSessionId: parent.id,
            ...(parent.toolPolicy.firstPartyMode === "workspace_default"
              ? {
                  firstPartyMode: "workspace_default" as const,
                  ...(parent.toolPolicy.firstPartyAdditions?.length
                    ? { firstPartyAdditions: [...parent.toolPolicy.firstPartyAdditions] }
                    : {}),
                }
              : {}),
            ...defaultPolicyExclusions([
              ...(parent.toolPolicy.excludedMcpServerIds ?? []),
              ...requestedExclusions,
            ]),
          };
        } else {
          nextTools = explicitRequestedTools!;
          assertToolRefsSubset(
            nextTools,
            parentEffective,
            "session tools may only narrow the parent session tool policy",
          );
          const parentFirstPartySet = new Set(parentFirstPartyMcpTools);
          const widenedFirstPartyTool = explicitRequestedFirstPartyTools!.find(
            (tool) => !parentFirstPartySet.has(tool),
          );
          if (widenedFirstPartyTool) {
            throw new HTTPException(403, {
              message: `session first-party tools may only narrow the parent policy: ${widenedFirstPartyTool}`,
            });
          }
          nextFirstPartyMcpTools = explicitRequestedFirstPartyTools!;
          nextPolicy = {
            mode: "explicit",
            inheritedFromSessionId: parent.id,
          };
        }
      } else {
        nextTools =
          requestedMode === "workspace_default" ? workspaceDefaultTools : explicitRequestedTools!;
        nextFirstPartyMcpTools =
          requestedMode === "workspace_default"
            ? [
                ...new Set([
                  ...workspaceDefaultFirstPartyTools,
                  ...(session.toolPolicy.firstPartyAdditions ?? []).filter((tool) =>
                    deploymentFirstPartyMcpToolPolicy.allowed.includes(tool),
                  ),
                ]),
              ]
            : explicitRequestedFirstPartyTools!;
        nextPolicy = {
          mode: requestedMode,
          inheritedFromSessionId: null,
          ...sessionFirstPartyAdditions,
          ...(requestedMode === "workspace_default"
            ? {
                firstPartyMode: "workspace_default" as const,
                ...defaultPolicyExclusions(requestedExclusions),
              }
            : {}),
        };
      }
      if (connectorOnlyEdit) {
        if (session.toolPolicy.mode !== "workspace_default") {
          throw new HTTPException(409, {
            message: "adopt workspace defaults before editing connector exclusions",
          });
        }
        // A connector switch never rewrites built-in tool choices or selected refs.
        nextTools = session.tools;
        nextFirstPartyMcpTools = [
          ...(session.firstPartyMcpTools ?? deploymentFirstPartyMcpToolPolicy.default),
        ];
        delete nextPolicy.firstPartyMode;
        if (session.toolPolicy.firstPartyMode) {
          nextPolicy.firstPartyMode = session.toolPolicy.firstPartyMode;
        }
      }
      if (!connectorOnlyEdit) {
        nextTools = withoutExcludedMcpServers(nextTools, nextPolicy.excludedMcpServerIds);
      }
      if (session.agent) {
        // The agent configuration is the ceiling of a configured session's
        // legacy tool columns: a tool-policy edit can narrow within it but
        // never re-add a tool of a capability the configuration turns off.
        const clamped = applySessionAgentConfigWriteThrough({
          config: session.agent,
          firstPartyMcpTools: nextFirstPartyMcpTools,
          tools: nextTools,
          toolPolicy: nextPolicy,
          productServerIds: [
            ...session.mcpServers.map((server) => server.id),
            ...(explicitRequest ? explicitRequest.tools.map((tool) => tool.id) : []),
          ],
        });
        nextFirstPartyMcpTools = clamped.firstPartyMcpTools;
        nextTools = clamped.tools;
        nextPolicy = clamped.toolPolicy;
      }
      if (agentAttemptCaller && !session.parentSessionId) {
        if (
          nextPolicy.firstPartyMode === "workspace_default" &&
          session.toolPolicy.firstPartyMode !== "workspace_default"
        ) {
          throw new HTTPException(403, {
            message: "an agent may not replace a pinned built-in selection with future defaults",
          });
        }
        // A human or API key may widen a top-level session; a live agent
        // attempt may only narrow relative to the session's CURRENT
        // effective policy, in either mode. Adopting workspace defaults is a
        // widen whenever it adds a server or tool the session does not hold.
        const sessionTracksWorkspaceDefaults = session.toolPolicy?.mode === "workspace_default";
        const currentEffectiveTools = withFirstPartyTools(
          sessionTracksWorkspaceDefaults
            ? withWorkspaceDefaultMcpTools(
                availableToolRefs(session.tools, runtimeSettings),
                deps.settings,
                runtimeSettings,
                workspaceSessionToolDefaults,
              )
            : session.tools,
          runtimeSettings,
        );
        const currentAllowedTools = withoutExcludedMcpServers(
          currentEffectiveTools,
          session.toolPolicy.excludedMcpServerIds,
        );
        const nextEffectiveTools =
          nextPolicy.mode === "workspace_default"
            ? withFirstPartyTools(
                withWorkspaceDefaultMcpTools(
                  availableToolRefs(nextTools, runtimeSettings),
                  deps.settings,
                  runtimeSettings,
                  workspaceSessionToolDefaults,
                ),
                runtimeSettings,
              )
            : nextTools;
        if (
          nextPolicy.mode === "workspace_default" &&
          (session.toolPolicy.excludedMcpServerIds ?? []).some(
            (id) => !nextPolicy.excludedMcpServerIds?.includes(id),
          )
        ) {
          throw new HTTPException(403, {
            message: "an agent may not remove session connector exclusions",
          });
        }
        assertToolRefsSubset(
          withoutExcludedMcpServers(nextEffectiveTools, nextPolicy.excludedMcpServerIds),
          currentAllowedTools,
          "an agent may only narrow its session tool policy",
        );
        const currentFirstPartyCeiling = effectiveFirstPartyMcpToolCeiling(
          resolveSessionFirstPartyMcpTools(deps.settings, session, workspace.settings),
          deploymentFirstPartyMcpToolPolicy,
        );
        const widenedFirstPartyTool = nextFirstPartyMcpTools.find(
          (tool) => !currentFirstPartyCeiling.has(tool),
        );
        if (widenedFirstPartyTool) {
          throw new HTTPException(403, {
            message: `an agent may only narrow its session first-party tools: ${widenedFirstPartyTool}`,
          });
        }
      }

      const currentFirstPartyMcpPermissions = [
        ...(session.firstPartyMcpPermissions ?? DEFAULT_FIRST_PARTY_MCP_PERMISSIONS),
      ];
      // What the chat already holds may stay; an organization power it gains
      // needs the caller's own organization grant.
      if (requestedFirstPartyMcpPermissions)
        requireAgentOrganizationPermissionsHeld(
          authorization,
          grant,
          requestedFirstPartyMcpPermissions.filter(
            (permission) => !currentFirstPartyMcpPermissions.includes(permission),
          ),
        );
      if (requestedFirstPartyMcpPermissions && session.parentSessionId) {
        const parent = await context.getLockedSession(session.parentSessionId);
        if (!parent) {
          throw new HTTPException(409, { message: "parent session is no longer available" });
        }
        const parentPermissions =
          parent.firstPartyMcpPermissions ?? DEFAULT_FIRST_PARTY_MCP_PERMISSIONS;
        const widened = requestedFirstPartyMcpPermissions.find(
          (permission) => !hasPermission(parentPermissions, permission),
        );
        if (widened) {
          throw new HTTPException(403, {
            message: `child first-party MCP permissions may only narrow the parent session grant: ${widened}`,
          });
        }
      }
      if (requestedFirstPartyMcpPermissions && agentAttemptCaller) {
        const widened = requestedFirstPartyMcpPermissions.find(
          (permission) => !hasPermission(currentFirstPartyMcpPermissions, permission),
        );
        if (widened) {
          throw new HTTPException(403, {
            message: `an agent may only narrow its session first-party permissions: ${widened}`,
          });
        }
      }
      // An equal set (in any order) keeps the stored value, so restating the
      // default never pins it.
      const permissionsChanged =
        requestedFirstPartyMcpPermissions !== null &&
        stableJson([...requestedFirstPartyMcpPermissions].sort()) !==
          stableJson([...currentFirstPartyMcpPermissions].sort());
      const nextFirstPartyMcpPermissions = permissionsChanged
        ? requestedFirstPartyMcpPermissions!
        : currentFirstPartyMcpPermissions;

      const currentPolicy = session.toolPolicy;
      // JSONB normalizes object-key order on the round trip, so plain
      // JSON.stringify would turn an identical retry into a second mutation
      // (and version bump) merely because the persisted key order differs from
      // the request object. Compare canonical JSON instead.
      const unchanged =
        stableJson({
          tools: session.tools,
          firstPartyMcpTools:
            session.firstPartyMcpTools ?? deploymentFirstPartyMcpToolPolicy.default,
          policy: currentPolicy,
        }) ===
        stableJson({
          tools: nextTools,
          firstPartyMcpTools: nextFirstPartyMcpTools,
          policy: nextPolicy,
        });
      if (unchanged && !permissionsChanged) {
        return { events: [] };
      }

      const nextVersion = currentVersion + 1;
      return {
        events: [
          {
            type: "session.tool_policy.updated" as const,
            payload: {
              before: toolPolicyAuditSnapshot(
                session,
                session.tools,
                [...(session.firstPartyMcpTools ?? deploymentFirstPartyMcpToolPolicy.default)],
                currentPolicy,
                currentFirstPartyMcpPermissions,
              ),
              after: toolPolicyAuditSnapshot(
                session,
                nextTools,
                nextFirstPartyMcpTools,
                nextPolicy,
                nextFirstPartyMcpPermissions,
              ),
              version: nextVersion,
              effectiveFrom: "next_attempt",
            },
          },
        ],
        update: {
          tools: nextTools,
          firstPartyMcpTools: nextFirstPartyMcpTools,
          toolPolicy: nextPolicy,
          toolPolicyVersion: nextVersion,
          expectedToolPolicyVersion: request.expectedVersion,
          ...(permissionsChanged ? { firstPartyMcpPermissions: nextFirstPartyMcpPermissions } : {}),
        },
      };
    },
    { activity: "semantic", lockParentSession: true },
  );
  if (events.length > 0) {
    await publishDurableSessionEvents(deps.bus, grant.workspaceId, sessionId, events);
  }
  return await requireSession(deps.db, grant.workspaceId, sessionId);
}

/**
 * Replace a running session's agent configuration (`PUT .../agent`). Omitted
 * request fields keep their current values; a legacy (null) session converts
 * from its current effective state without widening. The configuration and
 * its write-through to the legacy tool columns (and the instructions alias)
 * commit under the same tool-policy version CAS, so tool-policy and agent
 * updates cannot race. Effective from the next attempt. Agent callers may only
 * narrow; a child never widens past its parent.
 */
export async function updateSessionAgent(
  deps: {
    db: Database;
    bus: EventBus;
    settings: Settings;
    sessionAuthorization?: SessionAuthorizationPort | null;
  },
  grant: AccessGrant,
  sessionId: string,
  request: UpdateSessionAgentRequest,
): Promise<Session> {
  await requireSessionAuthorization(deps, grant, {
    sessionId,
    operation: "session.tool_policy.write",
    surface: "core",
  });
  requirePermission(grant, "sessions:control");
  await refuseMeetingSummaryToolChange(deps.db, grant.workspaceId, sessionId);
  const agentAttemptCaller = grantHasAgentAttemptAuthority(grant);
  const workspace = await requireWorkspace(deps.db, grant.workspaceId);
  const goal = await getSessionGoal(deps.db, grant.workspaceId, sessionId);
  const goalOpen = goal !== null && goal.status !== "completed";
  const deploymentPolicy = agentConfigDeploymentPolicy(deps.settings);
  const deploymentFirstPartyMcpToolPolicy = resolveFirstPartyMcpToolPolicy(deps.settings);
  const workspaceSessionToolDefaults = resolveWorkspaceSessionToolDefaults(workspace.settings);
  const defaultFirstPartyTools = [
    ...(workspaceSessionToolDefaults?.firstPartyMcpTools?.filter((tool) =>
      deploymentFirstPartyMcpToolPolicy.allowed.includes(tool),
    ) ?? deploymentFirstPartyMcpToolPolicy.default),
  ];
  const capabilityRuntimeSettings = await settingsWithEnabledCapabilityMcpServers(
    deps.db,
    grant.workspaceId,
    deps.settings,
    {
      subjectId: grant.subjectId,
    },
  );
  const runtimeMcpServers = capabilityRuntimeSettings.mcpServers;
  const runtimeServerIds = new Set(runtimeMcpServers.map((server) => server.id));
  const workspaceDefaultServerIds = workspaceSessionToolPolicyDefaultServerIdsFor(
    runtimeMcpServers,
    workspace.settings,
  );
  const events = await appendSessionEventsWithLockedSessionUpdate(
    deps.db,
    grant.workspaceId,
    sessionId,
    async (session, context) => {
      const currentVersion = session.toolPolicyVersion ?? 1;
      if (request.expectedVersion !== currentVersion) {
        throw new SessionToolPolicyVersionConflictError(currentVersion);
      }
      let parentCeiling: ResolvedAgentCapabilities | undefined;
      let parent: Session | null = null;
      if (session.parentSessionId) {
        parent = await context.getLockedSession(session.parentSessionId);
        if (!parent) {
          throw new HTTPException(409, { message: "parent session is no longer available" });
        }
        parentCeiling =
          parent.agent?.capabilities ??
          legacySessionAgentCapabilities(deps.settings, parent, workspace.settings);
      }
      const parentTools = parent
        ? sessionToolPolicyCeiling(
            parent,
            deps.settings,
            settingsWithSessionMcpServerMetadata(capabilityRuntimeSettings, session.mcpServers),
            workspaceSessionToolDefaults,
          )
        : null;
      const legacyCeiling = legacySessionAgentCapabilities(
        deps.settings,
        session,
        workspace.settings,
        workspaceDefaultServerIds,
      );
      const previousCapabilities = session.agent?.capabilities ?? legacyCeiling;
      const next = withAgentConfigHttpErrors(() =>
        resolveAgentConfigUpdate({
          current: session.agent,
          legacyCeiling,
          request: request.agent,
          deployment: deploymentPolicy,
          onlyNarrow: agentAttemptCaller,
          ...(parentCeiling ? { parentCeiling } : {}),
          parentReadChats: parent?.agent?.readChats === true,
          goal: goalOpen,
        }),
      );
      const currentFirstPartyMcpTools = resolveSessionFirstPartyMcpTools(
        deps.settings,
        session,
        workspace.settings,
      );
      const added = agentAttemptCaller
        ? []
        : agentConfigAddedFirstPartyMcpTools(
            previousCapabilities,
            next,
            parentTools?.firstPartyMcpTools ?? defaultFirstPartyTools,
            session.agent?.readChats === true,
          );
      let tools = [...session.tools];
      let toolPolicy: SessionToolPolicy = { ...session.toolPolicy };
      if (!agentAttemptCaller) {
        // Re-enabled built-ins come back; re-enabled connectors track the
        // workspace defaults again for a top-level session.
        const reEnabled = (id: "workspaceFiles" | "knowledge" | "workspaceConnectors") =>
          !previousCapabilities[id] && next.capabilities[id];
        for (const [capability, serverId] of [
          ["workspaceFiles", "files"],
          ["knowledge", "docs"],
        ] as const) {
          if (!reEnabled(capability)) continue;
          if (toolPolicy.excludedMcpServerIds?.includes(serverId)) {
            const excluded = toolPolicy.excludedMcpServerIds.filter((id) => id !== serverId);
            const { excludedMcpServerIds: _removed, ...rest } = toolPolicy;
            toolPolicy = excluded.length ? { ...rest, excludedMcpServerIds: excluded } : rest;
          } else if (
            toolPolicy.mode !== "workspace_default" &&
            runtimeServerIds.has(serverId) &&
            !tools.some((tool) => tool.id === serverId)
          ) {
            tools.push({ kind: "mcp", id: serverId, optional: true });
          }
          const parentTool = parentTools?.tools.find((tool) => tool.id === serverId);
          if (parentTool && !tools.some((tool) => tool.id === serverId)) tools.push(parentTool);
        }
        if (
          reEnabled("workspaceConnectors") &&
          !session.parentSessionId &&
          toolPolicy.mode === "explicit"
        ) {
          toolPolicy = { ...toolPolicy, mode: "workspace_default", inheritedFromSessionId: null };
        }
      }
      let firstPartyMcpTools = [...new Set([...currentFirstPartyMcpTools, ...added])];
      if (parent && parentTools) {
        // Family booleans are not exact tool authority: re-enabling a family
        // restores only selections the locked parent actually permits.
        const runtimeSettings = settingsWithSessionMcpServerMetadata(
          capabilityRuntimeSettings,
          session.mcpServers,
        );
        const parentFirstPartyTools = new Set(parentTools.firstPartyMcpTools);
        firstPartyMcpTools = firstPartyMcpTools.filter((tool) => parentFirstPartyTools.has(tool));
        if (toolPolicy.mode === "workspace_default") {
          tools = withoutExcludedMcpServers(
            withFirstPartyTools(
              withWorkspaceDefaultMcpTools(
                availableToolRefs(tools, runtimeSettings),
                deps.settings,
                runtimeSettings,
                workspaceSessionToolDefaults,
              ),
              runtimeSettings,
            ),
            toolPolicy.excludedMcpServerIds,
          );
          if (parent.toolPolicy.mode !== "workspace_default") {
            // An explicit parent cannot authorize future workspace additions.
            toolPolicy = { mode: "inherited", inheritedFromSessionId: parent.id };
          } else {
            toolPolicy = {
              ...toolPolicy,
              ...defaultPolicyExclusions([
                ...(parent.toolPolicy.excludedMcpServerIds ?? []),
                ...(toolPolicy.excludedMcpServerIds ?? []),
              ]),
            };
          }
        }
        const parentToolIds = new Set(parentTools.tools.map((tool) => `${tool.kind}:${tool.id}`));
        tools = tools.filter((tool) => parentToolIds.has(`${tool.kind}:${tool.id}`));
      }
      const writeThrough = applySessionAgentConfigWriteThrough({
        config: next,
        firstPartyMcpTools,
        tools,
        toolPolicy,
        productServerIds: [
          ...session.mcpServers.map((server) => server.id),
          ...(session.toolPolicy.mode !== "workspace_default"
            ? session.tools.map((tool) => tool.id)
            : []),
        ],
      });
      tools = writeThrough.tools;
      toolPolicy = writeThrough.toolPolicy;
      const nextInstructions =
        request.agent.instructions !== undefined
          ? request.agent.instructions
          : (session.instructions ?? null);
      if (goalOpen && !writeThrough.firstPartyMcpTools.includes("goal_complete")) {
        throw new HTTPException(422, {
          message: "a session with an open goal must keep its goal tools",
        });
      }
      const unchanged =
        stableJson({
          agent: session.agent,
          instructions: session.instructions ?? null,
          firstPartyMcpTools: currentFirstPartyMcpTools,
          tools: session.tools,
          policy: session.toolPolicy,
        }) ===
        stableJson({
          agent: next,
          instructions: nextInstructions,
          firstPartyMcpTools: writeThrough.firstPartyMcpTools,
          tools,
          policy: toolPolicy,
        });
      if (unchanged) return { events: [] };
      const nextVersion = currentVersion + 1;
      return {
        events: [
          {
            type: "session.agent.updated" as const,
            payload: {
              before: session.agent,
              after: next,
              instructionsChanged: nextInstructions !== (session.instructions ?? null),
              toolPolicy: {
                before: toolPolicyAuditSnapshot(
                  session,
                  session.tools,
                  currentFirstPartyMcpTools,
                  session.toolPolicy,
                ),
                after: toolPolicyAuditSnapshot(
                  session,
                  tools,
                  writeThrough.firstPartyMcpTools,
                  toolPolicy,
                ),
              },
              version: nextVersion,
              effectiveFrom: "next_attempt",
            },
          },
        ],
        update: {
          agentConfig: next,
          ...(nextInstructions !== (session.instructions ?? null)
            ? { instructions: nextInstructions }
            : {}),
          tools,
          firstPartyMcpTools: writeThrough.firstPartyMcpTools,
          toolPolicy,
          toolPolicyVersion: nextVersion,
          expectedToolPolicyVersion: request.expectedVersion,
        },
      };
    },
    { activity: "semantic", lockParentSession: true },
  );
  if (events.length > 0) {
    await publishDurableSessionEvents(deps.bus, grant.workspaceId, sessionId, events);
  }
  return await requireSession(deps.db, grant.workspaceId, sessionId);
}

/**
 * Replace the Skills a session carries itself. The worker reads them at the
 * start of every attempt, so the change applies from the next attempt; work
 * already running keeps the Skill index it started with. Shares the
 * tool-policy version (409 when stale) with the other agent-configuration
 * writes. An agent may only remove Skills, never add or change one.
 */
export async function updateSessionSkills(
  deps: {
    db: Database;
    bus: EventBus;
    sessionAuthorization?: SessionAuthorizationPort | null;
  },
  grant: AccessGrant,
  sessionId: string,
  request: UpdateSessionSkillsRequest,
): Promise<Session> {
  await requireSessionAuthorization(deps, grant, {
    sessionId,
    operation: "session.tool_policy.write",
    surface: "core",
  });
  requirePermission(grant, "sessions:control");
  await refuseMeetingSummaryToolChange(deps.db, grant.workspaceId, sessionId);
  let skills: SessionSkill[];
  try {
    skills = SessionSkills.parse(request.skills);
  } catch (error) {
    throw new HTTPException(422, {
      message: error instanceof Error ? error.message : "invalid session Skill selection",
    });
  }
  const agentAttemptCaller = grantHasAgentAttemptAuthority(grant);
  const events = await appendSessionEventsWithLockedSessionUpdate(
    deps.db,
    grant.workspaceId,
    sessionId,
    (session) => {
      const currentVersion = session.toolPolicyVersion ?? 1;
      if (request.expectedVersion !== currentVersion) {
        throw new SessionToolPolicyVersionConflictError(currentVersion);
      }
      const current = new Set(session.skills.map((skill) => stableJson(skill)));
      if (agentAttemptCaller && skills.some((skill) => !current.has(stableJson(skill)))) {
        throw new HTTPException(403, {
          message: "An agent can only remove Skills from a session.",
        });
      }
      if (stableJson(session.skills) === stableJson(skills)) return { events: [] };
      const nextVersion = currentVersion + 1;
      return {
        events: [
          {
            type: "session.skills.updated" as const,
            payload: {
              before: session.skills.map((skill) => skill.name),
              after: skills.map((skill) => skill.name),
              version: nextVersion,
              effectiveFrom: "next_attempt",
            },
          },
        ],
        update: {
          skills,
          toolPolicyVersion: nextVersion,
          expectedToolPolicyVersion: request.expectedVersion,
        },
      };
    },
    { activity: "semantic" },
  );
  if (events.length > 0) {
    await publishDurableSessionEvents(deps.bus, grant.workspaceId, sessionId, events);
  }
  return await requireSession(deps.db, grant.workspaceId, sessionId);
}

/** A response that never carries the Skill folders passes `skills: "omit"`. */
export async function readSessionLineage(
  deps: Pick<ApiRouteDeps, "db" | "sessionAuthorization">,
  grant: AccessGrant,
  sessionId: string,
  skills: SessionSkillsRead,
): Promise<SessionLineageWithoutSkills>;
export async function readSessionLineage(
  deps: Pick<ApiRouteDeps, "db" | "sessionAuthorization">,
  grant: AccessGrant,
  sessionId: string,
  skills?: "read",
): Promise<SessionLineage>;
export async function readSessionLineage(
  deps: Pick<ApiRouteDeps, "db" | "sessionAuthorization">,
  grant: AccessGrant,
  sessionId: string,
  skills: SessionSkillsRead = "read",
): Promise<SessionLineage | SessionLineageWithoutSkills> {
  const authorization = await requireSessionAuthorization(deps, grant, {
    sessionId,
    operation: "session.lineage.read",
    surface: "core",
  });
  if (authorization?.relatedSessionAccess === "target") {
    const session = await getSession(deps.db, grant.workspaceId, sessionId);
    if (!session) {
      throw new HTTPException(404, { message: "session not found" });
    }
    return { ancestors: [], children: [], truncated: false };
  }
  const lineage = await getSessionLineage(deps.db, grant.workspaceId, sessionId, skills);
  if (!lineage) {
    throw new HTTPException(404, { message: "session not found" });
  }
  return lineage;
}

/**
 * A server attached in the same root create request is selected by that
 * attachment. Neither `tools` (an allow-list over the workspace/deployment
 * registry) nor the workspace-default expansion can name it, so without this
 * the attached endpoint was stored but never contacted and the model saw no
 * tools. This grants nothing beyond the attach itself: the caller already
 * passed `mcp_servers:attach` for exactly this endpoint, and the server's own
 * approval policy still governs every call. An explicit ref for the same id
 * wins unchanged so a caller can still mark it `eager` or `optional`; the
 * added ref is strict, exactly like listing `{ kind: "mcp", id }` explicitly.
 * Child creates never reach here: an inherited snapshot keeps the parent's
 * selection and a child may only narrow it.
 */
export function withSameRequestSessionMcpServerTools(
  tools: ToolRef[],
  attachedServers: ReadonlyArray<{ id: string; eager?: ToolRef["eager"] }>,
): ToolRef[] {
  const attachedEager = new Map(
    attachedServers.flatMap((server) => {
      const eager = mergeToolRefEager(server.eager, undefined);
      return eager === undefined ? [] : [[server.id, eager] as const];
    }),
  );
  // An attachment's eager marker joins an explicit ref's own marker; every
  // other explicit marker (optional, allowedTools) is kept exactly.
  const selected = attachedEager.size
    ? tools.map((tool) => {
        const eager = attachedEager.get(tool.id);
        if (eager === undefined) return tool;
        return { ...tool, eager: mergeToolRefEager(tool.eager, eager)! };
      })
    : tools;
  const selectedIds = new Set(selected.map((tool) => tool.id));
  const missing = attachedServers
    .filter((server) => !selectedIds.has(server.id))
    .map((server) => {
      const eager = attachedEager.get(server.id);
      return { kind: "mcp" as const, id: server.id, ...(eager !== undefined ? { eager } : {}) };
    });
  return missing.length === 0 ? selected : mergeToolRefs(selected, missing);
}

function withFirstPartyTools(
  tools: ToolRef[],
  runtimeSettings: { mcpServers: Array<{ id: string }> },
): ToolRef[] {
  if (!runtimeSettings.mcpServers.some((server) => server.id === "opengeni")) {
    return tools;
  }
  return mergeToolRefs(tools, [{ kind: "mcp", id: "opengeni" }]);
}

/**
 * The executable MCP tool list a follow-up on an existing session freezes
 * connector accounts against.
 *
 * A `workspace_default` session stores only the tool snapshot taken when it
 * was created and expands the current workspace defaults at run time, so a
 * connector enabled after creation never enters the stored column. The
 * composer projects that same expansion and submits account selections for
 * it, so freezing against the stored column rejected every such selection as
 * unmatched and never froze its personal delegation. Resolve through the one
 * ID-only policy resolver the API projection and the worker use, with the
 * same omitted-tools default, so all three agree on the executable set.
 */
export function sessionToolsForConnectionAccounts(input: {
  session: Pick<Session, "tools" | "toolPolicy">;
  /** The resolved runtime registry, including session-local servers. */
  runtimeMcpServers: Iterable<{ id: string }>;
  /** The current omitted-tools default for this workspace. */
  defaultMcpServerIds: Iterable<string>;
}): ToolRef[] {
  return resolveSessionToolPolicy({
    toolPolicy: input.session.toolPolicy,
    sessionTools: input.session.tools,
    availableMcpServerIds: [...input.runtimeMcpServers].map((server) => server.id),
    defaultMcpServerIds: input.defaultMcpServerIds,
  }).toolRefs;
}

function hasOwnProperty(value: unknown, key: string): boolean {
  return Boolean(
    value && typeof value === "object" && Object.prototype.hasOwnProperty.call(value, key),
  );
}

/** Keep original-file ownership scoped across admission, history hydration and setup. */
export async function createSessionForRequestWithOutcome(
  ...args: Parameters<typeof createSessionForRequestInFileScope>
): Promise<CreateSessionRequestOutcome> {
  const [deps, grant, , rawPayload, authorization] = args;
  const actor = authorization
    ? await fileOwnerContextForAccess(deps, authorization, "sessions:create")
    : grant.principalKind === "agent_attempt"
      ? await fileOwnerContextForAgent(deps, grant, "sessions:create")
      : ((await inProcessFileOwnerContext(
          deps,
          grant,
          requestedSessionIdOf(rawPayload),
          rawPayloadField(rawPayload, "resources"),
        )) ?? {
          subjectId: grant.subjectId,
          privateFileOwnerSubjectId: null,
        });
  return withSessionRlsActorContext(actor, () => createSessionForRequestInFileScope(...args));
}

function rawPayloadField(rawPayload: unknown, field: string): unknown {
  return typeof rawPayload === "object" && rawPayload !== null
    ? (rawPayload as Record<string, unknown>)[field]
    : undefined;
}

/** The requested session id of a not-yet-parsed create payload, when it is a UUID. */
function requestedSessionIdOf(rawPayload: unknown): string | null {
  const requested = rawPayloadField(rawPayload, "requestedSessionId");
  return typeof requested === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(requested)
    ? requested
    : null;
}

export async function acceptSessionUserMessageWithOutcome(
  ...args: Parameters<typeof acceptSessionUserMessageInFileScope>
): ReturnType<typeof acceptSessionUserMessageInFileScope> {
  const [deps, grant, , sessionId, input] = args;
  const actor = input.authorization
    ? await fileOwnerContextForAccess(deps, input.authorization, "sessions:control")
    : grant.principalKind === "agent_attempt"
      ? await fileOwnerContextForAgent(deps, grant, "sessions:control")
      : ((await inProcessFileOwnerContext(deps, grant, sessionId, input.resources)) ?? {
          subjectId: grant.subjectId,
          privateFileOwnerSubjectId: null,
        });
  return withSessionRlsActorContext(actor, () => acceptSessionUserMessageInFileScope(...args));
}
