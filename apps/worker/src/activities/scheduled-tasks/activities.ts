import {
  TurnExecutionPolicyModelUnavailableError,
  allowedFirstPartyMcpToolsForSession,
  currentSandboxBackendFor,
  resolveFirstPartyMcpToolPolicy,
  resolveSessionFirstPartyMcpTools,
  resolveTurnExecutionPolicyV1,
  sandboxBackendServed,
  unservedSandboxBackendMessage,
} from "@opengeni/config";
import {
  DEFAULT_FIRST_PARTY_MCP_PERMISSIONS,
  type FirstPartyMcpToolName,
  OPENGENI_SLACK_BOT_CREDENTIAL_LABEL,
  OPENGENI_SLACK_BOT_CREDENTIAL_ROLE,
  OPENGENI_SLACK_BOT_SESSION_METADATA_KEY,
  type ResolvedAgentConfig,
  SCHEDULED_SLACK_BOT_POSTING_TOOLS,
  SCHEDULED_TASK_OCCURRENCE_PAYLOAD_MAX_BYTES,
  type ScheduledTask,
  ScheduledTaskRunAcceptedExecution,
  type ScheduledTaskRunSteerOutcome,
  resolveWorkspaceSessionToolDefaults,
  scheduledOccurrencePayloadUtf8Bytes,
  stableJson,
} from "@opengeni/contracts";
import {
  fitInheritedReasoningEffort,
  lockActiveCustomModelForAdmission,
  recordUserMessageAccepted,
  resolveScheduledTaskDefaultModel,
  resolveWorkspaceCatalogSettings,
  scheduledSlackBotConnectionId,
  scheduledTaskRunTools,
  scheduledTaskWorkspaceRunSubjectId,
  settingsWithEnabledCapabilityMcpServers,
  withSameRequestSessionMcpServerTools,
  withScheduledSlackBotPostingTools,
  workspaceCustomModelReference,
  workspaceRunTargetExceedsCeiling,
} from "@opengeni/core";
import {
  type Database,
  ObsoleteScheduledTaskFire,
  SCHEDULED_TASK_DISPATCH_EXHAUSTED,
  SessionSpawnDeniedDbError,
  WorkspaceNotFoundError,
  addSessionSystemUpdateWithSourceMutation,
  type appendSessionEvents,
  bindScheduledTaskRunSessionInTransaction,
  canonicalSecretPermissions,
  createScheduledTaskRun,
  type createSession,
  createSessionWithIdempotencyKeyResult,
  enqueueAppSyncRun,
  enqueueSessionWorkflowWakeIfRunnable,
  eventProducerOwnerOnly,
  getScheduledTargetSessionExecution,
  getScheduledTask,
  getScheduledTaskCreatorPolicy,
  getScheduledTaskPersonalResourceAuthoritySubject,
  getScheduledTaskRevisionAuthority,
  getScheduledTaskRunByProducerKey,
  getScheduledTaskRunPersonalResourceAuthority,
  getSessionEvent,
  getSlackInteractionForSession,
  initializeSessionStartAtomically,
  isWorkspaceAgentActivityPaused,
  markScheduledTaskRunFailedIfQueued,
  markScheduledTaskRunSkippedIfQueued,
  materializeScheduledTaskReusableSessionFromRun,
  readScheduledTaskScheduleSpec,
  recordScheduledTaskAdmissionRefusal,
  recordUsageEvent,
  reopenSlackInteractionDeliveryAfter,
  requireScheduledTaskIncidentAuthorityInTransaction,
  requireSession,
  requireWorkspace,
  reserveScheduledTaskStartSlot,
  reviewScheduledTaskBlockers,
  scheduledTaskPreviousRunOverlap,
  scheduledTaskStartDelayCapMs,
  settleScheduledTaskRunInTransaction,
  upsertScheduledSessionGoalForRun,
  withSessionActivityRlsContext,
  withWorkspaceSubjectRls,
} from "@opengeni/db";
import { publishDurableSessionEvents } from "@opengeni/events";
import {
  scheduledAlertOccurrenceIdentity,
  scheduledAlertResponderSessionCreateIdempotencyKey,
} from "../../scheduled-alert-occurrence";
import {
  attachScheduledEventRepositories,
  attachesEventRepositories,
  continuedAgentChatRepositoryResources,
  eventRepositoryLookup,
  scheduledEventRepositoryResources,
} from "../../scheduled-event-repositories";
import { commentOnRefusedPullRequests } from "../../scheduled-refusal-pr-comments";
import { assertReusableSessionRevivable, workflowIdForSession } from "../common";
import { withFirstPartyTools } from "../goals";
import { resolveIncidentTelemetryResponderMetadata } from "../incident-telemetry-authority";
import {
  evaluateIncidentTelemetryPreflight,
  incidentTelemetryPreflightDeclaration,
} from "../incident-telemetry-preflight";
import { retryScheduledTaskAdmission } from "../scheduled-task-admission";
import {
  acceptInPlaceOfWaitingRun,
  replaceSchedulesWaitingRuns,
  schedulesWaitingRuns,
} from "./waiting-runs";
import type {
  ControlActivityServices,
  DispatchScheduledTaskRunInput,
  DispatchScheduledTaskRunResult,
} from "../types";
import {
  ScheduledRunTerminalAuthorityError,
  scheduledAdmissionRefusalResult,
  scheduledOverlapSkipError,
  scheduledRunTerminalResult,
  scheduledSessionRejectionError,
} from "./dispatch-outcomes";
import { replayScheduledTaskDispatch, withPreparedEvents } from "./dispatch-recovery";
import {
  IncidentTelemetryPreflightBlockedError,
  prepareIncidentTelemetrySource,
} from "./incident-telemetry";
import { interruptWaitingChat, settleDeliveredRunInTransaction } from "./interrupt-chat";
import {
  claimClockFire,
  isManualScheduledTaskTrigger,
  scheduledOccurrencePayloadForRun,
  scheduledSessionExecutionPolicyMetadata,
  scheduledTaskRunExecutionPolicy,
  scheduledTaskRunProducerKey,
} from "./occurrence";
import { admitOccurrenceAuthority, admitOccurrenceRig } from "./occurrence-steps/admission";
import type { RefuseAdmission } from "./occurrence-steps/admission-contract";
import { resolveOccurrenceAgent } from "./occurrence-steps/agent";
import { resolveOccurrenceConnections } from "./occurrence-steps/connections";
import { resolveOccurrenceExecution } from "./occurrence-steps/execution";
import { replayEarlierDelivery } from "./occurrence-steps/replay";
import { recordScheduledTaskFiredUsage } from "./occurrence-steps/usage";
import {
  assertReusableSessionBindingMatches,
  bindScheduledRunToExistingSession,
  recordScheduledSessionCreated,
  scheduledRunRecoveryTerminalError,
  scheduledTaskGeneratedSessionCreateIdempotencyKey,
  stampScheduledSessionTitle,
} from "./session-binding";
import {
  scheduledCreatorSessionPolicyInput,
  scheduledGeneratedChatSettings,
  unattendedSettingFor,
} from "./session-policy";
import { seedScheduledGeneratedSessionRoute } from "./session-route";

export function createScheduledTaskActivities(services: () => Promise<ControlActivityServices>) {
  const activities = {
    dispatchScheduledTaskRun: async (
      input: DispatchScheduledTaskRunInput,
    ): Promise<DispatchScheduledTaskRunResult> => {
      const baseService = await services();
      // Histories created before the manual-initiator workflow patch already
      // contain this activity command. Reject their incomplete wire input here
      // so replay consumes the recorded command and the retry loop settles.
      if (isManualScheduledTaskTrigger(input) && !input.initiator) {
        return { action: "blocked", reason: "malformed_manual_trigger" };
      }
      const { db, bus, wakeSessionWorkflow } = baseService;
      const settingsForTask = async (task: ScheduledTask, retainedProductModelId?: string | null) =>
        (
          await resolveWorkspaceCatalogSettings(
            db,
            baseService.catalogSourceSettings ?? baseService.settings,
            {
              accountId: task.accountId,
              workspaceId: task.workspaceId,
              ...(retainedProductModelId !== undefined ? { retainedProductModelId } : {}),
            },
          )
        ).settings;
      const stableProducerKey = scheduledTaskRunProducerKey(input);
      const replayEarlierDeliveryResult = await replayEarlierDelivery({
        input,
        baseService,
        db,
        bus,
        wakeSessionWorkflow,
        settingsForTask,
        stableProducerKey,
      });
      if (replayEarlierDeliveryResult.exit !== null) return replayEarlierDeliveryResult.exit;
      const task = await getScheduledTask(db, input.workspaceId, input.taskId);
      // Deleting a schedule is authoritative. A fire workflow that was already
      // created may still start afterward; completing it as a no-op prevents an
      // unbounded retry loop for work that no longer exists.
      if (!task) {
        return { action: "deleted" };
      }
      const clock =
        input.triggerType === "scheduled" ? { clockRevision: input.clockRevision ?? 0 } : {};
      if (
        input.triggerType === "scheduled" &&
        task.status === "active" &&
        !(await claimClockFire(db, task, stableProducerKey, input.clockRevision))
      ) {
        return { action: "blocked", reason: "scheduled_fire_merged" };
      }
      if (task.action.kind === "app_sync") {
        if (task.status !== "active") {
          return { action: "blocked", reason: "scheduled_task_paused" };
        }
        const run = await createScheduledTaskRun(db, {
          ...clock,
          workspaceId: task.workspaceId,
          taskId: task.id,
          triggerType: input.triggerType,
          producerKey: stableProducerKey,
        });
        if (run.status === "queued" || run.status === "dispatched") {
          await enqueueAppSyncRun(db, {
            accountId: run.accountId,
            workspaceId: run.workspaceId,
            taskId: run.taskId,
            runId: run.id,
          });
          return { action: "handed_off", runId: run.id };
        }
        return scheduledRunTerminalResult(run.error);
      }
      // Schedules only run agent turns. A Knowledge source sync task can only
      // be a stray row from a release before its removal; it never runs and
      // never starts a chat.
      if (task.action.kind !== "agent_turn" || task.agentConfig.knowledgeSource) {
        return { action: "blocked", reason: "scheduled_execution_unrepresentable" };
      }
      if (task.status !== "active") {
        return { action: "blocked", reason: "scheduled_task_paused" };
      }
      const structuredAlertOccurrence = scheduledAlertOccurrenceIdentity({
        workspaceId: task.workspaceId,
        scheduledTaskId: task.id,
        metadata: task.metadata,
      });
      const alertOccurrence =
        task.runMode === "new_session_per_run" ? structuredAlertOccurrence : null;
      const alertResponderSessionCreateIdempotencyKey = alertOccurrence
        ? scheduledAlertResponderSessionCreateIdempotencyKey({
            occurrence: alertOccurrence,
            taskAuthorityRevision: task.authorityRevision,
            taskExecutionDigest: task.executionDigest,
          })
        : null;
      const incidentDeclaration = incidentTelemetryPreflightDeclaration(
        task.agentConfig,
        structuredAlertOccurrence !== null,
      );
      if (incidentDeclaration.action === "blocked") {
        return incidentDeclaration;
      }
      const taskPersonalResourceAuthoritySubjectId =
        await getScheduledTaskPersonalResourceAuthoritySubject(db, {
          accountId: task.accountId,
          workspaceId: task.workspaceId,
          taskId: task.id,
          taskAuthorityRevision: task.authorityRevision,
        });
      const taskRevisionAuthority = await getScheduledTaskRevisionAuthority(db, {
        accountId: task.accountId,
        workspaceId: task.workspaceId,
        taskId: task.id,
        taskAuthorityRevision: task.authorityRevision,
      });
      const taskAuthoritySubjectId = task.ownerSubjectId;
      /** Another delivery accepted this occurrence first: answer from its receipt. */
      const followAcceptedDelivery = async (): Promise<DispatchScheduledTaskRunResult> =>
        await createScheduledTaskActivities(services).dispatchScheduledTaskRun(input);
      // Every pre-admission refusal below is recorded as a visible run receipt
      // under this producer identity instead of throwing (which unnecessarily
      // retries dispatch) or returning a bare blocked result. Terminal refusals are
      // deterministic for this task revision and digest; transient ones
      // (`retryable`) are skipped and a later occurrence is admitted normally.
      // Redelivery replays the same receipt, so no occurrence gets two runs.
      const refuseAdmission: RefuseAdmission = async (reason, retryable, detail) => {
        console.warn(
          `[scheduled-task] refused occurrence of ${task.id} (revision ${task.authorityRevision}): ${reason}: ${detail}`,
        );
        const receipt = await recordScheduledTaskAdmissionRefusal(db, {
          ...clock,
          workspaceId: task.workspaceId,
          taskId: task.id,
          taskAuthorityRevision: task.authorityRevision,
          taskExecutionDigest: task.executionDigest,
          triggerType: input.triggerType,
          producerKey: stableProducerKey,
          reason,
          retryable,
        });
        if (!receipt.admissionRefusal) {
          // A concurrent delivery accepted this producer first. Follow the
          // existing exact-receipt recovery path, never replace its outcome.
          return await followAcceptedDelivery();
        }
        return scheduledAdmissionRefusalResult(receipt);
      };
      if (
        task.action.kind === "agent_turn" &&
        ((taskRevisionAuthority?.subjectId ?? null) !== taskAuthoritySubjectId ||
          [taskPersonalResourceAuthoritySubjectId].some(
            (subject) => subject !== null && subject !== taskAuthoritySubjectId,
          ))
      ) {
        return await refuseAdmission(
          "scheduled_authority_unavailable",
          false,
          "scheduled authority differs from its immutable execution owner",
        );
      }
      const acceptedTargetSessionId =
        task.runMode === "existing_session"
          ? task.targetSessionId
          : task.runMode === "reusable_session"
            ? task.reusableSessionId
            : null;
      // A targeted task whose exact session was deleted has no target to
      // resolve; database admission settles that occurrence terminally
      // (`scheduled_target_session_unavailable`) instead of retrying forever.
      // Resolve this before the catalog so an existing session's retired
      // custom Gateway model remains executable without becoming selectable
      // for a new scheduled session.
      const targetSessionExecutionBase = acceptedTargetSessionId
        ? await getScheduledTargetSessionExecution(
            db,
            task.workspaceId,
            acceptedTargetSessionId,
            taskAuthoritySubjectId,
          )
        : null;
      // A schedule made as the workspace never runs with more than its
      // person held. Its chat's permissions can be widened after it was
      // saved, so each run checks them again.
      if (
        targetSessionExecutionBase &&
        task.createdBy.subjectId === scheduledTaskWorkspaceRunSubjectId(task.id)
      ) {
        const ceiling = (await getScheduledTaskCreatorPolicy(db, task.workspaceId, task.id))
          ?.firstPartyMcpPermissions;
        if (workspaceRunTargetExceedsCeiling(targetSessionExecutionBase, ceiling ?? null))
          return await refuseAdmission(
            "scheduled_authority_unavailable",
            false,
            "this automation runs as the workspace, and its chat can now do things the person who set it up couldn't; narrow the chat's permissions or choose another chat",
          );
      }
      // An event only the owner may see (their private meeting or chat, from
      // their "This workspace" source) runs in an Only me chat of the owner,
      // whatever the automation's visibility, like the meeting's own notes
      // chat. A new chat is created Only me; an automation that continues a
      // chat shared with the workspace skips it instead of posting it there.
      const ownerOnlyRun =
        input.triggerType === "event" &&
        (await eventProducerOwnerOnly(db, task.workspaceId, stableProducerKey));
      const onlyMeRunChat = task.visibility === "private" || ownerOnlyRun;
      if (
        ownerOnlyRun &&
        (acceptedTargetSessionId
          ? targetSessionExecutionBase !== null &&
            targetSessionExecutionBase.visibility !== "user_private"
          : task.runMode !== "new_session_per_run" && task.visibility !== "private")
      ) {
        return await refuseAdmission(
          "owner_only_event",
          true,
          "an event only the automation's owner may see cannot run in a chat shared with the workspace",
        );
      }
      const settings = await settingsForTask(task, targetSessionExecutionBase?.model);
      // A task that names no model resolves the new-chat default at each fresh
      // occurrence (saved workspace default, then a usable connected
      // subscription under the task's frozen SuperGrok authority, then the
      // credits default while the organization holds a credit balance, then the
      // deployment default). A frozen SuperGrok pool that is gone only means
      // SuperGrok is not ready. The accepted execution freezes the result, so
      // retries and recovery never resolve again. Existing-session runs keep
      // that session's model.
      const resolvedDefault =
        task.agentConfig.model || targetSessionExecutionBase
          ? null
          : await resolveScheduledTaskDefaultModel(db, settings, task);
      const model = task.agentConfig.model ?? resolvedDefault?.model ?? settings.openaiModel;
      const reasoningEffort =
        task.agentConfig.reasoningEffort ??
        resolvedDefault?.reasoningEffort ??
        fitInheritedReasoningEffort(settings, model, settings.openaiReasoningEffort);
      // A schedule saved on a removed backend (OpenSandbox) runs on this
      // deployment's backend instead of being refused.
      const taskSandboxBackend =
        task.agentConfig.sandboxBackend === undefined
          ? undefined
          : currentSandboxBackendFor(settings, task.agentConfig.sandboxBackend);
      let sandboxBackend = taskSandboxBackend ?? settings.sandboxBackend;
      let sandboxOs: "linux" | "macos" | "windows" = "linux";
      // A schedule that follows the workspace defaults gets them as they are
      // now, from the owner's registry; nothing about them was saved with it.
      const runTools = task.agentConfig.toolPolicy
        ? scheduledTaskRunTools({
            agentConfig: task.agentConfig,
            settings,
            runtimeSettings: await settingsWithEnabledCapabilityMcpServers(
              db,
              task.workspaceId,
              settings,
              taskAuthoritySubjectId ? { subjectId: taskAuthoritySubjectId } : {},
            ),
            workspaceDefaults: resolveWorkspaceSessionToolDefaults(
              (await requireWorkspace(db, task.workspaceId)).settings,
            ),
          })
        : task.agentConfig.tools;
      let taskTools = withFirstPartyTools(settings, runTools);
      // Preserve explicit creator choices and permissions. Default-following
      // schedules resolve today's defaults, just like ordinary chats.
      const creatorPolicy = await getScheduledTaskCreatorPolicy(db, task.workspaceId, task.id);
      // Scheduled work preserves the ordinary capability selection. A saved
      // Slack destination never grants tools excluded by the creator.
      let firstPartyMcpTools = withScheduledSlackBotPostingTools(
        creatorPolicy?.firstPartyMcpTools
          ? allowedFirstPartyMcpToolsForSession(settings, creatorPolicy.firstPartyMcpTools)
          : resolveSessionFirstPartyMcpTools(
              settings,
              {
                firstPartyMcpTools: [],
                toolPolicy: {
                  mode: "explicit",
                  inheritedFromSessionId: null,
                  firstPartyMode: "workspace_default",
                },
              },
              (await requireWorkspace(db, task.workspaceId)).settings,
            ),
        task.agentConfig,
        resolveFirstPartyMcpToolPolicy(settings).allowed,
      );
      // Agent configuration for generated sessions (null = legacy). The
      // scheduled baseline above (creator policy or deployment default) is
      // what "all" reproduces; capabilities only narrow it. Frozen into the
      // accepted execution so retries and recovery never resolve again.
      let resolvedAgentConfig: ResolvedAgentConfig | null = null;
      let resolvedAgentInstructions: string | undefined;
      // Built-in tools an agent's run gets on top of the defaults it follows
      // (its Memory's `slack_agent_chats`), kept on the chat like an app
      // chat's additions.
      let agentFirstPartyAdditions: FirstPartyMcpToolName[] = [];
      // A task saved before the secret permission names were unified may still
      // hold their retired aliases. The chat a run creates stores the canonical
      // names, so the accepted run must name the same set or the database
      // refuses the chat as an authority change.
      const firstPartyMcpPermissions = creatorPolicy?.firstPartyMcpPermissions
        ? canonicalSecretPermissions(creatorPolicy.firstPartyMcpPermissions)
        : [...DEFAULT_FIRST_PARTY_MCP_PERMISSIONS];
      const generatedTarget =
        task.runMode === "new_session_per_run" ||
        (task.runMode === "reusable_session" && task.reusableSessionId === null);
      // A generated run creates its session on the task's explicit backend.
      // Refuse one this deployment does not serve (a schedule saved before the
      // create-time check, or a deployment whose configuration changed) instead
      // of building that provider on the worker; the task must be edited.
      if (
        generatedTarget &&
        taskSandboxBackend !== undefined &&
        !sandboxBackendServed(settings, taskSandboxBackend)
      ) {
        return await refuseAdmission(
          "machine_target_unavailable",
          false,
          unservedSandboxBackendMessage(settings, taskSandboxBackend),
        );
      }
      const occurrenceAgentResult = await resolveOccurrenceAgent({
        db,
        task,
        refuseAdmission,
        onlyMeRunChat,
        settings,
        runTools,
        taskTools,
        creatorPolicy,
        firstPartyMcpTools,
        resolvedAgentConfig,
        resolvedAgentInstructions,
        agentFirstPartyAdditions,
        firstPartyMcpPermissions,
        generatedTarget,
      });
      if (occurrenceAgentResult.exit !== null) return occurrenceAgentResult.exit;
      taskTools = occurrenceAgentResult.taskTools;
      firstPartyMcpTools = occurrenceAgentResult.firstPartyMcpTools;
      resolvedAgentConfig = occurrenceAgentResult.resolvedAgentConfig;
      resolvedAgentInstructions = occurrenceAgentResult.resolvedAgentInstructions;
      agentFirstPartyAdditions = occurrenceAgentResult.agentFirstPartyAdditions;
      const occurrenceConnectionsResult = await resolveOccurrenceConnections({
        input,
        db,
        stableProducerKey,
        task,
        clock,
        taskAuthoritySubjectId,
        followAcceptedDelivery,
        acceptedTargetSessionId,
        targetSessionExecutionBase,
        settings,
        taskTools,
      });
      if (occurrenceConnectionsResult.exit !== null) return occurrenceConnectionsResult.exit;
      const {
        connectionSettings,
        connectionTarget,
        toolWorkspaceSettings,
        connectionTools,
        degradedAccounts,
        taskPersonalConnectionDelegations,
        taskMcpAccountBindings,
        taskConnectionAccountIntent,
      } = occurrenceConnectionsResult;
      taskTools = occurrenceConnectionsResult.taskTools;
      const taskConnectionAuthoritySubjectId =
        taskPersonalConnectionDelegations.length > 0 ? taskAuthoritySubjectId : null;
      const creatorSessionPolicy = scheduledCreatorSessionPolicyInput(
        creatorPolicy?.sessionPolicy ?? null,
      );
      const occurrenceExecutionResult = await resolveOccurrenceExecution({
        db,
        task,
        taskAuthoritySubjectId,
        refuseAdmission,
        targetSessionExecutionBase,
        settings,
        model,
        sandboxBackend,
        sandboxOs,
        generatedTarget,
        connectionSettings,
        connectionTarget,
        toolWorkspaceSettings,
        connectionTools,
        taskPersonalConnectionDelegations,
      });
      if (occurrenceExecutionResult.exit !== null) return occurrenceExecutionResult.exit;
      const {
        acceptedPersonalMachine,
        resolvedMachineTarget,
        generatedSessionDepthPolicy,
        targetSessionExecution,
      } = occurrenceExecutionResult;
      sandboxBackend = occurrenceExecutionResult.sandboxBackend;
      sandboxOs = occurrenceExecutionResult.sandboxOs;
      const occurrenceRigResult = await admitOccurrenceRig({
        db,
        task,
        structuredAlertOccurrence,
        alertOccurrence,
        alertResponderSessionCreateIdempotencyKey,
        incidentDeclaration,
        taskAuthoritySubjectId,
        refuseAdmission,
        settings,
        taskTools,
        firstPartyMcpTools,
        firstPartyMcpPermissions,
        generatedTarget,
        taskPersonalConnectionDelegations,
        targetSessionExecution,
      });
      if (occurrenceRigResult.exit !== null) return occurrenceRigResult.exit;
      const { acceptedRig, incidentPreflightRequired } = occurrenceRigResult;
      const occurrenceAuthorityResult = await admitOccurrenceAuthority({
        input,
        baseService,
        db,
        task,
        taskRevisionAuthority,
        taskAuthoritySubjectId,
        refuseAdmission,
        acceptedTargetSessionId,
        targetSessionExecutionBase,
        settings,
        model,
        firstPartyMcpTools,
        generatedTarget,
        acceptedPersonalMachine,
        targetSessionExecution,
        acceptedRig,
      });
      if (occurrenceAuthorityResult.exit !== null) return occurrenceAuthorityResult.exit;
      const {
        taskXaiProviderAccountAuthoritySnapshot,
        taskClaudeProviderAccountAuthoritySnapshot,
        taskSubscriptionAuthority,
        slackBotConnection,
        slackBotMetadata,
        xaiAuthoritySubjectId,
        claudeAuthoritySubjectId,
        causalHumanSubjectId,
        unreachableHuman,
      } = occurrenceAuthorityResult;
      firstPartyMcpTools = occurrenceAuthorityResult.firstPartyMcpTools;
      const acceptedModel = targetSessionExecution?.model ?? model;
      const acceptedReasoningEffort = targetSessionExecution?.reasoningEffort ?? reasoningEffort;
      const acceptedLatencyMode = targetSessionExecution?.latencyMode ?? "standard";
      const acceptedCustomModel = generatedTarget
        ? workspaceCustomModelReference(settings, acceptedModel)
        : null;
      const beforeFreshAgentRunCommit = acceptedCustomModel
        ? async (tx: Database): Promise<void> => {
            // Admission reads the task's accepted Claude authority (its
            // carrier) as the person accountable for the task. The subject is
            // scoped to this check and restored afterwards.
            const active = await withWorkspaceSubjectRls(
              tx,
              task.workspaceId,
              causalHumanSubjectId ?? task.ownerSubjectId ?? task.createdBy.subjectId,
              async (scoped) =>
                await lockActiveCustomModelForAdmission(scoped, {
                  accountId: task.accountId,
                  workspaceId: task.workspaceId,
                  reference: acceptedCustomModel,
                  claudeAuthority: {
                    authoritySnapshot: taskClaudeProviderAccountAuthoritySnapshot,
                    scheduledTaskId: task.id,
                  },
                }),
            );
            if (!active) {
              throw new ScheduledRunTerminalAuthorityError(
                "scheduled_model_unavailable",
                `model is not available: ${acceptedModel}`,
              );
            }
          }
        : undefined;
      let acceptedTurnExecutionPolicy: ReturnType<typeof resolveTurnExecutionPolicyV1>;
      try {
        acceptedTurnExecutionPolicy = resolveTurnExecutionPolicyV1(settings, {
          modelId: acceptedModel,
          requestedModelId:
            generatedTarget && task.agentConfig.model ? task.agentConfig.model : null,
          modelSource: generatedTarget
            ? task.agentConfig.model
              ? "explicit"
              : "deployment"
            : "session",
          reasoningEffort: acceptedReasoningEffort,
          reasoningSource: generatedTarget
            ? task.agentConfig.reasoningEffort
              ? "explicit"
              : "deployment"
            : "session",
          latencyMode: acceptedLatencyMode,
          latencyModeSource: generatedTarget ? "deployment" : "session",
        });
      } catch (error) {
        // A retired or removed model refuses every occurrence until the task
        // (or its target session) names an available model: record that as a
        // visible terminal run instead of exhausting activity retries.
        if (!(error instanceof TurnExecutionPolicyModelUnavailableError)) throw error;
        return await refuseAdmission(
          "scheduled_model_unavailable",
          false,
          `${error.message}: ${acceptedModel}`,
        );
      }
      const turnExecutionPolicy = scheduledTaskRunExecutionPolicy(
        acceptedTurnExecutionPolicy,
        input,
        creatorPolicy?.credentialRestriction,
      );
      // Servers the task attaches to its chat are selected by that attach,
      // as on session create.
      if (generatedTarget && task.agentConfig.mcpServers?.length) {
        taskTools = withSameRequestSessionMcpServerTools(
          taskTools,
          task.agentConfig.mcpServers.map((server) => ({ id: server.id, eager: server.eager })),
        );
      }
      let olderRunsWaitElsewhere = false;
      const deferredEvents: Array<{
        sessionId: string;
        events: Awaited<ReturnType<typeof appendSessionEvents>>;
      }> = [];
      // The repositories an agent's event run opens, resolved now: it asks
      // GitHub, which must never happen inside the dispatch transaction.
      const eventRepositoryResources = attachesEventRepositories(task, input)
        ? await scheduledEventRepositoryResources(
            db,
            { workspaceId: task.workspaceId, taskId: task.id, producerKey: stableProducerKey },
            eventRepositoryLookup(settings),
          )
        : [];
      // A run that continues a chat of the agent opens the agent's
      // repositories it lacks, read now like the event's.
      const agentRepositoryResources = await continuedAgentChatRepositoryResources(db, task);
      let steerOutcome: ScheduledTaskRunSteerOutcome | null = null;
      const executeDispatch = async (
        dispatchDb: Database,
        deferPublications: boolean,
        mayReplaceWaitingRun = false,
      ) => {
        const admittedRunId = crypto.randomUUID();
        // A run that continues a chat of the agent attaches the agent's
        // repositories the chat lacks inside the locked transaction that
        // admits it and queues its message: a refused run attaches nothing,
        // and an admitted one never wakes, or retries, without them.
        const continuedChatRepositoryEvents = async (
          tx: Database,
          continued: { id: string; agentId?: string | null | undefined },
          runId: string,
        ) => {
          if (agentRepositoryResources.length === 0) return [];
          if (continued.agentId !== task.agentConfig.agentId) return [];
          const attached = await attachScheduledEventRepositories(
            { db: tx, bus },
            {
              workspaceId: task.workspaceId,
              runId,
              sessionId: continued.id,
              deferPublication: true,
              resources: agentRepositoryResources,
            },
          );
          // Returned to the system update, which publishes them with its own.
          return attached.events;
        };
        const generatedFirstPartyAdditions = [
          ...new Set([
            ...(scheduledSlackBotConnectionId(task.agentConfig)
              ? SCHEDULED_SLACK_BOT_POSTING_TOOLS
              : []),
            ...agentFirstPartyAdditions,
          ]),
        ];
        const generatedSessionBinding = generatedTarget
          ? {
              toolPolicy: {
                mode: "explicit" as const,
                inheritedFromSessionId: null,
                ...(!creatorPolicy?.firstPartyMcpTools && !unreachableHuman
                  ? {
                      firstPartyMode: "workspace_default" as const,
                      ...(generatedFirstPartyAdditions.length
                        ? { firstPartyAdditions: generatedFirstPartyAdditions }
                        : {}),
                    }
                  : {}),
              },
              createIdempotencyKey:
                alertResponderSessionCreateIdempotencyKey ??
                (task.runMode === "reusable_session"
                  ? `scheduled-task-reusable:${task.id}:${task.authorityRevision}:${task.executionDigest}`
                  : scheduledTaskGeneratedSessionCreateIdempotencyKey(stableProducerKey)),
              effectiveMaxNestedAgentDepth:
                generatedSessionDepthPolicy!.effectiveMaxNestedAgentDepth,
              nestedAgentDepthPolicySource:
                generatedSessionDepthPolicy!.nestedAgentDepthPolicySource,
              codexCompactionMode: generatedSessionDepthPolicy!.codexCompactionMode,
            }
          : null;
        const acceptedExecution: ScheduledTaskRunAcceptedExecution = {
          version: 1,
          task,
          resolvedModel: model,
          resolvedReasoningEffort: reasoningEffort,
          resolvedLatencyMode: "standard",
          turnExecutionPolicy,
          resolvedSandboxBackend: sandboxBackend,
          resolvedSandboxOs: sandboxOs,
          resolvedMachineTarget,
          resolvedTools: taskTools,
          resolvedFirstPartyMcpTools: firstPartyMcpTools,
          resolvedFirstPartyMcpPermissions: firstPartyMcpPermissions,
          ...(resolvedAgentConfig ? { resolvedAgentConfig } : {}),
          ...(resolvedAgentInstructions !== undefined ? { resolvedAgentInstructions } : {}),
          resolvedVariableSet: null,
          resolvedRig: acceptedRig?.activeVersion
            ? {
                id: acceptedRig.id,
                versionId: acceptedRig.activeVersion.id,
                defaultVariableSets: [],
              }
            : null,
          resolvedSlackBotConnection:
            slackBotConnection && slackBotMetadata && slackBotConnection.verifiedInstallVersion
              ? {
                  id: slackBotConnection.id,
                  version: slackBotConnection.version,
                  verifiedInstallVersion: slackBotConnection.verifiedInstallVersion,
                  metadata: slackBotMetadata,
                }
              : null,
          targetSessionExecution,
          generatedSessionBinding,
          personalConnectionDelegations: taskPersonalConnectionDelegations,
          mcpAccountBindings: taskMcpAccountBindings,
          personalResourceAuthoritySubjectId: taskPersonalResourceAuthoritySubjectId,
          causalHumanSubjectId,
          causalHumanAuthority: taskRevisionAuthority,
          xaiProviderAccountAuthoritySnapshot: taskXaiProviderAccountAuthoritySnapshot,
          claudeProviderAccountAuthoritySnapshot: taskClaudeProviderAccountAuthoritySnapshot,
          xaiAuthoritySubjectId,
          claudeAuthoritySubjectId,
          connectionAuthoritySubjectId: taskConnectionAuthoritySubjectId,
          ...(degradedAccounts.length > 0 ? { degradedAccounts } : {}),
          connectionAccountIntent: taskConnectionAccountIntent,
          triggerInitiator: input.initiator ?? { kind: "service", subjectId: "scheduler" },
          agentRunUsageIdempotencyKey: input.agentRunUsageIdempotencyKey ?? null,
          incidentPreflightRequired,
          alertOccurrenceLabels: structuredAlertOccurrence?.labels ?? null,
        };
        // The accepted snapshot is immutable execution truth. A legacy task
        // whose stored shape can no longer be represented as a bounded
        // accepted execution is a deterministic, operator-visible block, not a
        // retryable activity failure that would silently drop the occurrence.
        const acceptedExecutionParse =
          ScheduledTaskRunAcceptedExecution.safeParse(acceptedExecution);
        if (
          !acceptedExecutionParse.success ||
          scheduledOccurrencePayloadUtf8Bytes({
            prompt: task.agentConfig.prompt,
            resources: task.agentConfig.resources,
            tools: taskTools,
          }) > SCHEDULED_TASK_OCCURRENCE_PAYLOAD_MAX_BYTES
        ) {
          return {
            kind: "blocked" as const,
            result: {
              action: "blocked" as const,
              reason: "scheduled_execution_unrepresentable" as const,
            },
          };
        }
        let run = await createScheduledTaskRun(dispatchDb, {
          ...clock,
          runId: admittedRunId,
          workspaceId: task.workspaceId,
          taskId: task.id,
          taskAuthorityRevision: task.authorityRevision,
          taskExecutionDigest: task.executionDigest,
          triggerType: input.triggerType,
          producerKey: stableProducerKey,
          scheduledAt: null,
          acceptedExecutionSnapshot: acceptedExecution,
          ...(beforeFreshAgentRunCommit ? { beforeFreshAgentRunCommit } : {}),
        });
        await recordScheduledTaskFiredUsage(dispatchDb, acceptedExecution, run);
        if (run.status === "failed" && run.error === "scheduled_authority_exhausted") {
          return {
            kind: "blocked" as const,
            result: {
              action: "blocked" as const,
              reason: "scheduled_authority_exhausted" as const,
            },
            run,
          };
        }
        if (run.status === "failed" || run.status === "skipped") {
          return {
            kind: "blocked" as const,
            result: scheduledRunTerminalResult(run.error),
            run,
          };
        }
        const runPersonalResourceAuthority = await getScheduledTaskRunPersonalResourceAuthority(
          dispatchDb,
          {
            accountId: task.accountId,
            workspaceId: task.workspaceId,
            runId: run.id,
          },
        );
        if (run?.status === "dispatched" && run.sessionId && run.triggerEventId) {
          if (deferPublications) {
            return { kind: "replay" as const, run, acceptedExecution };
          }
          await recordUsageEvent(dispatchDb, {
            accountId: task.accountId,
            workspaceId: task.workspaceId,
            eventType: "agent_run.created",
            quantity: 1,
            unit: "run",
            sourceResourceType: "scheduled_task_run",
            sourceResourceId: run.id,
            sessionId: run.sessionId,
            initiator: acceptedExecution.triggerInitiator,
            initiatorContext: {
              scheduledTaskId: task.id,
              scheduledTaskRunId: run.id,
            },
            origin: "scheduled_task",
            idempotencyKey:
              acceptedExecution.agentRunUsageIdempotencyKey ??
              `usage:agent_run.created:scheduled:${run.id}`,
          });
          const workflowId = workflowIdForSession(run.sessionId);
          const workflowWakeRevision = await enqueueSessionWorkflowWakeIfRunnable(dispatchDb, {
            accountId: task.accountId,
            workspaceId: task.workspaceId,
            sessionId: run.sessionId,
            temporalWorkflowId: workflowId,
            reason: "scheduled_retry",
          });
          const result = {
            action: task.runMode === "new_session_per_run" ? "start" : "signal",
            accountId: task.accountId,
            workspaceId: task.workspaceId,
            sessionId: run.sessionId,
            triggerEventId: run.triggerEventId,
            workflowId,
            workflowWakeRevision,
          } as const;
          return { kind: "complete" as const, result, run };
        }
        let result: DispatchScheduledTaskRunResult;
        try {
          if (incidentPreflightRequired) {
            const exactAuthority = await requireScheduledTaskIncidentAuthorityInTransaction(
              dispatchDb,
              {
                workspaceId: task.workspaceId,
                taskId: task.id,
              },
            );
            if (stableJson(exactAuthority) !== stableJson(task)) {
              throw new IncidentTelemetryPreflightBlockedError(
                "incident_preflight_metadata_missing",
              );
            }
          }
          const goalSpec = task.agentConfig.goal ?? null;
          // Every dispatch carries the first-party MCP server; runtime visibility
          // still follows the session's exact selection and authorization.
          const existingSessionId =
            task.runMode === "existing_session" ? task.targetSessionId : task.reusableSessionId;
          if (task.runMode === "existing_session" && !existingSessionId) {
            throw new Error("scheduled task target session is unavailable");
          }
          if (
            task.runMode === "new_session_per_run" ||
            (task.runMode === "reusable_session" && !existingSessionId)
          ) {
            // A workspace Pause holds every new chat, so a run skips rather than
            // leave a chat waiting behind it. A run that already got its chat
            // keeps it and is refused below like any other paused chat.
            if (
              !run.sessionId &&
              (await isWorkspaceAgentActivityPaused(dispatchDb, task.workspaceId))
            ) {
              await markScheduledTaskRunSkippedIfQueued(dispatchDb, {
                workspaceId: task.workspaceId,
                runId: run.id,
                sessionId: null,
                error: "scheduled_workspace_paused",
              });
              return {
                kind: "blocked" as const,
                result: { action: "blocked" as const, reason: "scheduled_run_terminal" as const },
                run: { ...run, status: "skipped" as const, error: "scheduled_workspace_paused" },
              };
            }
            // `skip` on a new chat per run: an occurrence that finds the
            // previous run's chat still working is skipped, like a busy chat;
            // one paused with its run unfinished says so, since only a person
            // ends that. A previous run that only waits for capacity gives way
            // to this one instead: the caller dispatches again in its place.
            const overlap =
              !run.sessionId &&
              task.runMode === "new_session_per_run" &&
              task.overlapPolicy === "skip"
                ? await scheduledTaskPreviousRunOverlap(dispatchDb, {
                    workspaceId: task.workspaceId,
                    taskId: task.id,
                    runId: run.id,
                  })
                : null;
            if (overlap === "busy" && mayReplaceWaitingRun) {
              const [waitingRun] = await schedulesWaitingRuns(baseService, {
                workspaceId: task.workspaceId,
                taskId: task.id,
                newerRunId: run.id,
              });
              if (waitingRun) return { kind: "replaces_waiting_run" as const, waitingRun };
            }
            if (overlap) {
              const error = scheduledOverlapSkipError(overlap);
              await markScheduledTaskRunSkippedIfQueued(dispatchDb, {
                workspaceId: task.workspaceId,
                runId: run.id,
                sessionId: null,
                error,
              });
              return {
                kind: "blocked" as const,
                result: { action: "blocked" as const, reason: "scheduled_run_terminal" as const },
                run: { ...run, status: "skipped" as const, error },
              };
            }
            // RIG BINDING (M3): resolve the task's rig to its CURRENTLY-ACTIVE
            // version at FIRE time (not task-create time) and freeze that version
            // onto the new session — a task always runs the rig's latest active
            // version. A deleted rig FK-nulls task.rigId (rig-less run); a rig that
            // somehow has no active version fails the fire closed.
            let frozenRigId: string | null = null;
            let frozenRigVersionId: string | null = null;
            if (task.rigId) {
              const rig = acceptedRig;
              if (!rig || !rig.activeVersion) {
                throw new Error(`sandbox environment has no active version to bind: ${task.rigId}`);
              }
              frozenRigId = rig.id;
              frozenRigVersionId =
                runPersonalResourceAuthority?.resources.find(
                  (resource) => resource.resourceKind === "rig" && resource.resourceId === rig.id,
                )?.resourceVersionId ?? rig.activeVersion.id;
              if (frozenRigVersionId !== rig.activeVersion.id) {
                throw new Error(
                  "scheduled run sandbox environment version changed during admission",
                );
              }
            }
            let session: Awaited<ReturnType<typeof createSession>>;
            let sessionCreated = true;
            const taskMetadata = { ...task.agentConfig.metadata };
            delete taskMetadata[OPENGENI_SLACK_BOT_SESSION_METADATA_KEY];
            // An agent's "Starts when": the run is a chat with that agent,
            // with its Instructions, Memory and Can use, checked as the
            // task's owner when the session binds.
            try {
              const sessionInput: Parameters<typeof createSession>[1] = {
                accountId: task.accountId,
                workspaceId: task.workspaceId,
                initialMessage: task.agentConfig.prompt,
                // No person answers during a run this task starts, unless it says so.
                ...unattendedSettingFor(task.agentConfig),
                resources: task.agentConfig.resources,
                bundledSkillIds: task.agentConfig.bundledSkillIds,
                tools: taskTools,
                toolPolicy: generatedSessionBinding!.toolPolicy,
                firstPartyMcpTools,
                firstPartyMcpPermissions,
                ...(resolvedAgentConfig ? { agentConfig: resolvedAgentConfig } : {}),
                ...(resolvedAgentInstructions !== undefined
                  ? { instructions: resolvedAgentInstructions }
                  : {}),
                ...(task.agentConfig.agentId
                  ? {
                      agent: {
                        id: task.agentConfig.agentId,
                        subjectId: task.ownerSubjectId,
                      },
                    }
                  : {}),
                ...scheduledGeneratedChatSettings(task.agentConfig, creatorSessionPolicy),
                ...(onlyMeRunChat
                  ? {
                      visibility: "user_private" as const,
                      scheduledSourceRunId: run.id,
                    }
                  : {}),
                metadata: {
                  ...taskMetadata,
                  ...scheduledSessionExecutionPolicyMetadata(
                    turnExecutionPolicy,
                    creatorPolicy?.credentialRestriction,
                  ),
                  model,
                  reasoningEffort,
                  scheduledTaskId: task.id,
                  scheduledTaskRunMode: task.runMode,
                  ...(goalSpec ? { scheduledTaskGoal: goalSpec } : {}),
                  ...(run ? { scheduledTaskRunId: run.id } : {}),
                  ...(slackBotConnection
                    ? {
                        [OPENGENI_SLACK_BOT_SESSION_METADATA_KEY]: slackBotConnection.id,
                      }
                    : {}),
                },
                createdBy: {
                  kind: "service",
                  subjectId: "scheduler",
                  label: "OpenGeni scheduler",
                },
                createdByContext: {
                  scheduledTaskId: task.id,
                  ...(run ? { scheduledTaskRunId: run.id } : {}),
                },
                model,
                reasoningEffort,
                latencyMode: "standard",
                sandboxBackend,
                sandboxOs,
                // The schedule's vault narrowing lives on the run session so every
                // later turn and every child inherits it through the policy chain.
                ...(task.vaultPolicy ? { vaultPolicy: task.vaultPolicy } : {}),
                rigId: frozenRigId,
                rigVersionId: frozenRigVersionId,
                personalConnectionDelegations: [],
                initialXaiProviderAccountAuthoritySnapshot: taskXaiProviderAccountAuthoritySnapshot,
                initialClaudeProviderAccountAuthoritySnapshot:
                  taskClaudeProviderAccountAuthoritySnapshot,
                maxNestedAgentDepthOverride: task.agentConfig.maxNestedAgentDepth ?? null,
                frozenNestedAgentDepthPolicy: {
                  effectiveMaxNestedAgentDepth:
                    generatedSessionBinding!.effectiveMaxNestedAgentDepth,
                  nestedAgentDepthPolicySource:
                    generatedSessionBinding!.nestedAgentDepthPolicySource,
                },
                frozenCodexCompactionMode: generatedSessionBinding!.codexCompactionMode,
                // The durable agent config was privilege-checked when the task
                // was created/updated. Preserve that explicit policy if a broader
                // workspace/deployment limit is narrowed before a later fire.
                allowNestedAgentDepthIncrease: true,
                subjectId: `scheduled_task:${task.id}`,
                beforeCreateCommit: async (tx, sessionId) => {
                  if (incidentPreflightRequired) {
                    const exactSession = await requireSession(tx, task.workspaceId, sessionId);
                    const exactResponder = await resolveIncidentTelemetryResponderMetadata({
                      db: tx,
                      settings,
                      task: acceptedExecution.task,
                      session: exactSession,
                      personalConnectionDelegations:
                        acceptedExecution.personalConnectionDelegations,
                      personalResourceAuthoritySubjectId:
                        acceptedExecution.personalResourceAuthoritySubjectId,
                      executionPolicy: {
                        tools: exactSession.tools,
                        firstPartyMcpTools: exactSession.firstPartyMcpTools,
                        firstPartyMcpPermissions: exactSession.firstPartyMcpPermissions,
                        rigId: exactSession.rigId,
                        rigVersionId: exactSession.rigVersionId,
                        toolPolicy: exactSession.toolPolicy,
                        mcpServerIds: exactSession.mcpServers.map((server) => server.id),
                        toolPolicyVersion: exactSession.toolPolicyVersion,
                      },
                    });
                    const exactPreflight = evaluateIncidentTelemetryPreflight({
                      agentConfig: acceptedExecution.task.agentConfig,
                      incidentTriggered: structuredAlertOccurrence !== null,
                      alertOccurrenceLabels: structuredAlertOccurrence?.labels ?? null,
                      responder: exactResponder,
                    });
                    if (exactPreflight.action === "blocked") {
                      throw new IncidentTelemetryPreflightBlockedError(exactPreflight.reason);
                    }
                  }
                  await bindScheduledTaskRunSessionInTransaction(tx, {
                    accountId: task.accountId,
                    workspaceId: task.workspaceId,
                    runId: run.id,
                    sessionId,
                  });
                },
              };
              const created = await createSessionWithIdempotencyKeyResult(dispatchDb, {
                ...sessionInput,
                createIdempotencyKey: generatedSessionBinding!.createIdempotencyKey,
              });
              if (created.denied) {
                throw new SessionSpawnDeniedDbError(created.denial);
              }
              session = created.session;
              sessionCreated = created.created;
              if (sessionCreated) recordScheduledSessionCreated(baseService.observability);
              if (!sessionCreated) {
                await bindScheduledTaskRunSessionInTransaction(dispatchDb, {
                  accountId: task.accountId,
                  workspaceId: task.workspaceId,
                  runId: run.id,
                  sessionId: session.id,
                });
                run = { ...run, sessionId: session.id };
              }
            } catch (error) {
              if (error instanceof IncidentTelemetryPreflightBlockedError) {
                throw error;
              }
              if (error instanceof SessionSpawnDeniedDbError) {
                throw new Error(`${error.denial.code}: denial=${error.denial.id}`, {
                  cause: error,
                });
              }
              throw error;
            }
            const scheduledRun = run;
            if (!sessionCreated) {
              assertReusableSessionRevivable(session.status);
              if (
                scheduledSlackBotConnectionId(session.metadata) !==
                (task.agentConfig.slackBotConnectionId ?? null)
              ) {
                throw new Error(
                  "scheduled alert occurrence Opengeni Slack bot binding does not match its canonical session",
                );
              }
            }
            // An agent's GitHub event run checks out the repositories its
            // events are about, offered by the workspace's GitHub App
            // allowlist now. The chat was admitted with exactly the task's
            // resources; these join it before its first turn starts, as an
            // attach does.
            if (eventRepositoryResources.length > 0) {
              const attached = await attachScheduledEventRepositories(
                { db: dispatchDb, bus },
                {
                  workspaceId: task.workspaceId,
                  runId: run.id,
                  sessionId: session.id,
                  deferPublication: deferPublications,
                  resources: eventRepositoryResources,
                },
              );
              if (attached.session) session = attached.session;
              if (deferPublications && attached.events.length > 0) {
                deferredEvents.push({ sessionId: session.id, events: attached.events });
              }
            }
            session = await seedScheduledGeneratedSessionRoute({
              db: dispatchDb,
              bus,
              settings,
              task,
              target: resolvedMachineTarget,
              runId: run.id,
              session,
              deferPublications,
              deferredEvents,
            });
            let workflowId: string;
            if (alertOccurrence) {
              const started = await initializeSessionStartAtomically(dispatchDb, {
                accountId: task.accountId,
                workspaceId: task.workspaceId,
                sessionId: session.id,
                reasoningEffortFallback: reasoningEffort,
                initialSubscriptionAuthority: taskSubscriptionAuthority,
                createdEventPayload: {
                  scheduledTaskId:
                    typeof session.metadata.scheduledTaskId === "string"
                      ? session.metadata.scheduledTaskId
                      : task.id,
                  scheduledTaskRunId:
                    typeof session.metadata.scheduledTaskRunId === "string"
                      ? session.metadata.scheduledTaskRunId
                      : run.id,
                  ...(slackBotConnection && slackBotMetadata
                    ? {
                        slackBotConnection: {
                          credentialRole: OPENGENI_SLACK_BOT_CREDENTIAL_ROLE,
                          credentialLabel: OPENGENI_SLACK_BOT_CREDENTIAL_LABEL,
                          connectionId: slackBotConnection.id,
                          slackTeamId: slackBotMetadata.slackTeamId,
                        },
                      }
                    : {}),
                },
                goal: goalSpec
                  ? {
                      text: goalSpec.text,
                      successCriteria: goalSpec.successCriteria ?? null,
                      maxAutoContinuations: goalSpec.maxAutoContinuations ?? null,
                      ...(goalSpec.mutationPolicy
                        ? { mutationPolicy: goalSpec.mutationPolicy }
                        : {}),
                      createdBy: "scheduled_task",
                    }
                  : null,
                deferInitialTurn: true,
                deferredStatus: "queued",
              });
              workflowId = started.temporalWorkflowId;
              if (started.events.length > 0) {
                if (deferPublications) {
                  deferredEvents.push({
                    sessionId: session.id,
                    events: started.events,
                  });
                } else {
                  await publishDurableSessionEvents(
                    bus,
                    task.workspaceId,
                    session.id,
                    started.events,
                  );
                }
              }
            } else {
              const started = await initializeSessionStartAtomically(dispatchDb, {
                accountId: task.accountId,
                workspaceId: task.workspaceId,
                sessionId: session.id,
                reasoningEffortFallback: reasoningEffort,
                initialSubscriptionAuthority: taskSubscriptionAuthority,
                createdEventPayload: {
                  scheduledTaskId:
                    typeof session.metadata.scheduledTaskId === "string"
                      ? session.metadata.scheduledTaskId
                      : task.id,
                  scheduledTaskRunId:
                    typeof session.metadata.scheduledTaskRunId === "string"
                      ? session.metadata.scheduledTaskRunId
                      : run.id,
                  ...(slackBotConnection && slackBotMetadata
                    ? {
                        slackBotConnection: {
                          credentialRole: OPENGENI_SLACK_BOT_CREDENTIAL_ROLE,
                          credentialLabel: OPENGENI_SLACK_BOT_CREDENTIAL_LABEL,
                          connectionId: slackBotConnection.id,
                          slackTeamId: slackBotMetadata.slackTeamId,
                        },
                      }
                    : {}),
                },
                goal: goalSpec
                  ? {
                      text: goalSpec.text,
                      successCriteria: goalSpec.successCriteria ?? null,
                      maxAutoContinuations: goalSpec.maxAutoContinuations ?? null,
                      ...(goalSpec.mutationPolicy
                        ? { mutationPolicy: goalSpec.mutationPolicy }
                        : {}),
                      createdBy: "scheduled_task",
                    }
                  : null,
                deferInitialTurn: true,
                deferredStatus: "queued",
              });
              workflowId = started.temporalWorkflowId;
              if (started.events.length > 0) {
                if (deferPublications) {
                  deferredEvents.push({ sessionId: session.id, events: started.events });
                } else {
                  await publishDurableSessionEvents(
                    bus,
                    task.workspaceId,
                    session.id,
                    started.events,
                  );
                }
              }
              if (task.runMode === "reusable_session") {
                await materializeScheduledTaskReusableSessionFromRun(dispatchDb, {
                  accountId: task.accountId,
                  workspaceId: task.workspaceId,
                  taskId: task.id,
                  runId: run.id,
                  sessionId: session.id,
                  sourceTaskAuthorityRevision:
                    runPersonalResourceAuthority?.taskAuthorityRevision ??
                    run.taskAuthorityRevision!,
                  sourceExecutionDigest:
                    runPersonalResourceAuthority?.executionDigest ?? run.taskExecutionDigest!,
                });
              }
            }
            // After both start branches, so the timeline reads session.created
            // then session.title_set rather than titling a session that has not
            // announced itself yet. `session.created` is what carries the row
            // into the rail, and this lands on its heels.
            const titleEvents = await stampScheduledSessionTitle(dispatchDb, {
              workspaceId: task.workspaceId,
              sessionId: session.id,
              taskName: task.name,
            });
            if (titleEvents.length > 0) {
              if (deferPublications) {
                deferredEvents.push({ sessionId: session.id, events: titleEvents });
              } else {
                await publishDurableSessionEvents(bus, task.workspaceId, session.id, titleEvents);
              }
            }
            const scheduledUpdate = await addSessionSystemUpdateWithSourceMutation(
              dispatchDb,
              {
                accountId: task.accountId,
                workspaceId: task.workspaceId,
                sessionId: session.id,
                kind: "scheduled_occurrence",
                classification: "info",
                sourceId: run.id,
                dedupeKey: `scheduled-task-run:${run.id}`,
                summary: task.agentConfig.prompt,
                payload: await scheduledOccurrencePayloadForRun(dispatchDb, {
                  task,
                  run,
                  tools: taskTools,
                  degradedAccounts,
                }),
                lineage: {
                  scheduledTaskId: task.id,
                  scheduledTaskRunId: run.id,
                  ...(causalHumanSubjectId ? { causalHumanSubjectId } : {}),
                  ...(taskConnectionAuthoritySubjectId
                    ? { connectionAuthoritySubjectId: taskConnectionAuthoritySubjectId }
                    : {}),
                  ...(taskXaiProviderAccountAuthoritySnapshot.scope === "user" &&
                  task.createdBy.kind === "subject"
                    ? { xaiAuthoritySubjectId: task.createdBy.subjectId }
                    : {}),
                  ...(claudeAuthoritySubjectId ? { claudeAuthoritySubjectId } : {}),
                },
                personalConnectionDelegations: taskPersonalConnectionDelegations,
                mcpAccountBindings: taskMcpAccountBindings,
                xaiProviderAccountAuthoritySnapshot: taskXaiProviderAccountAuthoritySnapshot,
                claudeProviderAccountAuthoritySnapshot: taskClaudeProviderAccountAuthoritySnapshot,
                subscriptionAuthority: taskSubscriptionAuthority,
                scheduledTaskRunId: run.id,
              },
              async (tx, wakeEventId, _updateId, rejectionReason) => {
                if (!wakeEventId) {
                  const error = scheduledSessionRejectionError(rejectionReason);
                  await settleScheduledTaskRunInTransaction(tx, {
                    workspaceId: task.workspaceId,
                    runId: scheduledRun.id,
                    sessionId: session.id,
                    triggerEventId: null,
                    status: "skipped",
                    error,
                  });
                  return;
                }
                if (!sessionCreated) {
                  steerOutcome = await settleDeliveredRunInTransaction(tx, {
                    accountId: task.accountId,
                    workspaceId: task.workspaceId,
                    runId: scheduledRun.id,
                    sessionId: session.id,
                    triggerEventId: wakeEventId,
                  });
                  return;
                }
                await settleScheduledTaskRunInTransaction(tx, {
                  workspaceId: task.workspaceId,
                  runId: scheduledRun.id,
                  sessionId: session.id,
                  triggerEventId: wakeEventId,
                  status: "dispatched",
                });
              },
              {
                requireIdleSession: task.overlapPolicy === "skip" && !sessionCreated,
                // A Pause refuses every overlap policy: queued behind it the
                // occurrence could neither run nor settle. A chat created for
                // this run was checked above and is never left empty.
                refusePaused: !sessionCreated,
                prepareSource: async (tx, sessionId) => {
                  const incidentSource = incidentPreflightRequired
                    ? await prepareIncidentTelemetrySource({
                        tx,
                        settings,
                        taskId: task.id,
                        workspaceId: task.workspaceId,
                        sessionId,
                        alertOccurrenceLabels: structuredAlertOccurrence?.labels ?? null,
                        acceptedExecution,
                      })
                    : undefined;
                  return withPreparedEvents(
                    incidentSource,
                    sessionCreated ? [] : await continuedChatRepositoryEvents(tx, session, run.id),
                  );
                },
              },
            );
            if (
              scheduledUpdate.reason === "session_cancelled" ||
              scheduledUpdate.reason === "session_not_idle" ||
              scheduledUpdate.reason === "session_waiting_capacity" ||
              scheduledUpdate.reason === "session_paused" ||
              scheduledUpdate.reason === "workspace_paused"
            ) {
              const error = scheduledSessionRejectionError(scheduledUpdate.reason);
              return {
                kind: "blocked" as const,
                result: { action: "blocked" as const, reason: "scheduled_run_terminal" as const },
                run: { ...run, status: "skipped" as const, error },
              };
            }
            if (scheduledUpdate.added) {
              recordUserMessageAccepted(baseService.observability, { surface: "scheduled" });
            }
            if (scheduledUpdate.added && scheduledUpdate.events.length > 0) {
              if (deferPublications) {
                deferredEvents.push({
                  sessionId: session.id,
                  events: scheduledUpdate.events,
                });
              } else {
                await publishDurableSessionEvents(
                  bus,
                  task.workspaceId,
                  session.id,
                  scheduledUpdate.events,
                );
              }
            }
            result = {
              action: sessionCreated ? "start" : "signal",
              accountId: task.accountId,
              workspaceId: task.workspaceId,
              sessionId: session.id,
              triggerEventId: scheduledUpdate.wakeEventId,
              workflowId,
              workflowWakeRevision: scheduledUpdate.workflowWakeRevision,
            };
          } else {
            if (!run) throw new Error("scheduled task run was not created");
            const scheduledRun = run;
            const session = await requireSession(dispatchDb, task.workspaceId, existingSessionId!);
            if (
              (await bindScheduledRunToExistingSession(dispatchDb, {
                accountId: task.accountId,
                workspaceId: task.workspaceId,
                runId: run.id,
                session,
              })) === "cancelled"
            ) {
              return {
                kind: "blocked" as const,
                result: { action: "blocked" as const, reason: "scheduled_run_terminal" as const },
                run: { ...run, status: "skipped" as const, error: "session_cancelled" },
              };
            }
            // A user-cancelled (terminal) reusable session must not be revived and
            // re-billed on the next fire. This cheap check gives an early answer;
            // the locked admission check below remains authoritative. Mirrors
            // apps/api/src/domain/sessions.ts.
            assertReusableSessionRevivable(session.status);
            // Slack routing remains bound to the reusable chat; execution
            // attachments come from its accepted target snapshot.
            assertReusableSessionBindingMatches(session, task);
            const waitingRuns =
              input.triggerType === "scheduled" && !deferPublications
                ? await schedulesWaitingRuns(baseService, {
                    workspaceId: task.workspaceId,
                    taskId: task.id,
                    newerRunId: run.id,
                    intoSessionId: session.id,
                  })
                : [];
            const occurrencePayload = await scheduledOccurrencePayloadForRun(dispatchDb, {
              task,
              run,
              tools: taskTools,
              degradedAccounts,
            });
            const deliver = async (deliverDb: Database, waitEnded: boolean) =>
              await addSessionSystemUpdateWithSourceMutation(
                deliverDb,
                {
                  accountId: task.accountId,
                  workspaceId: task.workspaceId,
                  sessionId: session.id,
                  kind: "scheduled_occurrence",
                  classification: "info",
                  sourceId: run.id,
                  dedupeKey: `scheduled-task-run:${run.id}`,
                  summary: task.agentConfig.prompt,
                  payload: occurrencePayload,
                  lineage: {
                    scheduledTaskId: task.id,
                    scheduledTaskRunId: run.id,
                    ...(causalHumanSubjectId ? { causalHumanSubjectId } : {}),
                    ...(taskConnectionAuthoritySubjectId
                      ? { connectionAuthoritySubjectId: taskConnectionAuthoritySubjectId }
                      : {}),
                    ...(taskXaiProviderAccountAuthoritySnapshot.scope === "user" &&
                    task.createdBy.kind === "subject"
                      ? { xaiAuthoritySubjectId: task.createdBy.subjectId }
                      : {}),
                    ...(claudeAuthoritySubjectId ? { claudeAuthoritySubjectId } : {}),
                  },
                  personalConnectionDelegations: taskPersonalConnectionDelegations,
                  mcpAccountBindings: taskMcpAccountBindings,
                  xaiProviderAccountAuthoritySnapshot: taskXaiProviderAccountAuthoritySnapshot,
                  claudeProviderAccountAuthoritySnapshot:
                    taskClaudeProviderAccountAuthoritySnapshot,
                  subscriptionAuthority: taskSubscriptionAuthority,
                  scheduledTaskRunId: run.id,
                },
                async (tx, wakeEventId, _updateId, rejectionReason) => {
                  if (!wakeEventId) {
                    steerOutcome = null;
                    const error = scheduledSessionRejectionError(rejectionReason);
                    await settleScheduledTaskRunInTransaction(tx, {
                      workspaceId: task.workspaceId,
                      runId: scheduledRun.id,
                      sessionId: session.id,
                      triggerEventId: null,
                      status: "skipped",
                      error,
                    });
                    return;
                  }
                  steerOutcome = await settleDeliveredRunInTransaction(tx, {
                    accountId: task.accountId,
                    workspaceId: task.workspaceId,
                    runId: scheduledRun.id,
                    sessionId: session.id,
                    triggerEventId: wakeEventId,
                  });
                },
                {
                  requireIdleSession: task.overlapPolicy === "skip",
                  refusePaused: true,
                  replaceWaitingOccurrencesOf:
                    input.triggerType === "scheduled"
                      ? { taskId: task.id, runId: scheduledRun.id, waitEnded }
                      : undefined,
                  prepareSource: async (tx, sessionId) => {
                    const goalEvents =
                      task.runMode === "reusable_session" &&
                      goalSpec &&
                      scheduledRun.status === "queued"
                        ? await upsertScheduledSessionGoalForRun(tx, {
                            accountId: task.accountId,
                            workspaceId: task.workspaceId,
                            sessionId,
                            runId: scheduledRun.id,
                            text: goalSpec.text,
                            successCriteria: goalSpec.successCriteria ?? null,
                            maxAutoContinuations: goalSpec.maxAutoContinuations ?? null,
                            ...(goalSpec.mutationPolicy
                              ? { mutationPolicy: goalSpec.mutationPolicy }
                              : {}),
                          })
                        : [];
                    const incidentSource = incidentPreflightRequired
                      ? await prepareIncidentTelemetrySource({
                          tx,
                          settings,
                          taskId: task.id,
                          workspaceId: task.workspaceId,
                          sessionId,
                          alertOccurrenceLabels: structuredAlertOccurrence?.labels ?? null,
                          acceptedExecution,
                        })
                      : undefined;
                    return withPreparedEvents(
                      {
                        ...(incidentSource ?? {}),
                        ...(goalEvents.length > 0 ? { events: goalEvents } : {}),
                      },
                      await continuedChatRepositoryEvents(tx, session, scheduledRun.id),
                    );
                  },
                },
              );
            // A run of this schedule still waiting for capacity here gives way
            // to this one, which then never joins that older turn. When this one
            // is refused the older run keeps waiting.
            const waitingHere = waitingRuns.find((waiting) => waiting.sessionId === session.id);
            olderRunsWaitElsewhere = waitingRuns.some(
              (waiting) => waiting.sessionId !== session.id,
            );
            const bundled =
              (waitingHere
                ? await acceptInPlaceOfWaitingRun(baseService, waitingHere, async (tx) => {
                    const delivered = await deliver(tx, true);
                    return delivered.added || delivered.reason === "duplicate" ? delivered : null;
                  })
                : null) ?? (await deliver(dispatchDb, false));
            if (
              bundled.reason === "session_cancelled" ||
              bundled.reason === "session_not_idle" ||
              bundled.reason === "session_waiting_capacity" ||
              bundled.reason === "session_paused" ||
              bundled.reason === "workspace_paused"
            ) {
              const error = scheduledSessionRejectionError(bundled.reason);
              return {
                kind: "blocked" as const,
                result: { action: "blocked" as const, reason: "scheduled_run_terminal" as const },
                run: { ...run, status: "skipped" as const, error },
              };
            }
            if (bundled.added) {
              recordUserMessageAccepted(baseService.observability, { surface: "scheduled" });
            }
            if (bundled.added && bundled.events.length > 0) {
              if (deferPublications) {
                deferredEvents.push({
                  sessionId: session.id,
                  events: bundled.events,
                });
              } else {
                await publishDurableSessionEvents(
                  bus,
                  task.workspaceId,
                  session.id,
                  bundled.events,
                );
              }
            }
            result = {
              action: "signal",
              accountId: task.accountId,
              workspaceId: task.workspaceId,
              sessionId: session.id,
              triggerEventId: bundled.wakeEventId,
              workflowId: workflowIdForSession(session.id),
              workflowWakeRevision: bundled.workflowWakeRevision,
            };
          }
        } catch (error) {
          const terminalError = scheduledRunRecoveryTerminalError(error);
          if (!terminalError) throw error;
          await markScheduledTaskRunFailedIfQueued(
            dispatchDb,
            task.workspaceId,
            run.id,
            terminalError.code,
          );
          return {
            kind: "blocked" as const,
            result: scheduledRunTerminalResult(terminalError.code),
            run: { ...run, status: "failed" as const, error: terminalError.code },
          };
        }
        await recordUsageEvent(dispatchDb, {
          accountId: task.accountId,
          workspaceId: task.workspaceId,
          eventType: "agent_run.created",
          quantity: 1,
          unit: "run",
          sourceResourceType: "scheduled_task_run",
          sourceResourceId: run.id,
          sessionId: result.sessionId,
          initiator: input.initiator ?? {
            kind: "service",
            subjectId: "scheduler",
          },
          initiatorContext: {
            scheduledTaskId: task.id,
            scheduledTaskRunId: run.id,
          },
          origin: "scheduled_task",
          idempotencyKey:
            input.agentRunUsageIdempotencyKey ?? `usage:agent_run.created:scheduled:${run.id}`,
        });
        return { kind: "complete" as const, result, run };
      };

      let dispatchOutcome: Awaited<ReturnType<typeof executeDispatch>>;
      try {
        dispatchOutcome = incidentPreflightRequired
          ? await withSessionActivityRlsContext(
              db,
              { accountId: task.accountId, workspaceId: task.workspaceId },
              async (tx) => await executeDispatch(tx, true),
            )
          : // A machine is asked whether it is online while the run is dispatched,
            // which must not happen under the locks a replacement holds.
            await executeDispatch(
              db,
              false,
              input.triggerType === "scheduled" && !resolvedMachineTarget,
            );
        if (dispatchOutcome.kind === "replaces_waiting_run") {
          // The older run gives way only when this one is dispatched as a whole.
          // Otherwise it still holds this one back, unless it finished meanwhile.
          const inItsPlace = await acceptInPlaceOfWaitingRun(
            baseService,
            dispatchOutcome.waitingRun,
            async (tx) => {
              deferredEvents.length = 0;
              const outcome = await executeDispatch(tx, true);
              if (outcome.kind === "complete") return outcome;
              // Rolled back with everything else, so say why it failed.
              if (outcome.kind === "blocked" && outcome.run?.status === "failed") {
                throw new Error(outcome.run.error ?? "scheduled run failed");
              }
              return null;
            },
          );
          if (!inItsPlace) deferredEvents.length = 0;
          dispatchOutcome = inItsPlace ?? (await executeDispatch(db, false));
        }
      } catch (error) {
        if (error instanceof IncidentTelemetryPreflightBlockedError) {
          return { action: "blocked", reason: error.reason };
        }
        const terminalError = scheduledRunRecoveryTerminalError(error);
        if (terminalError?.code === "scheduled_model_unavailable") {
          // The fresh-run admission rolled back the run insert. Record the
          // refusal as a visible run so the schedule never fails silently.
          return await refuseAdmission("scheduled_model_unavailable", false, terminalError.message);
        }
        throw error;
      }
      if (dispatchOutcome.kind === "replay") {
        return await replayScheduledTaskDispatch({
          db,
          bus,
          wakeSessionWorkflow,
          task,
          run: dispatchOutcome.run,
          acceptedExecution: dispatchOutcome.acceptedExecution,
        });
      }
      for (const deferred of deferredEvents) {
        await publishDurableSessionEvents(
          bus,
          task.workspaceId,
          deferred.sessionId,
          deferred.events,
        );
      }
      if (dispatchOutcome.kind === "blocked") return dispatchOutcome.result;
      if (dispatchOutcome.kind === "replaces_waiting_run") {
        throw new Error("scheduled run was neither dispatched nor skipped");
      }
      const interruptRevision = await interruptWaitingChat(db, bus, {
        accountId: task.accountId,
        workspaceId: task.workspaceId,
        sessionId: dispatchOutcome.result.sessionId,
        outcome: steerOutcome,
      });
      const result =
        interruptRevision === null
          ? dispatchOutcome.result
          : { ...dispatchOutcome.result, workflowWakeRevision: interruptRevision };
      if (wakeSessionWorkflow && result.workflowWakeRevision !== null) {
        await wakeSessionWorkflow({
          accountId: result.accountId,
          workspaceId: result.workspaceId,
          sessionId: result.sessionId,
          workflowId: result.workflowId,
          wakeRevision: result.workflowWakeRevision,
        });
      }
      // This run has its chat now, so older ones still waiting for capacity in
      // other chats give way to it.
      if (
        input.triggerType === "scheduled" &&
        (task.runMode === "new_session_per_run" || olderRunsWaitElsewhere)
      ) {
        await replaceSchedulesWaitingRuns(baseService, {
          workspaceId: task.workspaceId,
          taskId: task.id,
          newerRunId: dispatchOutcome.run.id,
        });
      }
      return result;
    },
  };
  return {
    /**
     * Paces an organization's scheduled starts (docs/scheduled-task-access.md,
     * "Start pacing"): schedules due at the same instant start a couple of
     * seconds apart instead of all opening connections and planning their
     * first statements together. Best effort: a failure returns 0 so pacing
     * never blocks a run.
     */
    reserveScheduledTaskStartSlot: async (input: {
      accountId: string;
      workspaceId: string;
      taskId: string;
    }): Promise<{ delayMs: number }> => {
      try {
        const { db, settings } = await services();
        let delayMs = await reserveScheduledTaskStartSlot(db, {
          accountId: input.accountId,
          spacingMs: settings.scheduledTaskStartSpacingMs ?? 2_000,
          maxDelayMs: settings.scheduledTaskStartMaxDelayMs ?? 60_000,
        });
        if (delayMs > 0) {
          // Only a delayed start reads its schedule: an interval schedule is
          // never held back for half its period or more.
          const schedule = await readScheduledTaskScheduleSpec(db, input);
          delayMs = Math.min(delayMs, scheduledTaskStartDelayCapMs(schedule));
          console.info("scheduled task start paced", {
            workspaceId: input.workspaceId,
            taskId: input.taskId,
            delayMs,
          });
        }
        return { delayMs };
      } catch (error) {
        console.warn("scheduled task start pacing failed; starting now", {
          workspaceId: input.workspaceId,
          taskId: input.taskId,
          error: error instanceof Error ? error.message : String(error),
        });
        return { delayMs: 0 };
      }
    },
    recordScheduledTaskDispatchFailure: async (
      input: Extract<DispatchScheduledTaskRunInput, { triggerType: "scheduled" | "event" }>,
    ): Promise<void> => {
      const { db } = await services();
      try {
        await recordScheduledTaskAdmissionRefusal(db, {
          ...(input.triggerType === "scheduled" ? { clockRevision: input.clockRevision ?? 0 } : {}),
          workspaceId: input.workspaceId,
          taskId: input.taskId,
          triggerType: input.triggerType,
          producerKey: scheduledTaskRunProducerKey(input),
          reason: SCHEDULED_TASK_DISPATCH_EXHAUSTED,
          retryable: true,
          onRecorded: async (tx, run, ownerSubjectId) => {
            if (ownerSubjectId === null) return;
            // Reuse the blocker receipt and its owner inbox notice. Commit
            // them with the run, so a later fire or an older API reviewer
            // cannot supersede the failure before the owner is told.
            await reviewScheduledTaskBlockers(tx, run.workspaceId, run.taskId, ({ review }) =>
              review && review.state !== "clear"
                ? { kind: "none", reviewedRunId: review.state === "notified" ? run.id : null }
                : {
                    kind: "block",
                    state: "notified",
                    reason: SCHEDULED_TASK_DISPATCH_EXHAUSTED,
                    message: `Opengeni could not start this run after several attempts. Open the automation to see the failed run.${
                      input.triggerType === "event"
                        ? " The event that started it wasn't handled and isn't tried again."
                        : ""
                    }`,
                    blockedRunId: run.id,
                    blockedSince: new Date(run.createdAt),
                    reviewedRunId: run.id,
                    notice: null,
                    requireInboxNotice: true,
                  },
            );
          },
        });
      } catch (error) {
        if (error instanceof ObsoleteScheduledTaskFire) return;
        // A workspace deleted while dispatch was retrying has no run history.
        if (!(error instanceof WorkspaceNotFoundError && error.workspaceId === input.workspaceId)) {
          throw error;
        }
      }
    },
    dispatchScheduledTaskRun: async (input: DispatchScheduledTaskRunInput) => {
      const result = await retryScheduledTaskAdmission(() =>
        activities.dispatchScheduledTaskRun(input),
      ).catch(async (error: unknown): Promise<DispatchScheduledTaskRunResult> => {
        if (!(error instanceof ObsoleteScheduledTaskFire)) throw error;
        // A concurrent delivery may have committed before the edit. Recover
        // only that immutable producer; never retry a stale fresh dispatch.
        if (
          await getScheduledTaskRunByProducerKey((await services()).db, {
            workspaceId: input.workspaceId,
            taskId: input.taskId,
            triggerType: input.triggerType,
            producerKey: scheduledTaskRunProducerKey(input),
          })
        )
          return activities.dispatchScheduledTaskRun(input);
        return { action: "blocked", reason: "scheduled_fire_obsolete" };
      });
      // A pull request event's run that was refused before its chat started
      // says so on the pull request (scheduled-refusal-pr-comments.ts). Best
      // effort and not awaited: GitHub's latency never holds up dispatch.
      if (input.triggerType === "event" && result.action === "blocked") {
        let producerKey: string | null = null;
        try {
          producerKey = scheduledTaskRunProducerKey(input);
        } catch {
          producerKey = null;
        }
        if (producerKey) {
          const key = producerKey;
          void services()
            .then(({ db, settings, observability }) =>
              commentOnRefusedPullRequests(
                {
                  db,
                  settings,
                  lookup: eventRepositoryLookup(settings),
                  warn: (message, fields) => observability.warn(message, fields),
                },
                { workspaceId: input.workspaceId, taskId: input.taskId, producerKey: key },
              ),
            )
            .catch(() => undefined);
        }
      }
      // A one-time event automation (such as a Linked panel wake) woke an
      // existing chat that started in a Slack thread: its answer goes back to
      // that thread. Recurring automations into the chat don't. Best effort;
      // see docs/session-status-and-links.md.
      if (input.triggerType === "event" && result.action === "signal") {
        const { db, observability } = await services();
        await reopenSlackThreadForOneTimeWake(db, {
          ...result,
          taskId: input.taskId,
        }).catch((error: unknown) =>
          observability.warn("Reopening the Slack thread for an event wake failed", {
            sessionId: result.sessionId,
            error: error instanceof Error ? error.message : String(error),
          }),
        );
      }
      return result;
    },
  };
}

/**
 * Reopen the Slack thread delivery of a chat a one-time event automation just
 * woke, from just before the wake's message, so only the woken run's answer
 * posts there. Recurring automations into the chat leave the thread alone.
 */
export async function reopenSlackThreadForOneTimeWake(
  db: Database,
  wake: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    triggerEventId: string;
    taskId: string;
  },
): Promise<"reopened" | "marked" | null> {
  const task = await getScheduledTask(db, wake.workspaceId, wake.taskId);
  if (!task?.events?.once) return null;
  const interaction = await getSlackInteractionForSession(db, {
    accountId: wake.accountId,
    workspaceId: wake.workspaceId,
    sessionId: wake.sessionId,
  });
  if (!interaction) return null;
  const trigger = await getSessionEvent(db, wake.workspaceId, wake.triggerEventId);
  if (!trigger || trigger.sessionId !== wake.sessionId) return null;
  return await reopenSlackInteractionDeliveryAfter(db, {
    id: interaction.id,
    accountId: interaction.accountId,
    workspaceId: interaction.workspaceId,
    afterSequence: trigger.sequence - 1,
  });
}
