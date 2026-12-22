import { KNOWLEDGE_SOURCE_SYNC_RETIRED_MESSAGE } from "@opengeni/contracts/knowledge-source-sync-retirement";
import {
  getSessionTurnClaudeProviderAccountAuthoritySnapshot,
  getScheduledTaskClaudeProviderAccountAuthoritySnapshot,
} from "@opengeni/db";
import {
  SCHEDULED_SLACK_BOT_POSTING_TOOLS,
  automationBringsRepositoryAsync,
  SessionSkills,
  scheduledOccurrencePayloadUtf8Bytes,
  mergeResourceRefs,
  SCHEDULED_TASK_OCCURRENCE_PAYLOAD_MAX_BYTES,
  SCHEDULED_TASK_OCCURRENCE_PAYLOAD_INGRESS_HEADROOM_BYTES,
  SCHEDULED_TASK_AGENT_CHAT_CHANGE_METADATA_KEY,
} from "@opengeni/contracts";
import {
  resolveSessionFirstPartyMcpTools,
  resolveFirstPartyMcpToolPolicy,
  currentSandboxBackendFor,
  sandboxBackendServed,
  unservedSandboxBackendMessage,
  type FirstPartyMcpToolPolicySettings,
  type Settings,
} from "@opengeni/config";
import { WORKSPACE_XAI_PROVIDER_ACCOUNT_AUTHORITY_SNAPSHOT_V1 } from "@opengeni/contracts";
import type { BillingOrigin, VaultPolicy } from "@opengeni/contracts";
import type {
  AccessGrant,
  FirstPartyMcpToolName,
  McpConnectionAccountSelection,
  Permission,
  ScheduledTask,
  ScheduledTaskAgentConfig,
  ScheduledTaskAgentConfigInput,
  ResourceRef,
  Session,
  ToolRef,
  SessionAuthorizationPort,
  SessionAuthorizationSurface,
  CreateScheduledTaskRequest as CreateScheduledTaskPayload,
  UpdateScheduledTaskRequest as UpdateScheduledTaskPayload,
  XaiProviderAccountAuthoritySnapshotV1,
  ClaudeProviderAccountAuthoritySnapshotV1,
} from "@opengeni/contracts";
import {
  DEFAULT_FIRST_PARTY_MCP_PERMISSIONS,
  OPENGENI_SLACK_BOT_SESSION_METADATA_KEY,
  resolveWorkspaceSessionToolDefaults,
  resolveWorkspaceDefaultExecutionTarget,
  resolveBundledSkillSelection,
  SessionAgentAccess,
  SessionScopeSubjectId,
  SessionMemoryScope,
  readTurnExecutionPolicyV1,
} from "@opengeni/contracts";
import {
  createScheduledTask,
  scheduledTaskMutationOwnerMatches,
  getAgentLearningSettings,
  saveAgentLearningSettings,
  type KnowledgeContext,
  dbSql,
  deleteScheduledTask,
  acknowledgeScheduledTaskScheduleReconciliation,
  discardScheduledTaskScheduleReconciliation,
  parkScheduledTaskScheduleReconciliation,
  getScheduledTaskForTemporalSync,
  requeueScheduledTaskScheduleReconciliation,
  wakeScheduledTaskEventSubscriptions,
  getEnrollment,
  getLiveEnrollmentConnection,
  getNestedAgentDepthDeploymentPolicy,
  getRig,
  getScheduledTask,
  getScheduledTaskCreatorPolicy,
  getScheduledTaskIncludingDeletedForUpdate,
  getScheduledTaskXaiProviderAccountAuthoritySnapshot,
  getSandbox,
  getSessionTurnXaiProviderAccountAuthoritySnapshot,
  getSession,
  getSessionTurnForAttempt,
  getSessionAuthorityProjection,
  getWorkspaceDefaultRigId,
  withSessionRlsActorContext,
  nestedPostgresMessage,
  nestedPostgresSqlState,
  requireWorkspace,
  updateScheduledTask,
  ScheduledTaskHeadChangedError,
  withWorkspaceSubjectRls,
  getAgent,
  manualScheduledTaskRunBillingOrigin,
  markScheduledTaskApiBilled,
  recordAuditEvent,
  type Database,
  type ScheduledTaskCreatorPolicy,
  type SessionCommandActor,
  type TemporalScheduleCleanupClaim,
  type UpdateScheduledTaskInput,
} from "@opengeni/db";
import { HTTPException } from "hono/http-exception";
import { PERSONAL_GITHUB_CONNECTION_SURFACE_ID } from "@opengeni/contracts/personal-github";
import {
  currentSiteSessionOrigin,
  SITE_ORIGIN_METADATA_KEY,
  siteOriginsMatch,
  siteSessionOriginFromMetadata,
  withSiteOriginMetadata,
} from "../site-session-origin";

import { withPersonCreatorLabel } from "./session-creator-label";
import { personalGitHubRepositoryResources } from "./resources";
import {
  agentPersonalGitHubRepositoryServices,
  resolveAgentPersonalGitHubRepositoryResources,
} from "./agent-personal-github-resources";
import { knowledgeContextForAccess } from "./knowledge";
import { noteSecretReferencesSaved } from "./vaults/saved-references";
import { fileOwnerContextForAccess, fileOwnerContextForAgent } from "./file-owner";
import { isDeepStrictEqual } from "node:util";
import { scheduledTaskTimeZoneName, scheduledTaskTimeZoneProblem } from "./scheduled-task-clock";
import {
  hasPermission,
  requireAgentOrganizationPermissionsHeld,
  requireExplicitPermissionDelegation,
  isDeveloperSetupAuthorization,
  isDeveloperSetupGrant,
  requirePermission,
  type AccessGrantAuthorization,
} from "../access";
import {
  requireSessionAuthorization,
  SessionAuthorizationDeniedError,
  SessionAuthorizationUnavailableError,
} from "../session-authorization";
import { fundedBillingOrigin, resolveTurnBillingOrigin } from "../billing-origin";
import type { SessionWorkflowClient } from "../dependencies";
import type { ObjectStorageDependency } from "../dependencies";
import {
  resolveScheduledTaskVisibility,
  scheduledTaskViewerForGrant,
} from "./scheduled-task-audience";
import { lockActiveCustomModelForAdmission, workspaceCustomModelReference } from "../model-catalog";
import { settingsWithEnabledCapabilityMcpServers } from "./capabilities";
import { resolveSessionAgentConfigForCreate } from "./agent-config-resolution";
import {
  agentRepositoriesChatOpens,
  agentRepositoriesStillShared,
  agentTriggerTurnsOn,
  eventTriggersUseGitHub,
  requireAgentTriggerReady,
  type AgentRepositoryChat,
} from "./ready-made-setup-readiness";
import {
  resolveSessionToolPolicy,
  workspaceSessionToolPolicyDefaultServerIds,
} from "./session-tool-policy";
import { prepareExternalLinkTaskAdmission } from "../application/external-link-work-admission";
import {
  rearmScheduledTaskEventsOnResume,
  scheduledTaskFinishedOnce,
  validateScheduledTaskEvents,
  validateScheduleForExistingEvents,
  writeScheduledTaskEvents,
} from "./event-triggers/automation-events";
import { requirePersonalWorkspaceOpenToNewWork } from "../application/organization-privacy";
import {
  freezeConnectionAccounts,
  personalConnectionDelegationSourceForGrant,
} from "./personal-connection-delegations";
import {
  assertWorkspaceModelPolicyAllows,
  canonicalConfiguredModel,
  creationInitiatorForGrant,
  modelUnavailableHttpException,
  resolveFirstPartyMcpToolsForCreate,
  settingsWithSessionMcpServerMetadata,
  settingsWithSessionMcpServerInputs,
  validateSessionMcpServersForCreate,
  type FrozenCreationInitiator,
} from "./sessions";
import {
  assertOwnerlessEditWithinEditorPermissions,
  assertOwnerlessRunsWithinMemberAllowance,
  assertScheduledTaskFitsWorkspaceRun,
  assertWorkspaceRunAllowedHere,
  assertWorkspaceRunResourceScope,
  assertWorkspaceRunTargetWithinCeiling,
  recordScheduledTaskWorkspaceRunCreated,
  requireScheduledTaskWorkspaceRunAuthor,
  scheduledTaskWorkspaceRunSubjectId,
  workspaceRunCreatorPermissions,
} from "./scheduled-task-run-as";
import { assertMcpCredentialContentFlowAllowed } from "./mcp-credential-content-flow";
import {
  hasReservedOpenGeniSlackBotSessionMetadata,
  validateOpenGeniSlackBotConnectionSelection,
  validateScheduledTaskSlackChannel,
  type ScheduledTaskSlackChannelVerifier,
} from "./slack-bot";
import {
  normalizeResources,
  validateFileResources,
  validateGitHubRepositorySelection,
  validateToolRefs,
  scheduledTaskRunTools,
} from "./resources";
import {
  recordScheduledTaskAccountChoiceChanges,
  scheduledTaskAccountChoiceChanges,
} from "./scheduled-task-account-audit";
import { errorMessage } from "@opengeni/contracts/values";

/**
 * Whether a raw scheduled-task payload explicitly set agentConfig.tools.
 * Zod's `.default([])` erases the distinction between "absent" and
 * "explicitly empty", so callers detect it on the raw payload — the same
 * contract sessions use: absent tools mean "give me the workspace defaults
 * (enabled capability MCP servers)", an explicit list (even empty) is taken
 * verbatim.
 */

/** Vault IDs are compared as lowercase text in SQL. */
function scheduledVaultPolicy(policy: VaultPolicy): VaultPolicy {
  return policy.mode === "all"
    ? { mode: "all" }
    : { mode: "selected", vaultIds: [...new Set(policy.vaultIds.map((id) => id.toLowerCase()))] };
}

export function scheduledTaskToolsProvided(rawPayload: unknown): boolean {
  if (!rawPayload || typeof rawPayload !== "object") {
    return false;
  }
  const agentConfig = (rawPayload as { agentConfig?: unknown }).agentConfig;
  return Boolean(
    agentConfig &&
    typeof agentConfig === "object" &&
    Object.prototype.hasOwnProperty.call(agentConfig, "tools"),
  );
}

/**
 * Only the message survives. The destination chat owns execution: its
 * connectors, and the owner's current accounts resolved at each run. An
 * existing-chat schedule never saves account choices of its own. An agent's
 * automation keeps its agent, which the chat must be bound to.
 */
function scheduledSessionMessageConfig(config: ScheduledTaskAgentConfig): ScheduledTaskAgentConfig {
  return {
    ...(config.agentId !== undefined ? { agentId: config.agentId } : {}),
    prompt: config.prompt,
    resources: config.resources,
    tools: [],
    metadata: config.metadata,
    ...(config.approvalTimeoutSeconds !== undefined
      ? { approvalTimeoutSeconds: config.approvalTimeoutSeconds }
      : {}),
  };
}

function workspaceCustomModelCommitGuard(input: {
  settings: Settings;
  accountId: string;
  workspaceId: string;
  modelId: string;
  claudeAuthoritySnapshot?: ClaudeProviderAccountAuthoritySnapshotV1;
  /** The task an update re-admits (Claude's core route reads its accepted authority). */
  scheduledTaskId?: string;
}): ((tx: Database) => Promise<void>) | undefined {
  const reference = workspaceCustomModelReference(input.settings, input.modelId);
  if (!reference) return undefined;
  return async (tx: Database): Promise<void> => {
    const active = await lockActiveCustomModelForAdmission(tx, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      reference,
      claudeAuthority: input.claudeAuthoritySnapshot
        ? {
            authoritySnapshot: input.claudeAuthoritySnapshot,
            ...(input.scheduledTaskId ? { scheduledTaskId: input.scheduledTaskId } : {}),
          }
        : null,
    });
    if (!active) {
      throw modelUnavailableHttpException(input.modelId);
    }
  };
}

/** Resolve the target's current tool policy before choosing its owner's accounts. */
export async function scheduledConnectionTools(
  db: Database,
  workspaceId: string,
  settings: Settings,
  target: Pick<Session, "tools" | "toolPolicy" | "mcpServers"> | null,
  taskTools: ToolRef[],
  subjectId?: string,
): Promise<ToolRef[]> {
  if (!target) return [...taskTools, { kind: "mcp", id: "opengeni" }];
  return resolveSessionToolPolicy({
    toolPolicy: target.toolPolicy,
    sessionTools: target.tools,
    availableMcpServerIds: [
      "opengeni",
      ...settings.mcpServers.map(({ id }) => id),
      ...target.mcpServers.map(({ id }) => id),
    ],
    // Explicit and inherited selections ignore workspace defaults. Their current
    // registry is already supplied above; account authority is resolved by callers.
    defaultMcpServerIds:
      target.toolPolicy.mode === "workspace_default"
        ? await workspaceSessionToolPolicyDefaultServerIds(db, workspaceId, settings, subjectId)
        : [],
  }).toolRefs;
}

/**
 * An organization/workspace API key or the deployment's configured key is a
 * machine principal. It is never a person, so it can never be a schedule's
 * execution owner (a human revision authorizer): its schedules are ownerless
 * and run under service authority, exactly like a delegated service's.
 */
function isScheduledTaskMachinePrincipal(grant: AccessGrant): boolean {
  return grant.principalKind === "api_key" || grant.principalKind === "configured_key";
}

/**
 * Only a person pins connector accounts: an authenticated human acting
 * directly, through the schedule editor or their own API call. Agents, API
 * keys, services and delegated bearers never pin; schedules they save follow
 * the owner's current accounts at each run.
 */
function requireScheduledTaskPinAuthor(grant: AccessGrant): void {
  if (
    isScheduledTaskMachinePrincipal(grant) ||
    personalConnectionDelegationSourceForGrant(grant).kind !== "subject"
  ) {
    throw new HTTPException(403, {
      message:
        "Only a person can pin connector accounts on a schedule. Schedules saved by agents, API keys or services use the owner's current accounts.",
    });
  }
}

/** Stable, duplicate-free pin order so equal choices store identically. */
function normalizedScheduledTaskPins(
  pins: readonly McpConnectionAccountSelection[],
): McpConnectionAccountSelection[] {
  const unique = new Map(
    pins.map((pin) => [`${pin.serverId}\u0000${pin.connectionId}`, pin] as const),
  );
  return [...unique.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([, pin]) => ({ serverId: pin.serverId, connectionId: pin.connectionId }));
}

/** Store pins and the do-not-run switch only when they say something. */
function withScheduledTaskPins(
  config: ScheduledTaskAgentConfig,
  pins: readonly McpConnectionAccountSelection[] | undefined,
  required: boolean,
): ScheduledTaskAgentConfig {
  const {
    pinnedAccounts: _pinnedAccounts,
    pinnedAccountsRequired: _pinnedAccountsRequired,
    ...rest
  } = config;
  const normalized = normalizedScheduledTaskPins(pins ?? []);
  return normalized.length > 0
    ? { ...rest, pinnedAccounts: normalized, ...(required ? { pinnedAccountsRequired: true } : {}) }
    : rest;
}

/** Whether the chat a schedule posts into is someone's Only me chat. */
async function scheduledTargetIsOnlyMe(
  db: Database,
  workspaceId: string,
  target: Pick<Session, "id" | "tenancy"> | null | undefined,
): Promise<boolean> {
  if (!target) return false;
  if (target.tenancy?.visibility === "private") return true;
  // Internal readers omit the public tenancy projection.
  return (
    (await getSessionAuthorityProjection(db, workspaceId, target.id))?.visibility === "user_private"
  );
}

/**
 * What an edit to a schedule nobody owns does: only rename or pause it
 * (drives no runs), also turn it back on (drives runs it already had), or
 * change what its runs do.
 */
function ownerlessEditKind(payload: object): "label" | "resume" | "steer" {
  const entries = Object.entries(payload).filter(
    ([key, value]) => value !== undefined && key !== "name" && key !== "expectedExecutionDigest",
  );
  if (entries.every(([key, value]) => key === "status" && value === "paused")) return "label";
  return entries.every(([key]) => key === "status") ? "resume" : "steer";
}

/** Service attribution cannot become a personal schedule execution owner. */
function scheduledTaskInitiatorForGrant(grant: AccessGrant) {
  const creator = creationInitiatorForGrant(grant);
  if (
    creator.initiator?.kind === "subject" &&
    (personalConnectionDelegationSourceForGrant(grant).kind === "none" ||
      isScheduledTaskMachinePrincipal(grant))
  ) {
    return { ...creator, initiator: { ...creator.initiator, kind: "service" as const } };
  }
  return creator;
}

export async function createValidatedScheduledTask(input: {
  settings: Settings;
  db: Database;
  objectStorage: ObjectStorageDependency;
  grant: AccessGrant;
  authorization?: AccessGrantAuthorization;
  /**
   * The caller's resolved authorization when it is not passed as
   * `authorization` (the first-party MCP tool). Used only to prove
   * organization powers given to the task's runs.
   */
  organizationAuthority?: AccessGrantAuthorization | undefined;
  payload: CreateScheduledTaskPayload;
  // Whether the caller explicitly set agentConfig.tools (see
  // scheduledTaskToolsProvided). Absent tools get the workspace's enabled
  // capability MCP servers, mirroring session creation.
  toolsProvided?: boolean;
  sessionAuthorization?: SessionAuthorizationPort | null | undefined;
  authorizationSurface?: SessionAuthorizationSurface | undefined;
  /** Proves the bot may post in a newly chosen task Slack channel. */
  verifySlackChannel?: ScheduledTaskSlackChannelVerifier | undefined;
  /** Reads event sources (MCP servers and Gmail) while checking triggers; for tests. */
  eventSourceFetch?: typeof fetch | undefined;
  /** Asks GitHub as the person in All my repositories; tests replace it. */
  githubPersonalFetch?: typeof fetch | undefined;
  /**
   * The new task's id, for a caller that creates one task at most once (a
   * guided agent setup's trigger). Omitted: a new random id.
   */
  id?: string | undefined;
}): Promise<ScheduledTask> {
  // Integration Knowledge sync was removed. The request field stays in the
  // public schema until the next SDK major, so refuse it clearly.
  if (input.payload.agentConfig.knowledgeSource)
    throw new HTTPException(410, { message: KNOWLEDGE_SOURCE_SYNC_RETIRED_MESSAGE });
  // The requested Opengeni tools and permissions become the task's creator
  // selection below; they are never stored in its agentConfig.
  const {
    firstPartyMcpTools: requestedFirstPartyMcpTools,
    firstPartyMcpPermissions: requestedFirstPartyMcpPermissions,
    ...requestedAgentConfig
  }: ScheduledTaskAgentConfigInput = input.payload.agentConfig;
  input = {
    ...input,
    payload: { ...input.payload, agentConfig: requestedAgentConfig } as CreateScheduledTaskPayload,
  };
  if (input.payload.runMode === "existing_session") {
    const target = await validateScheduledTaskTarget({
      ...input,
      targetSessionId: input.payload.targetSessionId,
      runMode: "existing_session",
      rigId: input.payload.rigId,
      agentConfig: input.payload.agentConfig,
    });
    if (input.payload.rigId && input.payload.rigId !== target?.rigId)
      throw new HTTPException(422, {
        message:
          "Existing-chat schedules use the chat's environment. Change the chat's attachments separately.",
      });
    input = {
      ...input,
      payload: {
        ...input.payload,
        agentConfig: scheduledSessionMessageConfig(input.payload.agentConfig),
        rigId: null,
      },
    };
  }
  const learning = "agentLearning" in input.payload ? input.payload.agentLearning : undefined;
  const learningContext =
    learning && input.authorization
      ? await knowledgeContextForAccess(
          { db: input.db },
          input.authorization,
          "scheduled_tasks:manage",
        )
      : null;
  if (learning && learningContext?.actor.kind !== "human") {
    throw new HTTPException(403, {
      message: "Only an authenticated person can configure Agent learning",
    });
  }
  if (learningContext?.actor.kind === "human" && learning)
    learningContext.actor.settingsScopes = [learning.scope];
  // Internal callers can omit the action; agent turns are the default.
  const action = input.payload.action ?? ({ kind: "agent_turn" } as const);
  // "Runs as: The workspace". A key's or service's schedule is ownerless
  // already, so for them the choice changes nothing. For a signed-in person
  // it makes a schedule nobody owns, recorded under a service subject of its
  // own (see scheduled-task-run-as.ts), so nothing below resolves that
  // person's own resources for it.
  const runAsWorkspace = "runAs" in input.payload && input.payload.runAs === "workspace";
  let workspaceRun = false;
  if (runAsWorkspace) {
    if (action.kind !== "agent_turn")
      throw new HTTPException(422, {
        message: "Only an agent schedule can run as the workspace.",
      });
    const asCreated = scheduledTaskInitiatorForGrant(input.grant);
    const ownerlessAnyway = !asCreated.actor && asCreated.initiator?.kind === "service";
    requireScheduledTaskWorkspaceRunAuthor({
      authorization: input.authorization,
      grant: input.grant,
      ownerlessAnyway,
    });
    workspaceRun = !ownerlessAnyway;
    if (workspaceRun) {
      assertScheduledTaskFitsWorkspaceRun({
        agentConfig: input.payload.agentConfig,
        learningScope: learning?.scope,
        creatorLocked: "creatorLocked" in input.payload && input.payload.creatorLocked === true,
      });
      await assertWorkspaceRunAllowedHere(input.db, input.grant);
    }
  }
  const validatedAgentConfig: ScheduledTaskAgentConfig = await validateScheduledTaskAgentConfig({
    ...input,
    workspaceId: input.grant.workspaceId,
    workspaceRun,
  });
  // Nobody starts a new schedule in a Personal workspace the organization
  // turned off; schedules made before keep running. Checked after the
  // model allow-list guard, which must reject a curated-out model first.
  await requirePersonalWorkspaceOpenToNewWork(input, {
    accountId: input.grant.accountId,
    workspaceId: input.grant.workspaceId,
  });
  // A schedule created from a Site page records which Site. Each run's
  // session copies this provenance, without changing its authority.
  // Callers never supply it themselves.
  const agentConfig: ScheduledTaskAgentConfig = {
    ...validatedAgentConfig,
    metadata: withSiteOriginMetadata(
      validatedAgentConfig.metadata ?? {},
      currentSiteSessionOrigin(),
    ),
  };
  // Connector accounts are never saved from what the schedule would resolve
  // now. Only accounts a person explicitly pins are stored, and only on a
  // schedule that starts its own session; everything else follows the owner's
  // current accounts at each run.
  const requestedPins =
    "pinnedAccounts" in input.payload ? input.payload.pinnedAccounts : undefined;
  const requestedPinsRequired =
    "pinnedAccountsRequired" in input.payload && input.payload.pinnedAccountsRequired === true;
  if ((requestedPins?.length ?? 0) > 0 || requestedPinsRequired) {
    if (input.payload.runMode === "existing_session")
      throw new HTTPException(422, {
        message:
          "Pin connector accounts only on a schedule that starts its own session. An existing-chat schedule uses that chat's connectors with the owner's current accounts.",
      });
    requireScheduledTaskPinAuthor(input.grant);
  }
  await validateScheduledTaskSlackChannel({
    grant: input.grant,
    authorization: input.authorization,
    previous: null,
    next: agentConfig,
    runMode: input.payload.runMode,
    reusableSessionCanPost: null,
    verifySlackChannel: input.verifySlackChannel,
  });
  const id = input.id ?? crypto.randomUUID();
  const schedule = scheduledTaskScheduleAsSaved(input.payload.schedule);
  const target = await validateScheduledTaskTarget({
    db: input.db,
    sessionAuthorization: input.sessionAuthorization,
    authorizationSurface: input.authorizationSurface,
    grant: input.grant,
    targetSessionId: input.payload.targetSessionId,
    runMode: input.payload.runMode,
    rigId: input.payload.rigId,
    // An omitted Sandbox Environment adopts the target session's own one below.
    agentConfig,
  });
  if (learning) {
    const destination =
      target?.tenancy?.visibility === "private" || target?.memoryScope === "user"
        ? "personal"
        : "workspace";
    if (learning.scope !== destination)
      throw new HTTPException(422, {
        message: `This task saves Knowledge in the ${destination} scope. Set its Agent learning override for that scope.`,
      });
  }
  if (workspaceRun) {
    assertScheduledTaskFitsWorkspaceRun({
      agentConfig: target?.memoryScope === "user" ? { memoryScope: "user" } : {},
      visibility: "visibility" in input.payload ? input.payload.visibility : undefined,
      privateChat: await scheduledTargetIsOnlyMe(input.db, input.grant.workspaceId, target),
    });
  }
  await validateScheduledTaskMachineTarget({
    settings: input.settings,
    db: input.db,
    grant: input.grant,
    runMode: input.payload.runMode,
    agentConfig,
    workspaceRun,
  });
  // The rig is stored on the task and resolved to its ACTIVE version per fire
  // (at dispatch), so validate only that the id names a rig in the workspace —
  // NOT that it has an active version now (that is a fire-time concern). RLS
  // makes a cross-workspace id indistinguishable from missing → both 422.
  if (input.payload.rigId) {
    await requireScheduledTaskRig(
      input.db,
      {
        accountId: input.grant.accountId,
        workspaceId: input.grant.workspaceId,
        subjectId: input.grant.subjectId,
      },
      input.payload.rigId,
    );
  }
  const rigId = await resolveScheduledTaskCreateRigId({
    settings: input.settings,
    db: input.db,
    grant: input.grant,
    requestedRigId: input.payload.rigId,
    runMode: input.payload.runMode,
    target,
    agentConfig,
  });
  if (workspaceRun && rigId) {
    const rig = await getRig(
      input.db,
      {
        accountId: input.grant.accountId,
        workspaceId: input.grant.workspaceId,
        subjectId: input.grant.subjectId,
      },
      rigId,
    );
    assertWorkspaceRunResourceScope("rig", rig?.scope);
  }
  const runtimeSettings = await settingsWithEnabledCapabilityMcpServers(
    input.db,
    input.grant.workspaceId,
    input.settings,
    workspaceRun ? {} : { subjectId: input.grant.subjectId },
  );
  // Existing-session runs use the target's persisted MCP configuration, with
  // session definitions taking precedence over deployment servers of the same
  // ID. Metadata selects the destination; captured grants still supply authority.
  const effectiveRuntimeSettings =
    runtimeSettings && target
      ? settingsWithSessionMcpServerMetadata(runtimeSettings, target.mcpServers)
      : runtimeSettings;
  // Prove the creator may use the schedule's connectors and repositories, and
  // that every pinned account resolves for the owner. Nothing it resolves is
  // saved: each run resolves the owner's current accounts again, and a
  // schedule that follows the workspace defaults resolves them again too.
  if (effectiveRuntimeSettings) {
    const creationWorkspaceSettings = (await requireWorkspace(input.db, input.grant.workspaceId))
      .settings;
    await freezeConnectionAccounts({
      db: input.db,
      accountId: input.grant.accountId,
      workspaceId: input.grant.workspaceId,
      settings: effectiveRuntimeSettings,
      tools: await scheduledConnectionTools(
        input.db,
        input.grant.workspaceId,
        effectiveRuntimeSettings,
        target,
        scheduledTaskRunTools({
          agentConfig,
          settings: input.settings,
          runtimeSettings: effectiveRuntimeSettings,
          workspaceDefaults: resolveWorkspaceSessionToolDefaults(creationWorkspaceSettings),
        }),
        workspaceRun ? undefined : input.grant.subjectId,
      ),
      resources: mergeResourceRefs(target?.resources ?? [], agentConfig.resources),
      // A workspace run resolves only workspace accounts, as each run will.
      source: workspaceRun
        ? { kind: "none" }
        : personalConnectionDelegationSourceForGrant(input.grant),
      authoritySelections: requestedPins ?? [],
    });
  }
  const storedAgentConfig = withScheduledTaskPins(
    agentConfig,
    requestedPins,
    requestedPinsRequired,
  );
  // Frozen like a chat's creator: a person scheduling from Slack, Teams or an
  // API call for them gets the label the app would freeze.
  const grantCreationInitiator = scheduledTaskInitiatorForGrant(input.grant);
  const labeledCreator = await withPersonCreatorLabel(input.db, grantCreationInitiator.initiator);
  // A workspace run's creator is a service subject of the task's own that
  // carries the person's name only as a label; the audit row below records
  // who set it up.
  const workspaceRunLabel = labeledCreator?.label?.trim() || input.grant.subjectLabel?.trim();
  const creationInitiator: FrozenCreationInitiator = workspaceRun
    ? {
        initiator: {
          kind: "service" as const,
          subjectId: scheduledTaskWorkspaceRunSubjectId(id),
          ...(workspaceRunLabel ? { label: workspaceRunLabel.slice(0, 256) } : {}),
        },
        context: {},
      }
    : labeledCreator
      ? { ...grantCreationInitiator, initiator: labeledCreator }
      : grantCreationInitiator;
  const creatorLocked = "creatorLocked" in input.payload && input.payload.creatorLocked === true;
  if (creatorLocked && creationInitiator.actor)
    throw new HTTPException(422, {
      message:
        "An agent can't lock a schedule to itself. Lock it from the app or key that manages it.",
    });
  const captureLinkAuthority = prepareExternalLinkTaskAdmission(
    // A workspace run carries no person's linked-account authority.
    workspaceRun ? undefined : input.authorization,
    creationInitiator.actor,
  );
  const creatorPolicy = await frozenScheduledTaskCreatorPolicy({
    db: input.db,
    settings: input.settings,
    grant: input.grant,
    authorization: input.authorization,
    organizationAuthority: input.organizationAuthority,
    actor: creationInitiator.actor ?? null,
    requested: {
      firstPartyMcpTools: requestedFirstPartyMcpTools,
      firstPartyMcpPermissions: requestedFirstPartyMcpPermissions,
    },
    goal: agentConfig.goal !== undefined,
    workspaceRun,
  });
  // The same limit edits and every run check against: the stored one.
  if (workspaceRun)
    assertWorkspaceRunTargetWithinCeiling(target, creatorPolicy?.firstPartyMcpPermissions ?? null);
  const xaiProviderAccountAuthoritySnapshot: XaiProviderAccountAuthoritySnapshotV1 =
    creationInitiator.actor
      ? await getSessionTurnXaiProviderAccountAuthoritySnapshot(
          input.db,
          input.grant.workspaceId,
          creationInitiator.actor.sessionId,
          creationInitiator.actor.turnId,
        )
      : // SuperGrok's v1 value is never computed from live state after its
        // cutover: new work writes the column default (design 5.3, "v1
        // columns after a provider's cutover").
        WORKSPACE_XAI_PROVIDER_ACCOUNT_AUTHORITY_SNAPSHOT_V1;
  const claudeProviderAccountAuthoritySnapshot: ClaudeProviderAccountAuthoritySnapshotV1 =
    creationInitiator.actor
      ? await getSessionTurnClaudeProviderAccountAuthoritySnapshot(
          input.db,
          input.grant.workspaceId,
          creationInitiator.actor.sessionId,
          creationInitiator.actor.turnId,
        )
      : { version: 1 as const, scope: "workspace" as const };
  const beforeCreateCommit =
    input.payload.runMode !== "existing_session"
      ? workspaceCustomModelCommitGuard({
          settings: input.settings,
          accountId: input.grant.accountId,
          workspaceId: input.grant.workspaceId,
          modelId: agentConfig.model ?? input.settings.openaiModel,
          claudeAuthoritySnapshot: claudeProviderAccountAuthoritySnapshot,
        })
      : undefined;
  const ownerSubjectId =
    action.kind === "agent_turn" && !workspaceRun
      ? (await scheduledTaskViewerForGrant(input.db, input.grant, input.settings)).subjectId
      : null;
  const requestedEvents = "events" in input.payload ? input.payload.events : undefined;
  const events = requestedEvents
    ? await validateScheduledTaskEvents({
        settings: input.settings,
        db: input.db,
        accountId: input.grant.accountId,
        workspaceId: input.grant.workspaceId,
        ownerSubjectId,
        actorSubjectId: input.grant.subjectId,
        schedule,
        action,
        events: requestedEvents,
        ...(input.eventSourceFetch ? { fetch: input.eventSourceFetch } : {}),
      })
    : null;
  const visibility = await resolveScheduledTaskVisibility({
    db: input.db,
    settings: input.settings,
    grant: input.grant,
    requested: "visibility" in input.payload ? input.payload.visibility : undefined,
    current: null,
    targetSessionId: target?.id ?? null,
    ownerSubjectId,
  });
  await validateScheduledTaskAgent(input.db, {
    grant: input.grant,
    agentId: agentConfig.agentId,
    runMode: input.payload.runMode,
    targetSession: target,
    ownerSubjectId: ownerSubjectId ?? input.grant.subjectId ?? null,
    privateTask: visibility === "user_private" || (visibility as string) === "private",
  });
  // A ready-made agent's trigger stays off until its required connections
  // are on. Checked once the agent is known to be the caller's to use, so a
  // private agent's id never earns a readiness message.
  if (input.payload.status !== "paused")
    await requireAgentTriggerReady(input, input.grant, agentConfig.agentId, {
      ownRepository: async () =>
        target
          ? target.resources.some((resource) => resource.kind === "repository")
          : triggerBringsRepository(
              input.db,
              input.grant.workspaceId,
              {
                runMode: input.payload.runMode,
                schedule,
                agentConfig,
                events: "events" in input.payload ? input.payload.events : undefined,
              },
              null,
            ),
      chat: async () => target ?? { resources: agentConfig.resources ?? [], newChat: true },
      githubEvents: () =>
        eventTriggersUseGitHub(
          input.db,
          input.grant.workspaceId,
          "events" in input.payload ? input.payload.events?.triggers : undefined,
        ),
    });
  // Secret references the task keeps are used by its runs, in other chats.
  await noteSecretReferencesSaved(input.db, {
    accountId: input.grant.accountId,
    workspaceId: input.grant.workspaceId,
    subjectId: input.grant.subjectId,
    value: input.payload,
  });
  // Every run is billed as whoever set the task up: in the app, plan credit
  // first; over the API, credits only.
  const billingOrigin = await resolveTurnBillingOrigin(input.db, {
    grant: input.grant,
    authorization: input.authorization,
  });
  return await withScheduledTaskAuthorityWriteErrors(() =>
    input.db.transaction(async (transaction) => {
      const task = await createScheduledTask(transaction, {
        id,
        billingOrigin,
        accountId: input.grant.accountId,
        workspaceId: input.grant.workspaceId,
        name: trimmedScheduledTaskName(input.payload.name),
        status: input.payload.status,
        visibility,
        schedule,
        temporalScheduleId: scheduledTaskTemporalScheduleId(id),
        runMode: input.payload.runMode,
        overlapPolicy: input.payload.overlapPolicy,
        action,
        agentConfig: storedAgentConfig,
        ...(creationInitiator.initiator ? { createdBy: creationInitiator.initiator } : {}),
        ...(creationInitiator.context ? { createdByContext: creationInitiator.context } : {}),
        createdByActor: creationInitiator.actor ?? null,
        ...(captureLinkAuthority ? { captureLinkAuthority } : {}),
        xaiProviderAccountAuthoritySnapshot,
        claudeProviderAccountAuthoritySnapshot,
        creatorPolicy,
        targetSessionId: target?.id ?? null,
        ...("vaultPolicy" in input.payload && input.payload.vaultPolicy
          ? { vaultPolicy: scheduledVaultPolicy(input.payload.vaultPolicy) }
          : {}),
        rigId,
        metadata: input.payload.metadata,
        ...(creatorLocked ? { creatorLocked } : {}),
        ...(beforeCreateCommit ? { beforeCreateCommit } : {}),
      });
      // createScheduledTask commits the schedule's registration entry with
      // the row, so a schedule the request never registers (a stopped
      // process, a lost answer) is still registered by the pump.
      await recordScheduledTaskAccountChoiceChanges(transaction, {
        grant: input.grant,
        taskId: task.id,
        operation: "create",
        before: null,
        after: task.agentConfig,
      });
      if (events && events.triggers.length > 0)
        await writeScheduledTaskEvents(transaction, task, events);
      if (learning && learningContext)
        await saveAgentLearningSettings(transaction, learningContext, {
          scope: learning.scope,
          source: { kind: "scheduled_task", id: task.id },
          operationId: crypto.randomUUID(),
          expectedVersion: 0,
          settings: learning.settings,
        });
      if (workspaceRun)
        await recordScheduledTaskWorkspaceRunCreated(transaction, {
          grant: input.grant,
          taskId: task.id,
        });
      return task;
    }),
  );
}

/**
 * Freeze authenticated credential restrictions for every creation lane, and
 * the creating session's boundary onto an agent-created task so the
 * sessions generated for it inherit exactly what the creator could see and
 * do, never the deployment default. Tools are the session's effective
 * model-visible selection under the deployment ceiling; permissions are the
 * session's effective first-party set intersected with what the calling
 * grant actually holds (a narrowly delegated spawn token cannot hand a
 * schedule more than itself). The session access policy is copied from the
 * projection when it exposes those facts; each absent fact is stored as null
 * so a generated session keeps its own default for that key.
 *
 * A person, key or app that creates the task can instead name the Opengeni
 * tools and permissions its runs get, as on session create (`requested`):
 * tools within the deployment's allowed set and permissions it holds itself.
 * An agent's task always keeps its own chat's selection.
 */
export async function frozenScheduledTaskCreatorPolicy(input: {
  db: Database;
  settings: Settings;
  grant: AccessGrant;
  authorization?: AccessGrantAuthorization | undefined;
  organizationAuthority?: AccessGrantAuthorization | undefined;
  actor: Extract<SessionCommandActor, { type: "agent_attempt" }> | null;
  requested?: {
    firstPartyMcpTools?: FirstPartyMcpToolName[] | undefined;
    firstPartyMcpPermissions?: Permission[] | undefined;
  };
  /** Whether the task's runs carry a goal, which needs goals:manage. */
  goal?: boolean;
  /**
   * A signed-in person's schedule that runs as the workspace: its runs keep
   * no more Opengeni permissions than that person holds.
   */
  workspaceRun?: boolean;
}): Promise<ScheduledTaskCreatorPolicy | null> {
  let restricted =
    (input.authorization?.grant === input.grant &&
      isDeveloperSetupAuthorization(input.authorization)) ||
    isDeveloperSetupGrant(input.grant);
  const requestedTools = input.requested?.firstPartyMcpTools;
  const requestedPermissions = input.requested?.firstPartyMcpPermissions;
  if (input.actor && (requestedTools !== undefined || requestedPermissions !== undefined)) {
    throw new HTTPException(422, {
      message:
        "A schedule an agent creates uses that agent's own Opengeni tools and permissions; omit firstPartyMcpTools and firstPartyMcpPermissions.",
    });
  }
  if (!input.actor && (requestedTools !== undefined || requestedPermissions !== undefined)) {
    const firstPartyMcpTools =
      requestedTools === undefined
        ? null
        : resolveFirstPartyMcpToolsForCreate(
            requestedTools,
            undefined,
            resolveFirstPartyMcpToolPolicy(input.settings),
          );
    if (requestedPermissions !== undefined) {
      requireExplicitPermissionDelegation(input.grant, requestedPermissions);
      requireAgentOrganizationPermissionsHeld(
        input.authorization ?? input.organizationAuthority,
        input.grant,
        requestedPermissions,
      );
      for (const permission of requestedPermissions) {
        if (!hasPermission(input.grant.permissions, permission, input.grant.permissionMode)) {
          throw new HTTPException(403, {
            message: `cannot grant first-party MCP permission beyond the creating grant: ${permission}`,
          });
        }
      }
      if (input.goal && !requestedPermissions.includes("goals:manage")) {
        throw new HTTPException(422, {
          message: "goal-bearing scheduled runs require goals:manage in firstPartyMcpPermissions",
        });
      }
    }
    // Omitted permissions keep what this credential would delegate anyway.
    // A schedule that runs as the workspace keeps no more than its person
    // holds, whether or not tools were chosen.
    const firstPartyMcpPermissions =
      requestedPermissions ??
      (input.workspaceRun
        ? workspaceRunCreatorPermissions(input.grant)
        : input.grant.permissionMode === "explicit"
          ? DEFAULT_FIRST_PARTY_MCP_PERMISSIONS.filter((permission) =>
              hasPermission(input.grant.permissions, permission, "explicit"),
            )
          : null);
    if (firstPartyMcpPermissions?.length === 0) {
      throw new HTTPException(403, {
        message: input.workspaceRun
          ? "You hold no Opengeni permission a schedule that runs as the workspace could use."
          : "the organization key holds no first-party MCP permission it could delegate to scheduled runs",
      });
    }
    if (input.workspaceRun && input.goal && !requestedPermissions) {
      if (firstPartyMcpPermissions && !firstPartyMcpPermissions.includes("goals:manage"))
        throw new HTTPException(422, {
          message: "A schedule with a goal needs permission to manage goals.",
        });
    }
    return {
      firstPartyMcpTools,
      firstPartyMcpPermissions,
      sessionPolicy: null,
      ...(restricted ? { credentialRestriction: "developer_setup" as const } : {}),
    };
  }
  if (!input.actor) {
    if (input.workspaceRun) {
      const held = workspaceRunCreatorPermissions(input.grant);
      if (held) {
        if (held.length === 0)
          throw new HTTPException(403, {
            message:
              "You hold no Opengeni permission a schedule that runs as the workspace could use.",
          });
        if (input.goal && !held.includes("goals:manage"))
          throw new HTTPException(422, {
            message: "A schedule with a goal needs permission to manage goals.",
          });
        return {
          firstPartyMcpTools: null,
          firstPartyMcpPermissions: held,
          sessionPolicy: null,
          ...(restricted ? { credentialRestriction: "developer_setup" as const } : {}),
        };
      }
    }
    if (input.grant.permissionMode === "explicit") {
      const permissions = DEFAULT_FIRST_PARTY_MCP_PERMISSIONS.filter((permission) =>
        hasPermission(input.grant.permissions, permission, "explicit"),
      );
      if (permissions.length === 0) {
        throw new HTTPException(403, {
          message:
            "the organization key holds no first-party MCP permission it could delegate to scheduled runs",
        });
      }
      return {
        firstPartyMcpTools: null,
        firstPartyMcpPermissions: permissions,
        sessionPolicy: null,
        ...(restricted ? { credentialRestriction: "developer_setup" as const } : {}),
      };
    }
    // A restriction is not an agent tool/permission selection. Keep the exact
    // first-party and session defaults of ordinary API/service/asUser tasks.
    return restricted
      ? {
          firstPartyMcpTools: null,
          firstPartyMcpPermissions: null,
          sessionPolicy: null,
          credentialRestriction: "developer_setup",
        }
      : null;
  }
  const session = await getSession(input.db, input.grant.workspaceId, input.actor.sessionId);
  if (!session) {
    throw new HTTPException(403, {
      message: "the calling agent session is not available in this workspace",
    });
  }
  const turn = await getSessionTurnForAttempt(
    input.db,
    input.grant.workspaceId,
    input.actor.sessionId,
    input.actor.attemptId,
  );
  if (!turn || turn.id !== input.actor.turnId) {
    throw new HTTPException(403, { message: "the calling agent attempt is not available" });
  }
  // These are server-frozen policies, not task/agentConfig metadata. The DB
  // insert also verifies this exact actor under its ownership locks.
  const turnPolicy = readTurnExecutionPolicyV1(turn.metadata);
  const sessionPolicy = readTurnExecutionPolicyV1(session.metadata);
  restricted ||= Boolean(
    (turnPolicy.kind === "valid" &&
      turnPolicy.policy.credentialRestriction === "developer_setup") ||
    (sessionPolicy.kind === "valid" &&
      sessionPolicy.policy.credentialRestriction === "developer_setup"),
  );
  const currentSelection = resolveSessionFirstPartyMcpTools(
    input.settings,
    session,
    (await requireWorkspace(input.db, input.grant.workspaceId)).settings,
  );
  const signedSelection = input.grant.metadata?.["firstPartyMcpTools"];
  const firstPartyMcpTools = Array.isArray(signedSelection)
    ? currentSelection.filter((name) => signedSelection.includes(name))
    : currentSelection;
  const firstPartyMcpPermissions = (
    session.firstPartyMcpPermissions ?? [...DEFAULT_FIRST_PARTY_MCP_PERMISSIONS]
  ).filter((permission) =>
    hasPermission(input.grant.permissions, permission, input.grant.permissionMode),
  );
  requireExplicitPermissionDelegation(input.grant, firstPartyMcpPermissions);
  if (firstPartyMcpPermissions.length === 0) {
    throw new HTTPException(403, {
      message:
        "the calling agent session holds no first-party MCP permission it could delegate to scheduled runs",
    });
  }
  // The projection facts are validated through the access-scope contract so
  // only a well-formed value is frozen; anything else stores null for that key.
  const projection = session as unknown as Record<string, unknown>;
  const agentAccess = SessionAgentAccess.safeParse(projection["agentAccess"]);
  const scopeSubjectId = SessionScopeSubjectId.safeParse(projection["scopeSubjectId"]);
  const memoryScope = SessionMemoryScope.safeParse(projection["memoryScope"]);
  return {
    // Defaults are intent, not today's resolved catalog. Explicit choices stay fixed.
    firstPartyMcpTools:
      session.toolPolicy.firstPartyMode === "workspace_default" ? null : firstPartyMcpTools,
    firstPartyMcpPermissions,
    ...(restricted ? { credentialRestriction: "developer_setup" as const } : {}),
    sessionPolicy: {
      agentAccess: agentAccess.success ? agentAccess.data : null,
      scopeSubjectId: scopeSubjectId.success ? scopeSubjectId.data : null,
      memoryScope: memoryScope.success ? memoryScope.data : null,
    },
  };
}

/**
 * Scheduled-task authority writes fail closed inside SECURITY DEFINER seams
 * (42501): a non-human writer delegating resources, an authorizer without
 * active workspace membership, or a foreign human retaining another subject's
 * grants. Those are caller-resolvable conflicts, not server faults.
 */
export async function withScheduledTaskAuthorityWriteErrors<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof ScheduledTaskHeadChangedError)
      throw new HTTPException(409, {
        message: "Scheduled task changed. Reload it before saving.",
      });
    if (nestedPostgresSqlState(error) === "40001")
      throw new HTTPException(409, {
        message: "Scheduled task learning settings changed. Reload the task before saving.",
      });
    if (nestedPostgresSqlState(error) === "42501") {
      const detail = nestedPostgresMessage(error);
      throw new HTTPException(409, {
        message: detail
          ? `scheduled task authority denied: ${detail}`
          : "scheduled task authority denied",
      });
    }
    throw error;
  }
}

/** API/MCP-facing update that maps authority-write denials to 409. */
export async function updateScheduledTaskForApi(
  db: Database,
  grant: AccessGrant,
  taskId: string,
  update: UpdateScheduledTaskInput,
  learning?: {
    authorization: AccessGrantAuthorization;
    request: NonNullable<UpdateScheduledTaskPayload["agentLearning"]>;
    restoreState: ScheduledTaskRestoreState;
  },
): Promise<ScheduledTask> {
  const workspaceId = grant.workspaceId;
  const beforeUpdateCommit = update.beforeUpdateCommit;
  // Secret references the task keeps are used by its runs, in other chats.
  await noteSecretReferencesSaved(db, {
    accountId: grant.accountId,
    workspaceId,
    subjectId: grant.subjectId,
    value: update,
  });
  // An API caller's edit makes every later run API use (credits only).
  // Pausing spends nothing, so it leaves the origin alone.
  const pauseOnly = Object.keys(update).length === 1 && update.status === "paused";
  const callerOrigin = pauseOnly ? null : await resolveTurnBillingOrigin(db, { grant });
  update = {
    ...update,
    beforeUpdateCommit: async (tx) => {
      await assertScheduledTaskMutationOwner(tx, grant, taskId);
      if (callerOrigin === "api")
        await markScheduledTaskApiBilled(tx, {
          accountId: grant.accountId,
          workspaceId,
          taskId,
        });
      await beforeUpdateCommit?.(tx);
    },
  };
  if (learning) {
    const context = await knowledgeContextForAccess(
      { db },
      learning.authorization,
      "scheduled_tasks:manage",
    );
    if (context.actor.kind !== "human")
      throw new HTTPException(403, {
        message: "Only an authenticated person can configure Agent learning",
      });
    context.actor.settingsScopes = [learning.request.scope];
    return withScheduledTaskAuthorityWriteErrors(() =>
      db.transaction(async (tx) => {
        const source = { kind: "scheduled_task" as const, id: taskId };
        const baselineScope = learning.request.baselineScope ?? learning.request.scope;
        // Lock policy owners in one order before comparing the draft baseline.
        // A destination change must not race an edit in its previous owner layer.
        const subjectId = context.actor.kind === "human" ? context.actor.subjectId : "";
        const owners = [
          ...new Set(
            [baselineScope, learning.request.scope].map((scope) =>
              scope === "personal" ? `personal:${subjectId}` : `workspace:${workspaceId}`,
            ),
          ),
        ].sort();
        for (const owner of owners)
          await tx.execute(
            dbSql`SELECT pg_advisory_xact_lock(hashtextextended(${`agent-learning:${context.accountId}:${owner}`},0))`,
          );
        const baseline = await getAgentLearningSettings(tx, context, baselineScope, source);
        if (baseline.version !== learning.request.expectedVersion)
          throw new HTTPException(409, {
            message: "Scheduled task learning settings changed. Reload the task before saving.",
          });
        const task = await updateScheduledTask(tx, workspaceId, taskId, update);
        const prior = await getAgentLearningSettings(tx, context, learning.request.scope, source);
        const saved = await saveAgentLearningSettings(tx, context, {
          scope: learning.request.scope,
          operationId: learning.request.operationId,
          expectedVersion:
            baselineScope === learning.request.scope
              ? learning.request.expectedVersion
              : prior.version,
          source,
          settings: {
            knowledge: "inherit",
            instructions: "inherit",
            skills: "inherit",
            ...learning.request.settings,
          },
        });
        learning.restoreState.learning = {
          context,
          scope: learning.request.scope,
          settings: prior.settings,
          expectedVersion: saved.version,
        };
        return task;
      }),
    );
  }
  return await withScheduledTaskAuthorityWriteErrors(() =>
    updateScheduledTask(db, workspaceId, taskId, update),
  );
}

export async function assertScheduledTaskMutationOwner(
  db: Database,
  grant: AccessGrant,
  taskId: string,
): Promise<void> {
  await assertSiteMayReachScheduledTask(db, grant, taskId);
  const writer = scheduledTaskInitiatorForGrant(grant);
  const matches = await scheduledTaskMutationOwnerMatches(db, {
    workspaceId: grant.workspaceId,
    taskId,
    ...(writer.initiator ? { createdBy: writer.initiator } : {}),
    ...(writer.context ? { createdByContext: writer.context } : {}),
    createdByActor: writer.actor ?? null,
  });
  if (!matches) {
    const task = await getScheduledTask(db, grant.workspaceId, taskId);
    if (task?.creatorLocked)
      throw new HTTPException(403, {
        message:
          "This schedule is locked to the app or key that created it, so only that creator can change, run or delete it. A workspace admin can pause or resume it.",
      });
    throw new HTTPException(403, {
      message:
        "Only the schedule owner can change or run it. A workspace admin can pause or resume it. Copy it to create your own schedule.",
    });
  }
}

/**
 * A request from a Site page (a tool the page called) may change or run only
 * a schedule that same Site created. Refused as a missing schedule.
 */
async function assertSiteMayReachScheduledTask(
  db: Database,
  grant: AccessGrant,
  taskId: string,
): Promise<void> {
  const origin = currentSiteSessionOrigin();
  if (!origin) return;
  const task = await getScheduledTask(db, grant.workspaceId, taskId);
  if (!siteOriginsMatch(origin, siteSessionOriginFromMetadata(task?.agentConfig.metadata)))
    throw new HTTPException(404, { message: "scheduled task not found" });
}

/** Audit actions for an admin turning a schedule they may not edit off or on. */
export const SCHEDULED_TASK_ADMIN_PAUSED_AUDIT_ACTION = "scheduled_task.admin_paused";
export const SCHEDULED_TASK_ADMIN_RESUMED_AUDIT_ACTION = "scheduled_task.admin_resumed";

type AdminToggledTask = Pick<ScheduledTask, "workspaceId" | "id" | "status" | "ownerSubjectId">;

async function recordScheduledTaskAdminToggle(
  tx: Database,
  grant: AccessGrant,
  task: AdminToggledTask,
  action: string,
): Promise<void> {
  await recordAuditEvent(tx, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    subjectId: grant.subjectId,
    action,
    targetType: "scheduled_task",
    targetId: task.id,
    metadata: {
      principalKind: grant.principalKind ?? null,
      ownerSubjectId: task.ownerSubjectId,
      previousStatus: task.status,
    },
  });
}

/**
 * An admin's pause of a schedule they may not edit. Pausing is reversible and
 * changes nothing else; `resumeScheduledTaskAsAdmin` undoes it. Only the
 * owner can change or run it. Audited, so the owner can see who paused it.
 */
export async function pauseScheduledTaskAsAdmin(
  db: Database,
  grant: AccessGrant,
  existing: AdminToggledTask,
): Promise<ScheduledTask> {
  return await withScheduledTaskAuthorityWriteErrors(() =>
    updateScheduledTask(db, existing.workspaceId, existing.id, {
      status: "paused",
      beforeUpdateCommit: async (tx: Database) => {
        await recordScheduledTaskAdminToggle(
          tx,
          grant,
          existing,
          SCHEDULED_TASK_ADMIN_PAUSED_AUDIT_ACTION,
        );
      },
    }),
  );
}

/**
 * `automationBringsRepository` on the server. Runs that continue a chat (an
 * existing chat, or its own reusable chat once made, `chatId`) have only what
 * that chat holds; others follow the new-chat rule, each trigger's source kind
 * read from the workspace.
 */
async function triggerBringsRepository(
  db: Database,
  workspaceId: string,
  task: Parameters<typeof automationBringsRepositoryAsync>[0],
  chatId: string | null,
): Promise<boolean> {
  if (chatId) return targetChatHasRepository(db, workspaceId, chatId);
  // An existing chat that's gone has nothing.
  if (task.runMode === "existing_session") return false;
  return automationBringsRepositoryAsync(task, async (trigger) =>
    (await eventTriggersUseGitHub(db, workspaceId, [trigger])) ? "github" : null,
  );
}

/**
 * Whether an automation's runs, as saved, have a repository to work in: one
 * they bring (`triggerBringsRepository`), or one of its agent's that the
 * workspace's GitHub App still shares and, when they continue a chat, that
 * the chat gets (`agentRepositoriesChatOpens`).
 */
export async function automationRunsHaveRepository(
  db: Database,
  grant: AccessGrant,
  task: ScheduledTask,
): Promise<boolean> {
  const chatId = automationChatId(task);
  if (await triggerBringsRepository(db, task.workspaceId, task, chatId)) return true;
  const agentId = task.agentConfig.agentId;
  if (!agentId) return false;
  const agent = await getAgent(
    db,
    { accountId: grant.accountId, workspaceId: task.workspaceId },
    agentId,
  );
  const shared = await agentRepositoriesStillShared(
    db,
    task.workspaceId,
    agent?.repositories ?? [],
  );
  if (shared.length === 0) return false;
  const chat = await runChat(db, task.workspaceId, chatId, task.agentConfig.resources);
  return chat ? agentRepositoriesChatOpens(shared, chat).length > 0 : true;
}

/** The chat an automation's runs post into: an existing chat, or its own reusable one once made. */
function automationChatId(
  task: Pick<ScheduledTask, "runMode" | "targetSessionId" | "reusableSessionId">,
): string | null {
  if (task.runMode === "existing_session") return task.targetSessionId ?? null;
  if (task.runMode === "reusable_session") return task.reusableSessionId ?? null;
  return null;
}

/**
 * The chat an automation's runs continue, as they find it, or, when they make
 * one, the resources it starts with (the automation's own, before the
 * agent's repositories are added).
 */
async function runChat(
  db: Database,
  workspaceId: string,
  chatId: string | null | undefined,
  resources: readonly ResourceRef[] | null | undefined,
): Promise<AgentRepositoryChat | null> {
  if (chatId) return await targetChat(db, workspaceId, chatId);
  return { resources: resources ?? [], newChat: true };
}

/** The chat an automation posts into, as its runs find it. */
async function targetChat(
  db: Database,
  workspaceId: string,
  targetSessionId: string | null | undefined,
): Promise<AgentRepositoryChat | null> {
  if (!targetSessionId) return null;
  return await getSession(db, workspaceId, targetSessionId);
}

/** Whether the chat an automation posts into has a repository open. */
async function targetChatHasRepository(
  db: Database,
  workspaceId: string,
  targetSessionId: string | null | undefined,
): Promise<boolean> {
  if (!targetSessionId) return false;
  const target = await getSession(db, workspaceId, targetSessionId);
  return (target?.resources ?? []).some((resource) => resource.kind === "repository");
}

type RepositorySourceTrigger = {
  sourceId: string;
  conditions?: readonly { field: string; op: string; value?: unknown }[] | undefined;
};

/**
 * Whether an edit changes where an automation's runs get a repository when
 * its agent has none: its run mode, schedule, event triggers' sources or
 * repository filters, its own
 * resources (repositories, and files that can take a repository's folder), or
 * the chat it posts into.
 */
export function automationRepositorySourceChanges(
  existing: Pick<
    ScheduledTask,
    "runMode" | "schedule" | "agentConfig" | "targetSessionId" | "events"
  >,
  next: {
    runMode: ScheduledTask["runMode"];
    schedule?: ScheduledTask["schedule"] | undefined;
    /**
     * The edit's event triggers, when it sends them; only their sources and
     * repository filters matter.
     */
    events?: { triggers?: readonly RepositorySourceTrigger[] } | null | undefined;
    agentConfig?: ScheduledTask["agentConfig"] | undefined;
    targetSessionId: string | null | undefined;
  },
): boolean {
  // Any resource: a file can take the folder an agent repository needs.
  const resources = (config: ScheduledTask["agentConfig"]) => config.resources ?? [];
  // Each trigger's source with its repository filter: which repository an
  // event's run opens, and so whether its folder is free.
  const sources = (events: { triggers?: readonly RepositorySourceTrigger[] } | null | undefined) =>
    [
      ...new Set(
        (events?.triggers ?? []).map((trigger) =>
          JSON.stringify([
            trigger.sourceId,
            (trigger.conditions ?? [])
              .filter((condition) => condition.field === "data.repository.full_name")
              .map((condition) => [condition.op, condition.value ?? null])
              .sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1)),
          ]),
        ),
      ),
    ].sort();
  return (
    next.runMode !== existing.runMode ||
    (next.schedule !== undefined && !isDeepStrictEqual(next.schedule, existing.schedule)) ||
    (next.events !== undefined &&
      !isDeepStrictEqual(sources(next.events), sources(existing.events))) ||
    (next.agentConfig !== undefined &&
      !isDeepStrictEqual(resources(next.agentConfig), resources(existing.agentConfig))) ||
    (next.runMode === "existing_session" &&
      (next.targetSessionId ?? null) !== (existing.targetSessionId ?? null))
  );
}

/**
 * An admin's resume of a schedule they may not edit: the undo of
 * `pauseScheduledTaskAsAdmin`, so turning it off and on needs the same
 * permission. It changes nothing else, so it runs as its owner again, exactly
 * as before the pause, and its event triggers are re-armed. This also turns
 * on one its owner paused; the audit event records who did. It deliberately
 * skips the owner's edit checks (such as a target chat still existing): those
 * run under the owner's grant, and every run re-checks them as the owner.
 */
export async function resumeScheduledTaskAsAdmin(
  db: Database,
  grant: AccessGrant,
  existing: ScheduledTask,
  settings: Settings,
): Promise<ScheduledTask> {
  // An active one is already on, unless it ran once and needs re-arming.
  if (existing.status === "active" && !(await scheduledTaskFinishedOnce(db, existing)))
    return existing;
  // Turning it back on (or re-arming one that finished its one run) needs
  // its ready-made agent's required connections, the owner's: runs use the
  // owner's access, not the admin's.
  await requireAgentTriggerReady(
    { db, settings },
    existing.ownerSubjectId ? { ...grant, subjectId: existing.ownerSubjectId } : grant,
    existing.agentConfig.agentId,
    {
      ownRepository: () =>
        triggerBringsRepository(db, existing.workspaceId, existing, automationChatId(existing)),
      githubEvents: () => eventTriggersUseGitHub(db, grant.workspaceId, existing.events?.triggers),
      chat: () =>
        runChat(
          db,
          existing.workspaceId,
          automationChatId(existing),
          existing.agentConfig.resources,
        ),
      forOwner: Boolean(existing.ownerSubjectId && existing.ownerSubjectId !== grant.subjectId),
    },
  );
  return await withScheduledTaskAuthorityWriteErrors(() =>
    updateScheduledTask(db, existing.workspaceId, existing.id, {
      status: "active",
      beforeUpdateCommit: async (tx: Database) => {
        await rearmScheduledTaskEventsOnResume(tx, existing);
        await recordScheduledTaskAdminToggle(
          tx,
          grant,
          existing,
          SCHEDULED_TASK_ADMIN_RESUMED_AUDIT_ACTION,
        );
      },
    }),
  );
}

/**
 * Whether an admin's pause or resume takes the status-only path: someone
 * else's schedule, or one locked to the app or key that created it. An admin
 * may turn either off and on, but never edit it.
 *
 * A schedule made as the workspace takes the ordinary edit instead, as for
 * anyone who manages automations: that keeps each revision under its own
 * service authority, and turning it off and on repairs one an older server
 * recorded under a person.
 */
export function scheduledTaskTogglesAsAdmin(
  viewer: { subjectId: string | null; admin: boolean },
  task: Pick<ScheduledTask, "id" | "ownerSubjectId" | "creatorLocked" | "createdBy">,
): boolean {
  if (task.createdBy?.subjectId === scheduledTaskWorkspaceRunSubjectId(task.id)) return false;
  return (
    viewer.admin &&
    (viewer.subjectId === null ||
      task.ownerSubjectId !== viewer.subjectId ||
      task.creatorLocked === true)
  );
}

export const SCHEDULED_TASK_PAUSED_TRIGGER_MESSAGE =
  "This schedule is paused, so it cannot run now. Resume it first, then trigger it.";

/**
 * Who pays for a run `grant` starts by hand: API when the caller or the task
 * is API, else the task's app origin. The edge checks credits with it.
 */
export async function manualScheduledTaskTriggerBillingOrigin(
  db: Database,
  grant: AccessGrant,
  taskId: string,
): Promise<BillingOrigin> {
  return fundedBillingOrigin(
    grant.accountId,
    await manualScheduledTaskRunBillingOrigin(db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      taskId,
      callerOrigin: await resolveTurnBillingOrigin(db, { grant }),
    }),
  );
}

export async function triggerScheduledTaskForGrant(
  db: Database,
  grant: AccessGrant,
  workflowClient: SessionWorkflowClient,
  input: Parameters<SessionWorkflowClient["triggerScheduledTask"]>[0],
): Promise<void> {
  if (input.task.ownerSubjectId === null && input.task.action.kind === "agent_turn")
    await assertOwnerlessRunsWithinMemberAllowance(db, grant, "run");
  const refuseUnrunnable = () => {
    // The worker never runs a paused schedule. Refuse here so the caller is
    // told, instead of accepting a trigger that would silently do nothing.
    if (input.task.status === "paused")
      throw new HTTPException(409, { message: SCHEDULED_TASK_PAUSED_TRIGGER_MESSAGE });
  };
  // An API caller's run, and every later run, is API use (credits only).
  // Committed before the run starts, so the run's turn reads it.
  if ((await resolveTurnBillingOrigin(db, { grant })) === "api") {
    await db.transaction(async (tx) => {
      await assertScheduledTaskMutationOwner(tx, grant, input.task.id);
      refuseUnrunnable();
      await markScheduledTaskApiBilled(tx, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        taskId: input.task.id,
      });
    });
  }
  await db.transaction(async (tx) => {
    await assertScheduledTaskMutationOwner(tx, grant, input.task.id);
    refuseUnrunnable();
    const actor = creationInitiatorForGrant(grant).actor ?? null;
    const restriction = await scheduledTaskCredentialRestrictionForGrant(tx, grant, actor);
    // A caller cannot supply or clear the trusted ceiling. Ownerless and
    // same-human schedules can be triggered by a different credential than
    // their creator; restrict that accepted run, not the durable task.
    const { credentialRestriction: _untrustedRestriction, ...trigger } = input;
    await workflowClient.triggerScheduledTask({
      ...trigger,
      ...(restriction ? { credentialRestriction: restriction } : {}),
    });
  });
}

async function scheduledTaskCredentialRestrictionForGrant(
  db: Database,
  grant: AccessGrant,
  actor: Extract<SessionCommandActor, { type: "agent_attempt" }> | null,
): Promise<"developer_setup" | undefined> {
  if (isDeveloperSetupGrant(grant)) return "developer_setup";
  if (!actor) return undefined;
  const session = await getSession(db, grant.workspaceId, actor.sessionId);
  const turn = await getSessionTurnForAttempt(
    db,
    grant.workspaceId,
    actor.sessionId,
    actor.attemptId,
  );
  if (!session || !turn || turn.id !== actor.turnId) {
    throw new HTTPException(403, { message: "the calling agent attempt is not available" });
  }
  const policies = [
    readTurnExecutionPolicyV1(turn.metadata),
    readTurnExecutionPolicyV1(session.metadata),
  ];
  return policies.some(
    (policy) =>
      policy.kind === "valid" && policy.policy.credentialRestriction === "developer_setup",
  )
    ? "developer_setup"
    : undefined;
}

export async function validateScheduledTaskTarget(input: {
  db: Database;
  sessionAuthorization?: SessionAuthorizationPort | null | undefined;
  authorizationSurface?: SessionAuthorizationSurface | undefined;
  grant: AccessGrant;
  targetSessionId: string | null | undefined;
  runMode: ScheduledTask["runMode"];
  rigId: string | null | undefined;
  agentConfig: ScheduledTaskAgentConfig;
  missingTargetStatus?: 404 | 422;
  /** Leaving a cancelled chat still requires control, but not revivability. */
  departingTarget?: boolean;
}): Promise<Session | null> {
  if (input.runMode !== "existing_session") {
    if (input.targetSessionId) {
      throw new HTTPException(422, {
        message: "targetSessionId requires runMode=existing_session",
      });
    }
    return null;
  }
  if (!input.targetSessionId) {
    throw new HTTPException(input.missingTargetStatus ?? 422, {
      message:
        input.missingTargetStatus === 404
          ? "target session not found"
          : "targetSessionId is required when runMode=existing_session",
    });
  }
  requirePermission(input.grant, "sessions:control");
  if (input.agentConfig.goal) {
    throw new HTTPException(422, {
      message: "agentConfig.goal cannot be used with an existing-session target",
    });
  }
  try {
    await requireSessionAuthorization(
      {
        db: input.db,
        ...(input.sessionAuthorization !== undefined
          ? { sessionAuthorization: input.sessionAuthorization }
          : {}),
      },
      input.grant,
      {
        sessionId: input.targetSessionId,
        operation: "session.control",
        surface: input.authorizationSurface ?? "http",
      },
    );
  } catch (error) {
    if (error instanceof SessionAuthorizationDeniedError) {
      throw new HTTPException(404, { message: "target session not found" });
    }
    if (error instanceof SessionAuthorizationUnavailableError) {
      throw new HTTPException(503, { message: "session authorization is unavailable" });
    }
    throw error;
  }
  const session = await getSession(input.db, input.grant.workspaceId, input.targetSessionId);
  if (!session || session.accountId !== input.grant.accountId) {
    throw new HTTPException(404, { message: "target session not found" });
  }
  if (session.status === "cancelled" && !input.departingTarget) {
    throw new HTTPException(409, {
      message: "target session is cancelled; choose a revivable session",
    });
  }
  // The target owns execution settings. Admission freezes and revalidates its
  // current policy under the scheduled owner; duplicated task fields confer no access.
  return session;
}

/** Following a default never counts as consent to run unattended on a personal machine. */
export const WORKSPACE_DEFAULT_PERSONAL_MACHINE_SCHEDULE_MESSAGE =
  "The workspace default is a personal machine, which runs only automations it is chosen on. Choose the machine for this automation instead of the workspace default.";

/**
 * A schedule runs as its owner, so it may use the owner's own (personal)
 * machine whoever can see it, but only when the machine is picked on it. The
 * owner check is the scoped lookup itself, which returns a personal machine to
 * nobody else, and only the owner changes or runs a schedule.
 */
export async function validateScheduledTaskMachineTarget(input: {
  settings: Settings;
  db: Database;
  grant: AccessGrant;
  runMode: ScheduledTask["runMode"];
  agentConfig: ScheduledTaskAgentConfig;
  requireOnline?: boolean;
  /** A reusable chat already owns its placement. */
  reusableSessionId?: string | null;
  /** The schedule runs as the workspace, so a person's own machine is out. */
  workspaceRun?: boolean;
  /**
   * The backend already saved on the schedule. When it is a removed backend
   * (OpenSandbox) and unchanged, it is judged by the backend it runs on now,
   * as its generated runs are; a new selection of it is still refused.
   */
  savedSandboxBackend?: ScheduledTaskAgentConfig["sandboxBackend"];
}): Promise<{
  sandboxId: string;
  enrollmentId: string;
  sandboxOs: Session["sandboxOs"];
} | null> {
  if (input.runMode === "reusable_session" && input.reusableSessionId) return null;
  // Generated runs create their session with this backend, so refuse at save
  // time what the deployment does not serve (see sandboxBackendServed). A
  // reusable chat that already exists keeps its placement, as at admission.
  const requestedBackend =
    input.agentConfig.sandboxBackend !== undefined &&
    input.agentConfig.sandboxBackend === input.savedSandboxBackend
      ? currentSandboxBackendFor(input.settings, input.agentConfig.sandboxBackend)
      : input.agentConfig.sandboxBackend;
  if (requestedBackend !== undefined && !sandboxBackendServed(input.settings, requestedBackend)) {
    throw new HTTPException(422, {
      message: unservedSandboxBackendMessage(input.settings, requestedBackend),
    });
  }
  let machineTarget = input.agentConfig.machineTarget;
  const followsWorkspace = input.agentConfig.executionTarget === "workspace_default";
  if (followsWorkspace) {
    if (
      input.runMode === "existing_session" ||
      machineTarget ||
      input.agentConfig.sandboxBackend !== undefined
    ) {
      throw new HTTPException(422, {
        message:
          "Workspace default requires a generated-session schedule without an explicit machine or backend",
      });
    }
    const workspace = await requireWorkspace(input.db, input.grant.workspaceId);
    let target;
    try {
      target = resolveWorkspaceDefaultExecutionTarget(workspace.settings);
    } catch {
      throw new HTTPException(422, { message: "The workspace default machine setting is invalid" });
    }
    if (
      target?.kind === "managed" &&
      (input.settings.sandboxBackend === "none" || input.settings.sandboxBackend === "selfhosted")
    ) {
      throw new HTTPException(422, {
        message: "Managed sandbox is not available in this deployment",
      });
    }
    machineTarget =
      target?.kind === "machine" ? { targetSandboxId: target.targetSandboxId } : undefined;
  }
  if (!machineTarget) {
    if (
      input.runMode !== "existing_session" &&
      (requestedBackend ?? input.settings.sandboxBackend) === "selfhosted"
    ) {
      throw new HTTPException(422, {
        message:
          "self-hosted scheduled tasks require a Connected Machine; select a machine before saving",
      });
    }
    return null;
  }
  if (input.runMode === "existing_session") {
    throw new HTTPException(422, {
      message: "machineTarget cannot be used with an existing-session target",
    });
  }
  if (!input.settings.sandboxOwnershipEnabled || !input.settings.sandboxSelfhostedEnabled) {
    throw new HTTPException(422, {
      message: "Connected Machines are not enabled for scheduled tasks in this deployment",
    });
  }
  const access = {
    accountId: input.grant.accountId,
    workspaceId: input.grant.workspaceId,
    subjectId: input.grant.subjectId,
  };
  const sandbox = await getSandbox(input.db, access, machineTarget.targetSandboxId);
  if (!sandbox || sandbox.kind !== "selfhosted" || !sandbox.enrollmentId) {
    throw new HTTPException(422, {
      message: "the selected Connected Machine is unavailable",
    });
  }
  if (sandbox.scope === "user" && followsWorkspace) {
    throw new HTTPException(422, {
      message: WORKSPACE_DEFAULT_PERSONAL_MACHINE_SCHEDULE_MESSAGE,
    });
  }
  if (input.workspaceRun) assertWorkspaceRunResourceScope("machine", sandbox.scope);
  const enrollment = input.requireOnline
    ? await getLiveEnrollmentConnection(input.db, access, sandbox.enrollmentId)
    : await getEnrollment(input.db, access, sandbox.enrollmentId);
  if (!enrollment || enrollment.status !== "active") {
    throw new HTTPException(422, {
      message: input.requireOnline
        ? "the selected Connected Machine is offline"
        : "the selected Connected Machine is unavailable",
    });
  }
  if (input.requireOnline && !enrollment.workspaceRoot) {
    throw new HTTPException(422, {
      message:
        "the selected Connected Machine has not reported a workspace root; reconnect it with a current agent",
    });
  }
  return {
    sandboxId: sandbox.id,
    enrollmentId: sandbox.enrollmentId,
    sandboxOs: enrollment.os,
  };
}

export function scheduledTaskForGrant(task: ScheduledTask, grant: AccessGrant): ScheduledTask {
  if (hasPermission(grant.permissions, "sessions:control") || task.targetSessionId === null) {
    return task;
  }
  return { ...task, targetSessionId: null };
}

export function scheduledTaskRunForGrant<T extends { sessionId: string | null }>(
  run: T,
  grant: AccessGrant,
): T {
  if (hasPermission(grant.permissions, "sessions:control") || run.sessionId === null) {
    return run;
  }
  return { ...run, sessionId: null };
}

export function scheduledTaskAuthorityUpdateForGrant(
  grant: AccessGrant,
  existing?: Pick<ScheduledTask, "id" | "ownerSubjectId">,
): Pick<
  UpdateScheduledTaskInput,
  | "refreshPersonalResourceAuthority"
  | "authorityUpdatedBy"
  | "authorityUpdatedByContext"
  | "authorityUpdatedByActor"
> {
  const writer = scheduledTaskInitiatorForGrant(grant);
  // An edit to a schedule nobody owns, by a person or their agent, keeps it
  // under service authority, as it was created: runs need the revision's
  // authority to match the (absent) owner, so recording the editor would
  // stop every later run, and it must never bring that person's own
  // authority to the runs. The edit itself was already checked against the
  // caller (`assertScheduledTaskMutationOwner`). The editor's name stays as
  // the label.
  if (
    existing &&
    existing.ownerSubjectId === null &&
    (writer.actor || writer.initiator?.kind === "subject")
  ) {
    const label = writer.initiator?.label?.trim() || grant.subjectLabel?.trim();
    return {
      refreshPersonalResourceAuthority: true,
      authorityUpdatedBy: {
        kind: "service",
        subjectId: scheduledTaskWorkspaceRunSubjectId(existing.id),
        ...(label ? { label: label.slice(0, 256) } : {}),
      },
      authorityUpdatedByContext: {},
      authorityUpdatedByActor: null,
    };
  }
  return {
    refreshPersonalResourceAuthority: true,
    ...(writer.initiator ? { authorityUpdatedBy: writer.initiator } : {}),
    ...(writer.context ? { authorityUpdatedByContext: writer.context } : {}),
    authorityUpdatedByActor: writer.actor ?? null,
  };
}

/**
 * The Sandbox Environment a new task stores. An explicit id or null is the
 * caller's choice. An omitted value is resolved once, here, and frozen on the
 * task, the way session create resolves an omitted rigId:
 * - an existing-session task keeps its target session's own environment;
 * - a Connected Machine task stores none: environment setup never reaches a
 *   machine, so a binding would only add a fire-time failure mode;
 * - otherwise the workspace default, when the creator can see it and it has an
 *   active version. A stale default degrades to none, like session create.
 * Later changes to the workspace default do not move an existing task.
 */
async function resolveScheduledTaskCreateRigId(input: {
  settings: Settings;
  db: Database;
  grant: AccessGrant;
  requestedRigId: string | null | undefined;
  runMode: ScheduledTask["runMode"];
  target: Session | null;
  agentConfig: ScheduledTaskAgentConfig;
}): Promise<string | null> {
  if (input.requestedRigId !== undefined) return input.requestedRigId;
  if (input.runMode === "existing_session") return input.target?.rigId ?? null;
  if (input.agentConfig.machineTarget || input.agentConfig.executionTarget === "workspace_default")
    return null;
  const defaultRigId = await getWorkspaceDefaultRigId(input.db, input.grant.workspaceId);
  if (!defaultRigId) return null;
  const rig = await getRig(
    input.db,
    {
      accountId: input.grant.accountId,
      workspaceId: input.grant.workspaceId,
      subjectId: input.grant.subjectId,
    },
    defaultRigId,
  );
  if (!rig?.activeVersion) return null;
  return rig.id;
}

type ScheduledTaskRig = NonNullable<Awaited<ReturnType<typeof getRig>>>;

// Validate a scheduled task's rig reference: it must name a rig in the
// workspace. A missing/cross-workspace id is a 422 (RLS-invisible == missing).
async function requireScheduledTaskRig(
  db: Database,
  access: { accountId: string; workspaceId: string; subjectId: string },
  rigId: string,
): Promise<ScheduledTaskRig> {
  const rig = await getRig(db, access, rigId);
  if (!rig) {
    throw new HTTPException(422, { message: `unknown rigId: ${rigId}` });
  }
  return rig;
}

/**
 * The validated update for a schedule edit, including its audience: a schedule
 * that ends up posting into an Only me chat is Only me, and only its owner can
 * change who sees it (the update itself is owner-only).
 */
export async function validatedScheduledTaskUpdate(
  input: Parameters<typeof validatedScheduledTaskUpdateWithoutAudience>[0],
): Promise<UpdateScheduledTaskInput> {
  const update = await validatedScheduledTaskUpdateWithoutAudience(input);
  const runMode = update.runMode ?? input.existing.runMode;
  const targetSessionId =
    runMode === "existing_session"
      ? (update.targetSessionId ?? input.existing.targetSessionId)
      : runMode === "reusable_session" &&
          input.existing.runMode === "reusable_session" &&
          update.reusableSessionId !== null
        ? input.existing.reusableSessionId
        : null;
  const visibility = await resolveScheduledTaskVisibility({
    db: input.db,
    settings: input.settings,
    grant: input.grant,
    requested: input.payload.visibility,
    current: input.existing,
    targetSessionId,
    ownerSubjectId: input.existing.ownerSubjectId,
  });
  const current = input.existing.visibility === "private" ? "user_private" : "workspace_shared";
  // The agent each run starts a chat with, checked against the automation as
  // it will be after this edit (its agent, run mode and who can see it).
  const nextAgentId = (update.agentConfig ?? input.existing.agentConfig).agentId;
  if (
    nextAgentId !== input.existing.agentConfig.agentId ||
    runMode !== input.existing.runMode ||
    visibility !== current ||
    (runMode === "existing_session" && targetSessionId !== input.existing.targetSessionId)
  ) {
    const targetSession =
      nextAgentId && runMode === "existing_session" && targetSessionId
        ? await getSession(input.db, input.existing.workspaceId, targetSessionId)
        : null;
    await validateScheduledTaskAgent(input.db, {
      grant: input.grant,
      agentId: nextAgentId,
      runMode,
      targetSession,
      ownerSubjectId: input.existing.ownerSubjectId ?? input.grant.subjectId ?? null,
      privateTask: visibility === "user_private",
    });
  }
  // Turning a trigger on, re-arming one that finished its one run, or
  // pointing an active one at another agent, needs that ready-made agent's
  // required connections (after the agent check).
  const nextStatus = update.status ?? input.existing.status;
  const ownRepository = () =>
    triggerBringsRepository(
      input.db,
      input.grant.workspaceId,
      {
        runMode,
        schedule: update.schedule ?? input.existing.schedule,
        agentConfig: update.agentConfig ?? input.existing.agentConfig,
        events: input.payload.events ?? input.existing.events,
      },
      targetSessionId ?? null,
    );
  if (
    agentTriggerTurnsOn({
      previousStatus: input.existing.status,
      previousAgentId: input.existing.agentConfig.agentId,
      nextStatus,
      nextAgentId,
    }) ||
    (update.status === "active" &&
      input.existing.status === "active" &&
      (await scheduledTaskFinishedOnce(input.db, input.existing)))
  )
    await requireAgentTriggerReady(input, input.grant, nextAgentId, {
      ownRepository,
      chat: () =>
        runChat(
          input.db,
          input.existing.workspaceId,
          targetSessionId,
          (update.agentConfig ?? input.existing.agentConfig).resources,
        ),
      githubEvents: () =>
        eventTriggersUseGitHub(
          input.db,
          input.grant.workspaceId,
          input.payload.events?.triggers ?? input.existing.events?.triggers,
        ),
    });
  // An active one that keeps running: an edit that changes where its runs'
  // repository comes from mustn't take away the one it had. Its connections
  // aren't asked again, and one that already had none isn't refused for it.
  else if (
    nextStatus === "active" &&
    automationRepositorySourceChanges(input.existing, {
      runMode,
      schedule: update.schedule,
      events: input.payload.events,
      agentConfig: update.agentConfig,
      targetSessionId,
    })
  )
    await requireAgentTriggerReady(input, input.grant, nextAgentId, {
      ownRepository: async () =>
        (await ownRepository()) ||
        !(await automationRunsHaveRepository(input.db, input.grant, input.existing)),
      chat: () =>
        runChat(
          input.db,
          input.existing.workspaceId,
          targetSessionId,
          (update.agentConfig ?? input.existing.agentConfig).resources,
        ),
      repositoryOnly: true,
    });
  const audited = withScheduledTaskAgentChatChangeAudit(
    input.grant,
    input.existing,
    withScheduledTaskAccountChoiceAudit(input.grant, input.existing, update),
  );
  const withEvents = await withScheduledTaskEventsUpdate(input, audited);
  return visibility === current ? withEvents : { ...withEvents, visibility };
}

/**
 * Validate an edit's event triggers with the rest of it and write them in the
 * transaction that commits it. Resuming an automation re-arms its events, and
 * so does turning on a run-once automation that already ran.
 */
async function withScheduledTaskEventsUpdate(
  input: Pick<
    Parameters<typeof validatedScheduledTaskUpdateWithoutAudience>[0],
    "settings" | "db" | "grant" | "existing" | "payload" | "eventSourceFetch"
  >,
  update: UpdateScheduledTaskInput,
): Promise<UpdateScheduledTaskInput> {
  const { existing } = input;
  const schedule = update.schedule ?? existing.schedule;
  const events = input.payload.events
    ? await validateScheduledTaskEvents({
        settings: input.settings,
        db: input.db,
        accountId: existing.accountId,
        workspaceId: existing.workspaceId,
        ownerSubjectId: existing.ownerSubjectId,
        actorSubjectId: input.grant.subjectId,
        taskId: existing.id,
        schedule,
        action: update.action ?? existing.action,
        events: input.payload.events,
        ...(input.eventSourceFetch ? { fetch: input.eventSourceFetch } : {}),
      })
    : null;
  // Secret references the triggers keep (MCP arguments, conditions) are used
  // by every event that fires them, in other chats.
  if (events) {
    await noteSecretReferencesSaved(input.db, {
      accountId: existing.accountId,
      workspaceId: existing.workspaceId,
      subjectId: input.grant.subjectId,
      value: input.payload.events,
    });
  }
  if (!events && update.schedule) {
    await validateScheduleForExistingEvents({
      db: input.db,
      workspaceId: existing.workspaceId,
      taskId: existing.id,
      schedule,
    });
  }
  const resumes =
    update.status === "active" &&
    (existing.status !== "active" || (await scheduledTaskFinishedOnce(input.db, existing)));
  const statusChanges = update.status !== undefined && update.status !== existing.status;
  if (!events && !statusChanges && !resumes) return update;
  const prior = update.beforeUpdateCommit;
  return {
    ...update,
    beforeUpdateCommit: async (tx) => {
      await prior?.(tx);
      if (events) await writeScheduledTaskEvents(tx, existing, events);
      if (resumes) await rearmScheduledTaskEventsOnResume(tx, existing);
      // A paused automation ends its MCP subscriptions; resuming starts them again.
      else if (statusChanges) {
        await wakeScheduledTaskEventSubscriptions(tx, existing.workspaceId, existing.id);
      }
    },
  };
}

/** The audit action written when an agent change replaces an automation's own chat. */
export const SCHEDULED_TASK_AGENT_CHAT_CHANGE_AUDIT_ACTION = "scheduled_task.agent_chat_changed";

function withScheduledTaskAgentChatChangeAudit(
  grant: AccessGrant,
  existing: ScheduledTask,
  update: UpdateScheduledTaskInput,
): UpdateScheduledTaskInput {
  if (update.reusableSessionId !== null || existing.reusableSessionId === null) return update;
  const prior = update.beforeUpdateCommit;
  return {
    ...update,
    beforeUpdateCommit: async (tx) => {
      await prior?.(tx);
      await recordAuditEvent(tx, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        subjectId: grant.subjectId,
        action: SCHEDULED_TASK_AGENT_CHAT_CHANGE_AUDIT_ACTION,
        targetType: "scheduled_task",
        targetId: existing.id,
        metadata: {
          principalKind: grant.principalKind ?? null,
          previousSessionId: existing.reusableSessionId,
          previousAgentId: existing.agentConfig.agentId ?? null,
          agentId: update.agentConfig?.agentId ?? null,
        },
      });
    },
  };
}

/**
 * Record the edit's account and connector choice changes in the transaction
 * that commits it. Every update writer (form, API, agent tool, access
 * refresh) commits through the validated update.
 */
function withScheduledTaskAccountChoiceAudit(
  grant: AccessGrant,
  existing: ScheduledTask,
  update: UpdateScheduledTaskInput,
): UpdateScheduledTaskInput {
  const next = update.agentConfig;
  if (!next || !scheduledTaskAccountChoiceChanges(existing.agentConfig, next)) return update;
  const prior = update.beforeUpdateCommit;
  return {
    ...update,
    beforeUpdateCommit: async (tx) => {
      await prior?.(tx);
      await recordScheduledTaskAccountChoiceChanges(tx, {
        grant,
        taskId: existing.id,
        operation: "update",
        before: existing.agentConfig,
        after: next,
      });
    },
  };
}

/** The config with a patched agent: an id sets it, null removes it. */
function withPatchedAgent(
  config: ScheduledTaskAgentConfig,
  agentId: string | null | undefined,
): ScheduledTaskAgentConfig {
  if (agentId === undefined) return config;
  const { agentId: _previous, ...rest } = config;
  return agentId === null ? rest : { ...rest, agentId };
}

function withoutPatchedAgent<T extends { agentId?: unknown }>(
  patch: T | undefined,
): Omit<T, "agentId"> {
  const { agentId: _agent, ...rest } = patch ?? ({} as T);
  return rest;
}

async function validatedScheduledTaskUpdateWithoutAudience(input: {
  settings: Settings;
  db: Database;
  objectStorage: ObjectStorageDependency;
  grant: AccessGrant;
  authorization?: AccessGrantAuthorization;
  existing: ScheduledTask;
  payload: UpdateScheduledTaskPayload;
  /** See createValidatedScheduledTask; only consulted when agentConfig is updated. */
  toolsProvided?: boolean;
  sessionAuthorization?: SessionAuthorizationPort | null | undefined;
  authorizationSurface?: SessionAuthorizationSurface | undefined;
  /** Proves the bot may post in a newly chosen task Slack channel. */
  verifySlackChannel?: ScheduledTaskSlackChannelVerifier | undefined;
  /** See createValidatedScheduledTask. */
  eventSourceFetch?: typeof fetch | undefined;
  /** See createValidatedScheduledTask. */
  githubPersonalFetch?: typeof fetch | undefined;
}): Promise<UpdateScheduledTaskInput> {
  const requestedPrompt =
    input.payload.prompt ??
    input.payload.agentConfigPatch?.prompt ??
    input.payload.agentConfig?.prompt;
  if (requestedPrompt !== undefined && !requestedPrompt.trim())
    throw new HTTPException(422, { message: "scheduled task prompt is required" });
  const retainedPrompt =
    input.payload.agentConfig === undefined
      ? (requestedPrompt ?? input.existing.agentConfig.prompt)
      : undefined;
  if (
    input.payload.expectedExecutionDigest !== undefined &&
    input.payload.expectedExecutionDigest !== input.existing.executionDigest
  )
    throw new HTTPException(409, {
      message: "Scheduled task changed. Reload it before saving.",
    });
  if (input.payload.prompt !== undefined)
    input = {
      ...input,
      payload: {
        ...input.payload,
        agentConfigPatch: {
          ...input.payload.agentConfigPatch,
          prompt: input.payload.prompt,
        },
      },
    };
  if (input.payload.targetSessionId && input.payload.runMode === undefined)
    input = {
      ...input,
      payload: { ...input.payload, runMode: "existing_session" },
    };
  const requestedMode = input.payload.runMode ?? input.existing.runMode;
  const patchedAgentId = input.payload.agentConfigPatch?.agentId;
  if (requestedMode === "existing_session") {
    const config = withPatchedAgent(
      input.payload.agentConfig ?? input.existing.agentConfig,
      patchedAgentId,
    );
    const target = await validateScheduledTaskTarget({
      ...input,
      runMode: "existing_session",
      targetSessionId: input.payload.targetSessionId ?? input.existing.targetSessionId,
      rigId: null,
      agentConfig: scheduledSessionMessageConfig(config),
    });
    if (input.payload.rigId && input.payload.rigId !== target?.rigId)
      throw new HTTPException(422, {
        message:
          "Existing-chat schedules use the chat's environment. Change the chat's attachments separately.",
      });
    const retargeting =
      input.existing.runMode !== "existing_session" ||
      target?.id !== input.existing.targetSessionId;
    const previousTargetSessionId =
      input.existing.runMode === "existing_session"
        ? input.existing.targetSessionId
        : input.existing.runMode === "reusable_session"
          ? input.existing.reusableSessionId
          : null;
    const previousTarget =
      retargeting && previousTargetSessionId
        ? await validateScheduledTaskTarget({
            ...input,
            runMode: "existing_session",
            targetSessionId: previousTargetSessionId,
            departingTarget: true,
            rigId: null,
            agentConfig: scheduledSessionMessageConfig(input.existing.agentConfig),
          })
        : null;
    // Only an environment change needs review.
    const previousRigId = previousTarget ? previousTarget.rigId : input.existing.rigId;
    const changedRig = retargeting && previousRigId && previousRigId !== target?.rigId;
    if (changedRig && !input.payload.adoptSessionSettings) {
      const detail = {
        code: "scheduled_target_access_change",
        targetSessionId: target!.id,
        removedRigId: changedRig ? previousRigId : null,
        resolution:
          "Review the destination's access, then retry with adoptSessionSettings=true and the reviewed expectedExecutionDigest to use that chat's attachments.",
      };
      throw new HTTPException(409, {
        message:
          "The destination chat has different attachments. Review the access change before moving this schedule.",
        cause: detail,
      });
    }
    // Server-side normalization preserves exact message fields and authority choices;
    // callers never reconstruct an incomplete get projection to remove old settings.
    input = {
      ...input,
      payload: {
        ...input.payload,
        ...(retargeting
          ? {
              agentConfig: scheduledSessionMessageConfig({
                ...config,
                ...withoutPatchedAgent(input.payload.agentConfigPatch),
                prompt: input.payload.agentConfigPatch?.prompt ?? config.prompt,
              }),
              agentConfigPatch: undefined,
              rigId: null,
            }
          : {}),
      },
    };
  }
  if (input.payload.agentLearning) {
    const context = input.authorization
      ? await knowledgeContextForAccess(
          { db: input.db },
          input.authorization,
          "scheduled_tasks:manage",
        )
      : null;
    if (context?.actor.kind !== "human")
      throw new HTTPException(403, {
        message: "Only an authenticated person can configure Agent learning",
      });
  }
  const update: UpdateScheduledTaskInput = {
    expectedExecutionDigest: input.existing.executionDigest,
  };
  // Integration Knowledge sync was removed; the request field stays in the
  // public schema until the next SDK major, so refuse it clearly.
  if (
    input.payload.agentConfig?.knowledgeSource ||
    (input.payload.action && input.payload.action.kind !== "agent_turn")
  )
    throw new HTTPException(410, { message: KNOWLEDGE_SOURCE_SYNC_RETIRED_MESSAGE });
  const existingTarget = input.existing.targetSessionId;
  const nextRunMode = input.payload.runMode ?? input.existing.runMode;
  // A chat's agent never changes, so a change of agent on an automation with
  // its own chat starts a new one with the new agent at the next run.
  const nextAgentId =
    withPatchedAgent(input.payload.agentConfig ?? input.existing.agentConfig, patchedAgentId)
      .agentId ?? null;
  const replacesAgentChat =
    input.existing.runMode === "reusable_session" &&
    nextRunMode === "reusable_session" &&
    input.existing.reusableSessionId !== null &&
    nextAgentId !== (input.existing.agentConfig.agentId ?? null);
  const materializedReusable =
    input.existing.runMode === "reusable_session" &&
    nextRunMode === "reusable_session" &&
    input.existing.reusableSessionId !== null &&
    !replacesAgentChat;
  let reusableTarget: Session | null = null;
  const nextTargetSessionId =
    input.payload.targetSessionId !== undefined
      ? input.payload.targetSessionId
      : nextRunMode === "existing_session"
        ? existingTarget
        : null;
  if (input.payload.name !== undefined) {
    update.name = trimmedScheduledTaskName(input.payload.name);
  }
  if (input.payload.status !== undefined) {
    update.status = input.payload.status;
  }
  if (input.payload.schedule !== undefined) {
    update.schedule = scheduledTaskScheduleAsSaved(input.payload.schedule);
  }
  if (input.payload.runMode !== undefined) {
    update.runMode = input.payload.runMode;
  }
  if (input.payload.overlapPolicy !== undefined) {
    update.overlapPolicy = input.payload.overlapPolicy;
  }
  if (input.payload.metadata !== undefined) {
    update.metadata = input.payload.metadata;
  }
  if (input.payload.vaultPolicy !== undefined) {
    update.vaultPolicy = scheduledVaultPolicy(input.payload.vaultPolicy);
  }
  if (input.payload.rigId !== undefined) {
    if (materializedReusable && input.payload.rigId !== input.existing.rigId) {
      throw new HTTPException(409, {
        message: "A reusable-session task cannot change rigId after materialization; recreate it",
      });
    }
    if (input.payload.rigId !== null) {
      await requireScheduledTaskRig(
        input.db,
        {
          accountId: input.existing.accountId,
          workspaceId: input.existing.workspaceId,
          subjectId: input.grant.subjectId,
        },
        input.payload.rigId,
      );
    }
    update.rigId = input.payload.rigId;
  }
  if (input.payload.agentConfig !== undefined || input.payload.agentConfigPatch !== undefined) {
    // A materialized reusable chat must still exist to take new instructions.
    if (materializedReusable) {
      reusableTarget = await getSession(
        input.db,
        input.existing.workspaceId,
        input.existing.reusableSessionId!,
      );
      if (!reusableTarget || reusableTarget.accountId !== input.existing.accountId)
        throw new HTTPException(409, { message: "Scheduled task chat is unavailable" });
    }
  }
  if (input.payload.agentConfigPatch) {
    const patch = input.payload.agentConfigPatch;
    const model =
      patch.model === undefined ? undefined : canonicalConfiguredModel(input.settings, patch.model);
    if (model !== undefined && model !== null) {
      await assertWorkspaceModelPolicyAllows(
        input.db,
        input.settings,
        input.existing.workspaceId,
        model,
      );
    }
    // Validate only the newly supplied model settings, not a reconstructed
    // bounded input. Legacy stored text, resources and selections stay exact.
    update.agentConfig = {
      ...withPatchedAgent(input.existing.agentConfig, patch.agentId),
      ...(patch.prompt !== undefined ? { prompt: patch.prompt } : {}),
      ...(model !== undefined && model !== null ? { model } : {}),
      ...(patch.reasoningEffort !== undefined ? { reasoningEffort: patch.reasoningEffort } : {}),
    };
    // Validation performs asynchronous authority checks before persistence.
    // Reuse the locked-row CAS so that merging this snapshot cannot erase a
    // concurrent config edit. The caller receives 409, never an automatic retry.
    update.expectedExecutionDigest = input.existing.executionDigest;
  }
  if (input.payload.agentConfig !== undefined) {
    const nextAgentConfig = await validateScheduledTaskAgentConfig({
      settings: input.settings,
      db: input.db,
      objectStorage: input.objectStorage,
      grant: input.grant,
      workspaceId: input.existing.workspaceId,
      ...(input.authorization ? { authorization: input.authorization } : {}),
      payload: {
        agentConfig: input.payload.agentConfig,
        runMode: nextRunMode,
        targetSessionId:
          nextRunMode === "existing_session"
            ? nextTargetSessionId
            : replacesAgentChat
              ? null
              : input.existing.reusableSessionId,
      },
      ...(input.toolsProvided !== undefined ? { toolsProvided: input.toolsProvided } : {}),
      ...(materializedReusable ? { retainedCreationConfig: input.existing.agentConfig } : {}),
      existingReadChats: input.existing.agentConfig.agent?.readChats === true,
      ...(input.existing.agentConfig.toolPolicy
        ? { existingToolPolicy: input.existing.agentConfig.toolPolicy }
        : {}),
      githubPersonalFetch: input.githubPersonalFetch,
    });
    if (
      materializedReusable &&
      (input.existing.agentConfig.slackBotConnectionId ?? null) !==
        (nextAgentConfig.slackBotConnectionId ?? null)
    ) {
      throw new HTTPException(409, {
        message:
          "cannot change the Opengeni Slack bot connection of a task with a live reusable session; recreate the task",
      });
    }
    // Update text is exact, even when a full form submission reuses the saved
    // prompt while changing another setting. Creation keeps its trim convention.
    nextAgentConfig.prompt = retainedPrompt ?? input.payload.agentConfig.prompt;
    if (retainedPrompt !== undefined) {
      nextAgentConfig.resources = input.existing.agentConfig.resources;
    }
    // The Site a schedule was created from stays recorded; an update never
    // sets, changes or clears it.
    const recordedOrigin = input.existing.agentConfig.metadata?.[SITE_ORIGIN_METADATA_KEY];
    nextAgentConfig.metadata = {
      ...withSiteOriginMetadata(nextAgentConfig.metadata ?? {}, null),
      ...(recordedOrigin !== undefined ? { [SITE_ORIGIN_METADATA_KEY]: recordedOrigin } : {}),
    };
    update.agentConfig = nextAgentConfig;
  }
  // Pins are the only saved account choice, a person's explicit one, and only
  // a schedule that starts its own session has them. A full config replacement
  // keeps them unless the request changes them; moving into an existing chat
  // drops them, because that chat's connectors and the owner's current
  // accounts apply.
  const pinsProvided =
    input.payload.pinnedAccounts !== undefined ||
    input.payload.pinnedAccountsRequired !== undefined;
  if (pinsProvided) {
    if (
      nextRunMode === "existing_session" &&
      ((input.payload.pinnedAccounts?.length ?? 0) > 0 ||
        input.payload.pinnedAccountsRequired === true)
    )
      throw new HTTPException(422, {
        message:
          "Pin connector accounts only on a schedule that starts its own session. An existing-chat schedule uses that chat's connectors with the owner's current accounts.",
      });
    requireScheduledTaskPinAuthor(input.grant);
  }
  if (update.agentConfig || pinsProvided || nextRunMode === "existing_session") {
    const base = update.agentConfig ?? input.existing.agentConfig;
    const pins =
      nextRunMode === "existing_session"
        ? []
        : (input.payload.pinnedAccounts ?? input.existing.agentConfig.pinnedAccounts ?? []);
    const required =
      input.payload.pinnedAccountsRequired ??
      input.existing.agentConfig.pinnedAccountsRequired === true;
    const next = withScheduledTaskPins(base, pins, required);
    if (update.agentConfig || !isDeepStrictEqual(next, input.existing.agentConfig))
      update.agentConfig = next;
  }
  const nextAgentConfig = {
    ...(update.agentConfig ?? input.existing.agentConfig),
  };
  // Retargeting rewrites a narrow patch into a full config above. Check the
  // exact final message after restoring retained fields, regardless of path.
  // An unedited legacy prompt remains movable even when above today's limit.
  if (
    requestedPrompt !== undefined &&
    scheduledOccurrencePayloadUtf8Bytes(nextAgentConfig) >
      SCHEDULED_TASK_OCCURRENCE_PAYLOAD_MAX_BYTES -
        SCHEDULED_TASK_OCCURRENCE_PAYLOAD_INGRESS_HEADROOM_BYTES
  )
    throw new HTTPException(422, {
      message: "Updated scheduled message and attachments exceed the supported occurrence payload",
    });
  await validateScheduledTaskSlackChannel({
    grant: input.grant,
    authorization: input.authorization,
    previous: input.existing.agentConfig,
    next: nextAgentConfig,
    runMode: nextRunMode,
    reusableSessionCanPost:
      input.existing.runMode === "reusable_session" &&
      input.existing.reusableSessionId !== null &&
      !replacesAgentChat
        ? async () => {
            const chat = await getSession(
              input.db,
              input.existing.workspaceId,
              input.existing.reusableSessionId!,
            );
            return SCHEDULED_SLACK_BOT_POSTING_TOOLS.every(
              (tool) => chat?.firstPartyMcpTools?.includes(tool) === true,
            );
          }
        : null,
    verifySlackChannel: input.verifySlackChannel,
  });
  const authorityTargetChanged =
    nextRunMode !== input.existing.runMode ||
    nextTargetSessionId !== input.existing.targetSessionId ||
    (input.payload.rigId !== undefined && input.payload.rigId !== input.existing.rigId);
  const materialExecutionChange =
    authorityTargetChanged ||
    pinsProvided ||
    !isDeepStrictEqual(nextAgentConfig, input.existing.agentConfig) ||
    (input.payload.action !== undefined &&
      !isDeepStrictEqual(input.payload.action, input.existing.action)) ||
    (input.payload.schedule !== undefined &&
      !isDeepStrictEqual(input.payload.schedule, input.existing.schedule)) ||
    (input.payload.overlapPolicy !== undefined &&
      input.payload.overlapPolicy !== input.existing.overlapPolicy) ||
    (input.payload.metadata !== undefined &&
      !isDeepStrictEqual(input.payload.metadata, input.existing.metadata)) ||
    (input.existing.status === "paused" && input.payload.status === "active");
  if (
    materialExecutionChange &&
    nextRunMode !== "existing_session" &&
    (!materializedReusable || nextAgentConfig.model !== input.existing.agentConfig.model)
  ) {
    const beforeUpdateCommit = workspaceCustomModelCommitGuard({
      settings: input.settings,
      accountId: input.existing.accountId,
      workspaceId: input.existing.workspaceId,
      modelId: nextAgentConfig.model ?? input.settings.openaiModel,
      claudeAuthoritySnapshot: await getScheduledTaskClaudeProviderAccountAuthoritySnapshot(
        input.db,
        input.existing.workspaceId,
        input.existing.id,
      ),
      scheduledTaskId: input.existing.id,
    });
    if (beforeUpdateCommit) update.beforeUpdateCommit = beforeUpdateCommit;
  }
  // A task accepted with a user-scoped SuperGrok v1 snapshot keeps its
  // causal human: the scheduled dispatch and the deployed admission fence
  // (`admit_scheduled_agent_run_execution`) still take the run's causal
  // subject from that stored snapshot, so a material edit by anyone else
  // would leave every later occurrence refused. Reading the stored value is
  // not deriving it from live state; it retires with that fence.
  const existingXaiAuthority = await getScheduledTaskXaiProviderAccountAuthoritySnapshot(
    input.db,
    input.existing.workspaceId,
    input.existing.id,
  );
  if (
    existingXaiAuthority.scope === "user" &&
    materialExecutionChange &&
    (input.existing.createdBy.kind !== "subject" ||
      input.existing.createdBy.subjectId !== input.grant.subjectId)
  ) {
    throw new HTTPException(409, {
      message: "changing a user-scoped xAI scheduled task requires the same causal human",
    });
  }
  if (materialExecutionChange) {
    await assertScheduledTaskMutationOwner(input.db, input.grant, input.existing.id);
    const ownerSubjectId = input.existing.ownerSubjectId;
    const runtimeSettings = await settingsWithEnabledCapabilityMcpServers(
      input.db,
      input.grant.workspaceId,
      input.settings,
      ownerSubjectId ? { subjectId: ownerSubjectId } : {},
    );
    let nextTarget = await validateScheduledTaskTarget({
      db: input.db,
      sessionAuthorization: input.sessionAuthorization,
      authorizationSurface: input.authorizationSurface,
      grant: input.grant,
      targetSessionId: nextTargetSessionId,
      runMode: nextRunMode,
      rigId: input.payload.rigId !== undefined ? input.payload.rigId : input.existing.rigId,
      agentConfig: nextAgentConfig,
    });
    if (materializedReusable) {
      nextTarget =
        reusableTarget ??
        (await getSession(input.db, input.existing.workspaceId, input.existing.reusableSessionId!));
      if (!nextTarget || nextTarget.accountId !== input.existing.accountId)
        throw new HTTPException(409, { message: "Scheduled task chat is unavailable" });
    }
    const updateWorkspaceDefaults = resolveWorkspaceSessionToolDefaults(
      (await requireWorkspace(input.db, input.grant.workspaceId)).settings,
    );
    // Pins are judged against what a run gets: its own tools plus the
    // workspace defaults it follows.
    const runToolsFor = (config: ScheduledTaskAgentConfig) =>
      scheduledTaskRunTools({
        agentConfig: config,
        settings: input.settings,
        runtimeSettings,
        workspaceDefaults: updateWorkspaceDefaults,
      });
    const nextRunTools = runToolsFor(nextAgentConfig);
    const priorRunTools = runToolsFor(input.existing.agentConfig);
    const nextConnectionTools = await scheduledConnectionTools(
      input.db,
      input.grant.workspaceId,
      runtimeSettings,
      nextTarget,
      nextRunTools,
      ownerSubjectId ?? undefined,
    );
    const priorTargetSessionId =
      input.existing.runMode === "existing_session"
        ? input.existing.targetSessionId
        : input.existing.runMode === "reusable_session"
          ? input.existing.reusableSessionId
          : null;
    const priorTarget = priorTargetSessionId
      ? priorTargetSessionId === nextTarget?.id
        ? nextTarget
        : await getSession(input.db, input.existing.workspaceId, priorTargetSessionId)
      : null;
    const priorConnectionResources = mergeResourceRefs(
      priorTarget?.resources ?? [],
      input.existing.agentConfig.resources,
    );
    const nextConnectionResources = mergeResourceRefs(
      nextTarget?.resources ?? [],
      nextAgentConfig.resources,
    );
    const priorConnectionTools = await scheduledConnectionTools(
      input.db,
      input.grant.workspaceId,
      runtimeSettings,
      priorTarget,
      priorRunTools,
      ownerSubjectId ?? undefined,
    );
    const priorAccountSurfaceIds = new Set(
      [...priorRunTools, ...(priorTarget?.tools ?? []), ...priorConnectionTools]
        .filter((tool) => tool.kind === "mcp")
        .map((tool) => tool.id),
    );
    if (personalGitHubRepositoryResources(priorConnectionResources).length)
      priorAccountSurfaceIds.add(PERSONAL_GITHUB_CONNECTION_SURFACE_ID);
    // Compared like for like with the prior surfaces: a connector the task or
    // its chat still names keeps its pin even while the chat has it turned
    // off, so only an edit that removes the connector removes the pin.
    const nextAccountSurfaceIds = new Set(
      [...nextRunTools, ...(nextTarget?.tools ?? []), ...nextConnectionTools]
        .filter((tool) => tool.kind === "mcp")
        .map((tool) => tool.id),
    );
    if (personalGitHubRepositoryResources(nextConnectionResources).length)
      nextAccountSurfaceIds.add(PERSONAL_GITHUB_CONNECTION_SURFACE_ID);
    // Removing a connector or repository also removes its pin. Pins the
    // request supplies are validated strictly; retained pins are kept even
    // when their account is gone, so an edit never fails on a stale pin (the
    // run goes without that connector and the owner is told).
    const keptPins = (nextAgentConfig.pinnedAccounts ?? []).filter(
      (pin) =>
        input.payload.pinnedAccounts !== undefined ||
        nextAccountSurfaceIds.has(pin.serverId) ||
        !priorAccountSurfaceIds.has(pin.serverId),
    );
    await freezeConnectionAccounts({
      db: input.db,
      accountId: input.grant.accountId,
      workspaceId: input.grant.workspaceId,
      settings: nextTarget
        ? settingsWithSessionMcpServerMetadata(runtimeSettings, nextTarget.mcpServers)
        : runtimeSettings,
      tools: nextConnectionTools,
      resources: nextConnectionResources,
      source: ownerSubjectId
        ? { kind: "subject", subjectId: ownerSubjectId, accountId: input.existing.accountId }
        : { kind: "none" },
      authoritySelections: input.payload.pinnedAccounts ?? [],
    });
    update.agentConfig = withScheduledTaskPins(
      nextAgentConfig,
      keptPins,
      nextAgentConfig.pinnedAccountsRequired === true,
    );
  }
  if (
    !materialExecutionChange &&
    !pinsProvided &&
    update.clonePersonalResourceAuthorityFromRevision === undefined
  ) {
    // Administrative lifecycle/name edits preserve the exact revision-bound
    // causal human. They must not silently re-authorize retained Rig,
    // Connection, or xAI authority under the manager performing the edit.
    update.clonePersonalResourceAuthorityFromRevision = input.existing.authorityRevision;
  }
  if (
    existingTarget &&
    (nextRunMode !== "existing_session" || nextTargetSessionId !== existingTarget)
  ) {
    await validateScheduledTaskTarget({
      db: input.db,
      sessionAuthorization: input.sessionAuthorization,
      authorizationSurface: input.authorizationSurface,
      grant: input.grant,
      targetSessionId: existingTarget,
      departingTarget: true,
      runMode: "existing_session",
      rigId: input.existing.rigId,
      agentConfig: input.existing.agentConfig,
    });
  }
  await validateScheduledTaskTarget({
    db: input.db,
    sessionAuthorization: input.sessionAuthorization,
    authorizationSurface: input.authorizationSurface,
    grant: input.grant,
    targetSessionId: nextTargetSessionId,
    runMode: nextRunMode,
    rigId: input.payload.rigId !== undefined ? input.payload.rigId : input.existing.rigId,
    agentConfig: update.agentConfig ?? input.existing.agentConfig,
  });
  if (
    !(
      materializedReusable &&
      nextAgentConfig.executionTarget === input.existing.agentConfig.executionTarget &&
      isDeepStrictEqual(nextAgentConfig.machineTarget, input.existing.agentConfig.machineTarget) &&
      nextAgentConfig.sandboxBackend === input.existing.agentConfig.sandboxBackend
    )
  ) {
    await validateScheduledTaskMachineTarget({
      settings: input.settings,
      db: input.db,
      grant: input.grant,
      runMode: nextRunMode,
      agentConfig: update.agentConfig ?? input.existing.agentConfig,
      savedSandboxBackend: input.existing.agentConfig.sandboxBackend,
      // A schedule nobody owns can't move onto someone's own machine; one it
      // already names stays as it is (its runs refuse it at admission).
      workspaceRun:
        input.existing.ownerSubjectId === null &&
        !isDeepStrictEqual(nextAgentConfig.machineTarget, input.existing.agentConfig.machineTarget),
    });
  }
  if (input.existing.ownerSubjectId === null) {
    // Changing or turning one back on drives runs nobody owns, and changing
    // what they do steers runs with the permissions frozen when it was made.
    const editKind = ownerlessEditKind(input.payload);
    if (input.existing.action.kind === "agent_turn" && editKind !== "label")
      await assertOwnerlessRunsWithinMemberAllowance(input.db, input.grant, "change");
    if (input.existing.action.kind === "agent_turn" && editKind === "steer")
      await assertOwnerlessEditWithinEditorPermissions(input.db, input.grant, input.existing);
    // Nor gain other options that need a person's own authority. Options it
    // already has stay, so an older ownerless schedule still saves.
    const priorRepositories = new Set(
      personalGitHubRepositoryResources(input.existing.agentConfig.resources ?? []).map(
        (resource) => JSON.stringify(resource),
      ),
    );
    assertScheduledTaskFitsWorkspaceRun({
      agentConfig: {
        resources: personalGitHubRepositoryResources(nextAgentConfig.resources ?? []).filter(
          (resource) => !priorRepositories.has(JSON.stringify(resource)),
        ),
        ...(nextAgentConfig.memoryScope === "user" &&
        input.existing.agentConfig.memoryScope !== "user"
          ? { memoryScope: "user" as const }
          : {}),
      },
      learningScope: input.payload.agentLearning?.scope,
    });
    if (nextTargetSessionId && nextTargetSessionId !== input.existing.targetSessionId) {
      const target = await getSession(input.db, input.grant.workspaceId, nextTargetSessionId);
      assertScheduledTaskFitsWorkspaceRun({
        agentConfig: target?.memoryScope === "user" ? { memoryScope: "user" } : {},
        privateChat: await scheduledTargetIsOnlyMe(input.db, input.grant.workspaceId, target),
      });
      if (
        input.existing.createdBy?.subjectId ===
        scheduledTaskWorkspaceRunSubjectId(input.existing.id)
      )
        assertWorkspaceRunTargetWithinCeiling(
          target,
          (
            await getScheduledTaskCreatorPolicy(
              input.db,
              input.grant.workspaceId,
              input.existing.id,
            )
          )?.firstPartyMcpPermissions ?? null,
        );
    }
    if (input.payload.rigId && input.payload.rigId !== input.existing.rigId) {
      const rig = await getRig(
        input.db,
        {
          accountId: input.grant.accountId,
          workspaceId: input.grant.workspaceId,
          subjectId: input.grant.subjectId,
        },
        input.payload.rigId,
      );
      assertWorkspaceRunResourceScope("rig", rig?.scope);
    }
  }
  if (
    input.payload.targetSessionId !== undefined ||
    input.existing.runMode === "existing_session" ||
    nextRunMode === "existing_session" ||
    (input.existing.runMode === "reusable_session" && nextRunMode !== "reusable_session")
  ) {
    update.targetSessionId = nextTargetSessionId;
  }
  if (replacesAgentChat) {
    // The next run starts the new chat; the task records the one it left.
    update.reusableSessionId = null;
    update.metadata = {
      ...(update.metadata ?? input.existing.metadata),
      [SCHEDULED_TASK_AGENT_CHAT_CHANGE_METADATA_KEY]: {
        sessionId: input.existing.reusableSessionId,
        agentId: input.existing.agentConfig.agentId ?? null,
        changedAt: new Date().toISOString(),
      },
    };
  }
  Object.assign(update, scheduledTaskAuthorityUpdateForGrant(input.grant, input.existing));
  // A schedule nobody owns carries no editor's (or their agent's)
  // linked-account authority, so revoking one person's link never stops it.
  const linkCapture =
    input.existing.ownerSubjectId === null
      ? undefined
      : prepareExternalLinkTaskAdmission(
          input.authorization,
          scheduledTaskInitiatorForGrant(input.grant).actor,
        );
  if (linkCapture) update.captureLinkAuthority = linkCapture;
  if (update.clonePersonalResourceAuthorityFromRevision !== undefined) {
    update.refreshPersonalResourceAuthority = false;
  }
  return update;
}

export async function requireScheduledTaskForApi(
  db: Database,
  workspaceId: string,
  taskId: string,
): Promise<ScheduledTask> {
  const task = await getScheduledTask(db, workspaceId, taskId);
  if (!task) {
    throw new HTTPException(404, { message: "scheduled task not found" });
  }
  return task;
}

export type ScheduledTaskRestoreState = {
  task: ScheduledTask;
  learning?: {
    context: KnowledgeContext;
    scope: "workspace" | "personal";
    settings: import("@opengeni/contracts").AgentLearningOverridePatch;
    expectedVersion: number;
  };
};

export async function restoreScheduledTask(
  db: Database,
  previous: ScheduledTaskRestoreState,
): Promise<ScheduledTask> {
  const { task } = previous;
  const restored = {
    name: task.name,
    status: task.status,
    schedule: task.schedule,
    runMode: task.runMode,
    overlapPolicy: task.overlapPolicy,
    action: task.action,
    agentConfig: task.agentConfig,
    ...(task.runMode === "existing_session"
      ? { targetSessionId: task.targetSessionId }
      : { reusableSessionId: task.reusableSessionId }),
    rigId: task.rigId,
    metadata: task.metadata,
    clonePersonalResourceAuthorityFromRevision: task.authorityRevision,
  };
  // The old payload is saved again, with the references it keeps; an item
  // one of them names may have been created since they were first saved.
  // Best effort: the payload was noted when it was first saved, and this runs
  // while undoing a failed edit, which must not fail over bookkeeping (for
  // example when the owner has left the workspace). The note runs in its own
  // savepoint, so a failure leaves this transaction usable.
  await noteSecretReferencesSaved(db, {
    accountId: task.accountId,
    workspaceId: task.workspaceId,
    subjectId: task.ownerSubjectId ?? task.createdBy.subjectId,
    value: restored,
  }).catch(() => undefined);
  return await updateScheduledTask(db, task.workspaceId, task.id, restored);
}

/**
 * Temporal could not be reached, or did not answer in time, while a saved task
 * was being brought in line. The external write's outcome is unknown; a later
 * sync from the saved row converges it either way.
 */
export class ScheduledTaskScheduleUnavailableError extends Error {
  constructor(cause: unknown) {
    super(errorMessage(cause), { cause });
    this.name = "ScheduledTaskScheduleUnavailableError";
  }
}

/**
 * The scheduler answered and refused the write for now (Temporal's
 * RESOURCE_EXHAUSTED: a rate, capacity or count limit). Nothing was applied,
 * so this is a definite rejection, not an unknown outcome: the write is
 * undone and the caller told, since a limit can refuse every later retry too.
 * The same write can succeed once the limit allows it.
 */
export class ScheduledTaskScheduleRefusedError extends Error {
  constructor(cause: unknown) {
    super(errorMessage(cause), { cause });
    this.name = "ScheduledTaskScheduleRefusedError";
  }
}

/**
 * The scheduler rejected this schedule as written: Temporal answered
 * INVALID_ARGUMENT, or the writer couldn't build the schedule (for example a
 * time zone this runtime's zone data doesn't know). Retrying the same write
 * is expected to fail the same way until the schedule changes, so it is
 * retried only rarely (a release may fix a fault on our side).
 */
export class ScheduledTaskScheduleRejectedError extends Error {
  /** The schedule itself can't be built (not Temporal's own refusal of the write). */
  readonly scheduleUnbuildable: boolean;
  constructor(cause: unknown, options: { scheduleUnbuildable?: boolean } = {}) {
    super(errorMessage(cause), { cause });
    this.name = "ScheduledTaskScheduleRejectedError";
    this.scheduleUnbuildable = options.scheduleUnbuildable ?? false;
  }
}

/**
 * Why a scheduled-task write could not be brought in line with Temporal:
 * - `scheduler_unavailable`: Temporal was unreachable and the retry could not
 *   be queued durably either.
 * - `scheduler_refused`: Temporal refused the write for now (a rate or
 *   capacity limit); retrying later can succeed.
 * - `scheduler_error`: Temporal (or the sync itself) answered with an error;
 *   repeating the same write is expected to fail the same way (always so
 *   for ScheduledTaskScheduleRejectedError).
 * - `storage_error`: the writer lock or its transaction commit failed.
 */
export type ScheduledTaskSyncFailureReason =
  | "scheduler_unavailable"
  | "scheduler_refused"
  | "scheduler_error"
  | "storage_error";

export class ScheduledTaskSyncError extends Error {
  readonly persistenceRestored: boolean;
  readonly reason: ScheduledTaskSyncFailureReason;

  constructor(
    cause: unknown,
    persistenceRestored: boolean,
    reason: ScheduledTaskSyncFailureReason = cause instanceof ScheduledTaskScheduleUnavailableError
      ? "scheduler_unavailable"
      : cause instanceof ScheduledTaskScheduleRefusedError
        ? "scheduler_refused"
        : "scheduler_error",
  ) {
    super(errorMessage(cause), { cause });
    this.name = "ScheduledTaskSyncError";
    this.persistenceRestored = persistenceRestored;
    this.reason = reason;
  }
}

/**
 * `synced`: Temporal holds the saved schedule. `pending`: Temporal was
 * unreachable, the saved write stands, and the lifecycle pump installs it from
 * the outbox once Temporal answers again. `failed`: a kept write the
 * scheduler rejected as written; it stands, unregistered, retried at once
 * when its schedule or status changes and otherwise only rarely.
 */
export type ScheduledTaskSyncResult = { schedule: "synced" | "pending" | "failed" };

/**
 * Keep a saved write when Temporal is only unreachable. The task row is the
 * desired state and the outbox pump rereads it, so the write needs no undo;
 * undoing it would turn a short scheduler outage into a lost request. Runs in
 * the synchronizer's locked transaction; a savepoint keeps a failed enqueue
 * from poisoning the compensation that follows it.
 *
 * A write that pauses the task is also kept when the scheduler refused it
 * for a limit (`keepRefused`): undoing it would set the task active again
 * and its schedule would keep firing while the scheduler throttles.
 *
 * Retries only the write's own entry (`registration`): a newer write has its
 * own entry, already due, and one already settled needs nothing more.
 */
async function deferUnavailableScheduleSync(
  db: Database,
  task: Pick<ScheduledTask, "id" | "workspaceId">,
  registration: string | null,
  error: unknown,
  keepRefused = false,
  keepAny = false,
): Promise<boolean> {
  if (!keepAny && !keptOnScheduleFailure(error, keepRefused)) return false;
  if (registration === null) return true;
  try {
    await db.transaction(async (tx) => {
      await requeueScheduledTaskScheduleReconciliation(tx, task.workspaceId, registration);
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * The reconciliation entry of this very save: read with the task in one
 * statement, and only while the task is still exactly as this save left it.
 * Every completion of the save's sync changes only this entry, so a result
 * for this save can never touch a newer write's entry. Null when a newer
 * write (or a delete) already landed, the entry is settled, or the read
 * failed: then this save has nothing of its own left to settle or park.
 */
async function ownScheduleRegistration(db: Database, saved: ScheduledTask): Promise<string | null> {
  const current = await getScheduledTaskForTemporalSync(db, saved.workspaceId, saved.id).catch(
    () => null,
  );
  if (!current || current.deleted || !isDeepStrictEqual(current.task, saved)) return null;
  return current.receiptId ?? null;
}

function keptOnScheduleFailure(error: unknown, keepRefused: boolean): boolean {
  return (
    error instanceof ScheduledTaskScheduleUnavailableError ||
    (keepRefused && error instanceof ScheduledTaskScheduleRefusedError)
  );
}

/**
 * One deletion lifecycle shared by HTTP and first-party MCP adapters. The
 * transaction detaches reclaimable task resources and persists the Temporal
 * cleanup obligation; best-effort processing only accelerates that durable
 * receipt.
 */
export async function deleteScheduledTaskLifecycle(input: {
  db: Database;
  workspaceId: string;
  taskId: string;
  subjectId: string;
  beforeDeleteCommit?: (tx: Database) => Promise<void>;
  processCleanupClaims?: (claims: readonly TemporalScheduleCleanupClaim[]) => Promise<void>;
}): Promise<{
  task: ScheduledTask;
  changed: boolean;
  cleanup: TemporalScheduleCleanupClaim | null;
}> {
  const result = await withWorkspaceSubjectRls(
    input.db,
    input.workspaceId,
    input.subjectId,
    async (tx) => {
      const task = await getScheduledTaskIncludingDeletedForUpdate(
        tx,
        input.workspaceId,
        input.taskId,
      );
      if (!task) throw new HTTPException(404, { message: "Scheduled task not found" });
      await input.beforeDeleteCommit?.(tx);
      const wasLive = task.deletedAt === null;
      const deletion = await deleteScheduledTask(tx, input.workspaceId, task.id);
      if (wasLive) await wakeScheduledTaskEventSubscriptions(tx, input.workspaceId, task.id);
      return { task, deletion };
    },
  );
  const { task, deletion } = result;
  const { cleanup, changed } = deletion;
  if (cleanup && input.processCleanupClaims) {
    await input.processCleanupClaims([cleanup]);
  }
  return { task, changed, cleanup };
}

export async function syncCreatedScheduledTask(input: {
  db: Database;
  workflowClient: SessionWorkflowClient;
  task: ScheduledTask;
  /**
   * Keep the saved task whatever the sync's failure, for the scheduler to
   * register from its registration entry (retried until it is), instead of
   * undoing it. For a task others may already have read (a guided setup's
   * one trigger): a task that was seen never disappears again except when
   * someone removes it. Its pending entry says it isn't registered yet.
   */
  keepOnFailure?: boolean | undefined;
}): Promise<ScheduledTaskSyncResult> {
  let schedule: ScheduledTaskSyncResult["schedule"] = "synced";
  // The registration entry committed with the row, read before the sync, so
  // an entry queued again later (a new id) is never settled or parked here.
  const registration = await ownScheduleRegistration(input.db, input.task);
  try {
    await input.workflowClient.syncScheduledTask({
      task: input.task,
      onFailure: async (db, error) => {
        if (await deferUnavailableScheduleSync(db, input.task, registration, error)) {
          schedule = "pending";
          return null;
        }
        if (input.keepOnFailure) {
          if (error instanceof ScheduledTaskScheduleRejectedError) {
            // Retrying every minute can't help: park the entry saved with the
            // row (retried rarely) so the task reads as failed until it is
            // registered, which a change to its schedule tries at once.
            // Should that fail, the entry stays due and the pump parks it.
            const parked =
              registration !== null &&
              (await db
                .transaction((tx) =>
                  parkScheduledTaskScheduleReconciliation(tx, input.task.workspaceId, registration),
                )
                .catch(() => false));
            schedule = parked ? "failed" : "pending";
            return null;
          }
          // Never undone: its own entry is retried. A null result is never
          // acknowledged by the synchronizer, so the entry saved with the row
          // stays even when this retry can't be queued.
          if (await deferUnavailableScheduleSync(db, input.task, registration, error, true, true)) {
            schedule = "pending";
            return null;
          }
          return new ScheduledTaskSyncError(error, false);
        }
        let persistenceRestored = true;
        try {
          // The synchronizer keeps its lock through compensation and commit.
          // A savepoint also rolls back a failed compensation independently.
          await db.transaction(async (tx) => {
            await requireUnchangedScheduledTaskForCompensation(tx, input.task);
            await deleteScheduledTask(tx, input.task.workspaceId, input.task.id);
            // The deletion's own cleanup removes any external schedule.
            await discardScheduledTaskScheduleReconciliation(
              tx,
              input.task.workspaceId,
              input.task.id,
            );
          });
        } catch {
          persistenceRestored = false;
        }
        return new ScheduledTaskSyncError(error, persistenceRestored);
      },
    });
  } catch (error) {
    if (error instanceof ScheduledTaskSyncError) throw error;
    // Lock admission or transaction commit failed. No committed restoration
    // was acknowledged; never compensate outside the synchronizer's lock.
    // The registration entry stays, so the pump still registers the saved task.
    throw new ScheduledTaskSyncError(error, false, "storage_error");
  }
  // Registered: settle the entry. If this fails, the pump syncs once more.
  if (schedule === "synced" && registration !== null)
    await acknowledgeScheduledTaskScheduleReconciliation(
      input.db,
      input.task.workspaceId,
      registration,
    ).catch(() => undefined);
  return { schedule };
}

async function requireUnchangedScheduledTaskForCompensation(
  db: Database,
  expected: ScheduledTask,
): Promise<void> {
  const current = await getScheduledTaskIncludingDeletedForUpdate(
    db,
    expected.workspaceId,
    expected.id,
  );
  if (!current) throw new ScheduledTaskHeadChangedError();
  const { deletedAt, ...task } = current;
  // The execution digest excludes names and lifecycle state. Compare the full
  // saved row under its write lock so a late sync failure cannot undo a newer
  // edit, pause, materialization or authority revision.
  if (deletedAt !== null || !isDeepStrictEqual(task, expected))
    throw new ScheduledTaskHeadChangedError();
}

export async function syncUpdatedScheduledTask(input: {
  db: Database;
  workflowClient: SessionWorkflowClient;
  previous: ScheduledTaskRestoreState;
  task: ScheduledTask;
}): Promise<ScheduledTaskSyncResult> {
  let schedule: ScheduledTaskSyncResult["schedule"] = "synced";
  // A pause only stops work, and fires check the saved status, so the saved
  // pause already stops runs. Undoing it would resume a schedule its owner,
  // an admin or an agent turned off. Anything that starts or widens runs is
  // still undone on a refusal.
  const pauses = input.previous.task.status !== "paused" && input.task.status === "paused";
  // A change that leaves the schedule and status as they were (a rename, a
  // new prompt) can't have made the saved schedule unbuildable: it already
  // was, so the change stands, and the schedule stays parked as failed until
  // it's fixed. Temporal's own refusal of such a change is still undone.
  const scheduleKept =
    isDeepStrictEqual(input.previous.task.schedule, input.task.schedule) &&
    input.previous.task.status === input.task.status;
  // This save's own entry: every completion below changes only it.
  const registration = await ownScheduleRegistration(input.db, input.task);
  try {
    await input.workflowClient.syncScheduledTask({
      task: input.task,
      onFailure: async (db, error) => {
        if (await deferUnavailableScheduleSync(db, input.task, registration, error, pauses)) {
          schedule = "pending";
          return null;
        }
        if (
          error instanceof ScheduledTaskScheduleRejectedError &&
          (pauses || (scheduleKept && error.scheduleUnbuildable))
        ) {
          // A newer write landed since this save (its own entry is due) or
          // the entry is settled: this change stands, and the newer state
          // is judged on its own.
          if (registration === null) {
            schedule = "pending";
            return null;
          }
          const parked = await db
            .transaction((tx) =>
              parkScheduledTaskScheduleReconciliation(tx, input.task.workspaceId, registration),
            )
            .catch(() => null);
          if (parked !== null) {
            schedule = parked ? "failed" : "pending";
            return null;
          }
        }
        // The retry could not be queued, but the saved pause already stops
        // runs: answer the pause as done, with the scheduler still behind it,
        // rather than as a failure the caller would show as not paused.
        if (
          pauses &&
          (keptOnScheduleFailure(error, true) ||
            error instanceof ScheduledTaskScheduleRejectedError)
        ) {
          schedule = "pending";
          return null;
        }
        let persistenceRestored = true;
        try {
          await db.transaction(async (tx) => {
            const learning = input.previous.learning;
            // Compensate only our exact settings version, while the updated task
            // still names that owner scope. A concurrent edit is never overwritten.
            if (learning)
              await saveAgentLearningSettings(tx, learning.context, {
                scope: learning.scope,
                source: { kind: "scheduled_task", id: input.task.id },
                operationId: crypto.randomUUID(),
                expectedVersion: learning.expectedVersion,
                settings: {
                  knowledge: "inherit",
                  instructions: "inherit",
                  skills: "inherit",
                  ...learning.settings,
                },
              });
            // Keep the learning-owner → task lock order used by ordinary edits.
            // Any learning compensation above rolls back with a stale task head.
            await requireUnchangedScheduledTaskForCompensation(tx, input.task);
            await restoreScheduledTask(tx, input.previous);
          });
        } catch {
          persistenceRestored = false;
        }
        return new ScheduledTaskSyncError(error, persistenceRestored);
      },
    });
  } catch (error) {
    if (error instanceof ScheduledTaskSyncError) throw error;
    throw new ScheduledTaskSyncError(error, false, "storage_error");
  }
  return { schedule };
}

export function scheduledTaskTemporalScheduleId(taskId: string): string {
  return `scheduled-task-${taskId}`;
}

/**
 * Stable token that identifies a single logical manual trigger. A client that
 * retries a `/trigger` POST (network blip, lambda re-invocation) passes the
 * SAME token so the retry is idempotent — one usage charge, one workflow run.
 * When the client supplies nothing we mint one UUID PER REQUEST and reuse it
 * for both the idempotency key and the workflowId, so a single request stays
 * internally consistent while two genuinely-distinct manual triggers (no token,
 * fired a second apart) still each get their own run. The token is sanitized to
 * the Temporal workflow-id-safe charset so a client value cannot smuggle a
 * collision into a different task's id space.
 */
export function scheduledTaskTriggerToken(clientTriggerId?: string | null): string {
  const trimmed = (clientTriggerId ?? "").trim();
  if (!trimmed) {
    return crypto.randomUUID();
  }
  const safe = trimmed.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 128);
  // A value that sanitizes to empty (only disallowed chars) is unusable as a
  // stable id; fall back to a fresh token rather than collapse to a constant.
  return safe.length > 0 ? safe : crypto.randomUUID();
}

/**
 * Deterministic Temporal workflow id for a manual trigger. Derived purely from
 * the task id and the stable trigger token, so a retry with the same token maps
 * to the same id and `workflowIdReusePolicy: "REJECT_DUPLICATE"` collapses the
 * second start into a no-op instead of spawning a second run.
 */
export function manualScheduledTaskTriggerWorkflowId(taskId: string, triggerToken: string): string {
  return `scheduled-task-${taskId}-manual-${triggerToken}`;
}

/**
 * Deterministic usage idempotency key for a manual trigger's agent_run.created
 * charge. Shares the stable trigger token with the workflow id so the charge
 * and the run dedupe together under retry.
 */
export function manualScheduledTaskTriggerUsageKey(
  workspaceId: string,
  taskId: string,
  triggerToken: string,
): string {
  return `agent_run.created:scheduled-trigger:${workspaceId}:${taskId}:${triggerToken}`;
}

async function validateScheduledTaskAgentConfig(input: {
  settings: Settings;
  db: Database;
  objectStorage: ObjectStorageDependency;
  grant: AccessGrant;
  authorization?: AccessGrantAuthorization;
  payload: {
    agentConfig: ScheduledTaskAgentConfig;
    runMode?: string;
    targetSessionId?: string | null | undefined;
  };
  workspaceId: string;
  toolsProvided?: boolean;
  /** Only an already materialized reusable chat may retain unused creation defaults. */
  retainedCreationConfig?: ScheduledTaskAgentConfig;
  /** Whether the schedule being edited already has `agent.readChats`. */
  existingReadChats?: boolean;
  /**
   * The connector policy the schedule already follows. An edit that does not
   * name a policy keeps it, so replacing the configuration (for example with
   * the tools a read returned) never turns the defaults into a fixed list.
   */
  existingToolPolicy?: ScheduledTaskAgentConfig["toolPolicy"];
  /** Asks GitHub as the person in All my repositories; tests replace it. */
  githubPersonalFetch?: typeof fetch | undefined;
  /** A new schedule that runs as the workspace: no person's capability connectors. */
  workspaceRun?: boolean | undefined;
}): Promise<ScheduledTaskAgentConfig> {
  const existingChat = input.payload.runMode === "existing_session";
  if (existingChat)
    input = {
      ...input,
      payload: {
        ...input.payload,
        agentConfig: scheduledSessionMessageConfig(input.payload.agentConfig),
      },
      toolsProvided: true,
    };
  const unchangedCreationField = (key: keyof ScheduledTaskAgentConfig) =>
    input.retainedCreationConfig !== undefined &&
    isDeepStrictEqual(input.payload.agentConfig[key], input.retainedCreationConfig[key]);
  const actor = scheduledTaskInitiatorForGrant(input.grant).actor;
  const parent =
    actor && !existingChat ? await getSession(input.db, input.workspaceId, actor.sessionId) : null;
  if (!existingChat && actor && (!parent || parent.accountId !== input.grant.accountId)) {
    throw new HTTPException(403, {
      message: "Scheduled Skill selection requires the creating agent's session",
    });
  }
  const scheduledAgent = existingChat ? undefined : input.payload.agentConfig.agent;
  if (scheduledAgent?.readChats) {
    // An agent may keep a person's choice when it edits their schedule, never make it.
    if (actor && !input.existingReadChats) {
      throw new HTTPException(422, {
        message: "agent.readChats is set by a person or the app that manages the agent",
      });
    }
    // Refuse now what every run would refuse.
    resolveSessionAgentConfigForCreate({
      settings: input.settings,
      creator: "scheduled",
      request: scheduledAgent,
      instructions: undefined,
      workspaceSettings: (await requireWorkspace(input.db, input.workspaceId)).settings,
      parent: null,
      goal: input.payload.agentConfig.goal !== undefined,
    });
  }
  let bundledSkillIds: ScheduledTaskAgentConfig["bundledSkillIds"];
  try {
    bundledSkillIds = existingChat
      ? undefined
      : unchangedCreationField("bundledSkillIds")
        ? input.payload.agentConfig.bundledSkillIds
        : resolveBundledSkillSelection(
            input.payload.agentConfig.bundledSkillIds,
            parent?.bundledSkillIds,
          );
  } catch (error) {
    throw new HTTPException(422, {
      message: error instanceof Error ? error.message : "Invalid bundled Skill selection",
    });
  }
  // Reject a curated-out model before touching the DB: a scheduled task is a
  // session the worker runs later, so it must pass the same allow-list as the
  // session choke points (a `scheduled_tasks:manage` holder could otherwise set
  // a model the host does not expose). An omitted model inherits the host
  // default downstream, which is always configured.
  const model = unchangedCreationField("model")
    ? input.payload.agentConfig.model
    : canonicalConfiguredModel(input.settings, input.payload.agentConfig.model);
  // Same policy vetting as the session choke points; an omitted model flows
  // through session creation later, where the effective default is vetted.
  if (!unchangedCreationField("model"))
    await assertWorkspaceModelPolicyAllows(input.db, input.settings, input.workspaceId, model);
  // An agent may name a repository as the person with just uri, ref and
  // connectionType; its own turn's Your GitHub delegation fills in the rest.
  const resources = normalizeResources(
    await resolveAgentPersonalGitHubRepositoryResources({
      grant: input.grant,
      workspaceId: input.workspaceId,
      settings: input.settings,
      resources: input.payload.agentConfig.resources ?? [],
      services: agentPersonalGitHubRepositoryServices({
        db: input.db,
        settings: input.settings,
        workspaceId: input.workspaceId,
        accountId: input.grant.accountId,
        githubPersonalFetch: input.githubPersonalFetch,
      }),
    }),
  );
  const runtimeSettings = await settingsWithEnabledCapabilityMcpServers(
    input.db,
    input.workspaceId,
    input.settings,
    input.workspaceRun ? {} : { subjectId: input.grant.subjectId },
  );
  const retainTools = unchangedCreationField("tools");
  const requestedTools = retainTools
    ? input.payload.agentConfig.tools
    : // Tools may name the servers the task attaches to each chat it starts, as
      // a session create's may; those servers are validated below.
      validateToolRefs(
        input.payload.agentConfig.tools ?? [],
        settingsWithSessionMcpServerInputs(
          runtimeSettings,
          input.payload.agentConfig.mcpServers ?? [],
        ),
      );
  const workspace = await requireWorkspace(input.db, input.workspaceId);
  if (
    parent?.tenancy?.visibility === "private" &&
    workspace.kind !== "personal" &&
    input.payload.runMode !== "existing_session" &&
    !input.payload.targetSessionId
  ) {
    throw new HTTPException(422, {
      message:
        "Schedule this private chat as the existing-session target, or create the task in your Personal workspace.",
    });
  }
  const workspaceSessionToolDefaults = resolveWorkspaceSessionToolDefaults(workspace.settings);
  // A schedule that starts its own session and whose creator did not choose
  // tools follows the workspace's default connectors at each run, exactly
  // like a new chat: nothing about the defaults is copied into the schedule,
  // so a connector the workspace adds later reaches its next run. A request
  // may also say so explicitly (`toolPolicy`), with the defaults a person
  // turned off; its `tools` are then added on top. An edit keeps the policy
  // the schedule already follows. Only a new schedule created with a list of
  // tools and no policy gets exactly that list.
  const toolPolicy = existingChat
    ? undefined
    : (input.payload.agentConfig.toolPolicy ??
      input.existingToolPolicy ??
      (retainTools || (input.toolsProvided ?? true)
        ? undefined
        : { mode: "workspace_default" as const, excludedMcpServerIds: [] }));
  const tools = requestedTools;
  const prompt = input.payload.agentConfig.prompt.trim();
  if (!prompt) {
    throw new HTTPException(422, { message: "scheduled task prompt is required" });
  }
  if (hasReservedOpenGeniSlackBotSessionMetadata(input.payload.agentConfig.metadata)) {
    throw new HTTPException(422, {
      message: `${OPENGENI_SLACK_BOT_SESSION_METADATA_KEY} is reserved for scheduler routing`,
    });
  }
  await validateGitHubRepositorySelection(input.db, input.workspaceId, resources);
  if (resources.some((resource) => resource.kind === "file") && !input.objectStorage) {
    throw new HTTPException(503, { message: "object storage is not configured" });
  }
  const fileActor =
    resources.some((resource) => resource.kind === "file") &&
    hasPermission(input.grant.permissions, "files:read")
      ? input.authorization
        ? await fileOwnerContextForAccess({ db: input.db }, input.authorization, "files:read")
        : input.grant.principalKind === "agent_attempt"
          ? await fileOwnerContextForAgent({ db: input.db }, input.grant, "files:read")
          : { subjectId: input.grant.subjectId, privateFileOwnerSubjectId: null }
      : { subjectId: input.grant.subjectId, privateFileOwnerSubjectId: null };
  await withSessionRlsActorContext(fileActor, async () => {
    const target =
      input.payload.targetSessionId && input.payload.runMode !== "new_session_per_run"
        ? await getSessionAuthorityProjection(
            input.db,
            input.workspaceId,
            input.payload.targetSessionId,
          )
        : null;
    const privateDestination =
      (target?.visibility === "user_private" &&
        target.ownerSubjectId === fileActor.privateFileOwnerSubjectId) ||
      (target?.memoryScope === "user" &&
        target.scopeSubjectId === fileActor.privateFileOwnerSubjectId);
    await validateFileResources(
      input.db,
      input.grant.accountId,
      input.workspaceId,
      input.grant.subjectId,
      resources,
      {
        ...fileActor,
        privateFileOwnerSubjectId: privateDestination
          ? (fileActor.privateFileOwnerSubjectId ?? null)
          : null,
      },
    );
  });
  if (input.payload.agentConfig.slackBotConnectionId) {
    await validateOpenGeniSlackBotConnectionSelection(
      input.db,
      input.grant,
      input.workspaceId,
      input.payload.agentConfig.slackBotConnectionId,
    );
  }
  const requestedMaxDepth = input.payload.agentConfig.maxNestedAgentDepth;
  // Servers attached to each chat the task starts pass the same checks as a
  // session-create attach. They carry no static headers.
  const mcpServers = input.payload.agentConfig.mcpServers;
  if (mcpServers?.length && !unchangedCreationField("mcpServers")) {
    validateSessionMcpServersForCreate(runtimeSettings, input.grant, mcpServers);
    for (const server of mcpServers) {
      await assertMcpCredentialContentFlowAllowed(input.db, {
        target: { accountId: input.grant.accountId, workspaceId: input.workspaceId },
        url: server.url,
      });
    }
  }
  if (requestedMaxDepth !== undefined && !unchangedCreationField("maxNestedAgentDepth")) {
    const workspaceMaxDepth = workspace.settings.maxNestedAgentDepth;
    const deploymentPolicy = await getNestedAgentDepthDeploymentPolicy(input.db);
    const inheritedMaxDepth =
      typeof workspaceMaxDepth === "number"
        ? workspaceMaxDepth
        : deploymentPolicy.maxNestedAgentDepth;
    if (
      requestedMaxDepth > inheritedMaxDepth &&
      !hasPermission(input.grant.permissions, "workspace:admin")
    ) {
      throw new HTTPException(403, {
        message: `scheduled task maxNestedAgentDepth ${requestedMaxDepth} exceeds inherited limit ${inheritedMaxDepth}; only a workspace admin can raise it`,
      });
    }
  }
  const { toolPolicy: _requestedToolPolicy, ...requestedConfig } = input.payload.agentConfig;
  // Inline Skills are validated like a session create's and stored normalized.
  let skills: ScheduledTaskAgentConfig["skills"];
  if (requestedConfig.skills !== undefined) {
    const parsed = SessionSkills.safeParse(requestedConfig.skills);
    if (!parsed.success) {
      throw new HTTPException(422, {
        message: `agentConfig.skills is invalid: ${parsed.error.issues[0]?.message ?? "invalid Skill"}`,
      });
    }
    skills = parsed.data;
  }
  const validated = {
    ...requestedConfig,
    ...(skills !== undefined ? { skills } : {}),
    ...(bundledSkillIds !== undefined ? { bundledSkillIds } : {}),
    ...(model === undefined || model === null ? {} : { model }),
    prompt,
    resources,
    tools,
    ...(toolPolicy ? { toolPolicy } : {}),
  };
  // Incident preflight names the connectors it needs; judge it on what a run
  // would get now, including the defaults the schedule follows.
  validateIncidentTelemetryPreflightSelection(input.settings, {
    ...validated,
    tools: scheduledTaskRunTools({
      agentConfig: validated,
      settings: input.settings,
      runtimeSettings,
      workspaceDefaults: workspaceSessionToolDefaults,
    }),
  });
  return existingChat ? scheduledSessionMessageConfig(validated) : validated;
}

/**
 * Static incident-telemetry admission validates only already-selected task
 * authority. It never discovers a resource, reads a variable value, probes a
 * provider, or treats ambient worker credentials as responder capability.
 * Mutable rig/variable-set metadata is revalidated again at dispatch.
 */
export function validateIncidentTelemetryPreflightSelection(
  settings: FirstPartyMcpToolPolicySettings,
  agentConfig: ScheduledTaskAgentConfig,
): void {
  const executionClass = agentConfig.executionClass;
  const preflight = agentConfig.incidentTelemetryPreflight;
  if (executionClass === undefined && preflight === undefined) return;
  if (executionClass !== "incident_telemetry" || !preflight) {
    throw new HTTPException(422, {
      message:
        "executionClass=incident_telemetry and incidentTelemetryPreflight must be configured together",
    });
  }

  for (const required of preflight.requiredResources) {
    if (!agentConfig.resources.some((selected) => isDeepStrictEqual(selected, required))) {
      throw new HTTPException(422, {
        message: "incidentTelemetryPreflight.requiredResources must be exact selected resources",
      });
    }
  }

  const selectedMcpServerIds = new Set(agentConfig.tools.map((tool) => tool.id));
  // Scheduled dispatch always attaches the first-party Opengeni MCP server.
  selectedMcpServerIds.add("opengeni");
  if (preflight.requiredMcpServerIds.some((id) => !selectedMcpServerIds.has(id))) {
    throw new HTTPException(422, {
      message: "incidentTelemetryPreflight.requiredMcpServerIds must be exact selected MCP servers",
    });
  }

  const selectedFirstPartyTools = new Set(resolveFirstPartyMcpToolPolicy(settings).default);
  if (preflight.requiredFirstPartyMcpTools.some((tool) => !selectedFirstPartyTools.has(tool))) {
    throw new HTTPException(422, {
      message:
        "incidentTelemetryPreflight.requiredFirstPartyMcpTools must be present in the selected first-party tool policy",
    });
  }

  const selectedFirstPartyPermissions = new Set<Permission>(DEFAULT_FIRST_PARTY_MCP_PERMISSIONS);
  if (
    (preflight.requiredFirstPartyMcpPermissions ?? []).some(
      (permission) => !selectedFirstPartyPermissions.has(permission),
    )
  ) {
    throw new HTTPException(422, {
      message:
        "incidentTelemetryPreflight.requiredFirstPartyMcpPermissions must be present in the scheduled responder permission policy",
    });
  }

  const route = preflight.dataSource.route;
  if (route.kind === "mcp" && !selectedMcpServerIds.has(route.serverId)) {
    throw new HTTPException(422, {
      message: "incidentTelemetryPreflight.dataSource.route must use a selected MCP server",
    });
  }
  if (route.kind === "first_party" && !selectedFirstPartyTools.has(route.tool)) {
    throw new HTTPException(422, {
      message: "incidentTelemetryPreflight.dataSource.route must use a selected first-party tool",
    });
  }
  if (route.kind === "vault") {
    const declaredVaults = new Set(preflight.requiredVaultNames);
    const declaredSecrets = new Set(preflight.requiredSecretNames);
    if (
      !declaredVaults.has(route.vaultName) ||
      route.secretNames.some((name) => !declaredSecrets.has(name))
    ) {
      throw new HTTPException(422, {
        message:
          "incidentTelemetryPreflight.dataSource.route vault metadata must be declared as required",
      });
    }
  }
  if (route.kind === "rig_credential_hook") {
    if (!preflight.requiredRig?.credentialHookIds.includes(route.credentialHookId)) {
      throw new HTTPException(422, {
        message:
          "incidentTelemetryPreflight.dataSource.route rig hook must be declared as required",
      });
    }
  }
}

/** The schedule as it is saved, or a 422 for one the scheduler would refuse. */
function scheduledTaskScheduleAsSaved(
  schedule: ScheduledTask["schedule"],
): ScheduledTask["schedule"] {
  if (schedule.type === "calendar") {
    // Refused here, with the scheduler's own check, rather than saved and
    // then never registered.
    const problem = scheduledTaskTimeZoneProblem(schedule.timeZone);
    if (problem) throw new HTTPException(422, { message: problem });
    const timeZone = scheduledTaskTimeZoneName(schedule.timeZone);
    return timeZone === schedule.timeZone ? schedule : { ...schedule, timeZone };
  }
  if (schedule.type !== "interval" || !schedule.startAt || !schedule.endAt) {
    return schedule;
  }
  if (new Date(schedule.startAt).getTime() >= new Date(schedule.endAt).getTime()) {
    throw new HTTPException(422, { message: "interval schedule endAt must be after startAt" });
  }
  return schedule;
}

function trimmedScheduledTaskName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) {
    throw new HTTPException(422, { message: "scheduled task name is required" });
  }
  return trimmed;
}

/**
 * An automation that starts chats with an agent (its "Starts when"): the
 * agent must be one of this workspace's that the task's owner can use, and an
 * automation that posts into an existing chat must use a chat bound to that
 * agent (the chat itself is checked as the owner's by the target check).
 * Checked again when each run binds.
 */
async function validateScheduledTaskAgent(
  db: Database,
  input: {
    grant: AccessGrant;
    agentId: string | undefined;
    runMode: ScheduledTask["runMode"];
    /** The chat an existing-chat automation posts into. */
    targetSession: Pick<Session, "agentId"> | null;
    ownerSubjectId: string | null;
    privateTask: boolean;
  },
): Promise<void> {
  if (!input.agentId) return;
  // A chat's agent never changes, so an existing chat must already be the
  // agent's. A reusable chat is started with the agent and replaced when the
  // automation's agent changes.
  if (input.runMode === "existing_session" && input.targetSession?.agentId !== input.agentId) {
    throw new HTTPException(422, {
      message: "That chat isn't with this agent. Choose one of the agent's chats.",
    });
  }
  const agent = await getAgent(
    db,
    { accountId: input.grant.accountId, workspaceId: input.grant.workspaceId },
    input.agentId,
  );
  const usable =
    agent !== null &&
    (agent.visibility === "workspace" ||
      (input.ownerSubjectId !== null && agent.ownerSubjectId === input.ownerSubjectId));
  if (!usable) {
    throw new HTTPException(422, { message: "That agent is not available in this workspace." });
  }
  if (agent.visibility === "private" && !input.privateTask) {
    throw new HTTPException(422, {
      message: "This agent is Only me, so its automations are Only me too.",
    });
  }
}
