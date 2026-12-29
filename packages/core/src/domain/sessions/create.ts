import {
  codeSearchDeploymentPolicy,
  deploymentUnavailableFirstPartyMcpTools,
  resolveTurnExecutionPolicyV1,
  sandboxBackendServed,
  unservedSandboxBackendMessage,
} from "@opengeni/config";
import {
  type AccessGrant,
  type AgentConfigCreator,
  type BillingOrigin,
  CreateSessionRequest,
  type CreateSessionResponse,
  type FirstPartyMcpToolName,
  ModelUnavailableError,
  OPENGENI_SLACK_BOT_SESSION_METADATA_KEY,
  type Session,
  type SessionMcpApprovalPolicy,
  type SessionSkill,
  SessionSkills,
  SessionSpawnDenial,
  type SessionTurnSurface,
  type ToolRef,
  VAULT_POLICY_ALL,
  type VaultPolicy,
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
  getChannel,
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
  listEnabledMcpCapabilityServers,
  listInstalledPortableSkills,
  listSessionMcpServersForChildInheritance,
  recordTurnAppActionGrant,
  requireWorkspace,
  resolveMcpApprovalRecommendation,
  teamsOrganizationAgentIdFromSubject,
  withSessionRlsActorContext,
  withWorkspaceSessionActivityRls,
} from "@opengeni/db";
import { HTTPException } from "hono/http-exception";
import {
  type AccessGrantAuthorization,
  authorizationHoldsOrganizationPermission,
  hasPermission,
  requirePermission,
} from "../../access";
import { resolveTurnAppActionGrant } from "../../app-action-turn-grant";
import { sessionAccessDefaultPerson } from "../../session-access-default";
import { externalContinuationCommitAuthorizer } from "../../application/external-continuation";
import { prepareExternalLinkTurnAdmission } from "../../application/external-link-work-admission";
import { requirePersonalWorkspaceOpenToNewWork } from "../../application/organization-privacy";
import { requireManagedHumanPrivateSessionCreate } from "../../application/session-tenancy";
import { authorizeTeamsConversationAdmission } from "../../application/teams-private-session";
import { resolveTurnBillingOrigin } from "../../billing-origin";
import { requireLimit } from "../../billing/limits";
import {
  admissibleWorkspaceModel,
  assertReasoningEffortOffered,
  fitInheritedReasoningEffort,
  resolveCallerWorkspaceModelSelections,
  resolveDefaultSessionModel,
} from "../../default-session-model";
import type { ApiRouteDeps } from "../../dependencies";
import { withDeveloperSetupCredentialRestriction } from "../../developer-setup-credential-ceiling";
import { isWorkspaceCustomModelId } from "../../model-catalog";
import {
  SessionAuthorizationDeniedError,
  requireLiveAgentAttemptAuthorization,
  requireSessionAuthorization,
} from "../../session-authorization";
import { requireSessionUsageLimitAllows } from "../../session-usage-limits";
import { sessionCreationMetadata } from "../../site-session-origin";
import { resolveTurnSurface } from "../../turn-surface";
import {
  newSessionKnowledgeSearchTools,
  newSessionOpeningTools,
  resolveSessionAgentConfigForCreate,
} from "../agent-config-resolution";
import {
  agentPersonalGitHubRepositoryServices,
  resolveAgentPersonalGitHubRepositoryResources,
} from "../agent-personal-github-resources";
import { settingsWithEnabledCapabilityMcpServers } from "../capabilities/runtime-servers";
import { reportOmittedConnectionAccounts } from "../connections-needing-reconnect";
import { externalCreationMetadata } from "../external-creation-attribution";
import {
  fileOwnerContextForAccess,
  fileOwnerContextForAgent,
  inProcessFileOwnerContext,
} from "../file-owner";
import { assertMcpCredentialContentFlowAllowed } from "../mcp-credential-content-flow";
import { resolveMemberExecutionDefault } from "../member-execution-defaults";
import { messageNamedRepositoryResources } from "../message-named-repositories";
import { type PreparedOrgAgentSessionCreate, prepareOrgAgentSessionCreate } from "../org-agents";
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
  normalizeResources,
  personalGitHubRepositoryResources,
  validateFileResources,
  validateGitHubRepositorySelection,
  validateToolRefs,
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
import { prepareCreateCommitHook, resolveCreationUsageLimit } from "./create/commit";
import { resolveSessionSandbox } from "./create/sandbox";
import {
  resolveFirstPartyPermissions,
  resolveFirstPartyTools,
  resolveSessionToolSelection,
} from "./create/tools";
import { withFirstPartyTools } from "./first-party-tools";
import {
  type FrozenCreationInitiator,
  creationInitiatorForGrant,
  initiatingHumanForAllowance,
} from "./initiator";
import {
  settingsWithSessionMcpServerConfigs,
  validateInheritedSessionMcpServersForCreate,
  validateSessionMcpServersForCreate,
} from "./mcp-servers";
import {
  assertWorkspaceModelPolicyAllows,
  canonicalConfiguredModel,
  requiresAcceptedSubscriptionFunding,
  resolveWorkspaceModelBoundarySettings,
} from "./model-policy";
import type { CreateSessionOutcome, CreateSessionRequestOutcome } from "./outcomes";
import { requireAtomicPersonalResourceAttachment } from "./request-values";
import { SessionSpawnDeniedError } from "./spawn-denial";
import { createAndStartSessionWithOutcome, scheduleSessionStartPostCommit } from "./start";
import { withSessionCreateUsageRecording } from "./usage";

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
  /**
   * Runs in the transaction that queues the first turn; if it throws, the chat
   * isn't started. Trusted entry points only.
   */
  onFirstTurn?: (tx: Database, turn: { sessionId: string; turnId: string }) => Promise<void>;
};

/** Vault IDs are compared as lowercase text in SQL. */
function lowercaseVaultPolicy(policy: VaultPolicy): VaultPolicy {
  return policy.mode === "all"
    ? { mode: "all" }
    : { mode: "selected", vaultIds: [...new Set(policy.vaultIds.map((id) => id.toLowerCase()))] };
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
  const initialAppActionGrant = await resolveTurnAppActionGrant(unresolvedDeps, {
    grant,
    authorization,
    workspaceId,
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
  // A keyed repair keeps what its shell already accepted.
  if (retainedKeyedShellModel === null)
    assertReasoningEffortOffered(settings, model, payload.reasoningEffort);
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
      // A child that only inherits its parent's repositories starts as the
      // parent's own turn runs: without Git for those it can't use.
      unusablePersonalRepositories:
        parentSession &&
        !hasOwnProperty(rawPayload, "resources") &&
        personalGitHubRepositoryResources(resources).length ===
          personalGitHubRepositoryResources(submittedResources).length
          ? "omit"
          : "reject",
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
    accessDefaultPerson: parentSessionId ? null : sessionAccessDefaultPerson(grant, authorization),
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
              await requestOptions.onFirstTurn?.(tx, { sessionId, turnId });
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
