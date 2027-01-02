import type { Settings } from "@opengeni/config";
import {
  type AccessGrant,
  SCHEDULED_SLACK_BOT_POSTING_TOOLS,
  SCHEDULED_TASK_AGENT_CHAT_CHANGE_METADATA_KEY,
  SCHEDULED_TASK_OCCURRENCE_PAYLOAD_INGRESS_HEADROOM_BYTES,
  SCHEDULED_TASK_OCCURRENCE_PAYLOAD_MAX_BYTES,
  type ScheduledTask,
  type ScheduledTaskAgentConfig,
  type Session,
  type SessionAuthorizationPort,
  type SessionAuthorizationSurface,
  type UpdateScheduledTaskRequest as UpdateScheduledTaskPayload,
  mergeResourceRefs,
  resolveWorkspaceSessionToolDefaults,
  scheduledOccurrencePayloadUtf8Bytes,
} from "@opengeni/contracts";
import { KNOWLEDGE_SOURCE_SYNC_RETIRED_MESSAGE } from "@opengeni/contracts/knowledge-source-sync-retirement";
import { PERSONAL_GITHUB_CONNECTION_SURFACE_ID } from "@opengeni/contracts/personal-github";
import {
  type Database,
  type UpdateScheduledTaskInput,
  getVisibleSessionTenancyVisibility,
  getRig,
  getScheduledTaskClaudeProviderAccountAuthoritySnapshot,
  getScheduledTaskCreatorPolicy,
  getScheduledTaskXaiProviderAccountAuthoritySnapshot,
  getSession,
  recordAuditEvent,
  requireWorkspace,
  wakeScheduledTaskEventSubscriptions,
} from "@opengeni/db";
import { HTTPException } from "hono/http-exception";
import { isDeepStrictEqual } from "node:util";
import type { AccessGrantAuthorization } from "../../access";
import { prepareExternalLinkTaskAdmission } from "../../application/external-link-work-admission";
import { assertReasoningEffortOffered } from "../../default-session-model";
import type { ObjectStorageDependency } from "../../dependencies";
import { SITE_ORIGIN_METADATA_KEY, withSiteOriginMetadata } from "../../site-session-origin";
import { settingsWithEnabledCapabilityMcpServers } from "../capabilities/runtime-servers";
import {
  type ValidatedScheduledTaskEvents,
  newlyPrivateEventSource,
  rearmScheduledTaskEventsOnResume,
  scheduledTaskFinishedOnce,
  validateScheduleForExistingEvents,
  validateScheduledTaskEvents,
  writeScheduledTaskEvents,
} from "../event-triggers/automation-events";
import { knowledgeContextForAccess } from "../knowledge";
import { freezeConnectionAccounts } from "../personal-connection-delegations";
import {
  agentTriggerTurnsOn,
  eventTriggersUseGitHub,
  requireAgentTriggerReady,
} from "../ready-made-setup-readiness";
import { personalGitHubRepositoryResources, scheduledTaskRunTools } from "../resources";
import {
  recordScheduledTaskAccountChoiceChanges,
  scheduledTaskAccountChoiceChanges,
} from "../scheduled-task-account-audit";
import {
  resolveScheduledTaskVisibility,
  SCHEDULED_TASK_OWNERLESS_PRIVATE_CHAT_MESSAGE,
  SCHEDULED_TASK_OWNERLESS_SHARE_MESSAGE,
  withScheduledTaskAudience,
} from "../scheduled-task-audience";
import {
  assertOwnerlessEditWithinEditorPermissions,
  assertOwnerlessRunsWithinMemberAllowance,
  assertScheduledTaskFitsWorkspaceRun,
  assertWorkspaceRunResourceScope,
  assertWorkspaceRunTargetWithinCeiling,
  scheduledTaskWorkspaceRunSubjectId,
} from "../scheduled-task-run-as";
import {
  assertWorkspaceModelPolicyAllows,
  canonicalConfiguredModel,
} from "../sessions/model-policy";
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
  withPatchedAgent,
  withoutPatchedAgent,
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
import {
  automationRepositorySourceChanges,
  automationRunsHaveRepository,
  runChat,
  triggerBringsRepository,
} from "./repository-sources";
import {
  requireScheduledTaskMaySteerAnyTurn,
  scheduledTaskCanSteerAnyTurn,
} from "./steers-any-turn";
import {
  requireScheduledTaskRig,
  scheduledTargetIsOnlyMe,
  validateScheduledTaskMachineTarget,
  validateScheduledTaskTarget,
} from "./target";
import { assertScheduledTaskMutationOwner } from "./task-authority";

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
 * Whether this edit only renames or pauses an automation nobody owns, whose
 * chat became Only me. It can't be Only me itself, which needs a person, and
 * its runs are refused in that chat: any other edit has to move it out, where
 * the workspace sees it, so the same edit must choose that.
 */
function ownerlessLabelEditInOnlyMeChat(
  existing: ScheduledTask,
  shown: ScheduledTask,
  payload: UpdateScheduledTaskPayload,
  nextChatId: string | null | undefined,
): boolean {
  if (
    existing.ownerSubjectId !== null ||
    existing.visibility === "private" ||
    shown.visibility !== "private" ||
    payload.visibility === "private"
  )
    return false;
  if (nextChatId !== (existing.targetSessionId ?? existing.reusableSessionId)) {
    if (payload.visibility !== "workspace")
      throw new HTTPException(422, { message: SCHEDULED_TASK_OWNERLESS_SHARE_MESSAGE });
    return false;
  }
  if (ownerlessEditKind(payload) !== "label")
    throw new HTTPException(422, { message: SCHEDULED_TASK_OWNERLESS_PRIVATE_CHAT_MESSAGE });
  return true;
}

/**
 * The validated update for a schedule edit, including its audience: a schedule
 * that ends up posting into an Only me chat is Only me, one that leaves such a
 * chat stays Only me unless the edit shares it, one that starts listening to a
 * source only its owner sees becomes Only me unless the edit names who can see
 * it, and only its owner can change who sees it (the update itself is
 * owner-only).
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
  const [shown = input.existing] = await withScheduledTaskAudience(input.db, [input.existing]);
  if (ownerlessLabelEditInOnlyMeChat(input.existing, shown, input.payload, targetSessionId))
    return withScheduledTaskEventsUpdate(input, update, null);
  const events = await validatedScheduledTaskEventsUpdate(input, update);
  const newPrivateSource = await newlyPrivateEventSource(input.db, input.existing, events);
  const visibility = await resolveScheduledTaskVisibility({
    db: input.db,
    settings: input.settings,
    grant: input.grant,
    requested: input.payload.visibility,
    current: shown,
    targetSessionId,
    ownerSubjectId: input.existing.ownerSubjectId,
    newPrivateSource,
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
  const withEvents = await withScheduledTaskEventsUpdate(input, audited, events);
  if (visibility === current) return withEvents;
  // An automation that becomes Only me for the private source it now listens
  // to leaves the chat it shared: its next run starts one only the owner sees.
  const leavesSharedChat =
    newPrivateSource !== null &&
    runMode === "reusable_session" &&
    targetSessionId !== null &&
    (await getVisibleSessionTenancyVisibility(
      input.db,
      input.existing.workspaceId,
      targetSessionId,
    )) !== "user_private";
  return { ...withEvents, visibility, ...(leavesSharedChat ? { reusableSessionId: null } : {}) };
}

type ScheduledTaskEventsUpdateInput = Pick<
  Parameters<typeof validatedScheduledTaskUpdateWithoutAudience>[0],
  "settings" | "db" | "grant" | "existing" | "payload" | "eventSourceFetch"
>;

/** An edit's event triggers, validated with the rest of it; null when it has none. */
async function validatedScheduledTaskEventsUpdate(
  input: ScheduledTaskEventsUpdateInput,
  update: UpdateScheduledTaskInput,
): Promise<ValidatedScheduledTaskEvents | null> {
  const { existing } = input;
  const events = input.payload.events
    ? await validateScheduledTaskEvents({
        settings: input.settings,
        db: input.db,
        accountId: existing.accountId,
        workspaceId: existing.workspaceId,
        ownerSubjectId: existing.ownerSubjectId,
        actorSubjectId: input.grant.subjectId,
        taskId: existing.id,
        schedule: update.schedule ?? existing.schedule,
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
  return events;
}

/**
 * Write an edit's validated event triggers in the transaction that commits it.
 * Resuming an automation re-arms its events, and so does turning on a run-once
 * automation that already ran.
 */
async function withScheduledTaskEventsUpdate(
  input: ScheduledTaskEventsUpdateInput,
  update: UpdateScheduledTaskInput,
  events: ValidatedScheduledTaskEvents | null,
): Promise<UpdateScheduledTaskInput> {
  const { existing } = input;
  if (!events && update.schedule) {
    await validateScheduleForExistingEvents({
      db: input.db,
      workspaceId: existing.workspaceId,
      taskId: existing.id,
      schedule: update.schedule,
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

/**
 * The `steersAnyTurn` to store, or undefined to leave it. It ends by itself
 * when the automation no longer steers a chat, and is checked again when it is
 * turned on or the automation moves to another chat.
 */
async function nextSteersAnyTurn(input: {
  db: Database;
  grant: AccessGrant;
  existing: ScheduledTask;
  payload: UpdateScheduledTaskPayload;
  sessionAuthorization?: SessionAuthorizationPort | null | undefined;
  authorizationSurface?: SessionAuthorizationSurface | undefined;
  runMode: ScheduledTask["runMode"];
  sessionId: string | null;
  targetChanged: boolean;
}): Promise<boolean | undefined> {
  const current = input.existing.steersAnyTurn === true;
  const requested = input.payload.steersAnyTurn;
  const overlapPolicy = input.payload.overlapPolicy ?? input.existing.overlapPolicy;
  const possible = scheduledTaskCanSteerAnyTurn({ overlapPolicy, runMode: input.runMode });
  const next = requested ?? (current && possible);
  // It changes whom the runs interrupt, so it takes the same owner as any
  // other change of what they do.
  if (next !== current)
    await assertScheduledTaskMutationOwner(input.db, input.grant, input.existing.id);
  if (next && (!current || input.targetChanged || !possible))
    await requireScheduledTaskMaySteerAnyTurn({
      db: input.db,
      sessionAuthorization: input.sessionAuthorization,
      authorizationSurface: input.authorizationSurface,
      grant: input.grant,
      overlapPolicy,
      runMode: input.runMode,
      sessionId: input.sessionId,
      identity: {
        ownerSubjectId: input.existing.ownerSubjectId,
        createdBySubjectId: input.existing.createdBy.subjectId,
        creatorPermissions:
          (
            await getScheduledTaskCreatorPolicy(
              input.db,
              input.existing.workspaceId,
              input.existing.id,
            )
          )?.firstPartyMcpPermissions ?? null,
      },
    });
  return next === current ? undefined : next;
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
    // Only an effort this edit names is refused; one kept from before a model
    // change is fitted when the schedule runs.
    if (patch.reasoningEffort !== undefined && update.agentConfig.model)
      assertReasoningEffortOffered(input.settings, update.agentConfig.model, patch.reasoningEffort);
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
      ...(input.existing.agentConfig.toolPolicy
        ? { existingToolPolicy: input.existing.agentConfig.toolPolicy }
        : {}),
      githubPersonalFetch: input.githubPersonalFetch,
    });
    // A full form save may carry an effort saved before; runs fit that one.
    if (
      nextAgentConfig.model &&
      (nextAgentConfig.model !== input.existing.agentConfig.model ||
        nextAgentConfig.reasoningEffort !== input.existing.agentConfig.reasoningEffort)
    )
      assertReasoningEffortOffered(
        input.settings,
        nextAgentConfig.model,
        nextAgentConfig.reasoningEffort,
      );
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
  const steersAnyTurn = await nextSteersAnyTurn({
    ...input,
    runMode: nextRunMode,
    sessionId:
      nextRunMode === "existing_session"
        ? nextTargetSessionId
        : materializedReusable
          ? input.existing.reusableSessionId
          : null,
    targetChanged: authorityTargetChanged,
  });
  if (steersAnyTurn !== undefined) update.steersAnyTurn = steersAnyTurn;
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
  // Choosing the model, starting to use it, or turning the schedule on.
  if (
    nextRunMode !== "existing_session" &&
    !materializedReusable &&
    (nextAgentConfig.model !== input.existing.agentConfig.model ||
      nextRunMode !== input.existing.runMode ||
      (input.existing.status === "paused" && input.payload.status === "active"))
  )
    await assertScheduledModelServesRuns({
      db: input.db,
      settings: input.settings,
      accountId: input.existing.accountId,
      workspaceId: input.existing.workspaceId,
      model: nextAgentConfig.model,
      subjectId: input.existing.ownerSubjectId,
      task: input.existing,
    });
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
