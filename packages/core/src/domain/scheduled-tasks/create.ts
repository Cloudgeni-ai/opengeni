import {
  type Settings,
  resolveFirstPartyMcpToolPolicy,
  resolveSessionFirstPartyMcpTools,
} from "@opengeni/config";
import {
  type AccessGrant,
  type ClaudeProviderAccountAuthoritySnapshotV1,
  type CreateScheduledTaskRequest as CreateScheduledTaskPayload,
  DEFAULT_FIRST_PARTY_MCP_PERMISSIONS,
  type FirstPartyMcpToolName,
  type Permission,
  type ScheduledTask,
  type ScheduledTaskAgentConfig,
  type ScheduledTaskAgentConfigInput,
  type Session,
  SessionAgentAccess,
  type SessionAuthorizationPort,
  type SessionAuthorizationSurface,
  SessionMemoryScope,
  SessionScopeSubjectId,
  WORKSPACE_XAI_PROVIDER_ACCOUNT_AUTHORITY_SNAPSHOT_V1,
  type XaiProviderAccountAuthoritySnapshotV1,
  mergeResourceRefs,
  readTurnExecutionPolicyV1,
  resolveWorkspaceSessionToolDefaults,
} from "@opengeni/contracts";
import { KNOWLEDGE_SOURCE_SYNC_RETIRED_MESSAGE } from "@opengeni/contracts/knowledge-source-sync-retirement";
import {
  type Database,
  type ScheduledTaskCreatorPolicy,
  type SessionCommandActor,
  createScheduledTask,
  getRig,
  getSession,
  getSessionTurnClaudeProviderAccountAuthoritySnapshot,
  getSessionTurnForAttempt,
  getSessionTurnXaiProviderAccountAuthoritySnapshot,
  getWorkspaceDefaultRigId,
  requireWorkspace,
  saveAgentLearningSettings,
} from "@opengeni/db";
import { HTTPException } from "hono/http-exception";
import {
  type AccessGrantAuthorization,
  hasPermission,
  isDeveloperSetupAuthorization,
  isDeveloperSetupGrant,
  requireAgentOrganizationPermissionsHeld,
  permissionsToHandOn,
  requireExplicitPermissionDelegation,
} from "../../access";
import { prepareExternalLinkTaskAdmission } from "../../application/external-link-work-admission";
import { requirePersonalWorkspaceOpenToNewWork } from "../../application/organization-privacy";
import { resolveTurnBillingOrigin } from "../../billing-origin";
import { assertReasoningEffortOffered } from "../../default-session-model";
import type { ObjectStorageDependency } from "../../dependencies";
import { currentSiteSessionOrigin, withSiteOriginMetadata } from "../../site-session-origin";
import { settingsWithEnabledCapabilityMcpServers } from "../capabilities/runtime-servers";
import {
  validateScheduledTaskEvents,
  writeScheduledTaskEvents,
} from "../event-triggers/automation-events";
import { knowledgeContextForAccess } from "../knowledge";
import {
  freezeConnectionAccounts,
  personalConnectionDelegationSourceForGrant,
} from "../personal-connection-delegations";
import { eventTriggersUseGitHub, requireAgentTriggerReady } from "../ready-made-setup-readiness";
import { scheduledTaskRunTools } from "../resources";
import { recordScheduledTaskAccountChoiceChanges } from "../scheduled-task-account-audit";
import {
  resolveScheduledTaskVisibility,
  scheduledTaskViewerForGrant,
} from "../scheduled-task-audience";
import {
  assertScheduledTaskFitsWorkspaceRun,
  assertWorkspaceRunAllowedHere,
  assertWorkspaceRunResourceScope,
  assertWorkspaceRunTargetWithinCeiling,
  recordScheduledTaskWorkspaceRunCreated,
  requireScheduledTaskWorkspaceRunAuthor,
  scheduledTaskWorkspaceRunSubjectId,
  workspaceRunCreatorPermissions,
} from "../scheduled-task-run-as";
import { withPersonCreatorLabel } from "../session-creator-label";
import { type FrozenCreationInitiator } from "../sessions/initiator";
import { resolveFirstPartyMcpToolsForCreate } from "../sessions/first-party-tools";
import { settingsWithSessionMcpServerMetadata } from "../sessions/mcp-servers";
import {
  type ScheduledTaskSlackChannelVerifier,
  validateScheduledTaskSlackChannel,
} from "../slack-bot";
import { noteSecretReferencesSaved } from "../vaults/saved-references";
import {
  scheduledConnectionTools,
  scheduledSessionMessageConfig,
  scheduledVaultPolicy,
  validateScheduledTaskAgent,
  validateScheduledTaskAgentConfig,
  workspaceCustomModelCommitGuard,
} from "./agent";
import { assertScheduledModelServesRuns } from "./personal-model";
import {
  requireScheduledTaskPinAuthor,
  scheduledTaskInitiatorForGrant,
  scheduledTaskScheduleAsSaved,
  trimmedScheduledTaskName,
  withScheduledTaskPins,
} from "./pins";
import { requireScheduledTaskMaySteerAnyTurn } from "./steers-any-turn";
import { triggerBringsRepository } from "./repository-sources";
import { scheduledTaskTemporalScheduleId } from "./schedule-sync";
import {
  requireScheduledTaskRig,
  scheduledTargetIsOnlyMe,
  validateScheduledTaskMachineTarget,
  validateScheduledTaskTarget,
} from "./target";
import { withScheduledTaskAuthorityWriteErrors } from "./task-authority";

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
  // Without a model the run resolves one, and its effort is fitted then.
  if (validatedAgentConfig.model)
    assertReasoningEffortOffered(
      input.settings,
      validatedAgentConfig.model,
      validatedAgentConfig.reasoningEffort,
    );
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
  const steersAnyTurn = "steersAnyTurn" in input.payload && input.payload.steersAnyTurn === true;
  if (steersAnyTurn)
    await requireScheduledTaskMaySteerAnyTurn({
      db: input.db,
      sessionAuthorization: input.sessionAuthorization,
      authorizationSurface: input.authorizationSurface,
      grant: input.grant,
      overlapPolicy: input.payload.overlapPolicy,
      runMode: input.payload.runMode,
      sessionId: target?.id ?? null,
      identity: {
        ownerSubjectId: workspaceRun ? null : (ownerSubjectId ?? input.grant.subjectId),
        createdBySubjectId: null,
        creatorPermissions: creatorPolicy?.firstPartyMcpPermissions ?? null,
      },
    });
  if (input.payload.runMode !== "existing_session")
    await assertScheduledModelServesRuns({
      db: input.db,
      settings: input.settings,
      accountId: input.grant.accountId,
      workspaceId: input.grant.workspaceId,
      model: agentConfig.model,
      subjectId: ownerSubjectId,
    });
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
    newPrivateSource: events?.privateSources[0] ?? null,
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
        ...(steersAnyTurn ? { steersAnyTurn } : {}),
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
  // Each run is limited to what its person may do then, so the schedule keeps
  // the agent's own permissions. An agent never makes a schedule that runs
  // without its person (`requireScheduledTaskWorkspaceRunAuthor`).
  const handedOn = permissionsToHandOn(input.grant);
  const firstPartyMcpPermissions = (
    session.firstPartyMcpPermissions ?? [...DEFAULT_FIRST_PARTY_MCP_PERMISSIONS]
  ).filter((permission) => hasPermission(handedOn, permission, input.grant.permissionMode));
  requireExplicitPermissionDelegation(
    { permissions: handedOn, permissionMode: input.grant.permissionMode },
    firstPartyMcpPermissions,
  );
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
