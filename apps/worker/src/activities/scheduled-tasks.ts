import {
  getAgent,
  getScheduledTaskClaudeProviderAccountAuthoritySnapshot,
  readScheduledTaskBillingOrigin,
  canonicalSecretPermissions,
  claimScheduledTaskFire,
  ObsoleteScheduledTaskFire,
  enqueueScheduledTaskScheduleReconciliation,
  readScheduledTaskScheduleSpec,
  reserveScheduledTaskStartSlot,
  scheduledTaskStartDelayCapMs,
} from "@opengeni/db";
import { retryScheduledTaskAdmission } from "./scheduled-task-admission";
import { commentOnRefusedPullRequests } from "../scheduled-refusal-pr-comments";
import { scheduledTaskSessionTitle } from "./scheduled-task-title";
export { scheduledTaskSessionTitle } from "./scheduled-task-title";
import { PERSONAL_GITHUB_CONNECTION_SURFACE_ID } from "@opengeni/contracts/personal-github";
import {
  AUTOMATIC_SESSION_TITLE_FALLBACK,
  DEFAULT_FIRST_PARTY_MCP_PERMISSIONS,
  FIRST_PARTY_MCP_TOOL_CAPABILITIES,
  OPENGENI_SLACK_BOT_CREDENTIAL_LABEL,
  OPENGENI_SLACK_BOT_CREDENTIAL_ROLE,
  OPENGENI_SLACK_BOT_SESSION_METADATA_KEY,
  resolveWorkspaceCodexCompactionDefault,
  resolveWorkspaceDefaultExecutionTarget,
  SCHEDULED_TASK_OCCURRENCE_PAYLOAD_MAX_BYTES,
  SCHEDULED_SLACK_BOT_POSTING_TOOLS,
  ScheduledTaskRunAcceptedExecution,
  SessionAgentAccess,
  SessionMemoryScope,
  SessionSkills,
  metadataWithTurnExecutionPolicyV1,
  mergeResourceRefs,
  resolveWorkspaceSessionToolDefaults,
  scheduledOccurrencePayloadUtf8Bytes,
  scheduledTaskRunUnattendedSetting,
  stableJson,
  TurnExecutionPolicyV1,
  withSessionUnattendedMetadata,
  type McpConnectionAccountSelection,
  type ScheduledTask,
  type ScheduledTaskDegradedAccount,
  type ScheduledTaskRun,
  type ResolvedAgentConfig,
  type SessionSystemUpdatePayload,
  type ToolRef,
  type TurnInitiator,
  SESSION_INSTRUCTIONS_MAX_CHARACTERS,
  AGENT_INSTRUCTIONS_MAX_CHARACTERS,
  type FirstPartyMcpToolName,
} from "@opengeni/contracts";
import {
  openGeniSlackBotMetadata,
  requireOpenGeniSlackBotConnection,
  withScheduledSlackBotPostingTools,
  resolveWorkspaceCatalogSettings,
  resolveScheduledTaskDefaultModel,
  resolveSessionToolPolicy,
  workspaceCustomModelReference,
  lockActiveCustomModelForAdmission,
  scheduledSlackBotConnectionId,
  freezeConnectionAccounts,
  ConnectionAccountSelectionError,
  scheduledConnectionTools,
  scheduledTaskRunTools,
  settingsWithEnabledCapabilityMcpServers,
  settingsWithSessionMcpServerMetadata,
  withSameRequestSessionMcpServerTools,
  swapActiveSandbox,
  applySessionAgentConfigWriteThrough,
  newSessionKnowledgeSearchTools,
  resolveSessionAgentConfigForCreate,
  recordSessionCreated,
  recordUserMessageAccepted,
  scheduledOccurrenceEvents,
  WORKSPACE_DEFAULT_PERSONAL_MACHINE_SCHEDULE_MESSAGE,
  fitInheritedReasoningEffort,
  type ProductUsageMetricsSink,
} from "@opengeni/core";
import {
  getSessionEvent,
  getSlackInteractionForSession,
  reopenSlackInteractionDeliveryAfter,
  appendSessionEvents,
  addSessionSystemUpdateWithSourceMutation,
  getEventOccurrenceForScheduledTaskRun,
  eventProducerOwnerOnly,
  scheduledTaskRunOwnerOnly,
  bindScheduledTaskRunSessionInTransaction,
  checkSessionUsageLimitAdmission,
  createScheduledTaskRun,
  enqueueAppSyncRun,
  recordScheduledTaskAdmissionFailure,
  recordScheduledTaskAdmissionRefusal,
  reviewScheduledTaskBlockers,
  SCHEDULED_TASK_DISPATCH_EXHAUSTED,
  WorkspaceNotFoundError,
  type ScheduledTaskAdmissionRefusalReason,
  createSession,
  createSessionWithIdempotencyKeyResult,
  enqueueSessionWorkflowWakeIfRunnable,
  failScheduledGeneratedSessionRoute,
  getScheduledTask,
  getScheduledTaskCreatorPolicy,
  getScheduledTaskRunAcceptedExecution,
  getScheduledTaskRunByProducerKey,
  getScheduledTargetSessionExecution,
  getScheduledTaskRunPersonalResourceAuthority,
  getScheduledTaskPersonalResourceAuthoritySubject,
  getScheduledTaskRevisionAuthority,
  getScheduledTaskSubscriptionAuthority,
  getScheduledTaskXaiProviderAccountAuthoritySnapshot,
  getEnrollment,
  getSandbox,
  getSessionAuthorityEpoch,
  getSessionVisibility,
  issueSelfUserResourceGrant,
  listSelfUserResourceAuthorities,
  getRig,
  getScheduledScopedRigVersionMetadata,
  getNestedAgentDepthDeploymentPolicy,
  getSessionByCreateIdempotencyKey,
  getSessionCreationExecutionPolicy,
  metadataWithAgentConfigCreateIdentity,
  isCodexBilledModel,
  initializeSessionStartAtomically,
  materializeScheduledTaskReusableSessionFromRun,
  listInstalledApiIntegrationServerIdsForDelegations,
  isWorkspaceAgentActivityPaused,
  scheduledTaskPreviousRunOverlap,
  markScheduledTaskRunFailedIfQueued,
  markScheduledTaskRunSkippedIfQueued,
  recordUsageEvent,
  requireScheduledTaskIncidentAuthorityInTransaction,
  getSession,
  requireSession,
  requireWorkspace,
  settleScheduledTaskRunInTransaction,
  SessionAgentNotFoundError,
  SessionSpawnDeniedDbError,
  updateSessionTitleWithEvent,
  upsertScheduledSessionGoalForRun,
  withSessionActivityRlsContext,
  withWorkspaceSubjectRls,
} from "@opengeni/db";
import { publishDurableSessionEvents } from "@opengeni/events";
import {
  allowedFirstPartyMcpToolsForSession,
  resolveSessionFirstPartyMcpTools,
  resolveFirstPartyMcpToolPolicy,
  resolveTurnExecutionPolicyV1,
  TurnExecutionPolicyModelUnavailableError,
  currentSandboxBackendFor,
  sandboxBackendServed,
  unservedSandboxBackendMessage,
} from "@opengeni/config";
import { Context } from "@temporalio/activity";
import { createHash } from "node:crypto";
import {
  assertReusableSessionRevivable,
  scheduledUserMessagePayload,
  workflowIdForSession,
} from "./common";
import { withFirstPartyTools } from "./goals";
import {
  AGENT_LIST_CHATS_TOOL,
  agentListChatsToolAvailable,
  agentListChatsToolPermitted,
  agentMemoryAccess,
  agentMemoryGuidance,
  agentRunAdmissionDenial,
  fundedBillingOrigin,
  scheduledTaskCalendarOccurrence,
  scheduledTaskNextCalendarFire,
  scheduledTaskWorkspaceRunSubjectId,
  workspaceRunTargetExceedsCeiling,
} from "@opengeni/core";
import {
  attachScheduledEventRepositories,
  attachesEventRepositories,
  continuedAgentChatRepositoryResources,
  eventRepositoryLookup,
  scheduledEventRepositoryResources,
  sessionResourcesMatchEventRun,
  githubEventRepositories,
} from "../scheduled-event-repositories";
import {
  scheduledAlertOccurrenceIdentity,
  scheduledAlertResponderSessionCreateIdempotencyKey,
} from "../scheduled-alert-occurrence";
import {
  evaluateIncidentTelemetryPreflight,
  incidentTelemetryAuthorityFence,
  incidentTelemetryPreflightDeclaration,
  INCIDENT_TELEMETRY_AUTHORITY_FENCE_LINEAGE_KEY,
  type IncidentTelemetryPreflightBlockReason,
} from "./incident-telemetry-preflight";
import { resolveIncidentTelemetryResponderMetadata } from "./incident-telemetry-authority";
import type {
  ControlActivityServices,
  DispatchScheduledTaskRunInput,
  DispatchScheduledTaskRunResult,
  WakeSessionWorkflowSignal,
} from "./types";
import type { Database, PrepareSessionSystemUpdateSourceResult } from "@opengeni/db";
import type { CreateSessionMcpServerInput } from "@opengeni/db";
import type { ScheduledTaskAgentConfig, SessionEvent } from "@opengeni/contracts";

const KNOWLEDGE_SOURCE_SYNC_REMOVED_ERROR = "knowledge_source_sync_retired";

/**
 * The unattended setting for a chat this task starts: nobody answers during a
 * scheduled or event-triggered run unless the task says otherwise.
 * Creating the chat with an unattended setting also freezes that it started
 * unattended, so its instructions and tools say so from the first turn and
 * never change; the setting alone can later change, and only call-time
 * behaviour follows it.
 */
function unattendedSettingFor(config: ScheduledTask["agentConfig"]) {
  const unattendedSetting = scheduledTaskRunUnattendedSetting(config);
  return unattendedSetting ? { unattendedSetting } : {};
}

type ScheduledTemporalActivityIdentity = {
  namespace: string;
  workflowExecution?: { workflowId: string; runId: string };
  activityId: string;
};

/**
 * A run someone or something asked for explicitly, carrying its own charging
 * identity and initiator. Schedule and event runs act with the automation's
 * own authority instead.
 */
export function isManualScheduledTaskTrigger(
  input: DispatchScheduledTaskRunInput,
): input is Extract<DispatchScheduledTaskRunInput, { initiator: TurnInitiator }> {
  return input.triggerType !== "scheduled" && input.triggerType !== "event";
}

/** A run's chat update. An event run also carries the events that caused it. */
async function scheduledOccurrencePayloadForRun(
  db: Database,
  input: {
    task: ScheduledTask;
    run: Pick<ScheduledTaskRun, "id" | "workspaceId" | "triggerType">;
    tools: ToolRef[];
    degradedAccounts: readonly { serverId: string }[];
  },
): Promise<Extract<SessionSystemUpdatePayload, { type: "scheduled_occurrence" }>> {
  const payload = scheduledUserMessagePayload(
    input.task.agentConfig.prompt,
    input.task.agentConfig.resources,
    input.tools,
    input.task.id,
    input.run.id,
    input.degradedAccounts,
  );
  if (input.run.triggerType !== "event") return payload;
  const occurrence = await getEventOccurrenceForScheduledTaskRun(
    db,
    input.run.workspaceId,
    input.run.id,
  );
  if (!occurrence) return payload;
  const used = Buffer.byteLength(JSON.stringify(payload), "utf8");
  return {
    ...payload,
    events: scheduledOccurrenceEvents({
      occurrenceId: occurrence.id,
      eventCount: occurrence.eventCount,
      gapBefore: occurrence.gapBefore,
      summaries: occurrence.summaries,
      events: occurrence.events,
      // Room left under the internal-update bound, less the key and some slack.
      budgetBytes: SCHEDULED_TASK_OCCURRENCE_PAYLOAD_MAX_BYTES - used - 512,
    }),
  };
}

export function scheduledTaskRunExecutionPolicy(
  policy: TurnExecutionPolicyV1,
  input: DispatchScheduledTaskRunInput,
  creatorRestriction?: "developer_setup",
): TurnExecutionPolicyV1 {
  return creatorRestriction === "developer_setup" ||
    (isManualScheduledTaskTrigger(input) && input.credentialRestriction === "developer_setup")
    ? { ...policy, credentialRestriction: "developer_setup" }
    : policy;
}

/** Only a creator ceiling is standing; a manual caller ceiling is per-run. */
export function scheduledSessionExecutionPolicyMetadata(
  policy: unknown,
  creatorRestriction?: "developer_setup",
): Record<string, unknown> {
  if (policy === undefined || policy === null) return {};
  const acceptedPolicy = TurnExecutionPolicyV1.parse(policy);
  return creatorRestriction === "developer_setup" &&
    acceptedPolicy.credentialRestriction === "developer_setup"
    ? metadataWithTurnExecutionPolicyV1({}, acceptedPolicy)
    : {};
}

export function scheduledTaskRunProducerKey(
  input: DispatchScheduledTaskRunInput,
  suppliedActivityIdentity?: ScheduledTemporalActivityIdentity,
): string {
  if (input.producerKey) return input.producerKey;
  if (isManualScheduledTaskTrigger(input)) return input.agentRunUsageIdempotencyKey;

  let info = suppliedActivityIdentity;
  if (!info) {
    try {
      info = Context.current().info;
    } catch {
      throw new Error(
        "scheduled task delivery without a producer key requires a Temporal activity execution",
      );
    }
  }
  if (!info.workflowExecution) {
    throw new Error("scheduled task Temporal activity is missing its workflow execution identity");
  }
  return `scheduled-temporal:${stableJson({
    namespace: info.namespace,
    workflowId: info.workflowExecution.workflowId,
  })}`;
}

/**
 * A Temporal schedule starts each fire's workflow under the schedule's
 * workflow id with the fire's nominal time appended, like
 * `…-workflow-2027-03-28T01:00:00Z`; the producer key is that workflow id.
 */
const SCHEDULED_FIRE_NOMINAL_TIME = /-(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z)$/;

/** The nominal time of a clock schedule's fire, or null for other producers. */
export function scheduledFireNominalTime(producerKey: string): Date | null {
  const match = SCHEDULED_FIRE_NOMINAL_TIME.exec(producerKey);
  if (!match) return null;
  const firedAt = new Date(match[1]!);
  return Number.isNaN(firedAt.getTime()) ? null : firedAt;
}

/**
 * When a clock schedule fires next after one of its fires: one interval
 * later, or a calendar schedule's local time on its next day in its own time
 * zone (a day can be 22 to 26 hours long). A fire processed after that was
 * already followed by the next one being due.
 */
export function scheduledClockNextFireAt(
  schedule: Extract<ScheduledTask["schedule"], { type: "interval" | "calendar" }>,
  firedAt: Date,
): Date {
  if (schedule.type === "interval") {
    return new Date(firedAt.getTime() + schedule.everySeconds * 1_000);
  }
  // Every calendar schedule runs on at least one day of the week.
  return (
    scheduledTaskNextCalendarFire(schedule, firedAt) ??
    new Date(firedAt.getTime() + 7 * 24 * 60 * 60 * 1000)
  );
}

/**
 * Whether this clock fire runs (docs/scheduled-task-access.md, "Missed and
 * repeated fires"): fires missed while Opengeni or Temporal was down give one
 * catch-up run instead of one run each, and a calendar time repeated by the
 * clocks going back runs once. Fires without a nominal time run as before.
 */
async function claimClockFire(
  db: Database,
  task: ScheduledTask,
  producerKey: string,
  clockRevision: number | undefined,
): Promise<boolean> {
  const firedAt = scheduledFireNominalTime(producerKey);
  const schedule = task.schedule;
  if (schedule.type === "manual" && (firedAt || clockRevision !== undefined)) {
    throw new ObsoleteScheduledTaskFire();
  }
  if (!firedAt || (schedule.type !== "interval" && schedule.type !== "calendar")) return true;
  const claim = await claimScheduledTaskFire(db, {
    workspaceId: task.workspaceId,
    taskId: task.id,
    firedAt,
    clockRevision: clockRevision ?? 0,
    nextFireAt: scheduledClockNextFireAt(schedule, firedAt),
    // The occurrence: Temporal's extra fires around a clock change (Oslo
    // 01:30 again at 02:30 summer time) belong to the occurrence that already
    // ran. Any other fire, such as one of the time before an edit, keeps its
    // own local minute.
    localTime:
      schedule.type === "calendar" ? scheduledTaskCalendarOccurrence(schedule, firedAt) : null,
  });
  if (schedule.type === "calendar" && claim.temporalSpecStale) {
    // The spec lacks this schedule's coming spring-forward fires: the API
    // writes it again. Best effort; the next fire asks again.
    await enqueueScheduledTaskScheduleReconciliation(db, task.workspaceId, task.id).catch(
      (error: unknown) =>
        console.warn("scheduled task spec refresh request failed", {
          workspaceId: task.workspaceId,
          taskId: task.id,
          error: error instanceof Error ? error.message : String(error),
        }),
    );
  }
  if (!claim.runs) {
    console.info("scheduled task fire merged", {
      workspaceId: task.workspaceId,
      taskId: task.id,
      firedAt: firedAt.toISOString(),
    });
  }
  return claim.runs;
}

export function scheduledTaskGeneratedSessionCreateIdempotencyKey(producerKey: string): string {
  const digest = createHash("sha256")
    .update("scheduled-task-run\0", "utf8")
    .update(producerKey, "utf8")
    .digest("hex");
  return `scheduled-task-run:${digest}`;
}

/**
 * Display title for a session the scheduler generates for a task.
 *
 * A scheduled session's `initialMessage` is the task prompt, byte-identical for
 * every run. The task name is the short human-chosen label that actually
 * identifies it, so that is the title.
 *
 * The title is the task name and NOTHING else. It deliberately does not name the
 * run's fire instant, for two independent reasons:
 *
 *   - No run mode guarantees one run per session. `reusable_session` generates
 *     its session on the first fire and then reuses it forever, and even under
 *     `new_session_per_run` alert-occurrence redelivery converges several runs
 *     onto one canonical responder session. `existing_session` never generates a
 *     session at all, so the scheduler never titles one. A run-specific fact
 *     frozen into the title is therefore right for the generating run and a lie
 *     for every run that lands in the same session afterwards.
 *   - A title is one stored string shown to every viewer, while every surface
 *     that renders a run's fire instant renders it viewer-local: the rail row
 *     prints the title beside `relativeTimeLabel(session.updatedAt)`, and the
 *     Schedules run list prints `formatTimestamp(run.firedAt)`, which is
 *     `toLocaleString()`. A wall clock stored in the title therefore disagrees
 *     with the time printed next to it for every viewer outside whichever zone
 *     it was rendered in. The task's own `timeZone` is no escape: it labels the
 *     schedule rule ("Mon Wed 09:00 Europe/Oslo"), not the rendering of a run,
 *     which stays viewer-local. No stored clock can agree with a viewer-local
 *     one, so the title carries none and the instant stays on the surfaces that
 *     already render it correctly.
 *
 * Dropping the clock settles the determinism constraint outright rather than
 * working around it: the same run titled by the normal dispatch or by a later
 * recovery in a different worker process derives one string from `task.name`
 * alone, with no Intl call and so no host ICU or tzdata build to make the two
 * texts differ.
 */
/** A scheduler-generated run session: a service-created root session. */
function recordScheduledSessionCreated(observability: ProductUsageMetricsSink | undefined): void {
  recordSessionCreated(observability, {
    surface: "scheduled",
    createdByKind: "service",
    parentSessionId: null,
  });
}

/**
 * Title a session the scheduler generated, and emit the same `session.title_set`
 * event every other title write in the product emits.
 *
 * This uses the same database operation as `@opengeni/core`
 * `updateSessionTitle`: the clobber/CAS guarded row update and its identical
 * `session.title_set` append commit together under the session event lock. A
 * newer writer therefore cannot land between the authoritative row change and
 * an older event. Without the event a live subscriber sees nothing:
 * `packages/react/src/hooks/use-session.ts` patches an open session's title
 * exclusively on `session.title_set`, so a bare row write leaves the viewer on
 * the stale title until an unrelated refetch.
 *
 * The core wrapper itself is not called, because its only additional behavior is
 * `requireSessionAuthorization(grant, ...)` - a check on an HTTP/MCP caller's
 * grant. The scheduler has no such grant; it is naming a session it just created
 * itself moments earlier. Satisfying that gate would mean fabricating a subject,
 * and the gate would then answer for it: a session later transitioned to
 * `user_private` denies any actor whose subject is not the owner
 * (`packages/core/src/session-authorization.ts`), which would turn naming a
 * session into a way to fail a dispatch. Authorization belongs to callers with
 * grants; the durable write and its event are the part that is shared.
 *
 * Only the neutral create fallback is replaced. A keyed create replay can hand
 * back a session that has already run, and recovery re-enters this path for a
 * session the dead dispatch may already have titled; in both cases whatever the
 * agent or a human chose is newer truth than this stamp. The fallback check is
 * part of the UPDATE itself, not a stale session-object precheck, so a title
 * committed between dispatch read and stamp cannot be overwritten.
 *
 * `source: "agent"` is deliberate, and is the only system-assigned value the
 * schema offers (`Session.titleSource` is "user" | "agent" | null). The database
 * clobber guard pins only a `user` title, so this title still lets the agent
 * rename its own session through set_session_title, and a human rename still
 * wins permanently. Writing "user" here would quietly make every scheduled
 * session unrenameable by the agent that runs in it.
 *
 * Returns the appended events so the caller can route them through the same
 * defer-or-publish path as every other event this dispatch produces.
 */
export async function stampScheduledSessionTitle(
  db: Database,
  input: {
    workspaceId: string;
    sessionId: string;
    taskName: string;
  },
): Promise<Awaited<ReturnType<typeof updateSessionTitleWithEvent>>["events"]> {
  const title = scheduledTaskSessionTitle(input.taskName);
  const result = await updateSessionTitleWithEvent(db, {
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    title,
    source: "agent",
    expectedCurrent: {
      title: AUTOMATIC_SESSION_TITLE_FALLBACK,
      source: "agent",
    },
  });
  return result.events;
}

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
      const priorRun = await getScheduledTaskRunByProducerKey(db, {
        workspaceId: input.workspaceId,
        taskId: input.taskId,
        triggerType: input.triggerType,
        producerKey: stableProducerKey,
      });
      if (priorRun?.error === SCHEDULED_TASK_DISPATCH_EXHAUSTED) {
        return scheduledRunTerminalResult(priorRun.error);
      }
      // An App data sync runs no model: the run is queued for the API's
      // executor, which calls the tool and writes the App's data.
      if (priorRun?.actionKind === "app_sync") {
        if (priorRun.status === "queued" || priorRun.status === "dispatched") {
          await enqueueAppSyncRun(db, {
            accountId: priorRun.accountId,
            workspaceId: priorRun.workspaceId,
            taskId: priorRun.taskId,
            runId: priorRun.id,
          });
          return { action: "handed_off", runId: priorRun.id };
        }
        return scheduledRunTerminalResult(priorRun.error);
      }
      if (priorRun?.actionKind === "agent_turn") {
        if (priorRun.admissionDiagnostic || priorRun.admissionRefusal) {
          return scheduledAdmissionRefusalResult(priorRun);
        }
        const acceptedExecution = await getScheduledTaskRunAcceptedExecution(db, {
          workspaceId: input.workspaceId,
          runId: priorRun.id,
        });
        if (!acceptedExecution) {
          if (
            priorRun.status === "succeeded" ||
            priorRun.status === "failed" ||
            priorRun.status === "skipped"
          ) {
            return scheduledRunTerminalResult(priorRun.error);
          }
          throw new Error("scheduled agent run is missing accepted execution truth");
        }
        // A queued run accepted for a Knowledge source sync schedule (removed)
        // settles failed once instead of recovering a session.
        if (
          priorRun.status === "queued" &&
          (acceptedExecution.task.action.kind !== "agent_turn" ||
            acceptedExecution.task.agentConfig.knowledgeSource)
        ) {
          await markScheduledTaskRunFailedIfQueued(
            db,
            priorRun.workspaceId,
            priorRun.id,
            KNOWLEDGE_SOURCE_SYNC_REMOVED_ERROR,
          );
          return scheduledRunTerminalResult(KNOWLEDGE_SOURCE_SYNC_REMOVED_ERROR);
        }
        await recordScheduledTaskFiredUsage(db, acceptedExecution, priorRun);
        if (priorRun.status === "dispatched") {
          return await replayScheduledTaskDispatch({
            db,
            wakeSessionWorkflow,
            task: acceptedExecution.task,
            run: priorRun,
            acceptedExecution,
          });
        }
        if (priorRun.status === "queued") {
          const acceptedPolicy = acceptedExecution.turnExecutionPolicy
            ? TurnExecutionPolicyV1.parse(acceptedExecution.turnExecutionPolicy)
            : null;
          const settings = await settingsForTask(
            acceptedExecution.task,
            acceptedPolicy?.productModelId ??
              acceptedExecution.targetSessionExecution?.model ??
              acceptedExecution.resolvedModel,
          );
          try {
            return await recoverBoundScheduledTaskDispatch({
              db,
              observability: baseService.observability,
              bus,
              settings,
              wakeSessionWorkflow,
              run: priorRun,
              acceptedExecution,
              input,
            });
          } catch (error) {
            const terminalError = scheduledRunRecoveryTerminalError(error);
            if (!terminalError) throw error;
            await markScheduledTaskRunFailedIfQueued(
              db,
              priorRun.workspaceId,
              priorRun.id,
              terminalError.code,
            );
            return scheduledRunTerminalResult(terminalError.code);
          }
        }
        if (priorRun.status === "succeeded") {
          if (!priorRun.sessionId || !priorRun.triggerEventId) {
            throw new Error("succeeded scheduled run is missing its delivery identity");
          }
          return {
            action: acceptedExecution.task.runMode === "new_session_per_run" ? "start" : "signal",
            accountId: acceptedExecution.task.accountId,
            workspaceId: acceptedExecution.task.workspaceId,
            sessionId: priorRun.sessionId,
            triggerEventId: priorRun.triggerEventId,
            workflowId: workflowIdForSession(priorRun.sessionId),
            workflowWakeRevision: null,
          };
        }
        if (priorRun.status === "failed" || priorRun.status === "skipped") {
          return scheduledRunTerminalResult(priorRun.error);
        }
      }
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
      // Every pre-admission refusal below is recorded as a visible run receipt
      // under this producer identity instead of throwing (which unnecessarily
      // retries dispatch) or returning a bare blocked result. Terminal refusals are
      // deterministic for this task revision and digest; transient ones
      // (`retryable`) are skipped and a later occurrence is admitted normally.
      // Redelivery replays the same receipt, so no occurrence gets two runs.
      const refuseAdmission = async (
        reason: ScheduledTaskAdmissionRefusalReason,
        retryable: boolean,
        detail: string,
      ): Promise<DispatchScheduledTaskRunResult> => {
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
          return createScheduledTaskActivities(services).dispatchScheduledTaskRun(input);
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
      if (generatedTarget) {
        // An agent's run is a chat with that agent: its Memory guidance and
        // tools are part of what the run accepts, which the database checks
        // the run's chat against when the run binds it.
        const runAgent = task.agentConfig.agentId
          ? await getAgent(
              db,
              { accountId: task.accountId, workspaceId: task.workspaceId },
              task.agentConfig.agentId,
            )
          : null;
        const runMemoryAccess = runAgent?.memoryEnabled
          ? agentMemoryAccess(runAgent, {
              private: onlyMeRunChat,
              ownerSubjectId: task.ownerSubjectId,
              memoryOff: false,
            })
          : null;
        try {
          const agentResolution = resolveSessionAgentConfigForCreate({
            settings,
            creator: "scheduled",
            request: task.agentConfig.agent,
            instructions: undefined,
            workspaceSettings: (await requireWorkspace(db, task.workspaceId)).settings,
            parent: null,
            goal: task.agentConfig.goal !== undefined,
          });
          resolvedAgentConfig = agentResolution.config;
          // As in an app chat with the agent, the list-chats tool joins a
          // selection that follows the defaults, under the deployment's
          // ceiling, when the run's permissions can admit it; an explicit
          // creator selection stays as chosen. The agent's Can use still
          // narrows it below. A run whose owner can't be reached keeps an
          // exact list instead of following the defaults (see
          // `unreachableHuman`); the tool is in that list under the same
          // ceiling and narrowing, since listing chats notifies nobody.
          if (
            runMemoryAccess?.listChats &&
            !creatorPolicy?.firstPartyMcpTools &&
            resolveFirstPartyMcpToolPolicy(settings).allowed.includes(AGENT_LIST_CHATS_TOOL) &&
            agentListChatsToolPermitted(firstPartyMcpPermissions)
          ) {
            agentFirstPartyAdditions = [AGENT_LIST_CHATS_TOOL];
            firstPartyMcpTools = [...new Set([...firstPartyMcpTools, AGENT_LIST_CHATS_TOOL])];
          }
          const written = applySessionAgentConfigWriteThrough({
            config: resolvedAgentConfig,
            firstPartyMcpTools,
            tools: taskTools,
            toolPolicy: { mode: "explicit", inheritedFromSessionId: null },
            productServerIds: runTools.map((tool) => tool.id),
          });
          firstPartyMcpTools = written.firstPartyMcpTools;
          taskTools = newSessionKnowledgeSearchTools(
            written.tools,
            resolvedAgentConfig,
            firstPartyMcpTools,
            settings.mcpServers,
          );
          // The guidance names the list-chats tool only when the chat has it.
          resolvedAgentInstructions = runMemoryAccess
            ? scheduledAgentRunInstructions(
                agentResolution.instructions,
                agentMemoryGuidance(runMemoryAccess, {
                  listChatsTool: agentListChatsToolAvailable(
                    firstPartyMcpTools,
                    firstPartyMcpPermissions,
                  ),
                }),
              )
            : agentResolution.instructions;
        } catch (error) {
          const status =
            error instanceof Error ? (error as Error & { status?: unknown }).status : undefined;
          if (!(error instanceof Error) || status !== 422) throw error;
          return await refuseAdmission(
            "scheduled_authority_unavailable",
            false,
            `scheduled agent configuration is not admissible: ${error.message}`,
          );
        }
      }
      // A fresh occurrence resolves the immutable owner's current accounts.
      // Retry/recovery above uses the already accepted occurrence snapshot.
      const connectionSettings = await settingsWithEnabledCapabilityMcpServers(
        db,
        task.workspaceId,
        settings,
        taskAuthoritySubjectId ? { subjectId: taskAuthoritySubjectId } : {},
      );
      const connectionTarget =
        acceptedTargetSessionId && targetSessionExecutionBase
          ? await requireSession(db, task.workspaceId, acceptedTargetSessionId)
          : null;
      const toolWorkspaceSettings = (await requireWorkspace(db, task.workspaceId)).settings;
      let connectionTools = await scheduledConnectionTools(
        db,
        task.workspaceId,
        connectionSettings,
        connectionTarget,
        taskTools,
        taskAuthoritySubjectId ?? undefined,
      );
      // Connector accounts resolve live at each fresh occurrence: every
      // connector uses the owner's current accounts. Only an account a person
      // pinned on a schedule that starts its own session narrows its
      // connector. An existing-chat schedule never pins; that chat supplies
      // its connectors and the owner's current accounts.
      let runPins: McpConnectionAccountSelection[] =
        task.runMode === "existing_session" ? [] : [...(task.agentConfig.pinnedAccounts ?? [])];
      const resolveTaskConnections = () =>
        freezeConnectionAccounts({
          db,
          accountId: task.accountId,
          workspaceId: task.workspaceId,
          settings: connectionTarget
            ? settingsWithSessionMcpServerMetadata(connectionSettings, connectionTarget.mcpServers)
            : connectionSettings,
          tools: connectionTools,
          resources: mergeResourceRefs(
            connectionTarget?.resources ?? [],
            task.agentConfig.resources,
          ),
          source: taskAuthoritySubjectId
            ? { kind: "subject", subjectId: taskAuthoritySubjectId, accountId: task.accountId }
            : { kind: "none" },
          authoritySelections: runPins,
        }).catch((error: unknown) => {
          if (error instanceof ConnectionAccountSelectionError) return error;
          throw error;
        });
      let taskConnections = await resolveTaskConnections();
      // A pinned account that can no longer be used is never replaced by
      // another account. Unless the schedule requires its pinned accounts,
      // the occurrence goes ahead without that connector and records what it
      // ran without, so its owner can be told; a connector keeps any of its
      // pins that still work.
      const degradedAccounts: ScheduledTaskDegradedAccount[] = [];
      while (
        taskConnections instanceof ConnectionAccountSelectionError &&
        task.agentConfig.pinnedAccountsRequired !== true
      ) {
        const failure: ConnectionAccountSelectionError = taskConnections;
        const stale = scheduledStalePins(runPins, failure);
        // A personal repository pin is bound to the schedule's repository
        // resources; there is no connector to leave out, so it cannot degrade.
        if (
          stale.length === 0 ||
          stale.some((pin) => pin.serverId === PERSONAL_GITHUB_CONNECTION_SURFACE_ID)
        ) {
          break;
        }
        degradedAccounts.push(...stale);
        const staleKeys = new Set(stale.map(scheduledPinKey));
        const staleServerIds = new Set(stale.map((pin) => pin.serverId));
        runPins = runPins.filter((pin) => !staleKeys.has(scheduledPinKey(pin)));
        const droppedServerIds = new Set(
          [...staleServerIds].filter(
            (serverId) => !runPins.some((pin) => pin.serverId === serverId),
          ),
        );
        connectionTools = connectionTools.filter(
          (tool) => !(tool.kind === "mcp" && droppedServerIds.has(tool.id)),
        );
        taskTools = taskTools.filter(
          (tool) => !(tool.kind === "mcp" && droppedServerIds.has(tool.id)),
        );
        taskConnections = await resolveTaskConnections();
      }
      if (taskConnections instanceof ConnectionAccountSelectionError) {
        const receipt = await recordScheduledTaskAdmissionFailure(db, {
          ...clock,
          workspaceId: task.workspaceId,
          taskId: task.id,
          taskAuthorityRevision: task.authorityRevision,
          taskExecutionDigest: task.executionDigest,
          triggerType: input.triggerType,
          producerKey: stableProducerKey,
          diagnostic: taskConnections.diagnostic,
        });
        if (!receipt.admissionDiagnostic) {
          // A concurrent delivery accepted this producer first. Follow the
          // existing exact-receipt recovery path, never replace its outcome.
          return createScheduledTaskActivities(services).dispatchScheduledTaskRun(input);
        }
        return scheduledAdmissionRefusalResult(receipt);
      }
      const {
        personalConnectionDelegations: taskPersonalConnectionDelegations,
        mcpAccountBindings: taskMcpAccountBindings,
        connectionAccountIntent: taskConnectionAccountIntent,
      } = taskConnections;
      const taskConnectionAuthoritySubjectId =
        taskPersonalConnectionDelegations.length > 0 ? taskAuthoritySubjectId : null;
      const creatorSessionPolicy = scheduledCreatorSessionPolicyInput(
        creatorPolicy?.sessionPolicy ?? null,
      );
      let acceptedPersonalMachine = false;
      let resolvedMachineTarget = task.agentConfig.machineTarget ?? null;
      if (generatedTarget && task.agentConfig.executionTarget === "workspace_default") {
        const workspace = await requireWorkspace(db, task.workspaceId);
        let target;
        try {
          target = resolveWorkspaceDefaultExecutionTarget(workspace.settings);
        } catch {
          return await refuseAdmission(
            "machine_target_unavailable",
            false,
            "workspace default machine setting is invalid",
          );
        }
        if (
          target?.kind === "managed" &&
          (settings.sandboxBackend === "none" || settings.sandboxBackend === "selfhosted")
        ) {
          return await refuseAdmission(
            "machine_target_unavailable",
            false,
            "Managed sandbox is not available in this deployment",
          );
        }
        resolvedMachineTarget =
          target?.kind === "machine" ? { targetSandboxId: target.targetSandboxId } : null;
      }
      if (generatedTarget && resolvedMachineTarget) {
        if (
          task.agentConfig.executionTarget === "workspace_default" &&
          (!settings.sandboxOwnershipEnabled || !settings.sandboxSelfhostedEnabled)
        ) {
          return await refuseAdmission(
            "machine_target_unavailable",
            false,
            "Connected Machines are not enabled in this deployment",
          );
        }
        const access = {
          accountId: task.accountId,
          workspaceId: task.workspaceId,
          subjectId: taskAuthoritySubjectId ?? task.createdBy.subjectId,
        };
        const machine = await getSandbox(db, access, resolvedMachineTarget.targetSandboxId);
        if (machine?.scope === "user" && task.agentConfig.executionTarget === "workspace_default") {
          // Following a default never counts as consent to run unattended on a
          // personal machine; the automation has to choose it.
          return await refuseAdmission(
            "machine_target_unavailable",
            false,
            WORKSPACE_DEFAULT_PERSONAL_MACHINE_SCHEDULE_MESSAGE,
          );
        }
        // A personal machine runs only its owner's schedules, Only me or shared:
        // a schedule runs as its owner. The scoped lookup returns a personal
        // machine to its owner alone, and every attempt re-proves the owner's
        // membership, workspace access and grant in the database before the
        // machine is used.
        if (
          !machine ||
          machine.kind !== "selfhosted" ||
          !machine.enrollmentId ||
          (machine.scope === "user" && !personalMachineScheduleOwner(task, access.subjectId))
        ) {
          return await refuseAdmission(
            "machine_target_unavailable",
            false,
            "scheduled Connected Machine target is unavailable",
          );
        }
        const enrollment = await getEnrollment(db, access, machine.enrollmentId);
        if (!enrollment) {
          return await refuseAdmission(
            "machine_target_unavailable",
            false,
            "scheduled Connected Machine enrollment is gone",
          );
        }
        if (enrollment.status !== "active") {
          // A paused/suspended enrollment can be re-activated; skip this
          // occurrence rather than failing the schedule.
          return await refuseAdmission(
            "machine_enrollment_inactive",
            true,
            `scheduled Connected Machine enrollment is ${enrollment.status}`,
          );
        }
        sandboxBackend = "selfhosted";
        sandboxOs = enrollment.os;
        acceptedPersonalMachine = machine.scope === "user";
      } else if (generatedTarget && sandboxBackend === "selfhosted") {
        return await refuseAdmission(
          "machine_target_unavailable",
          false,
          "self-hosted scheduled task has no Connected Machine target",
        );
      }
      const generatedSessionDepthPolicy = generatedTarget
        ? await (async () => {
            const workspace = await requireWorkspace(db, task.workspaceId);
            const deployment = await getNestedAgentDepthDeploymentPolicy(db);
            const taskOverride = task.agentConfig.maxNestedAgentDepth ?? null;
            const workspaceOverride =
              typeof workspace.settings.maxNestedAgentDepth === "number"
                ? workspace.settings.maxNestedAgentDepth
                : null;
            return taskOverride !== null
              ? {
                  effectiveMaxNestedAgentDepth: taskOverride,
                  nestedAgentDepthPolicySource: "session" as const,
                  codexCompactionMode: isCodexBilledModel(model)
                    ? resolveWorkspaceCodexCompactionDefault(workspace.settings)
                    : ("portable" as const),
                }
              : workspaceOverride !== null
                ? {
                    effectiveMaxNestedAgentDepth: workspaceOverride,
                    nestedAgentDepthPolicySource: "workspace" as const,
                    codexCompactionMode: isCodexBilledModel(model)
                      ? resolveWorkspaceCodexCompactionDefault(workspace.settings)
                      : ("portable" as const),
                  }
                : {
                    effectiveMaxNestedAgentDepth: deployment.maxNestedAgentDepth,
                    nestedAgentDepthPolicySource: deployment.policySource,
                    codexCompactionMode: isCodexBilledModel(model)
                      ? resolveWorkspaceCodexCompactionDefault(workspace.settings)
                      : ("portable" as const),
                  };
          })()
        : null;
      const targetSessionExecution = targetSessionExecutionBase
        ? await (async () => {
            const apiIntegrationServerIds =
              await listInstalledApiIntegrationServerIdsForDelegations(
                db,
                task.workspaceId,
                taskPersonalConnectionDelegations,
              );
            const availableMcpServerIds = new Set([
              ...connectionSettings.mcpServers.map((server) => server.id),
              ...apiIntegrationServerIds,
            ]);
            for (const id of targetSessionExecutionBase.mcpServerIds) {
              availableMcpServerIds.add(id);
            }
            const effective = resolveSessionToolPolicy({
              toolPolicy: targetSessionExecutionBase.toolPolicy,
              sessionTools: targetSessionExecutionBase.tools,
              availableMcpServerIds,
              defaultMcpServerIds: [
                ...connectionTools.map((tool) => tool.id),
                ...apiIntegrationServerIds,
              ],
            });
            return {
              ...targetSessionExecutionBase,
              effectiveFirstPartyMcpTools: resolveSessionFirstPartyMcpTools(
                settings,
                {
                  ...targetSessionExecutionBase,
                  ...(connectionTarget ? { agent: connectionTarget.agent } : {}),
                },
                toolWorkspaceSettings,
              ),
              effectiveMcpServerIds: [
                ...new Set(
                  effective.toolRefs.flatMap((tool) => (tool.kind === "mcp" ? [tool.id] : [])),
                ),
              ].sort(),
            };
          })()
        : null;
      const acceptedRig =
        generatedTarget && task.rigId
          ? await getRig(
              db,
              {
                accountId: task.accountId,
                workspaceId: task.workspaceId,
                subjectId: taskAuthoritySubjectId ?? task.createdBy.subjectId,
              },
              task.rigId,
            )
          : null;
      if (generatedTarget && task.rigId && (!acceptedRig || !acceptedRig.activeVersion)) {
        return await refuseAdmission(
          "rig_version_unavailable",
          false,
          `sandbox environment has no active version to bind: ${task.rigId}`,
        );
      }
      let incidentPreflightRequired = incidentDeclaration.action === "required";
      if (incidentPreflightRequired) {
        const existingSessionId =
          task.runMode === "existing_session" ? task.targetSessionId : task.reusableSessionId;
        const canonicalAlertSession =
          task.runMode === "new_session_per_run" && alertOccurrence
            ? await getSessionByCreateIdempotencyKey(
                db,
                task.workspaceId,
                alertResponderSessionCreateIdempotencyKey!,
              )
            : null;
        const responderSession = existingSessionId
          ? await requireSession(db, task.workspaceId, existingSessionId)
          : canonicalAlertSession;
        const responder = await resolveIncidentTelemetryResponderMetadata({
          db,
          settings,
          task,
          session: responderSession,
          personalConnectionDelegations: taskPersonalConnectionDelegations,
          plannedTools: taskTools,
          personalResourceAuthoritySubjectId: taskAuthoritySubjectId,
          executionPolicy: targetSessionExecution
            ? {
                tools: targetSessionExecution.tools,
                firstPartyMcpTools:
                  targetSessionExecution.effectiveFirstPartyMcpTools ??
                  targetSessionExecution.firstPartyMcpTools,
                firstPartyMcpPermissions: targetSessionExecution.firstPartyMcpPermissions,
                rigId: targetSessionExecution.rigId,
                rigVersionId: targetSessionExecution.rigVersionId,
                toolPolicy: targetSessionExecution.toolPolicy,
                mcpServerIds: targetSessionExecution.mcpServerIds,
                toolPolicyVersion: targetSessionExecution.toolPolicyVersion,
              }
            : {
                tools: taskTools,
                firstPartyMcpTools,
                firstPartyMcpPermissions,
                rigId: acceptedRig?.id ?? null,
                rigVersionId: acceptedRig?.activeVersion?.id ?? null,
                toolPolicy: responderSession?.toolPolicy ?? {
                  mode: "explicit",
                  inheritedFromSessionId: null,
                },
                mcpServerIds: [],
                toolPolicyVersion: responderSession?.toolPolicyVersion ?? null,
              },
        });
        const preflight = evaluateIncidentTelemetryPreflight({
          agentConfig: task.agentConfig,
          incidentTriggered: structuredAlertOccurrence !== null,
          alertOccurrenceLabels: structuredAlertOccurrence?.labels ?? null,
          responder,
        });
        if (preflight.action === "blocked") return preflight;
        incidentPreflightRequired = preflight.action === "ready";
      }
      const taskXaiProviderAccountAuthoritySnapshot =
        await getScheduledTaskXaiProviderAccountAuthoritySnapshot(db, task.workspaceId, task.id);
      const taskClaudeProviderAccountAuthoritySnapshot =
        await getScheduledTaskClaudeProviderAccountAuthoritySnapshot(db, task.workspaceId, task.id);
      // Codex v2 (M3 PR 3b, EP-T15): the task's value frozen at creation,
      // copied by every firing; empty when another person authorized the
      // current revision. Never recomputed from current membership.
      const taskSubscriptionAuthority = await getScheduledTaskSubscriptionAuthority(db, {
        workspaceId: task.workspaceId,
        taskId: task.id,
        revisionAuthorizerSubjectId: taskRevisionAuthority?.subjectId ?? null,
        taskAuthorityRevision: task.authorityRevision,
      });
      // A scheduled bot selection was authorized when the task was written,
      // but connection status and tenant/role binding are mutable. Revalidate
      // before any session/model cost and never fall back to a personal Slack
      // OAuth grant when the selected bot has been revoked or changed.
      const slackBotConnection = task.agentConfig.slackBotConnectionId
        ? await requireOpenGeniSlackBotConnection(
            db,
            task.workspaceId,
            task.agentConfig.slackBotConnectionId,
          )
        : null;
      const slackBotMetadata = slackBotConnection
        ? openGeniSlackBotMetadata(slackBotConnection.metadata)
        : null;
      if (slackBotConnection && !slackBotMetadata) {
        throw new Error("Opengeni Slack bot connection metadata is invalid");
      }
      const xaiAuthoritySubjectId =
        taskXaiProviderAccountAuthoritySnapshot.scope === "user" &&
        task.createdBy.kind === "subject"
          ? task.createdBy.subjectId
          : null;
      if (taskXaiProviderAccountAuthoritySnapshot.scope === "user" && !xaiAuthoritySubjectId) {
        return await refuseAdmission(
          "scheduled_authority_unavailable",
          false,
          "scheduled user-scoped xAI authority has no causal human",
        );
      }
      if (
        xaiAuthoritySubjectId &&
        taskAuthoritySubjectId &&
        xaiAuthoritySubjectId !== taskAuthoritySubjectId
      ) {
        return await refuseAdmission(
          "scheduled_authority_unavailable",
          false,
          "scheduled authority classes have different causal humans",
        );
      }
      const claudeAuthoritySubjectId =
        taskClaudeProviderAccountAuthoritySnapshot.scope === "user" && task.ownerSubjectId
          ? task.ownerSubjectId
          : null;
      if (
        taskClaudeProviderAccountAuthoritySnapshot.scope === "user" &&
        !claudeAuthoritySubjectId
      ) {
        return await refuseAdmission(
          "scheduled_authority_unavailable",
          false,
          "scheduled user-scoped Claude authority has no causal human",
        );
      }
      if (
        claudeAuthoritySubjectId &&
        taskAuthoritySubjectId &&
        claudeAuthoritySubjectId !== taskAuthoritySubjectId
      ) {
        return await refuseAdmission(
          "scheduled_authority_unavailable",
          false,
          "scheduled authority classes have different causal humans",
        );
      }
      const causalHumanSubjectId =
        taskAuthoritySubjectId ?? xaiAuthoritySubjectId ?? claudeAuthoritySubjectId;
      // A chat started for a task nobody owns has no person to notify or
      // call, so it is not offered those tools. Its session keeps this exact
      // list instead of following the defaults again at each turn.
      const unreachableHuman = generatedTarget && !causalHumanSubjectId;
      if (unreachableHuman)
        firstPartyMcpTools = firstPartyMcpTools.filter(
          (tool) => FIRST_PARTY_MCP_TOOL_CAPABILITIES[tool] !== "notifications",
        );
      if (
        xaiAuthoritySubjectId &&
        claudeAuthoritySubjectId &&
        xaiAuthoritySubjectId !== claudeAuthoritySubjectId
      )
        return await refuseAdmission(
          "scheduled_authority_unavailable",
          false,
          "scheduled subscription pools have different causal humans",
        );
      // Workspace/organization Rigs run through ordinary
      // workspace authority; only a user-owned resource needs the exact frozen
      // human, and the database admission fence re-proves the same rule for
      // existing/warm targets.
      // A personal machine additionally needs that human to be the machine's owner.
      const personalResourceSelected = acceptedRig?.scope === "user" || acceptedPersonalMachine;
      if (
        (personalResourceSelected && !causalHumanSubjectId) ||
        (acceptedPersonalMachine && causalHumanSubjectId !== task.ownerSubjectId)
      ) {
        return await refuseAdmission(
          "scheduled_authority_unavailable",
          false,
          "scheduled personal-resource execution has no causal human",
        );
      }
      const admissionDenial = await agentRunAdmissionDenial(
        { ...baseService, settings },
        {
          accountId: task.accountId,
          workspaceId: task.workspaceId,
          model: targetSessionExecution?.model ?? model,
          requestedAgentRuns: input.agentRunUsageIdempotencyKey ? 0 : 1,
          initiatingHumanSubjectId: causalHumanSubjectId,
          // Runs are billed as whoever set the task up.
          // An internal (legacy) account stays app even for a task it can't see.
          billingOrigin: async () =>
            fundedBillingOrigin(
              task.accountId,
              await readScheduledTaskBillingOrigin(db, {
                accountId: task.accountId,
                workspaceId: task.workspaceId,
                taskId: task.id,
              }),
            ),
        },
      );
      if (admissionDenial) {
        if (admissionDenial === "account_denied") {
          // Skipped, never failed: the task keeps its status and runs again
          // as soon as the decision is reversed.
          return await refuseAdmission(
            "account_denied",
            true,
            "the organization is denied after a review",
          );
        }
        if (admissionDenial === "subscription_unavailable") {
          return await refuseAdmission(
            "scheduled_model_unavailable",
            false,
            "The selected subscription model is unavailable to this person.",
          );
        }
        if (admissionDenial === "subscription_api_unavailable") {
          return await refuseAdmission(
            "scheduled_model_unavailable",
            false,
            "Connected subscriptions are unavailable for API use; choose a credit-billed model.",
          );
        }
        // Credits and monthly limits clear on their own (top-up, new period):
        // skip this occurrence visibly; a later one is admitted normally.
        // A run receipt records API work without credits, an own key
        // without paid credit for its fee, and an own subscription without a
        // paid plan, as out of credits.
        return await refuseAdmission(
          admissionDenial === "api_credits_required" ||
            admissionDenial === "byok_paid_credit_required" ||
            admissionDenial === "byok_upgrade_required" ||
            admissionDenial === "subscription_plan_required"
            ? "insufficient_credits"
            : admissionDenial,
          true,
          "agent run admission denied",
        );
      }
      if (acceptedTargetSessionId && targetSessionExecutionBase) {
        // An occurrence that targets an existing task tree counts against
        // that task's usage limit. A reached limit skips the occurrence
        // visibly (no message, turn or wake is appended) until a person raises
        // or clears the limit; an unreadable state throws for activity retry,
        // never admitting as unlimited.
        const usageLimit = await checkSessionUsageLimitAdmission(db, {
          accountId: task.accountId,
          workspaceId: task.workspaceId,
          sessionId: acceptedTargetSessionId,
          runtime: true,
        });
        if (!usageLimit.allowed) {
          return await refuseAdmission(
            "session_usage_limit",
            true,
            "the target task reached its usage limit",
          );
        }
      }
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
      const executeDispatch = async (dispatchDb: Database, deferPublications: boolean) => {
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
            // ends that.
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
            const bundled = await addSessionSystemUpdateWithSourceMutation(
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
                await settleScheduledTaskRunInTransaction(tx, {
                  workspaceId: task.workspaceId,
                  runId: scheduledRun.id,
                  sessionId: session.id,
                  triggerEventId: wakeEventId,
                  status: "dispatched",
                });
              },
              {
                requireIdleSession: task.overlapPolicy === "skip",
                refusePaused: true,
                prepareSource: async (tx, sessionId) => {
                  const goalEvents =
                    task.runMode === "reusable_session" && goalSpec && run.status === "queued"
                      ? await upsertScheduledSessionGoalForRun(tx, {
                          accountId: task.accountId,
                          workspaceId: task.workspaceId,
                          sessionId,
                          runId: run.id,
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
                    await continuedChatRepositoryEvents(tx, session, run.id),
                  );
                },
              },
            );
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
          : await executeDispatch(db, false);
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
      const result = dispatchOutcome.result;
      if (wakeSessionWorkflow && result.workflowWakeRevision !== null) {
        await wakeSessionWorkflow({
          accountId: result.accountId,
          workspaceId: result.workspaceId,
          sessionId: result.sessionId,
          workflowId: result.workflowId,
          wakeRevision: result.workflowWakeRevision,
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
                    message:
                      "Opengeni could not start this run after several attempts. Open the automation to see the failed run.",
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

class IncidentTelemetryPreflightBlockedError extends Error {
  constructor(readonly reason: IncidentTelemetryPreflightBlockReason) {
    super(reason);
    this.name = "IncidentTelemetryPreflightBlockedError";
  }
}

/** Defensive backstop for the API-level Slack binding guard. */
function assertReusableSessionBindingMatches(
  session: { metadata: Record<string, unknown> },
  task: Pick<ScheduledTask, "runMode" | "agentConfig">,
): void {
  // Existing-chat messages use the target policy frozen at admission. Task
  // creation defaults are not an additional authority or binding constraint.
  if (task.runMode === "existing_session") return;
  if (
    scheduledSlackBotConnectionId(session.metadata) !==
    (task.agentConfig.slackBotConnectionId ?? null)
  ) {
    throw new ScheduledRunTerminalAuthorityError(
      "scheduled_reusable_binding_changed",
      "scheduled task Opengeni Slack bot binding does not match its reusable session",
    );
  }
}

class ScheduledRunTerminalAuthorityError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ScheduledRunTerminalAuthorityError";
  }
}

/**
 * Bind a run to the existing chat it runs in. The run's admission saw the chat
 * live, but a person may cancel it before this bind: the bind then refuses
 * (SQLSTATE 42501, like a rejected authority proof). That occurrence settles
 * as skipped `session_cancelled`, as a cancel seen at admission does, and
 * never as `scheduled_run_authority_proof_rejected`, which tells the schedule's
 * owner their access changed.
 */
async function bindScheduledRunToExistingSession(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    runId: string;
    session: Pick<Awaited<ReturnType<typeof requireSession>>, "id" | "status">;
  },
): Promise<"bound" | "cancelled"> {
  const skipCancelled = async () => {
    // The run never got this chat, so it settles without one.
    await markScheduledTaskRunSkippedIfQueued(db, {
      workspaceId: input.workspaceId,
      runId: input.runId,
      sessionId: null,
      error: "session_cancelled",
    });
    return "cancelled" as const;
  };
  if (input.session.status === "cancelled") return await skipCancelled();
  try {
    await bindScheduledTaskRunSessionInTransaction(db, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      runId: input.runId,
      sessionId: input.session.id,
    });
    return "bound";
  } catch (error) {
    const current = await getSession(db, input.workspaceId, input.session.id).catch(
      () => undefined,
    );
    if (current?.status === "cancelled") return await skipCancelled();
    throw error;
  }
}

function scheduledRunRecoveryTerminalError(
  error: unknown,
): ScheduledRunTerminalAuthorityError | null {
  if (
    error instanceof Error &&
    "cause" in error &&
    error.cause !== undefined &&
    error.cause !== error
  ) {
    const nested = scheduledRunRecoveryTerminalError(error.cause);
    if (nested) return nested;
  }
  if (error instanceof ScheduledRunTerminalAuthorityError) return error;
  if (error instanceof IncidentTelemetryPreflightBlockedError) {
    return new ScheduledRunTerminalAuthorityError(
      `scheduled_incident_${error.reason}`,
      error.message,
    );
  }
  if (error instanceof SessionSpawnDeniedDbError) {
    return new ScheduledRunTerminalAuthorityError("scheduled_session_spawn_denied", error.message);
  }
  // The run's agent was deleted, or made Only me where this run is not its
  // owner's Only me chat. Every attempt would be refused the same way.
  if (error instanceof SessionAgentNotFoundError) {
    return new ScheduledRunTerminalAuthorityError("scheduled_agent_unavailable", error.message);
  }
  if (error instanceof Error && error.message.startsWith("Session not found:")) {
    return new ScheduledRunTerminalAuthorityError(
      "scheduled_target_session_unavailable",
      error.message,
    );
  }
  if (typeof error === "object" && error !== null && "status" in error && error.status === 422) {
    return new ScheduledRunTerminalAuthorityError(
      "scheduled_slack_authority_unavailable",
      error instanceof Error ? error.message : "scheduled Slack authority is unavailable",
    );
  }
  if (typeof error === "object" && error !== null && "code" in error && error.code === "42501") {
    return new ScheduledRunTerminalAuthorityError(
      "scheduled_run_authority_proof_rejected",
      error instanceof Error ? error.message : "scheduled run authority proof was rejected",
    );
  }
  return null;
}

function scheduledPinKey(pin: { serverId: string; connectionId: string | null }): string {
  return JSON.stringify([pin.serverId, pin.connectionId]);
}

/**
 * The pinned accounts an account-selection failure names. When the owner lost
 * workspace access, none of their pinned accounts can be used.
 */
function scheduledStalePins(
  pins: readonly McpConnectionAccountSelection[],
  failure: ConnectionAccountSelectionError,
): ScheduledTaskDegradedAccount[] {
  const pinKeys = new Set(pins.map(scheduledPinKey));
  const named = failure.diagnostic.accounts.flatMap((account) =>
    pinKeys.has(scheduledPinKey(account))
      ? [{ serverId: account.serverId, connectionId: account.connectionId, reason: account.reason }]
      : [],
  );
  if (named.length > 0) return named;
  if (failure.diagnostic.reason === "owner_access_unavailable") {
    return pins.map((pin) => ({
      serverId: pin.serverId,
      connectionId: pin.connectionId,
      reason: "owner_access_unavailable" as const,
    }));
  }
  return [];
}

/** The blocked result of a diagnostic (refused) run receipt, fresh or replayed. */
function scheduledAdmissionRefusalResult(
  run: Pick<ScheduledTaskRun, "id" | "admissionDiagnostic" | "admissionRefusal">,
): Extract<DispatchScheduledTaskRunResult, { action: "blocked" }> {
  if (run.admissionRefusal) {
    return {
      action: "blocked",
      reason: run.admissionRefusal.reason as ScheduledTaskAdmissionRefusalReason,
      runId: run.id,
      refusal: run.admissionRefusal,
    };
  }
  return {
    action: "blocked",
    reason: "connection_account_unavailable",
    runId: run.id,
    ...(run.admissionDiagnostic ? { diagnostic: run.admissionDiagnostic } : {}),
  };
}

function scheduledRunTerminalResult(
  error: string | null,
): Extract<DispatchScheduledTaskRunResult, { action: "blocked" }> {
  if (error === "scheduled_authority_exhausted") {
    return { action: "blocked", reason: "scheduled_authority_exhausted" };
  }
  if (error === "scheduled_incident_incident_preflight_metadata_missing") {
    return { action: "blocked", reason: "incident_preflight_metadata_missing" };
  }
  if (error === "scheduled_incident_incident_responder_under_capable") {
    return { action: "blocked", reason: "incident_responder_under_capable" };
  }
  if (error === "scheduled_incident_incident_data_source_unsuitable") {
    return { action: "blocked", reason: "incident_data_source_unsuitable" };
  }
  return { action: "blocked", reason: "scheduled_run_terminal" };
}

/** The recorded skip of a `skip` occurrence whose previous run's chat still holds it. */
function scheduledOverlapSkipError(
  overlap: "busy" | "paused",
): "scheduled_session_not_idle" | "scheduled_previous_run_paused" {
  return overlap === "paused" ? "scheduled_previous_run_paused" : "scheduled_session_not_idle";
}

function scheduledSessionRejectionError(
  rejectionReason:
    | "session_cancelled"
    | "session_not_idle"
    | "session_waiting_capacity"
    | "session_paused"
    | "workspace_paused"
    | null,
):
  | "session_cancelled"
  | "scheduled_session_not_idle"
  | "scheduled_session_waiting_capacity"
  | "scheduled_session_paused"
  | "scheduled_workspace_paused" {
  if (rejectionReason === "session_paused") return "scheduled_session_paused";
  if (rejectionReason === "workspace_paused") return "scheduled_workspace_paused";
  if (rejectionReason === "session_waiting_capacity") return "scheduled_session_waiting_capacity";
  return rejectionReason === "session_not_idle"
    ? "scheduled_session_not_idle"
    : "session_cancelled";
}

/** A system update's prepared source with `events` appended after its own. */
function withPreparedEvents(
  source: PrepareSessionSystemUpdateSourceResult | undefined,
  events: readonly SessionEvent[],
): PrepareSessionSystemUpdateSourceResult | undefined {
  if (events.length === 0) return source;
  return { ...(source ?? {}), events: [...(source?.events ?? []), ...events] };
}

async function prepareIncidentTelemetrySource(input: {
  tx: Database;
  settings: ControlActivityServices["settings"];
  taskId: string;
  workspaceId: string;
  sessionId: string;
  alertOccurrenceLabels: Readonly<Record<string, string>> | null;
  acceptedExecution: ScheduledTaskRunAcceptedExecution;
}) {
  const session = await requireSession(input.tx, input.workspaceId, input.sessionId);
  const { task, personalConnectionDelegations } = input.acceptedExecution;
  const responder = await resolveIncidentTelemetryResponderMetadata({
    db: input.tx,
    settings: input.settings,
    task,
    session,
    personalConnectionDelegations,
    personalResourceAuthoritySubjectId:
      input.acceptedExecution.personalResourceAuthoritySubjectId ?? null,
    executionPolicy: input.acceptedExecution.targetSessionExecution
      ? {
          tools: input.acceptedExecution.targetSessionExecution.tools,
          firstPartyMcpTools:
            input.acceptedExecution.targetSessionExecution.effectiveFirstPartyMcpTools ??
            input.acceptedExecution.targetSessionExecution.firstPartyMcpTools,
          firstPartyMcpPermissions:
            input.acceptedExecution.targetSessionExecution.firstPartyMcpPermissions,
          rigId: input.acceptedExecution.targetSessionExecution.rigId,
          rigVersionId: input.acceptedExecution.targetSessionExecution.rigVersionId,
          toolPolicy: input.acceptedExecution.targetSessionExecution.toolPolicy,
          mcpServerIds: input.acceptedExecution.targetSessionExecution.mcpServerIds,
          toolPolicyVersion: input.acceptedExecution.targetSessionExecution.toolPolicyVersion,
        }
      : {
          tools: input.acceptedExecution.resolvedTools,
          firstPartyMcpTools: input.acceptedExecution.resolvedFirstPartyMcpTools,
          firstPartyMcpPermissions: input.acceptedExecution.resolvedFirstPartyMcpPermissions,
          rigId: input.acceptedExecution.resolvedRig?.id ?? null,
          rigVersionId: input.acceptedExecution.resolvedRig?.versionId ?? null,
          toolPolicy: session.toolPolicy,
          mcpServerIds: [],
          toolPolicyVersion: session.toolPolicyVersion,
        },
  });
  const preflight = evaluateIncidentTelemetryPreflight({
    agentConfig: task.agentConfig,
    incidentTriggered: input.alertOccurrenceLabels !== null,
    alertOccurrenceLabels: input.alertOccurrenceLabels,
    responder,
  });
  if (preflight.action === "blocked") {
    throw new IncidentTelemetryPreflightBlockedError(preflight.reason);
  }
  const fence = incidentTelemetryAuthorityFence({
    task,
    responder,
    alertOccurrenceLabels: input.alertOccurrenceLabels,
  });
  if (!fence) {
    throw new IncidentTelemetryPreflightBlockedError("incident_preflight_metadata_missing");
  }
  return {
    lineage: {
      [INCIDENT_TELEMETRY_AUTHORITY_FENCE_LINEAGE_KEY]: fence,
    },
  };
}

async function recordScheduledTaskFiredUsage(
  db: Database,
  acceptedExecution: ScheduledTaskRunAcceptedExecution,
  run: ScheduledTaskRun,
): Promise<void> {
  const task = acceptedExecution.task;
  await recordUsageEvent(db, {
    accountId: task.accountId,
    workspaceId: task.workspaceId,
    eventType: "scheduled_task.fired",
    quantity: 1,
    unit: "run",
    sourceResourceType: "scheduled_task_run",
    sourceResourceId: run.id,
    initiator: acceptedExecution.triggerInitiator,
    initiatorContext: { scheduledTaskId: task.id, scheduledTaskRunId: run.id },
    origin: "scheduled_task",
    idempotencyKey: `usage:scheduled_task.fired:${run.id}`,
  });
}

function personalMachineScheduleOwner(task: ScheduledTask, subjectId: string | null): boolean {
  return task.ownerSubjectId !== null && task.ownerSubjectId === subjectId;
}

/**
 * The owner and machine authority when a schedule runs on its owner's personal
 * machine; null for a shared machine. Throws when a personal machine is no
 * longer usable by the owner, so the run fails closed.
 */
async function scheduledPersonalMachineOwner(
  db: Database,
  task: ScheduledTask,
  target: NonNullable<ScheduledTask["agentConfig"]["machineTarget"]>,
): Promise<{ subjectId: string; authorityId: string } | null> {
  const subjectId = task.ownerSubjectId;
  if (!subjectId) return null;
  const access = { accountId: task.accountId, workspaceId: task.workspaceId, subjectId };
  const machine = await getSandbox(db, access, target.targetSandboxId);
  if (machine?.scope !== "user") return null;
  if (!machine.enrollmentId) {
    throw new Error("scheduled personal Connected Machine has no enrollment");
  }
  let cursor: string | undefined;
  for (let page = 0; page < 50; page += 1) {
    const listed = await listSelfUserResourceAuthorities(db, {
      ...access,
      resourceKind: "connected_machine",
      limit: 100,
      ...(cursor ? { cursor } : {}),
    });
    const authority = listed.authorities.find(
      (candidate) => candidate.resourceId === machine.enrollmentId && candidate.status === "active",
    );
    if (authority) return { subjectId, authorityId: authority.authorityId };
    if (!listed.nextCursor) break;
    cursor = listed.nextCursor;
  }
  throw new Error("scheduled personal Connected Machine authority is not active");
}

/** Historical receipts retain their explicit task target; new receipts freeze null too. */
export function acceptedScheduledMachineTarget(
  execution: ScheduledTaskRunAcceptedExecution,
): ScheduledTask["agentConfig"]["machineTarget"] | null {
  if (execution.resolvedMachineTarget !== undefined) return execution.resolvedMachineTarget;
  if (execution.task.agentConfig.executionTarget === "workspace_default") {
    throw new ScheduledRunTerminalAuthorityError(
      "scheduled_machine_unavailable",
      "accepted workspace default machine snapshot is missing",
    );
  }
  return execution.task.agentConfig.machineTarget ?? null;
}

async function seedScheduledGeneratedSessionRoute(input: {
  db: Database;
  bus: ControlActivityServices["bus"];
  settings: ControlActivityServices["settings"];
  task: ScheduledTask;
  target: ScheduledTask["agentConfig"]["machineTarget"] | null;
  runId: string;
  session: Awaited<ReturnType<typeof createSession>>;
  deferPublications: boolean;
  deferredEvents: Array<{
    sessionId: string;
    events: Awaited<ReturnType<typeof appendSessionEvents>>;
  }>;
}): Promise<Awaited<ReturnType<typeof createSession>>> {
  const target = input.target;
  if (!target) return input.session;
  // Admission proves the revision authority equals ownerSubjectId and uses
  // this exact subject for its scoped machine lookup. Recovery's task is the
  // accepted immutable task snapshot, not a fresh head or credential owner.
  const machineSubjectId = input.task.ownerSubjectId ?? input.task.createdBy.subjectId;
  if (input.task.agentConfig.executionTarget === "workspace_default") {
    if (!input.settings.sandboxOwnershipEnabled || !input.settings.sandboxSelfhostedEnabled) {
      throw new ScheduledRunTerminalAuthorityError(
        "scheduled_machine_unavailable",
        "Connected Machines are not enabled in this deployment",
      );
    }
    // Workspace defaults never confer personal-machine consent, including if
    // an accepted machine was moved to personal scope before recovery.
    const shared = await getSandbox(
      input.db,
      {
        accountId: input.task.accountId,
        workspaceId: input.task.workspaceId,
        subjectId: machineSubjectId,
      },
      target.targetSandboxId,
    );
    if (!shared || shared.scope === "user") {
      throw new ScheduledRunTerminalAuthorityError(
        "scheduled_machine_unavailable",
        "workspace default machine is no longer shared or available",
      );
    }
  }
  const personalOwner = await scheduledPersonalMachineOwner(input.db, input.task, target);
  const seeded = await swapActiveSandbox(
    {
      db: input.db,
      settings: input.settings,
      bus: input.bus,
    },
    {
      accountId: input.task.accountId,
      workspaceId: input.task.workspaceId,
      sessionId: input.session.id,
      sessionBackend: input.session.sandboxBackend,
      sessionGroupId: input.session.sandboxGroupId,
      // Keep the accepted subject for shared/organization lookup too: an
      // organization machine can be installed in a different workspace. This
      // subject does not itself grant personal-machine consent; that remains
      // the independently proven owner grant below.
      subjectId: machineSubjectId,
    },
    target.targetSandboxId,
    target.workingDir ?? null,
  );
  if (seeded.swapped) {
    if (personalOwner) {
      // Picking your own machine on your schedule is the consent. Each run gets
      // a grant for exactly its own chat, Only me or shared like the schedule.
      // Other people's messages in a shared run chat still wait for the owner.
      const authorityEpoch = await getSessionAuthorityEpoch(input.db, {
        accountId: input.task.accountId,
        workspaceId: input.task.workspaceId,
        sessionId: input.session.id,
      });
      if (authorityEpoch === null) throw new Error("scheduled run chat has no authority epoch");
      const visibility = await getSessionVisibility(
        input.db,
        input.task.workspaceId,
        input.session.id,
      );
      if (visibility === null) throw new Error("scheduled run chat has no visibility");
      await issueSelfUserResourceGrant(input.db, {
        accountId: input.task.accountId,
        workspaceId: input.task.workspaceId,
        subjectId: personalOwner.subjectId,
        authorityId: personalOwner.authorityId,
        resourceKind: "connected_machine",
        mode: "session",
        context: visibility,
        sessionId: input.session.id,
        expectedAuthorityEpoch: authorityEpoch,
        workspaceSharedAcknowledged: visibility === "workspace_shared",
      });
    }
    return await requireSession(input.db, input.task.workspaceId, input.session.id);
  }

  const failed = await failScheduledGeneratedSessionRoute(input.db, {
    accountId: input.task.accountId,
    workspaceId: input.task.workspaceId,
    taskId: input.task.id,
    runId: input.runId,
    sessionId: input.session.id,
    error: "scheduled_machine_unavailable",
  });
  if (failed.action === "advanced") {
    throw new Error(
      `scheduled run advanced to ${failed.status} while its Connected Machine route was being established`,
    );
  }
  if (failed.events.length > 0) {
    if (input.deferPublications) {
      input.deferredEvents.push({ sessionId: input.session.id, events: failed.events });
    } else {
      await publishDurableSessionEvents(
        input.bus,
        input.task.workspaceId,
        input.session.id,
        failed.events,
      );
    }
  }
  const error =
    failed.action === "terminal" ? (failed.error ?? "scheduled_run_terminal") : failed.error;
  throw new ScheduledRunTerminalAuthorityError(
    error,
    seeded.reason ?? "scheduled Connected Machine target is unavailable",
  );
}

async function recoverBoundScheduledTaskDispatch(input: {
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

async function replayScheduledTaskDispatch(input: {
  db: Database;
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

/**
 * Session-create fields carried by a frozen creator session policy. Only the
 * facts the creating session projection exposed at task creation are set;
 * a null (or no longer valid) key leaves the generated session on its own
 * default. The field names are the session access-scope contract
 * (`agentAccess`, `scopeSubjectId`, `memoryScope`) consumed by session create.
 */
function scheduledCreatorSessionPolicyInput(
  policy: {
    agentAccess: string | null;
    scopeSubjectId: string | null;
    memoryScope: string | null;
  } | null,
): {
  agentAccess?: SessionAgentAccess;
  scopeSubjectId?: string;
  memoryScope?: SessionMemoryScope;
} {
  if (!policy) return {};
  const agentAccess = SessionAgentAccess.safeParse(policy.agentAccess);
  const memoryScope = SessionMemoryScope.safeParse(policy.memoryScope);
  return {
    ...(agentAccess.success ? { agentAccess: agentAccess.data } : {}),
    // This is a trusted DB admission input, not the public create payload.
    // Preserve the immutable creator policy through scheduled materialization.
    ...(policy.scopeSubjectId && /^(?:user:|external_user:).+/u.test(policy.scopeSubjectId)
      ? { scopeSubjectId: policy.scopeSubjectId }
      : {}),
    ...(memoryScope.success ? { memoryScope: memoryScope.data } : {}),
  };
}

/**
 * Session-create settings of a chat the task starts: its creator session
 * policy, narrowed by the chat settings the task names. Agent reach and
 * Memory keep the narrower of the two, so a task never widens what its
 * creating chat had. Attached servers carry no static headers.
 */
export function scheduledGeneratedChatSettings(
  agentConfig: ScheduledTaskAgentConfig,
  creatorPolicy: ReturnType<typeof scheduledCreatorSessionPolicyInput>,
): ReturnType<typeof scheduledCreatorSessionPolicyInput> & {
  mcpServers?: CreateSessionMcpServerInput[];
  skills?: ReturnType<typeof SessionSkills.parse>;
} {
  const narrower = <Value extends string>(
    order: readonly Value[],
    left: Value | undefined,
    right: Value | undefined,
  ): Value | undefined =>
    left === undefined
      ? right
      : right === undefined
        ? left
        : order.indexOf(left) <= order.indexOf(right)
          ? left
          : right;
  const agentAccess = narrower(
    ["session", "user", "workspace"] as const,
    creatorPolicy.agentAccess,
    agentConfig.agentAccess,
  );
  const memoryScope = narrower(
    ["off", "workspace", "user"] as const,
    creatorPolicy.memoryScope,
    agentConfig.memoryScope,
  );
  return {
    ...creatorPolicy,
    ...(agentAccess !== undefined ? { agentAccess } : {}),
    ...(memoryScope !== undefined ? { memoryScope } : {}),
    ...(agentConfig.mcpServers?.length
      ? {
          mcpServers: agentConfig.mcpServers.map((server) => ({
            id: server.id,
            name: server.name ?? null,
            url: server.url,
            allowedTools: server.allowedTools ?? null,
            timeoutMs: server.timeoutMs ?? null,
            cacheToolsList: server.cacheToolsList ?? false,
            requireApproval: server.requireApproval ?? null,
            connectionRef: server.connectionRef ?? null,
            headersEncrypted: {},
          })),
        }
      : {}),
    ...(agentConfig.skills?.length ? { skills: SessionSkills.parse(agentConfig.skills) } : {}),
  };
}

/**
 * A run with an agent gets that agent's Memory guidance after the task's own
 * instructions, as an app chat with the agent does. Unchanged without
 * guidance or without room within both the session's and the accepted
 * snapshot's limits (the knowledge tools still enforce the rules).
 */
function scheduledAgentRunInstructions(
  instructions: string | undefined,
  guidance: string | null,
): string | undefined {
  if (!guidance) return instructions;
  const own = instructions?.trim() ?? "";
  const combined = own ? `${own}\n\n${guidance}` : guidance;
  const limit = Math.min(SESSION_INSTRUCTIONS_MAX_CHARACTERS, AGENT_INSTRUCTIONS_MAX_CHARACTERS);
  return combined.length <= limit ? combined : instructions;
}
