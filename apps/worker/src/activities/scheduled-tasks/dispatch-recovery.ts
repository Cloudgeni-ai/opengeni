import {
  OPENGENI_SLACK_BOT_SESSION_METADATA_KEY,
  type ScheduledTask,
  type ScheduledTaskRun,
  type ScheduledTaskRunAcceptedExecution,
  type ScheduledTaskRunSteerOutcome,
  type SessionEvent,
  stableJson,
  withSessionUnattendedMetadata,
} from "@opengeni/contracts";
import {
  type ProductUsageMetricsSink,
  openGeniSlackBotMetadata,
  recordUserMessageAccepted,
  requireOpenGeniSlackBotConnection,
  scheduledSlackBotConnectionId,
} from "@opengeni/core";
import {
  type Database,
  type PrepareSessionSystemUpdateSourceResult,
  SessionSpawnDeniedDbError,
  addSessionSystemUpdateWithSourceMutation,
  bindScheduledTaskRunSessionInTransaction,
  type createSession,
  createSessionWithIdempotencyKeyResult,
  enqueueSessionWorkflowWakeIfRunnable,
  getEventOccurrenceForScheduledTaskRun,
  getScheduledScopedRigVersionMetadata,
  getScheduledTaskCreatorPolicy,
  getScheduledTaskSubscriptionAuthority,
  getSessionCreationExecutionPolicy,
  initializeSessionStartAtomically,
  markScheduledTaskRunSkippedIfQueued,
  materializeScheduledTaskReusableSessionFromRun,
  metadataWithAgentConfigCreateIdentity,
  recordUsageEvent,
  requireSession,
  scheduledRunHasLimitedCredential,
  scheduledTaskPreviousRunOverlap,
  scheduledTaskRunOwnerOnly,
  settleScheduledTaskRunInTransaction,
  upsertScheduledSessionGoalForRun,
} from "@opengeni/db";
import { publishDurableSessionEvents } from "@opengeni/events";
import {
  attachScheduledEventRepositories,
  attachesEventRepositories,
  continuedAgentChatRepositoryResources,
  eventRepositoryLookup,
  githubEventRepositories,
  scheduledEventRepositoryResources,
  sessionResourcesMatchEventRun,
} from "../../scheduled-event-repositories";
import { workflowIdForSession } from "../common";
import type {
  ControlActivityServices,
  DispatchScheduledTaskRunInput,
  DispatchScheduledTaskRunResult,
  WakeSessionWorkflowSignal,
} from "../types";
import {
  ScheduledRunTerminalAuthorityError,
  scheduledOverlapSkipError,
  scheduledSessionRejectionError,
} from "./dispatch-outcomes";
import { prepareIncidentTelemetrySource } from "./incident-telemetry";
import {
  scheduledOccurrencePayloadForRun,
  scheduledRunLimitLineage,
  scheduledSessionExecutionPolicyMetadata,
} from "./occurrence";
import { interruptWaitingChat, settleDeliveredRunInTransaction } from "./interrupt-chat";
import { acceptedScheduledMachineTarget } from "./personal-machine";
import {
  assertReusableSessionBindingMatches,
  bindScheduledRunToExistingSession,
  recordScheduledSessionCreated,
  stampScheduledSessionTitle,
} from "./session-binding";
import {
  scheduledCreatorSessionPolicyInput,
  scheduledGeneratedChatSettings,
  unattendedSettingFor,
} from "./session-policy";
import { seedScheduledGeneratedSessionRoute } from "./session-route";

/** A system update's prepared source with `events` appended after its own. */
export function withPreparedEvents(
  source: PrepareSessionSystemUpdateSourceResult | undefined,
  events: readonly SessionEvent[],
): PrepareSessionSystemUpdateSourceResult | undefined {
  if (events.length === 0) return source;
  return { ...(source ?? {}), events: [...(source?.events ?? []), ...events] };
}

export async function recoverBoundScheduledTaskDispatch(input: {
  db: Database;
  observability?: ProductUsageMetricsSink | undefined;
  bus: ControlActivityServices["bus"];
  settings: ControlActivityServices["settings"];
  wakeSessionWorkflow: WakeSessionWorkflowSignal | null;
  run: ScheduledTaskRun;
  acceptedExecution: ScheduledTaskRunAcceptedExecution;
  input: DispatchScheduledTaskRunInput;
}): Promise<DispatchScheduledTaskRunResult> {
  const { task } = input.acceptedExecution;
  if (input.run.status !== "queued") {
    throw new Error("scheduled run is not an exact queued recovery");
  }
  const generatedSession =
    task.runMode === "new_session_per_run" ||
    (task.runMode === "reusable_session" && task.reusableSessionId === null);
  // The immutable creator policy determines standing session authority, not
  // a manual caller's per-run ceiling. Read it for creation and recovery checks.
  const recoveredCreatorPolicy = generatedSession
    ? await getScheduledTaskCreatorPolicy(input.db, task.workspaceId, task.id)
    : null;
  const frozenSlack = input.acceptedExecution.resolvedSlackBotConnection;
  if (frozenSlack) {
    const currentSlack = await requireOpenGeniSlackBotConnection(
      input.db,
      task.workspaceId,
      frozenSlack.id,
    );
    const currentMetadata = openGeniSlackBotMetadata(currentSlack.metadata);
    if (
      currentSlack.version !== frozenSlack.version ||
      currentSlack.verifiedInstallVersion !== frozenSlack.verifiedInstallVersion ||
      stableJson(currentMetadata) !== stableJson(frozenSlack.metadata)
    ) {
      throw new ScheduledRunTerminalAuthorityError(
        "scheduled_slack_authority_changed",
        "scheduled Slack bot authority changed after run admission",
      );
    }
  }
  // An agent's GitHub event run's chat may also hold the repositories its events are about.
  const recoversEventRun = attachesEventRepositories(task, input.run);
  const recoveredEventRepositoryIds = new Set<number>(
    recoversEventRun
      ? githubEventRepositories(
          (await getEventOccurrenceForScheduledTaskRun(input.db, task.workspaceId, input.run.id))
            ?.events ?? [],
        ).map((repository) => repository.id)
      : [],
  );
  let session: Awaited<ReturnType<typeof createSession>>;
  const overlap =
    !input.run.sessionId && task.runMode === "new_session_per_run" && task.overlapPolicy === "skip"
      ? await scheduledTaskPreviousRunOverlap(input.db, {
          workspaceId: task.workspaceId,
          taskId: task.id,
          runId: input.run.id,
        })
      : null;
  if (input.run.sessionId) {
    session = await requireSession(input.db, task.workspaceId, input.run.sessionId);
    // Preserve the reusable chat's Slack routing.
    if (!generatedSession) assertReusableSessionBindingMatches(session, task);
  } else if (overlap) {
    await markScheduledTaskRunSkippedIfQueued(input.db, {
      workspaceId: task.workspaceId,
      runId: input.run.id,
      sessionId: null,
      error: scheduledOverlapSkipError(overlap),
    });
    return { action: "blocked", reason: "scheduled_run_terminal" };
  } else if (generatedSession) {
    const rig = input.acceptedExecution.resolvedRig;
    if (rig) {
      const retained = await getScheduledScopedRigVersionMetadata(
        input.db,
        {
          accountId: task.accountId,
          workspaceId: task.workspaceId,
          subjectId:
            input.acceptedExecution.personalResourceAuthoritySubjectId ?? task.createdBy.subjectId,
        },
        rig.id,
        rig.versionId,
      );
      if (!retained) {
        throw new ScheduledRunTerminalAuthorityError(
          "scheduled_rig_authority_changed",
          "scheduled rig changed after run admission",
        );
      }
    }
    const taskMetadata = { ...task.agentConfig.metadata };
    delete taskMetadata[OPENGENI_SLACK_BOT_SESSION_METADATA_KEY];
    const created = await createSessionWithIdempotencyKeyResult(input.db, {
      accountId: task.accountId,
      workspaceId: task.workspaceId,
      initialMessage: task.agentConfig.prompt,
      // The same rule as admission, from the same accepted task snapshot.
      ...unattendedSettingFor(task.agentConfig),
      resources: task.agentConfig.resources,
      bundledSkillIds: task.agentConfig.bundledSkillIds,
      tools: input.acceptedExecution.resolvedTools,
      toolPolicy: input.acceptedExecution.generatedSessionBinding?.toolPolicy ?? {
        mode: "explicit",
        inheritedFromSessionId: null,
      },
      firstPartyMcpTools: input.acceptedExecution.resolvedFirstPartyMcpTools,
      firstPartyMcpPermissions: input.acceptedExecution.resolvedFirstPartyMcpPermissions,
      ...(input.acceptedExecution.resolvedAgentConfig
        ? { agentConfig: input.acceptedExecution.resolvedAgentConfig }
        : {}),
      ...(input.acceptedExecution.resolvedAgentInstructions !== undefined
        ? { instructions: input.acceptedExecution.resolvedAgentInstructions }
        : {}),
      // The same agent as the first attempt, from the accepted task snapshot:
      // without it the chat would lose the agent's Instructions, Can use and
      // Memory tools while keeping its Memory guidance.
      ...(task.agentConfig.agentId
        ? { agent: { id: task.agentConfig.agentId, subjectId: task.ownerSubjectId } }
        : {}),
      ...scheduledGeneratedChatSettings(
        task.agentConfig,
        scheduledCreatorSessionPolicyInput(recoveredCreatorPolicy?.sessionPolicy ?? null),
      ),
      ...(task.vaultPolicy ? { vaultPolicy: task.vaultPolicy } : {}),
      // The same Only me rule as admission: a private task, or an event only its owner may see.
      ...(task.visibility === "private" ||
      (input.run.triggerType === "event" &&
        task.runMode === "new_session_per_run" &&
        (await scheduledTaskRunOwnerOnly(input.db, task.workspaceId, input.run.id)))
        ? {
            visibility: "user_private" as const,
            scheduledSourceRunId: input.run.id,
          }
        : {}),
      metadata: {
        ...taskMetadata,
        ...scheduledSessionExecutionPolicyMetadata(
          input.acceptedExecution.turnExecutionPolicy,
          recoveredCreatorPolicy?.credentialRestriction,
        ),
        model: input.acceptedExecution.resolvedModel,
        reasoningEffort: input.acceptedExecution.resolvedReasoningEffort,
        scheduledTaskId: task.id,
        scheduledTaskRunMode: task.runMode,
        ...(task.agentConfig.goal ? { scheduledTaskGoal: task.agentConfig.goal } : {}),
        scheduledTaskRunId: input.run.id,
        ...(frozenSlack ? { [OPENGENI_SLACK_BOT_SESSION_METADATA_KEY]: frozenSlack.id } : {}),
      },
      createdBy: {
        kind: "service",
        subjectId: "scheduler",
        label: "OpenGeni scheduler",
      },
      createdByContext: {
        scheduledTaskId: task.id,
        scheduledTaskRunId: input.run.id,
      },
      model: input.acceptedExecution.resolvedModel,
      reasoningEffort: input.acceptedExecution.resolvedReasoningEffort,
      latencyMode: input.acceptedExecution.resolvedLatencyMode,
      sandboxBackend: input.acceptedExecution.resolvedSandboxBackend,
      sandboxOs: input.acceptedExecution.resolvedSandboxOs,
      rigId: rig?.id ?? null,
      rigVersionId: rig?.versionId ?? null,
      personalConnectionDelegations: [],
      initialXaiProviderAccountAuthoritySnapshot:
        input.acceptedExecution.xaiProviderAccountAuthoritySnapshot,
      initialClaudeProviderAccountAuthoritySnapshot:
        input.acceptedExecution.claudeProviderAccountAuthoritySnapshot,
      maxNestedAgentDepthOverride: task.agentConfig.maxNestedAgentDepth ?? null,
      frozenNestedAgentDepthPolicy: {
        effectiveMaxNestedAgentDepth:
          input.acceptedExecution.generatedSessionBinding!.effectiveMaxNestedAgentDepth,
        nestedAgentDepthPolicySource:
          input.acceptedExecution.generatedSessionBinding!.nestedAgentDepthPolicySource,
      },
      frozenCodexCompactionMode:
        input.acceptedExecution.generatedSessionBinding!.codexCompactionMode,
      allowNestedAgentDepthIncrease: true,
      subjectId: `scheduled_task:${task.id}`,
      createIdempotencyKey:
        input.acceptedExecution.generatedSessionBinding?.createIdempotencyKey ??
        (() => {
          throw new ScheduledRunTerminalAuthorityError(
            "scheduled_generated_session_binding_missing",
            "scheduled generated session binding is missing",
          );
        })(),
      beforeCreateCommit: async (tx, sessionId) => {
        await bindScheduledTaskRunSessionInTransaction(tx, {
          accountId: task.accountId,
          workspaceId: task.workspaceId,
          runId: input.run.id,
          sessionId,
        });
      },
    });
    if (created.denied) throw new SessionSpawnDeniedDbError(created.denial);
    session = created.session;
    if (created.created) recordScheduledSessionCreated(input.observability);
    if (!created.created) {
      await bindScheduledTaskRunSessionInTransaction(input.db, {
        accountId: task.accountId,
        workspaceId: task.workspaceId,
        runId: input.run.id,
        sessionId: session.id,
      });
    }
  } else {
    const targetSessionId =
      task.runMode === "existing_session" ? task.targetSessionId : task.reusableSessionId;
    if (!targetSessionId) {
      throw new ScheduledRunTerminalAuthorityError(
        "scheduled_target_session_unavailable",
        "scheduled accepted target session is unavailable",
      );
    }
    session = await requireSession(input.db, task.workspaceId, targetSessionId);
    // Same backstop for a first attempt that died before its bind landed.
    assertReusableSessionBindingMatches(session, task);
    if (
      (await bindScheduledRunToExistingSession(input.db, {
        accountId: task.accountId,
        workspaceId: task.workspaceId,
        runId: input.run.id,
        session,
      })) === "cancelled"
    ) {
      return { action: "blocked", reason: "scheduled_run_terminal" };
    }
  }
  if (generatedSession) {
    session = await seedScheduledGeneratedSessionRoute({
      db: input.db,
      bus: input.bus,
      settings: input.settings,
      task,
      target: acceptedScheduledMachineTarget(input.acceptedExecution),
      runId: input.run.id,
      session,
      deferPublications: false,
      deferredEvents: [],
    });
  }
  if (session.status === "cancelled") {
    await markScheduledTaskRunSkippedIfQueued(input.db, {
      workspaceId: task.workspaceId,
      runId: input.run.id,
      sessionId: session.id,
      error: "session_cancelled",
    });
    return { action: "blocked", reason: "scheduled_run_terminal" };
  }
  if (generatedSession) {
    const expectedCreateKey = input.acceptedExecution.generatedSessionBinding?.createIdempotencyKey;
    if (!expectedCreateKey) {
      throw new ScheduledRunTerminalAuthorityError(
        "scheduled_generated_session_binding_missing",
        "scheduled generated session binding is missing",
      );
    }
    const generatedBinding = input.acceptedExecution.generatedSessionBinding!;
    const canonicalGeneratedRunId =
      task.runMode === "reusable_session" && typeof session.metadata.scheduledTaskRunId === "string"
        ? session.metadata.scheduledTaskRunId
        : input.run.id;
    // The public Session policy follows the latest started turn. Recovery must
    // instead validate the immutable creation binding accepted by this run.
    const creationPolicy = await getSessionCreationExecutionPolicy(
      input.db,
      task.workspaceId,
      session.id,
    );
    const expectedTaskMetadata = { ...task.agentConfig.metadata };
    delete expectedTaskMetadata[OPENGENI_SLACK_BOT_SESSION_METADATA_KEY];
    const expectedMetadata = metadataWithAgentConfigCreateIdentity(
      {
        ...expectedTaskMetadata,
        ...scheduledSessionExecutionPolicyMetadata(
          input.acceptedExecution.turnExecutionPolicy,
          recoveredCreatorPolicy?.credentialRestriction,
        ),
        model: input.acceptedExecution.resolvedModel,
        reasoningEffort: input.acceptedExecution.resolvedReasoningEffort,
        scheduledTaskId: task.id,
        scheduledTaskRunMode: task.runMode,
        ...(task.agentConfig.goal ? { scheduledTaskGoal: task.agentConfig.goal } : {}),
        scheduledTaskRunId: canonicalGeneratedRunId,
        ...(frozenSlack ? { [OPENGENI_SLACK_BOT_SESSION_METADATA_KEY]: frozenSlack.id } : {}),
      },
      input.acceptedExecution.resolvedAgentConfig,
    );
    if (
      session.createIdempotencyKey !== expectedCreateKey ||
      session.initialMessage !== task.agentConfig.prompt ||
      session.instructions !== (input.acceptedExecution.resolvedAgentInstructions ?? null) ||
      session.policyRole !== null ||
      stableJson(session.skills) !== stableJson(task.agentConfig.skills ?? []) ||
      stableJson(session.toolPolicy) !==
        stableJson(
          generatedBinding.toolPolicy ?? { mode: "explicit", inheritedFromSessionId: null },
        ) ||
      session.toolPolicyVersion !== 1 ||
      stableJson(
        session.mcpServers
          .map((server) => [server.id, server.url, server.headerNames.length])
          .sort(),
      ) !==
        stableJson(
          (task.agentConfig.mcpServers ?? []).map((server) => [server.id, server.url, 0]).sort(),
        ) ||
      session.parentSessionId !== null ||
      session.rootSessionId !== session.id ||
      session.nestedAgentDepth !== 0 ||
      session.effectiveMaxNestedAgentDepth !== generatedBinding.effectiveMaxNestedAgentDepth ||
      session.nestedAgentDepthPolicySource !== generatedBinding.nestedAgentDepthPolicySource ||
      session.nestedAgentDepthPolicySessionId !==
        (generatedBinding.nestedAgentDepthPolicySource === "session" ? session.id : null) ||
      session.sandboxGroupId !== session.id ||
      session.channelId !== null ||
      session.codexCompactionMode !== generatedBinding.codexCompactionMode ||
      // Session reads project the frozen `started_unattended` column into the
      // reserved unattended key; the scheduler never writes that key itself.
      stableJson(withSessionUnattendedMetadata(session.metadata, false)) !==
        stableJson(expectedMetadata) ||
      session.createdBy.kind !== "service" ||
      session.createdBy.subjectId !== "scheduler" ||
      stableJson(session.createdByContext) !==
        stableJson({
          label: "OpenGeni scheduler",
          scheduledTaskId: task.id,
          scheduledTaskRunId: canonicalGeneratedRunId,
        }) ||
      (task.runMode === "new_session_per_run" &&
        input.acceptedExecution.alertOccurrenceLabels === null &&
        (session.metadata.scheduledTaskRunId !== input.run.id ||
          session.createdByContext.scheduledTaskRunId !== input.run.id)) ||
      creationPolicy?.model !== input.acceptedExecution.resolvedModel ||
      creationPolicy.reasoningEffort !== input.acceptedExecution.resolvedReasoningEffort ||
      creationPolicy.latencyMode !== input.acceptedExecution.resolvedLatencyMode ||
      session.sandboxBackend !== input.acceptedExecution.resolvedSandboxBackend ||
      session.sandboxOs !== input.acceptedExecution.resolvedSandboxOs ||
      session.activeSandboxId !==
        (acceptedScheduledMachineTarget(input.acceptedExecution)?.targetSandboxId ?? null) ||
      !sessionResourcesMatchEventRun({
        sessionResources: session.resources,
        taskResources: task.agentConfig.resources,
        eventRepositoryIds: recoveredEventRepositoryIds,
        agentRun: Boolean(task.agentConfig.agentId),
      }) ||
      stableJson(session.tools) !== stableJson(input.acceptedExecution.resolvedTools) ||
      stableJson(session.firstPartyMcpTools) !==
        stableJson(input.acceptedExecution.resolvedFirstPartyMcpTools) ||
      stableJson(session.firstPartyMcpPermissions) !==
        stableJson(input.acceptedExecution.resolvedFirstPartyMcpPermissions) ||
      stableJson(session.agent) !==
        stableJson(input.acceptedExecution.resolvedAgentConfig ?? null) ||
      session.maxNestedAgentDepthOverride !== (task.agentConfig.maxNestedAgentDepth ?? null) ||
      (session.rigId ?? null) !== (input.acceptedExecution.resolvedRig?.id ?? null) ||
      (session.rigVersionId ?? null) !== (input.acceptedExecution.resolvedRig?.versionId ?? null) ||
      scheduledSlackBotConnectionId(session.metadata) !== (frozenSlack?.id ?? null)
    ) {
      throw new ScheduledRunTerminalAuthorityError(
        "scheduled_generated_session_changed",
        "scheduled generated session differs from accepted execution",
      );
    }
  }
  let workflowId = workflowIdForSession(session.id);
  if (generatedSession) {
    // The repositories its events are about, if the dead dispatch had not
    // attached them yet (an attach the chat already has is a no-op).
    if (recoversEventRun) {
      const attached = await attachScheduledEventRepositories(
        { db: input.db, bus: input.bus },
        {
          workspaceId: task.workspaceId,
          runId: input.run.id,
          sessionId: session.id,
          deferPublication: false,
          resources: await scheduledEventRepositoryResources(
            input.db,
            { workspaceId: task.workspaceId, runId: input.run.id },
            eventRepositoryLookup(input.settings),
          ),
        },
      );
      if (attached.session) session = attached.session;
    }
    const goalSpec = task.agentConfig.goal ?? null;
    const started = await initializeSessionStartAtomically(input.db, {
      accountId: task.accountId,
      workspaceId: task.workspaceId,
      sessionId: session.id,
      reasoningEffortFallback: input.acceptedExecution.resolvedReasoningEffort,
      createdEventPayload: {
        scheduledTaskId: task.id,
        scheduledTaskRunId: input.run.id,
      },
      goal: goalSpec
        ? {
            text: goalSpec.text,
            successCriteria: goalSpec.successCriteria ?? null,
            maxAutoContinuations: goalSpec.maxAutoContinuations ?? null,
            ...(goalSpec.mutationPolicy ? { mutationPolicy: goalSpec.mutationPolicy } : {}),
            createdBy: "scheduled_task",
            limitedCredential: scheduledRunHasLimitedCredential(input.acceptedExecution),
          }
        : null,
      deferInitialTurn: true,
      deferredStatus: "queued",
    });
    workflowId = started.temporalWorkflowId;
    if (started.events.length > 0) {
      await publishDurableSessionEvents(input.bus, task.workspaceId, session.id, started.events);
    }
    if (task.runMode === "reusable_session") {
      await materializeScheduledTaskReusableSessionFromRun(input.db, {
        accountId: task.accountId,
        workspaceId: task.workspaceId,
        taskId: task.id,
        runId: input.run.id,
        sessionId: session.id,
        sourceTaskAuthorityRevision: input.run.taskAuthorityRevision!,
        sourceExecutionDigest: input.run.taskExecutionDigest!,
      });
    }
    // Same title the normal dispatch writes, from the same durable task row, in
    // the same position relative to session.created. A session the dead dispatch
    // already titled is left alone.
    const titleEvents = await stampScheduledSessionTitle(input.db, {
      workspaceId: task.workspaceId,
      sessionId: session.id,
      taskName: task.name,
    });
    if (titleEvents.length > 0) {
      await publishDurableSessionEvents(input.bus, task.workspaceId, session.id, titleEvents);
    }
  }
  // A recovered run that continues a chat of the agent attaches the agent's
  // repositories the chat lacks the way a dispatch does: read now, attached
  // in the locked transaction that admits the run.
  const continuedRepositoryResources =
    !generatedSession && session.agentId === task.agentConfig.agentId
      ? await continuedAgentChatRepositoryResources(input.db, task)
      : [];
  let steerOutcome: ScheduledTaskRunSteerOutcome | null = null;
  const scheduledUpdate = await addSessionSystemUpdateWithSourceMutation(
    input.db,
    {
      accountId: task.accountId,
      workspaceId: task.workspaceId,
      sessionId: session.id,
      kind: "scheduled_occurrence",
      classification: "info",
      sourceId: input.run.id,
      dedupeKey: `scheduled-task-run:${input.run.id}`,
      summary: task.agentConfig.prompt,
      payload: await scheduledOccurrencePayloadForRun(input.db, {
        task,
        run: input.run,
        tools: input.acceptedExecution.resolvedTools,
        degradedAccounts: input.acceptedExecution.degradedAccounts ?? [],
      }),
      lineage: {
        scheduledTaskId: task.id,
        scheduledTaskRunId: input.run.id,
        ...scheduledRunLimitLineage(input.acceptedExecution),
        ...(input.acceptedExecution.causalHumanSubjectId
          ? { causalHumanSubjectId: input.acceptedExecution.causalHumanSubjectId }
          : {}),
        ...(input.acceptedExecution.connectionAuthoritySubjectId
          ? {
              connectionAuthoritySubjectId: input.acceptedExecution.connectionAuthoritySubjectId,
            }
          : {}),
        ...(input.acceptedExecution.xaiAuthoritySubjectId
          ? { xaiAuthoritySubjectId: input.acceptedExecution.xaiAuthoritySubjectId }
          : {}),
        ...(input.acceptedExecution.claudeAuthoritySubjectId
          ? { claudeAuthoritySubjectId: input.acceptedExecution.claudeAuthoritySubjectId }
          : {}),
      },
      personalConnectionDelegations: input.acceptedExecution.personalConnectionDelegations,
      mcpAccountBindings: input.acceptedExecution.mcpAccountBindings ?? null,
      xaiProviderAccountAuthoritySnapshot:
        input.acceptedExecution.xaiProviderAccountAuthoritySnapshot,
      claudeProviderAccountAuthoritySnapshot:
        input.acceptedExecution.claudeProviderAccountAuthoritySnapshot,
      // Codex v2 (M3 PR 3b): the task's value frozen at creation, narrowed to
      // empty when the accepted revision's authorizer is not the owner.
      subscriptionAuthority: await getScheduledTaskSubscriptionAuthority(input.db, {
        workspaceId: task.workspaceId,
        taskId: task.id,
        revisionAuthorizerSubjectId:
          input.acceptedExecution.causalHumanAuthority?.subjectId ?? null,
        taskAuthorityRevision: task.authorityRevision,
      }),
      scheduledTaskRunId: input.run.id,
    },
    async (tx, wakeEventId, _updateId, rejectionReason) => {
      if (!wakeEventId) {
        const error = scheduledSessionRejectionError(rejectionReason);
        await settleScheduledTaskRunInTransaction(tx, {
          workspaceId: task.workspaceId,
          runId: input.run.id,
          sessionId: session.id,
          triggerEventId: null,
          status: "skipped",
          error,
        });
        return;
      }
      if (!generatedSession) {
        steerOutcome = await settleDeliveredRunInTransaction(tx, {
          accountId: task.accountId,
          workspaceId: task.workspaceId,
          runId: input.run.id,
          sessionId: session.id,
          triggerEventId: wakeEventId,
        });
        return;
      }
      await settleScheduledTaskRunInTransaction(tx, {
        workspaceId: task.workspaceId,
        runId: input.run.id,
        sessionId: session.id,
        triggerEventId: wakeEventId,
        status: "dispatched",
      });
    },
    {
      requireIdleSession: task.overlapPolicy === "skip" && !generatedSession,
      refusePaused: !generatedSession,
      prepareSource: async (tx, sessionId) => {
        const goal = task.agentConfig.goal;
        const goalEvents =
          !generatedSession && task.runMode === "reusable_session" && goal
            ? await upsertScheduledSessionGoalForRun(tx, {
                accountId: task.accountId,
                workspaceId: task.workspaceId,
                sessionId,
                runId: input.run.id,
                text: goal.text,
                successCriteria: goal.successCriteria ?? null,
                maxAutoContinuations: goal.maxAutoContinuations ?? null,
                ...(goal.mutationPolicy ? { mutationPolicy: goal.mutationPolicy } : {}),
              })
            : [];
        const incidentSource = input.acceptedExecution.incidentPreflightRequired
          ? await prepareIncidentTelemetrySource({
              tx,
              settings: input.settings,
              taskId: task.id,
              workspaceId: task.workspaceId,
              sessionId,
              alertOccurrenceLabels: input.acceptedExecution.alertOccurrenceLabels,
              acceptedExecution: input.acceptedExecution,
            })
          : undefined;
        const repositoryEvents =
          continuedRepositoryResources.length > 0
            ? (
                await attachScheduledEventRepositories(
                  { db: tx, bus: input.bus },
                  {
                    workspaceId: task.workspaceId,
                    runId: input.run.id,
                    sessionId,
                    deferPublication: true,
                    resources: continuedRepositoryResources,
                  },
                )
              ).events
            : [];
        return withPreparedEvents(
          {
            ...(incidentSource ?? {}),
            ...(goalEvents.length > 0 ? { events: goalEvents } : {}),
          },
          repositoryEvents,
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
    return { action: "blocked", reason: "scheduled_run_terminal" };
  }
  if (scheduledUpdate.added) {
    recordUserMessageAccepted(input.observability, { surface: "scheduled" });
  }
  if (scheduledUpdate.added && scheduledUpdate.events.length > 0) {
    await publishDurableSessionEvents(
      input.bus,
      task.workspaceId,
      session.id,
      scheduledUpdate.events,
    );
  }
  await recordUsageEvent(input.db, {
    accountId: task.accountId,
    workspaceId: task.workspaceId,
    eventType: "agent_run.created",
    quantity: 1,
    unit: "run",
    sourceResourceType: "scheduled_task_run",
    sourceResourceId: input.run.id,
    sessionId: session.id,
    initiator: input.acceptedExecution.triggerInitiator,
    initiatorContext: { scheduledTaskId: task.id, scheduledTaskRunId: input.run.id },
    origin: "scheduled_task",
    idempotencyKey:
      input.acceptedExecution.agentRunUsageIdempotencyKey ??
      `usage:agent_run.created:scheduled:${input.run.id}`,
  });
  await interruptWaitingChat(input.db, input.bus, {
    accountId: task.accountId,
    workspaceId: task.workspaceId,
    sessionId: session.id,
    outcome: steerOutcome,
  });
  const workflowWakeRevision = await enqueueSessionWorkflowWakeIfRunnable(input.db, {
    accountId: task.accountId,
    workspaceId: task.workspaceId,
    sessionId: session.id,
    temporalWorkflowId: workflowId,
    reason: "scheduled_retry",
  });
  const result = {
    action: generatedSession ? "start" : "signal",
    accountId: task.accountId,
    workspaceId: task.workspaceId,
    sessionId: session.id,
    triggerEventId: scheduledUpdate.wakeEventId,
    workflowId,
    workflowWakeRevision,
  } as const;
  if (input.wakeSessionWorkflow && workflowWakeRevision !== null) {
    await input.wakeSessionWorkflow({
      accountId: result.accountId,
      workspaceId: result.workspaceId,
      sessionId: result.sessionId,
      workflowId: result.workflowId,
      wakeRevision: workflowWakeRevision,
    });
  }
  return result;
}

export async function replayScheduledTaskDispatch(input: {
  db: Database;
  bus: ControlActivityServices["bus"];
  wakeSessionWorkflow: WakeSessionWorkflowSignal | null;
  task: ScheduledTask;
  run: ScheduledTaskRun;
  acceptedExecution: ScheduledTaskRunAcceptedExecution;
}): Promise<DispatchScheduledTaskRunResult> {
  if (!input.run.sessionId || !input.run.triggerEventId) {
    throw new Error("dispatched scheduled task run is missing its delivery identity");
  }
  const sessionId = input.run.sessionId;
  const triggerEventId = input.run.triggerEventId;
  await requireSession(input.db, input.task.workspaceId, sessionId);
  await recordUsageEvent(input.db, {
    accountId: input.task.accountId,
    workspaceId: input.task.workspaceId,
    eventType: "agent_run.created",
    quantity: 1,
    unit: "run",
    sourceResourceType: "scheduled_task_run",
    sourceResourceId: input.run.id,
    sessionId,
    initiator: input.acceptedExecution.triggerInitiator,
    initiatorContext: {
      scheduledTaskId: input.task.id,
      scheduledTaskRunId: input.run.id,
    },
    origin: "scheduled_task",
    idempotencyKey:
      input.acceptedExecution.agentRunUsageIdempotencyKey ??
      `usage:agent_run.created:scheduled:${input.run.id}`,
  });
  const workflowId = workflowIdForSession(sessionId);
  await interruptWaitingChat(input.db, input.bus, {
    accountId: input.task.accountId,
    workspaceId: input.task.workspaceId,
    sessionId,
    outcome: input.run.steerOutcome,
  });
  const workflowWakeRevision = await enqueueSessionWorkflowWakeIfRunnable(input.db, {
    accountId: input.task.accountId,
    workspaceId: input.task.workspaceId,
    sessionId,
    temporalWorkflowId: workflowId,
    reason: "scheduled_retry",
  });
  const result = {
    action: input.acceptedExecution.task.runMode === "new_session_per_run" ? "start" : "signal",
    accountId: input.task.accountId,
    workspaceId: input.task.workspaceId,
    sessionId,
    triggerEventId,
    workflowId,
    workflowWakeRevision,
  } as const;
  if (input.wakeSessionWorkflow && workflowWakeRevision !== null) {
    await input.wakeSessionWorkflow({
      accountId: result.accountId,
      workspaceId: result.workspaceId,
      sessionId: result.sessionId,
      workflowId: result.workflowId,
      wakeRevision: workflowWakeRevision,
    });
  }
  return result;
}
