import {
  codeSearchDeploymentPolicy,
  currentSandboxBackendFor,
  deploymentUnavailableFirstPartyMcpTools,
  resolveFirstPartyMcpToolPolicy,
  resolveSessionFirstPartyMcpTools,
  resolveTurnExecutionPolicyV1,
  sandboxBackendServed,
  sandboxSizeOffered,
  unservedSandboxBackendMessage,
} from "@opengeni/config";
import {
  type AccessGrant,
  type AgentConfigCreator,
  type BillingOrigin,
  CreateSessionRequest,
  type CreateSessionResponse,
  DEFAULT_FIRST_PARTY_MCP_PERMISSIONS,
  type FirstPartyMcpToolName,
  ModelUnavailableError,
  OPENGENI_SLACK_BOT_SESSION_METADATA_KEY,
  type Session,
  type SessionMcpApprovalPolicy,
  type SessionSkill,
  SessionSkills,
  SessionSpawnDenial,
  type SessionToolPolicy,
  type SessionTurnSurface,
  type ToolRef,
  VAULT_POLICY_ALL,
  type VaultPolicy,
  WORKSPACE_KEY_ACCOUNT_LITERAL_PERMISSIONS,
  bundledSkillSelectionForAgentConfig,
  intersectVaultPolicies,
  machineCanBeWorkspaceDefault,
  resolveBundledSkillSelection,
  resolveWorkspaceDefaultExecutionTarget,
  resolveWorkspaceSessionToolDefaults,
  sessionAgentFieldNamesOrgAgent,
} from "@opengeni/contracts";
import {
  AgentCommandAuthorityError,
  type Database,
  NewSessionDraftConflictError,
  type NewSessionDraftSnapshot,
  PersonalResourceAttachmentAcceptanceError,
  SessionCreateIdempotencyConflictError,
  SessionIdConflictError,
  type TeamsConversationProof,
  acceptSessionFileAttachments,
  comparableNewSessionDraftOptions,
  frozenInitiatorForCommandActor,
  getAnySessionInGroup,
  getChannel,
  getEnrollment,
  getInitializedSessionCreateReplay,
  getRig,
  getSandbox,
  getSession,
  getSessionAuthorityProjection,
  getSessionTurnClaudeProviderAccountAuthoritySnapshot,
  getSessionTurnForAttempt,
  getSessionTurnInitiatingHumanSubjectId,
  getSessionTurnPersonalConnectionDelegations,
  getSessionTurnXaiProviderAccountAuthoritySnapshot,
  getWorkspaceDefaultRigId,
  listDistinctRigVersionIdsInGroup,
  listEnabledMcpCapabilityServers,
  listInstalledPortableSkills,
  listSessionMcpServersForChildInheritance,
  recordTurnAppActionGrant,
  requireWorkspace,
  resolveMcpApprovalRecommendation,
  saveAgentLearningSettings,
  teamsOrganizationAgentIdFromSubject,
  withSessionRlsActorContext,
  withWorkspaceSessionActivityRls,
} from "@opengeni/db";
import { HTTPException } from "hono/http-exception";
import {
  type AccessGrantAuthorization,
  authorizationHoldsOrganizationPermission,
  hasLiteralPermission,
  hasPermission,
  requireAgentOrganizationPermissionsHeld,
  requireExplicitPermissionDelegation,
  requirePermission,
  workspaceSettingsAuthorized,
} from "../../access";
import { turnAppActionGrant } from "../../app-action-turn-grant";
import { externalContinuationCommitAuthorizer } from "../../application/external-continuation";
import { prepareExternalLinkTurnAdmission } from "../../application/external-link-work-admission";
import { requirePersonalWorkspaceOpenToNewWork } from "../../application/organization-privacy";
import { requireManagedHumanPrivateSessionCreate } from "../../application/session-tenancy";
import { authorizeTeamsConversationAdmission } from "../../application/teams-private-session";
import { resolveTurnBillingOrigin } from "../../billing-origin";
import { requireLimit } from "../../billing/limits";
import {
  admissibleWorkspaceModel,
  fitInheritedReasoningEffort,
  resolveCallerWorkspaceModelSelections,
  resolveDefaultSessionModel,
} from "../../default-session-model";
import type { ApiRouteDeps } from "../../dependencies";
import {
  requireDeveloperSetupDelegatedPermissions,
  withDeveloperSetupCredentialRestriction,
} from "../../developer-setup-credential-ceiling";
import { currentHostSessionUsageLimit } from "../../host-session-usage-limit";
import { isWorkspaceCustomModelId } from "../../model-catalog";
import { managedSessionGroupBackend } from "../../sandbox/runtime-settings";
import {
  SessionAuthorizationDeniedError,
  requireLiveAgentAttemptAuthorization,
  requireSessionAuthorization,
} from "../../session-authorization";
import { recordSessionUsageLimitEvent } from "../../session-usage-limit-metrics";
import {
  SessionUsageLimitHttpError,
  applyInitialSessionUsageLimit,
  requireSessionUsageLimitAllows,
  sessionUsageLimitWriteActorForAccess,
  sessionUsageLimitsProducerEnabled,
} from "../../session-usage-limits";
import { sessionCreationMetadata } from "../../site-session-origin";
import { resolveTurnSurface } from "../../turn-surface";
import {
  applySessionAgentConfigWriteThrough,
  newSessionKnowledgeSearchTools,
  newSessionOpeningTools,
  resolveSessionAgentConfigForCreate,
} from "../agent-config-resolution";
import {
  agentPersonalGitHubRepositoryServices,
  resolveAgentPersonalGitHubRepositoryResources,
} from "../agent-personal-github-resources";
import { agentSetupChatPermissions } from "../agent-setups";
import { settingsWithEnabledCapabilityMcpServers } from "../capabilities/runtime-servers";
import { reportOmittedConnectionAccounts } from "../connections-needing-reconnect";
import { externalCreationMetadata } from "../external-creation-attribution";
import {
  fileOwnerContextForAccess,
  fileOwnerContextForAgent,
  inProcessFileOwnerContext,
} from "../file-owner";
import { knowledgeContextForAccess } from "../knowledge";
import { assertMcpCredentialContentFlowAllowed } from "../mcp-credential-content-flow";
import { resolveMemberExecutionDefault } from "../member-execution-defaults";
import { messageNamedRepositoryResources } from "../message-named-repositories";
import {
  type PreparedOrgAgentSessionCreate,
  prepareOrgAgentSessionCreate,
  refuseOrgAgentChatMachine,
} from "../org-agents";
import {
  freezeConnectionAccounts,
  personalConnectionDelegationSourceForGrant,
} from "../personal-connection-delegations";
import {
  lapsedPersonalCarriedConnectors,
  personalWorkspaceExtensionMcpServers,
  personalWorkspaceExtensionSubject,
} from "../personal-workspace-connectors";
import {
  assertToolRefsSubset,
  availableToolRefs,
  normalizeResources,
  validateFileResources,
  validateGitHubRepositorySelection,
  validateToolRefs,
  withWorkspaceDefaultMcpTools,
} from "../resources";
import { withPersonCreatorLabel } from "../session-creator-label";
import { measureSessionStartPhase } from "../session-start-timing";
import { workspaceSessionToolPolicyDefaultServerIdsFor } from "../session-tool-policy";
import { hasReservedOpenGeniSlackBotSessionMetadata } from "../slack-bot";
import { unattendedRequestGoal } from "../unattended-request-goal";
import {
  type AgentChildSessionCreatePresentation,
  automaticTitleForAgentChildCreate,
} from "./automatic-title";
import {
  assertOwnLapsedConnectorPicks,
  connectionAccountGaps,
  lapsedAsOmitted,
  sessionToolsForConnectionAccounts,
  withLapsedConnectorPicks,
} from "./connector-picks";
import {
  resolveChildGoalFromAcceptedSnapshot,
  resolveSessionCreateScope,
  resolveSessionCreateVisibility,
} from "./create-scope";
import { resolveFirstPartyMcpToolsForCreate, withFirstPartyTools } from "./first-party-tools";
import {
  type FrozenCreationInitiator,
  creationInitiatorForGrant,
  initiatingHumanForAllowance,
} from "./initiator";
import {
  settingsWithSessionMcpServerConfigs,
  validateInheritedSessionMcpServersForCreate,
  validateSessionMcpServersForCreate,
  withSameRequestSessionMcpServerTools,
} from "./mcp-servers";
import {
  assertWorkspaceModelPolicyAllows,
  canonicalConfiguredModel,
  requiresAcceptedSubscriptionFunding,
  resolveWorkspaceModelBoundarySettings,
} from "./model-policy";
import type { CreateSessionOutcome, CreateSessionRequestOutcome } from "./outcomes";
import {
  defaultPolicyExclusions,
  requireAtomicPersonalResourceAttachment,
  withoutExcludedMcpServers,
} from "./request-values";
import { SessionSpawnDeniedError } from "./spawn-denial";
import { createAndStartSessionWithOutcome, scheduleSessionStartPostCommit } from "./start";
import { requireSetupChatPermissionsLeft } from "./tool-policy";
import { organizationPlanAllowsLargeSandbox, withSessionCreateUsageRecording } from "./usage";
import type { Settings } from "@opengeni/config";
import type { ResolvedAgentConfig, TurnExecutionPolicyV1, Workspace } from "@opengeni/contracts";
import type { HostSessionUsageLimit } from "../../host-session-usage-limit";
import type { SessionCreateScope } from "./create-scope";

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

/** Vault IDs are compared as lowercase text in SQL. */
function lowercaseVaultPolicy(policy: VaultPolicy): VaultPolicy {
  return policy.mode === "all"
    ? { mode: "all" }
    : { mode: "selected", vaultIds: [...new Set(policy.vaultIds.map((id) => id.toLowerCase()))] };
}

/** The spending limit a chat starts with, and who set it. Only a person or the trusted host may set one. */
function resolveCreationUsageLimit({
  unresolvedDeps,
  grant,
  authorization,
  payload,
  parentSessionId,
}: {
  unresolvedDeps: ApiRouteDeps;
  grant: AccessGrant;
  authorization: AccessGrantAuthorization | undefined;
  payload: CreateSessionRequest;
  parentSessionId: string | null;
}) {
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
  return { initialUsageLimitActor, hostInitialUsageLimit };
}

/** The MCP servers a new chat may use and the policy that selection follows. */
function resolveSessionToolSelection({
  payload,
  parentSession,
  workspaceSessionToolDefaults,
  agentConfigCreator,
  agentConfig,
  settings,
  capabilityRuntimeSettings,
  sessionMcpServers,
  runtimeSettings,
  toolsProvided,
  isLapsedToolRef,
  requestedTools,
}: {
  payload: CreateSessionRequest;
  parentSession: Session | null;
  workspaceSessionToolDefaults: ReturnType<typeof resolveWorkspaceSessionToolDefaults>;
  agentConfigCreator: AgentConfigCreator;
  agentConfig: ResolvedAgentConfig | null;
  settings: Settings;
  capabilityRuntimeSettings: Settings;
  sessionMcpServers: ReturnType<typeof validateSessionMcpServersForCreate>;
  runtimeSettings: Settings;
  toolsProvided: boolean;
  isLapsedToolRef: (tool: ToolRef) => boolean;
  requestedTools: ToolRef[];
}) {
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
  return { selectedTools, toolPolicy };
}

/** The first-party permissions a new chat holds: never more than its creator, or its parent. */
function resolveFirstPartyPermissions({
  grant,
  authorization,
  requestOptions,
  payload,
  creationMetadata,
  parentSession,
  automaticGoal,
  effectiveGoal,
  turnExecutionPolicy,
}: {
  grant: AccessGrant;
  authorization: AccessGrantAuthorization | undefined;
  requestOptions: SessionCreateRequestOptions;
  payload: CreateSessionRequest;
  creationMetadata: ReturnType<typeof externalCreationMetadata>;
  parentSession: Session | null;
  automaticGoal: ReturnType<typeof unattendedRequestGoal>;
  effectiveGoal:
    | NonNullable<CreateSessionRequest["goal"]>
    | ReturnType<typeof unattendedRequestGoal>;
  turnExecutionPolicy: TurnExecutionPolicyV1;
}) {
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
  return { firstPartyMcpPermissions, effectiveGoal };
}

/** The first-party tools a new chat gets, narrowed by its agent's capabilities. */
function resolveFirstPartyTools({
  grant,
  requestOptions,
  payload,
  parentSession,
  workspace,
  workspaceSessionToolDefaults,
  agentConfigCreator,
  agentConfig,
  settings,
  toolPolicy,
}: {
  grant: AccessGrant;
  requestOptions: SessionCreateRequestOptions;
  payload: CreateSessionRequest;
  parentSession: Session | null;
  workspace: Workspace;
  workspaceSessionToolDefaults: ReturnType<typeof resolveWorkspaceSessionToolDefaults>;
  agentConfigCreator: AgentConfigCreator;
  agentConfig: ResolvedAgentConfig | null;
  settings: Settings;
  toolPolicy: SessionToolPolicy;
}) {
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
  return { firstPartyMcpTools, toolPolicy };
}

/** Where a new chat runs: the box it joins or its own one, that box's backend, OS and size, and the machine it starts on. */
async function resolveSessionSandbox({
  grant,
  workspaceId,
  orgAgent,
  payload,
  db,
  parentSessionId,
  parentSession,
  settings,
  personalResourceSubjectId,
  frozenRigVersionId,
}: {
  grant: AccessGrant;
  workspaceId: string;
  orgAgent: PreparedOrgAgentSessionCreate | null;
  payload: CreateSessionRequest;
  db: Database;
  parentSessionId: string | null;
  parentSession: Session | null;
  settings: Settings;
  personalResourceSubjectId: string | null;
  frozenRigVersionId: string | null;
}) {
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
  return {
    sandboxGroupId,
    effectiveSandboxBackend,
    effectiveSandboxOs,
    effectiveSandboxSize,
    effectiveSeedTarget,
  };
}

/** What commits together with the new chat: its host's own work, its spending limit and its learning settings. */
async function prepareCreateCommitHook({
  unresolvedDeps,
  grant,
  workspaceId,
  authorization,
  payload,
  externalBeforeCreateCommit,
  initialUsageLimitActor,
  hostInitialUsageLimit,
  effectiveVisibility,
  sessionScope,
  deps,
}: {
  unresolvedDeps: ApiRouteDeps;
  grant: AccessGrant;
  workspaceId: string;
  authorization: AccessGrantAuthorization | undefined;
  payload: CreateSessionRequest;
  externalBeforeCreateCommit: ReturnType<typeof externalContinuationCommitAuthorizer>;
  initialUsageLimitActor: ReturnType<typeof sessionUsageLimitWriteActorForAccess> | null;
  hostInitialUsageLimit: HostSessionUsageLimit | null;
  effectiveVisibility: "user_private" | "workspace_shared";
  sessionScope: SessionCreateScope;
  deps: ApiRouteDeps;
}) {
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
  return { beforeCreateCommit };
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
  const { initialUsageLimitActor, hostInitialUsageLimit } = resolveCreationUsageLimit({
    unresolvedDeps,
    grant,
    authorization,
    payload,
    parentSessionId,
  });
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
  const sessionToolSelection = resolveSessionToolSelection({
    payload,
    parentSession,
    workspaceSessionToolDefaults,
    agentConfigCreator,
    agentConfig,
    settings,
    capabilityRuntimeSettings,
    sessionMcpServers,
    runtimeSettings,
    toolsProvided,
    isLapsedToolRef,
    requestedTools,
  });
  const { selectedTools } = sessionToolSelection;
  let { toolPolicy } = sessionToolSelection;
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
  const firstPartyPermissions = resolveFirstPartyPermissions({
    grant,
    authorization,
    requestOptions,
    payload,
    creationMetadata,
    parentSession,
    automaticGoal,
    effectiveGoal,
    turnExecutionPolicy,
  });
  const { firstPartyMcpPermissions } = firstPartyPermissions;
  effectiveGoal = firstPartyPermissions.effectiveGoal;
  const firstPartyTools = resolveFirstPartyTools({
    grant,
    requestOptions,
    payload,
    parentSession,
    workspace,
    workspaceSessionToolDefaults,
    agentConfigCreator,
    agentConfig,
    settings,
    toolPolicy,
  });
  const { firstPartyMcpTools } = firstPartyTools;
  toolPolicy = firstPartyTools.toolPolicy;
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
  const {
    sandboxGroupId,
    effectiveSandboxBackend,
    effectiveSandboxOs,
    effectiveSandboxSize,
    effectiveSeedTarget,
  } = await resolveSessionSandbox({
    grant,
    workspaceId,
    orgAgent,
    payload,
    db,
    parentSessionId,
    parentSession,
    settings,
    personalResourceSubjectId,
    frozenRigVersionId,
  });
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
  const { beforeCreateCommit } = await prepareCreateCommitHook({
    unresolvedDeps,
    grant,
    workspaceId,
    authorization,
    payload,
    externalBeforeCreateCommit,
    initialUsageLimitActor,
    hostInitialUsageLimit,
    effectiveVisibility,
    sessionScope,
    deps,
  });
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
