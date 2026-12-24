import type {
  ComposerDraft,
  DeleteSessionQueueItemRequest,
  EditSessionQueueItemRequest,
  MoveSessionQueueItemRequest,
  SaveComposerDraftRequest,
  AccessGrant,
  SessionAuthorizationOperation,
  SessionAuthorizationPort,
  SessionAuthorizationSurface,
  SessionCommandReceipt,
  SessionControlRequest,
  SessionControlResponse,
  SessionQueueMutationResponse,
  SteerSessionQueueItemRequest,
  WorkspaceInferenceControlRequest,
  WorkspaceInferenceControlResponse,
} from "@opengeni/contracts";
import { DraftTimelineAnnotations } from "@opengeni/contracts";
import { SESSION_ARCHIVE_STOP_REASON } from "@opengeni/contracts/session-history";
import type { Settings } from "@opengeni/config";
import { prepareDraftModel } from "./draft-model-preparation";
import { HTTPException } from "hono/http-exception";
import {
  checkWorkspaceAllowance,
  deleteSessionQueueItemInTransaction,
  editQueuedTurnInTransaction,
  getComposerDraftInTransaction,
  getSession,
  readEffectiveSessionPolicies,
  requireSessionArchivePersonalWorkspaceOwner,
  retireArchivedChatWaits,
  requestSessionArchive,
  unarchiveSession,
  listArchivePausedSessions,
  reopenArchiveStoppedSessions,
  SessionControlConflictError,
  type SessionCommandActor,
  getSessionGoal,
  setSessionGoalStatusWithEvent,
  sessionWorkstreamHasActiveWork,
  readSessionArchiveTree,
  archivedSessionsHavePendingInput,
  getSessionEvent,
  getWorkspaceControlEvent,
  getSessionQueueSnapshot,
  frozenInitiatorForCommandActor,
  isCodexBilledTurn,
  moveQueuedTurnInTransaction,
  mutateSessionControlInTransaction,
  stopSessionWorkstreamInTransaction,
  listReplaceableWaitingScheduledRuns,
  type NewerScheduledOccurrence,
  type ReplaceableWaitingScheduledRun,
  skipReplacedWaitingRunInTransaction,
  mutateWorkspaceControlInTransaction,
  setWorkspacePauseTimerInTransaction,
  projectEffectiveControlForRelatedAccess,
  runIdempotentPersistenceTransaction,
  saveComposerDraftInTransaction,
  sendAgentMessageInTransaction,
  serializeEffectiveSessionControl,
  steerAgentSessionInTransaction,
  steerQueuedTurnInTransaction,
  workspaceControlRequestLockTimeoutMs,
  withEffectiveComposerDraftPolicy,
  withWorkspaceSessionActivityRls,
  withWorkspaceSubjectRls,
  withWorkspaceSubjectSessionActivityRls,
  type Database,
  type SessionActivityDatabase,
  type SessionCommandReceiptRow,
} from "@opengeni/db";
import {
  publishDurableSessionEvents,
  publishDurableWorkspaceControlEvent,
  type EventBus,
} from "@opengeni/events";
import type { SessionWorkflowClient } from "../dependencies";
import { normalizeResources } from "../domain/resources";
import { validateDraftTimelineAnnotations } from "../domain/timeline-annotations";
import { initiatingHumanForAllowance } from "../domain/sessions/initiator";
import { coreRoutedSubscriptionFunding, modelFundingForAdmission } from "../billing/limits";
import { resolveWorkspaceCatalogSettings } from "../model-catalog";
import {
  requireSessionAuthorization,
  type ResolvedSessionAuthorization,
} from "../session-authorization";

export type HumanSessionCommandContext = {
  accountId: string;
  workspaceId: string;
  sessionId: string;
  subjectId: string;
  /** See AgentSessionCommandContext.authorizationSurface. */
  authorizationSurface?: SessionAuthorizationSurface;
};

export type AgentSessionCommandContext = {
  accountId: string;
  workspaceId: string;
  subjectId: string;
  callerSessionId: string;
  callerTurnId: string;
  callerAttemptId: string;
  callerExecutionGeneration: number;
  /**
   * The trusted adapter surface that owns this command's one authorization
   * decision. Direct core callers omit it and retain the canonical `core`
   * surface; adapters that delegate the complete command set it explicitly so
   * they do not authorize once at the edge and then repeat the host call here.
   */
  authorizationSurface?: SessionAuthorizationSurface;
};

type SessionAuthorizationCommandDeps = {
  db: Database;
  sessionAuthorization?: SessionAuthorizationPort | null;
};

function humanAccessGrant(context: HumanSessionCommandContext): AccessGrant {
  return {
    accountId: context.accountId,
    workspaceId: context.workspaceId,
    subjectId: context.subjectId,
    permissions: [],
  };
}

function agentAccessGrant(context: AgentSessionCommandContext): AccessGrant {
  return {
    accountId: context.accountId,
    workspaceId: context.workspaceId,
    subjectId: context.subjectId,
    permissions: [],
    metadata: {
      sessionId: context.callerSessionId,
      turnId: context.callerTurnId,
      attemptId: context.callerAttemptId,
      executionGeneration: context.callerExecutionGeneration,
    },
  };
}

async function authorizeHumanSessionCommand(
  deps: SessionAuthorizationCommandDeps,
  context: HumanSessionCommandContext,
  operation: SessionAuthorizationOperation,
): Promise<ResolvedSessionAuthorization | null> {
  return await requireSessionAuthorization(deps, humanAccessGrant(context), {
    sessionId: context.sessionId,
    operation,
    surface: context.authorizationSurface ?? "core",
  });
}

async function authorizeAgentSessionCommand(
  deps: SessionAuthorizationCommandDeps,
  context: AgentSessionCommandContext,
  targetSessionId: string,
  operation: SessionAuthorizationOperation,
): Promise<ResolvedSessionAuthorization | null> {
  return await requireSessionAuthorization(deps, agentAccessGrant(context), {
    sessionId: targetSessionId,
    operation,
    surface: context.authorizationSurface ?? "core",
  });
}

function agentActor(context: AgentSessionCommandContext) {
  return {
    type: "agent_attempt" as const,
    sessionId: context.callerSessionId,
    turnId: context.callerTurnId,
    attemptId: context.callerAttemptId,
    executionGeneration: context.callerExecutionGeneration,
  };
}

/**
 * Called inside the command's exact live-attempt fence, after receipt recovery
 * but before any fresh work or Steer interruption. Attribution comes from the
 * caller's accepted turn, never the target creator or request subject.
 */
async function assertFreshAgentCommandAllowance(
  tx: SessionActivityDatabase,
  deps: { settings?: Settings; catalogSourceSettings?: Settings },
  context: AgentSessionCommandContext,
  targetSessionId: string,
): Promise<void> {
  const target = await getSession(tx, context.workspaceId, targetSessionId);
  if (!target || target.accountId !== context.accountId) {
    throw new HTTPException(404, { message: "Target session not found" });
  }
  let fundedWithoutCredits = false;
  const frozen = await frozenInitiatorForCommandActor(tx, context.workspaceId, agentActor(context));
  // Request adapters may hand over settings already resolved for the caller's
  // workspace, with synthetic workspace providers overlaid. Resolve the
  // target's catalog from the unoverlaid source; feeding the overlay back
  // through deployment validation rejects its reserved provider kinds.
  const catalogSource = deps.catalogSourceSettings ?? deps.settings;
  if (catalogSource) {
    const { settings } = await resolveWorkspaceCatalogSettings(tx, catalogSource, {
      accountId: target.accountId,
      workspaceId: context.workspaceId,
      retainedProductModelId: target.model,
    });
    const codexBilled = await isCodexBilledTurn({
      db: tx,
      settings,
      workspaceId: context.workspaceId,
      model: target.model,
      accountId: target.accountId,
      subjectId: initiatingHumanForAllowance(frozen),
    });
    fundedWithoutCredits = modelFundingForAdmission(
      settings,
      target.model,
      codexBilled,
      await coreRoutedSubscriptionFunding(tx, settings, {
        accountId: target.accountId,
        workspaceId: context.workspaceId,
        model: target.model,
        subjectId: initiatingHumanForAllowance(frozen),
      }),
    ).fundedWithoutCredits;
  }
  const refusal = await checkWorkspaceAllowance(tx, {
    accountId: target.accountId,
    workspaceId: context.workspaceId,
    subjectId: initiatingHumanForAllowance(frozen),
    ...(fundedWithoutCredits ? { fundedWithoutCredits: true } : {}),
  });
  if (refusal) {
    throw new HTTPException(402, {
      message: refusal.message,
      cause: { allowed: false, ...refusal },
    });
  }
}

/**
 * Retry only one operation-keyed session command transaction. Callers keep
 * event publication and Temporal wake delivery after this returns, so a
 * deadlock/serialization retry can never replay an external effect. Human
 * draft ownership is applied inside every retry attempt when required.
 */
async function runSessionCommandPersistenceTransaction<T>(
  deps: { db: Database },
  scope: { workspaceId: string; subjectId?: string },
  input: {
    stage: string;
    eventTypes: string[];
    transaction: (tx: SessionActivityDatabase) => Promise<T>;
    /** Set when `transaction` may take this lock, which precedes workspace control. */
    organizationMembershipFence?: "shared";
  },
): Promise<T> {
  return await runIdempotentPersistenceTransaction(
    {
      stage: input.stage,
      eventTypes: input.eventTypes,
      maxAttempts: 3,
    },
    async () => {
      const run = async (scoped: SessionActivityDatabase) => await input.transaction(scoped);
      return scope.subjectId === undefined
        ? await withWorkspaceSessionActivityRls(
            deps.db,
            scope.workspaceId,
            run,
            undefined,
            input.organizationMembershipFence,
          )
        : await withWorkspaceSubjectSessionActivityRls(
            deps.db,
            scope.workspaceId,
            scope.subjectId,
            run,
          );
    },
  );
}

type SessionCommandPostCommitDeps = {
  /** Historical name; now schedules replayable follow-up for every interactive session command. */
  schedulePromptPostCommit?: ((task: () => Promise<void>) => void) | undefined;
};

type SessionCommandPostCommitStep = {
  kind: "session_event_fanout" | "workspace_control_fanout" | "workflow_wake";
  run: () => Promise<void>;
};

/**
 * A committed interactive command must never wait for ephemeral fanout or an
 * immediate Temporal nudge. Durable events and wake outboxes are the recovery
 * contract; these steps only reduce propagation latency.
 */
function scheduleSessionCommandPostCommit(
  deps: SessionCommandPostCommitDeps,
  operation: string,
  steps: SessionCommandPostCommitStep[],
): void {
  const task = async () => {
    await Promise.all(
      steps.map(async (step) => {
        try {
          await step.run();
        } catch {
          console.warn("[session-commands] replayable post-commit step failed", {
            errorClass: "SessionCommandPostCommitError",
            errorCode: "session_command_post_commit_failed",
            origin: "core",
            operation,
            step: step.kind,
          });
        }
      }),
    );
  };
  try {
    const schedule =
      deps.schedulePromptPostCommit ??
      ((pending: () => Promise<void>) => {
        void pending();
      });
    schedule(task);
  } catch {
    console.warn("[session-commands] post-commit scheduling failed", {
      errorClass: "SessionCommandPostCommitScheduleError",
      errorCode: "session_command_post_commit_schedule_failed",
      origin: "core",
      operation,
    });
  }
}

async function wakeSessionCommand(
  deps: {
    workflowClient: Pick<SessionWorkflowClient, "wakeSessionWorkflow">;
  },
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    workflowId: string;
    wakeRevision: number | null;
    shouldSignal: boolean;
    interruptionCount: number;
    controlRequested?: boolean;
  },
): Promise<void> {
  if (!input.shouldSignal || input.wakeRevision === null) return;
  try {
    await deps.workflowClient.wakeSessionWorkflow({
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      workflowId: input.workflowId,
      wakeRevision: input.wakeRevision,
      ...(input.controlRequested || input.interruptionCount > 0
        ? { interruptionRequested: true }
        : {}),
    });
  } catch {
    console.warn("[session-commands] immediate command wake failed; durable outbox will retry", {
      errorClass: "WorkflowWakeOperationError",
      errorCode: "session_command_wake_failed",
      origin: "core",
    });
  }
}

/**
 * Nudge the one bounded dispatcher after a set-based control transaction. The
 * API never materializes descendant session ids; Postgres remains the complete
 * wake ledger and the control worker's 10-second repair cadence recovers a
 * lost immediate trigger.
 */
async function requestControlWakeDispatch(
  deps: {
    workflowClient: Pick<SessionWorkflowClient, "requestSessionWorkflowWakeDispatch">;
  },
  wakeCount: number,
): Promise<void> {
  if (wakeCount === 0) return;
  try {
    await deps.workflowClient.requestSessionWorkflowWakeDispatch();
  } catch {
    console.warn(
      "[session-commands] immediate control wake dispatch failed; durable outbox will retry",
      {
        errorClass: "WorkflowWakeOperationError",
        errorCode: "control_wake_dispatch_failed",
        origin: "core",
        wakeCount,
      },
    );
  }
}

async function publishSessionEventIds(
  deps: { db: Database; bus: EventBus },
  workspaceId: string,
  sessionId: string,
  eventIds: string[],
): Promise<void> {
  if (eventIds.length === 0) return;
  const events = await Promise.all(
    eventIds.map((eventId) => getSessionEvent(deps.db, workspaceId, eventId)),
  );
  await publishDurableSessionEvents(
    deps.bus,
    workspaceId,
    sessionId,
    events.filter((event): event is NonNullable<typeof event> => event !== null),
  );
}

async function publishWorkspaceControlEvent(
  deps: { db: Database; bus: EventBus },
  workspaceId: string,
  eventId: string | null,
): Promise<void> {
  if (!eventId) return;
  const event = await getWorkspaceControlEvent(deps.db, workspaceId, eventId);
  if (!event) {
    throw new Error(`Committed workspace control event disappeared: ${eventId}`);
  }
  await publishDurableWorkspaceControlEvent(deps.bus, workspaceId, event);
}

/** Live fanout of the session events a control mutation appended. */
function sessionEventFanout(
  deps: { db: Database; bus: EventBus },
  workspaceId: string,
  affectedSessionEvents: Array<{ sessionId: string; eventIds: string[] }>,
) {
  return affectedSessionEvents.map((affected) => ({
    kind: "session_event_fanout" as const,
    run: async () =>
      await publishSessionEventIds(deps, workspaceId, affected.sessionId, affected.eventIds),
  }));
}

export async function sendAgentSessionMessage(
  deps: {
    db: Database;
    settings?: Settings;
    catalogSourceSettings?: Settings;
    bus: EventBus;
    workflowClient: Pick<SessionWorkflowClient, "wakeSessionWorkflow">;
    sessionAuthorization?: SessionAuthorizationPort | null;
  } & SessionCommandPostCommitDeps,
  context: AgentSessionCommandContext,
  input: {
    targetSessionId: string;
    text: string;
    idempotencyKey: string;
    /** Trusted write that commits or rolls back with the message; not called for a replay. */
    withMessage?: (tx: Database) => Promise<void>;
  },
) {
  await authorizeAgentSessionCommand(deps, context, input.targetSessionId, "session.append");
  const result = await runSessionCommandPersistenceTransaction(
    deps,
    { workspaceId: context.workspaceId },
    {
      stage: "session_commands.agent_message",
      eventTypes: ["system.update.pending"],
      transaction: async (tx) =>
        await sendAgentMessageInTransaction(tx, {
          accountId: context.accountId,
          workspaceId: context.workspaceId,
          targetSessionId: input.targetSessionId,
          actor: agentActor(context),
          operationKey: input.idempotencyKey,
          text: input.text,
          assertFreshAdmission: async (scoped) => {
            await assertFreshAgentCommandAllowance(scoped, deps, context, input.targetSessionId);
            await input.withMessage?.(scoped as unknown as Database);
          },
          controlLockTimeoutMs: workspaceControlRequestLockTimeoutMs(),
        }),
    },
  );
  scheduleSessionCommandPostCommit(deps, "agent_message", [
    {
      kind: "session_event_fanout",
      run: async () =>
        await publishSessionEventIds(
          deps,
          context.workspaceId,
          input.targetSessionId,
          result.eventIds,
        ),
    },
    {
      kind: "workspace_control_fanout",
      run: async () =>
        await publishWorkspaceControlEvent(
          deps,
          context.workspaceId,
          result.workspaceControlEventId,
        ),
    },
    {
      kind: "workflow_wake",
      run: async () =>
        await wakeSessionCommand(deps, {
          accountId: context.accountId,
          workspaceId: context.workspaceId,
          sessionId: input.targetSessionId,
          workflowId: result.workflowId,
          wakeRevision: result.wakeRevision,
          shouldSignal: result.shouldSignal,
          interruptionCount: 0,
        }),
    },
  ]);
  return result;
}

export async function steerAgentSession(
  deps: {
    db: Database;
    settings?: Settings;
    catalogSourceSettings?: Settings;
    bus: EventBus;
    workflowClient: Pick<SessionWorkflowClient, "wakeSessionWorkflow">;
    sessionAuthorization?: SessionAuthorizationPort | null;
  } & SessionCommandPostCommitDeps,
  context: AgentSessionCommandContext,
  input: {
    targetSessionId: string;
    instruction: string;
    idempotencyKey: string;
  },
) {
  await authorizeAgentSessionCommand(deps, context, input.targetSessionId, "session.steer");
  const result = await runSessionCommandPersistenceTransaction(
    deps,
    { workspaceId: context.workspaceId },
    {
      stage: "session_commands.agent_steer",
      eventTypes: ["session.control.steer_requested", "system.update.pending", "turn.superseded"],
      transaction: async (tx) =>
        await steerAgentSessionInTransaction(tx, {
          accountId: context.accountId,
          workspaceId: context.workspaceId,
          targetSessionId: input.targetSessionId,
          actor: agentActor(context),
          operationKey: input.idempotencyKey,
          instruction: input.instruction,
          assertFreshAdmission: (scoped) =>
            assertFreshAgentCommandAllowance(scoped, deps, context, input.targetSessionId),
          controlLockTimeoutMs: workspaceControlRequestLockTimeoutMs(),
        }),
    },
  );
  scheduleSessionCommandPostCommit(deps, "agent_steer", [
    {
      kind: "session_event_fanout",
      run: async () =>
        await publishSessionEventIds(
          deps,
          context.workspaceId,
          input.targetSessionId,
          result.eventIds,
        ),
    },
    {
      kind: "workspace_control_fanout",
      run: async () =>
        await publishWorkspaceControlEvent(
          deps,
          context.workspaceId,
          result.workspaceControlEventId,
        ),
    },
    {
      kind: "workflow_wake",
      run: async () =>
        await wakeSessionCommand(deps, {
          accountId: context.accountId,
          workspaceId: context.workspaceId,
          sessionId: input.targetSessionId,
          workflowId: result.workflowId,
          wakeRevision: result.wakeRevision,
          shouldSignal: result.shouldSignal,
          interruptionCount: result.interruptionCount,
          controlRequested: true,
        }),
    },
  ]);
  return result;
}

export async function controlAgentSessionWorkstream(
  deps: {
    db: Database;
    bus: EventBus;
    workflowClient: Pick<
      SessionWorkflowClient,
      "requestSessionWorkflowWakeDispatch" | "wakeSessionWorkflow"
    >;
    sessionAuthorization?: SessionAuthorizationPort | null;
  } & SessionCommandPostCommitDeps,
  context: AgentSessionCommandContext,
  input: {
    targetSessionId: string;
    action: "pause" | "resume" | "stop";
    idempotencyKey: string;
    reason?: string | null;
  },
) {
  const authorization = await authorizeAgentSessionCommand(
    deps,
    context,
    input.targetSessionId,
    "session.control",
  );
  const action = input.action;
  const result =
    action === "stop"
      ? await runSessionCommandPersistenceTransaction(
          deps,
          { workspaceId: context.workspaceId },
          {
            stage: "session_commands.agent_stop",
            eventTypes: ["session.status.changed", "turn.cancelled", "session.queue.changed"],
            transaction: async (tx) =>
              await stopSessionWorkstreamInTransaction(tx, {
                accountId: context.accountId,
                workspaceId: context.workspaceId,
                sessionId: input.targetSessionId,
                actor: agentActor(context),
                operationKey: input.idempotencyKey,
                reason: input.reason ?? null,
                controlLockTimeoutMs: workspaceControlRequestLockTimeoutMs(),
              }),
          },
        )
      : await runSessionCommandPersistenceTransaction(
          deps,
          { workspaceId: context.workspaceId },
          {
            stage: "session_commands.agent_control",
            eventTypes: [action === "pause" ? "session.control.paused" : "session.control.resumed"],
            transaction: async (tx) =>
              await mutateSessionControlInTransaction(tx, {
                accountId: context.accountId,
                workspaceId: context.workspaceId,
                sessionId: input.targetSessionId,
                actor: agentActor(context),
                operationKey: input.idempotencyKey,
                action,
                reason: input.reason ?? null,
                controlLockTimeoutMs: workspaceControlRequestLockTimeoutMs(),
              }),
          },
        );
  scheduleSessionCommandPostCommit(deps, "agent_control", [
    // Stop writes events in every chat of the subtree; Pause writes one.
    ...(action === "stop"
      ? sessionEventFanout(deps, context.workspaceId, result.affectedSessionEvents)
      : result.sessionControlEventId
        ? [
            {
              kind: "session_event_fanout" as const,
              run: async () =>
                await publishSessionEventIds(deps, context.workspaceId, input.targetSessionId, [
                  result.sessionControlEventId!,
                ]),
            },
          ]
        : []),
    ...(result.workspaceControlEventId
      ? [
          {
            kind: "workspace_control_fanout" as const,
            run: async () =>
              await publishWorkspaceControlEvent(
                deps,
                context.workspaceId,
                result.workspaceControlEventId!,
              ),
          },
        ]
      : []),
    ...(result.wakeCount > 0
      ? [
          {
            kind: "workflow_wake" as const,
            run: async () => await requestControlWakeDispatch(deps, result.wakeCount),
          },
        ]
      : []),
    {
      kind: "workflow_wake",
      run: async () => {
        if (!result.workflowWake) return;
        await wakeSessionCommand(deps, {
          accountId: result.workflowWake.accountId,
          workspaceId: result.workflowWake.workspaceId,
          sessionId: result.workflowWake.sessionId,
          workflowId: result.workflowWake.temporalWorkflowId,
          wakeRevision: result.workflowWake.wakeRevision,
          shouldSignal: true,
          interruptionCount: result.interruptionCount,
          controlRequested: action === "pause" || action === "stop",
        });
      },
    },
  ]);
  return { ...result, authorization };
}

function receipt(row: SessionCommandReceiptRow): SessionCommandReceipt {
  return {
    id: row.id,
    action: row.action,
    operationKey: row.operationKey,
    targetSessionId: row.targetSessionId,
    targetTurnId: row.targetTurnId,
    appliedControlRevision: row.appliedControlRevision,
    appliedQueueVersion: row.appliedQueueVersion,
    appliedTurnVersion: row.appliedTurnVersion,
    appliedDraftRevision: row.appliedDraftRevision,
    createdAt: row.createdAt.toISOString(),
  };
}

function composerDraft(
  row: Awaited<ReturnType<typeof getComposerDraftInTransaction>>,
): ComposerDraft | null {
  if (!row) return null;
  return {
    revision: row.revision,
    text: row.text,
    annotations: DraftTimelineAnnotations.parse(row.annotations),
    resources: row.resources as ComposerDraft["resources"],
    model: row.model,
    reasoningEffort: row.reasoningEffort as ComposerDraft["reasoningEffort"],
    latencyMode: row.latencyMode as ComposerDraft["latencyMode"],
    policyFollowsSession: row.policyFollowsSession,
    sourceTurnId: row.sourceTurnId,
    sourceTurnVersion: row.sourceTurnVersion,
    updatedAt: row.updatedAt.toISOString(),
  };
}

async function authoritativeQueue(
  db: Database,
  workspaceId: string,
  sessionId: string,
  relatedSessionAccess: "target" | "root",
) {
  const snapshot = await getSessionQueueSnapshot(db, workspaceId, sessionId);
  if (!snapshot) throw new Error(`Session not found: ${sessionId}`);
  return {
    ...snapshot,
    effectiveControl: projectEffectiveControlForRelatedAccess(
      snapshot.effectiveControl,
      sessionId,
      relatedSessionAccess,
    ),
  };
}

export async function moveHumanQueuePrompt(
  deps: {
    db: Database;
    bus: EventBus;
    sessionAuthorization?: SessionAuthorizationPort | null;
  } & SessionCommandPostCommitDeps,
  context: HumanSessionCommandContext,
  turnId: string,
  input: MoveSessionQueueItemRequest,
): Promise<SessionQueueMutationResponse> {
  const authorization = await authorizeHumanSessionCommand(deps, context, "session.queue.control");
  const result = await runSessionCommandPersistenceTransaction(
    deps,
    { workspaceId: context.workspaceId },
    {
      stage: "session_commands.human_queue_move",
      eventTypes: ["session.queue.changed"],
      transaction: async (tx) =>
        await moveQueuedTurnInTransaction(tx, {
          ...context,
          turnId,
          beforeTurnId: input.beforeTurnId,
          expectedQueueVersion: input.expectedQueueVersion,
          actor: { type: "human", subjectId: context.subjectId },
          operationKey: input.clientEventId,
          controlLockTimeoutMs: workspaceControlRequestLockTimeoutMs(),
        }),
    },
  );
  const response = {
    receipt: receipt(result.receipt),
    snapshot: await authoritativeQueue(
      deps.db,
      context.workspaceId,
      context.sessionId,
      authorization?.relatedSessionAccess ?? "root",
    ),
  };
  scheduleSessionCommandPostCommit(deps, "human_queue_move", [
    {
      kind: "session_event_fanout",
      run: async () =>
        await publishSessionEventIds(deps, context.workspaceId, context.sessionId, result.eventIds),
    },
  ]);
  return response;
}

export async function deleteHumanQueuePrompt(
  deps: {
    db: Database;
    bus: EventBus;
    sessionAuthorization?: SessionAuthorizationPort | null;
  } & SessionCommandPostCommitDeps,
  context: HumanSessionCommandContext,
  turnId: string,
  input: DeleteSessionQueueItemRequest,
): Promise<SessionQueueMutationResponse> {
  const authorization = await authorizeHumanSessionCommand(deps, context, "session.queue.control");
  const result = await runSessionCommandPersistenceTransaction(
    deps,
    { workspaceId: context.workspaceId },
    {
      stage: "session_commands.human_queue_delete",
      eventTypes: ["session.queue.changed"],
      transaction: async (tx) =>
        await deleteSessionQueueItemInTransaction(tx, {
          ...context,
          turnId,
          expectedTurnVersion: input.expectedTurnVersion,
          actor: { type: "human", subjectId: context.subjectId },
          operationKey: input.clientEventId,
          reason: input.reason ?? null,
          controlLockTimeoutMs: workspaceControlRequestLockTimeoutMs(),
        }),
    },
  );
  const response = {
    receipt: receipt(result.receipt),
    snapshot: await authoritativeQueue(
      deps.db,
      context.workspaceId,
      context.sessionId,
      authorization?.relatedSessionAccess ?? "root",
    ),
  };
  scheduleSessionCommandPostCommit(deps, "human_queue_delete", [
    {
      kind: "session_event_fanout",
      run: async () =>
        await publishSessionEventIds(deps, context.workspaceId, context.sessionId, result.eventIds),
    },
  ]);
  return response;
}

export async function editHumanQueuePrompt(
  deps: {
    db: Database;
    bus: EventBus;
    sessionAuthorization?: SessionAuthorizationPort | null;
  } & SessionCommandPostCommitDeps,
  context: HumanSessionCommandContext,
  turnId: string,
  input: EditSessionQueueItemRequest,
): Promise<SessionQueueMutationResponse> {
  const authorization = await authorizeHumanSessionCommand(deps, context, "session.queue.control");
  const result = await runSessionCommandPersistenceTransaction(
    deps,
    { workspaceId: context.workspaceId, subjectId: context.subjectId },
    {
      stage: "session_commands.human_queue_edit",
      eventTypes: ["session.queue.changed"],
      transaction: async (tx) =>
        await editQueuedTurnInTransaction(tx, {
          ...context,
          turnId,
          expectedTurnVersion: input.expectedTurnVersion,
          expectedDraftRevision: input.expectedDraftRevision,
          replaceDraft: input.replaceDraft,
          actor: { type: "human", subjectId: context.subjectId },
          operationKey: input.clientEventId,
          controlLockTimeoutMs: workspaceControlRequestLockTimeoutMs(),
        }),
    },
  );
  const response = {
    receipt: receipt(result.receipt),
    snapshot: await authoritativeQueue(
      deps.db,
      context.workspaceId,
      context.sessionId,
      authorization?.relatedSessionAccess ?? "root",
    ),
    draft: composerDraft(result.draft)!,
  };
  scheduleSessionCommandPostCommit(deps, "human_queue_edit", [
    {
      kind: "session_event_fanout",
      run: async () =>
        await publishSessionEventIds(deps, context.workspaceId, context.sessionId, result.eventIds),
    },
  ]);
  return response;
}

export async function steerHumanQueuePrompt(
  deps: {
    db: Database;
    bus: EventBus;
    workflowClient: Pick<SessionWorkflowClient, "wakeSessionWorkflow">;
    sessionAuthorization?: SessionAuthorizationPort | null;
  } & SessionCommandPostCommitDeps,
  context: HumanSessionCommandContext,
  turnId: string,
  input: SteerSessionQueueItemRequest,
): Promise<SessionQueueMutationResponse> {
  const authorization = await authorizeHumanSessionCommand(deps, context, "session.queue.control");
  const result = await runSessionCommandPersistenceTransaction(
    deps,
    { workspaceId: context.workspaceId },
    {
      stage: "session_commands.human_queue_steer",
      eventTypes: ["session.control.steer_requested", "session.queue.changed", "turn.superseded"],
      transaction: async (tx) =>
        await steerQueuedTurnInTransaction(tx, {
          ...context,
          turnId,
          expectedTurnVersion: input.expectedTurnVersion,
          controlEtag: input.controlEtag ?? null,
          ...(input.interrupt === true ? { interrupt: true } : {}),
          ...(input.together?.length ? { together: input.together } : {}),
          actor: { type: "human", subjectId: context.subjectId },
          operationKey: input.clientEventId,
          controlLockTimeoutMs: workspaceControlRequestLockTimeoutMs(),
        }),
    },
  );
  const response = {
    receipt: receipt(result.receipt),
    snapshot: await authoritativeQueue(
      deps.db,
      context.workspaceId,
      context.sessionId,
      authorization?.relatedSessionAccess ?? "root",
    ),
  };
  scheduleSessionCommandPostCommit(deps, "human_queue_steer", [
    {
      kind: "session_event_fanout",
      run: async () =>
        await publishSessionEventIds(deps, context.workspaceId, context.sessionId, result.eventIds),
    },
    {
      kind: "workspace_control_fanout",
      run: async () =>
        await publishWorkspaceControlEvent(
          deps,
          context.workspaceId,
          result.workspaceControlEventId,
        ),
    },
    {
      kind: "workflow_wake",
      run: async () =>
        await wakeSessionCommand(deps, {
          accountId: context.accountId,
          workspaceId: context.workspaceId,
          sessionId: context.sessionId,
          workflowId: result.workflowId,
          wakeRevision: result.wakeRevision,
          shouldSignal: true,
          interruptionCount: result.interruptionCount,
          controlRequested: true,
        }),
    },
  ]);
  return response;
}

export async function controlHumanSessionWorkstreamWithOutcome(
  deps: {
    db: Database;
    bus: EventBus;
    workflowClient: Pick<
      SessionWorkflowClient,
      "requestSessionWorkflowWakeDispatch" | "wakeSessionWorkflow"
    >;
    sessionAuthorization?: SessionAuthorizationPort | null;
  } & SessionCommandPostCommitDeps,
  context: HumanSessionCommandContext,
  input: SessionControlRequest,
): Promise<{
  response: SessionControlResponse;
  outcome: "changed" | "unchanged" | "replayed";
  replay: boolean;
}> {
  const authorization = await authorizeHumanSessionCommand(deps, context, "session.control");
  const action = input.action;
  const result =
    action === "stop"
      ? // Stop returns the person's own queued messages to their composer,
        // so it runs as them: drafts are per person.
        await runSessionCommandPersistenceTransaction(
          deps,
          { workspaceId: context.workspaceId, subjectId: context.subjectId },
          {
            stage: "session_commands.human_stop",
            eventTypes: ["session.status.changed", "turn.cancelled", "session.queue.changed"],
            transaction: async (tx) =>
              await stopSessionWorkstreamInTransaction(tx, {
                accountId: context.accountId,
                workspaceId: context.workspaceId,
                sessionId: context.sessionId,
                actor: { type: "human", subjectId: context.subjectId },
                operationKey: input.clientEventId,
                reason: input.reason ?? null,
                ...(input.expectOnlyReply === true ? { expectOnlyReply: true } : {}),
                controlLockTimeoutMs: workspaceControlRequestLockTimeoutMs(),
              }),
          },
        )
      : await runSessionCommandPersistenceTransaction(
          deps,
          { workspaceId: context.workspaceId },
          {
            stage: "session_commands.human_control",
            eventTypes: [
              action === "resume" ? "session.control.resumed" : "session.control.paused",
            ],
            transaction: async (tx) =>
              await mutateSessionControlInTransaction(tx, {
                accountId: context.accountId,
                workspaceId: context.workspaceId,
                sessionId: context.sessionId,
                actor: { type: "human", subjectId: context.subjectId },
                operationKey: input.clientEventId,
                action,
                reason: input.reason ?? null,
                expectedControlEtag: input.expectedControlEtag ?? null,
                controlLockTimeoutMs: workspaceControlRequestLockTimeoutMs(),
              }),
          },
        );
  const response = {
    receipt: receipt(result.receipt),
    effectiveControl: projectEffectiveControlForRelatedAccess(
      serializeEffectiveSessionControl(result.control),
      context.sessionId,
      authorization?.relatedSessionAccess ?? "root",
    ),
    interruptionCount: result.interruptionCount,
    wakeCount: result.wakeCount,
    cancelledSessionCount: result.cancelledSessionCount,
    cancelledTurnCount: result.cancelledTurnCount,
  };
  scheduleHumanControlPostCommit(deps, context.workspaceId, result, input.action);
  return { response, outcome: result.outcome, replay: result.replay };
}

function scheduleHumanControlPostCommit(
  deps: Parameters<typeof controlHumanSessionWorkstreamWithOutcome>[0],
  workspaceId: string,
  result: Awaited<ReturnType<typeof mutateSessionControlInTransaction>>,
  action: SessionControlRequest["action"],
): void {
  scheduleSessionCommandPostCommit(deps, "human_control", [
    ...sessionEventFanout(deps, workspaceId, result.affectedSessionEvents),
    ...(result.workspaceControlEventId
      ? [
          {
            kind: "workspace_control_fanout" as const,
            run: async () =>
              await publishWorkspaceControlEvent(
                deps,
                workspaceId,
                result.workspaceControlEventId!,
              ),
          },
        ]
      : []),
    ...(result.wakeCount > 0
      ? [
          {
            kind: "workflow_wake" as const,
            run: async () => await requestControlWakeDispatch(deps, result.wakeCount),
          },
        ]
      : []),
    {
      kind: "workflow_wake",
      run: async () => {
        if (!result.workflowWake) return;
        await wakeSessionCommand(deps, {
          accountId: result.workflowWake.accountId,
          workspaceId: result.workflowWake.workspaceId,
          sessionId: result.workflowWake.sessionId,
          workflowId: result.workflowWake.temporalWorkflowId,
          wakeRevision: result.workflowWake.wakeRevision,
          shouldSignal: true,
          interruptionCount: result.interruptionCount,
          controlRequested: action === "pause" || action === "stop",
        });
      },
    },
  ]);
}

/**
 * Archive a chat for everyone, or bring it back. Archiving marks the chat and
 * its sub-chats archived at once and schedules {@link stopArchivedSessionWork}
 * for when the undo window ends; the archiver then stores them. It refuses
 * while a sub-chat is still in use unless the caller confirmed that sub-chat
 * (`confirmActiveSubChats`), or while a chat is kept live unless the caller
 * confirmed that one (`confirmKeepLive`). Unarchiving within the window returns the chat
 * exactly as it was; after it, the chat is live again and anything already in
 * long-term storage is restored in the background. Both need session control.
 *
 * Session control is all they need in a shared workspace: Archive is a
 * session-control action for the whole workspace, not per-member personal
 * state, so a workspace or organization API key with session control archives
 * and restores any chat there, just as it can message, pause or cancel it. A
 * Personal workspace still takes its owner's verified proof, as every session
 * surface there does. Pins and read state, which are personal, keep their
 * workspace-membership check.
 */
export async function archiveHumanSessionWorkstream(
  deps: Parameters<typeof controlHumanSessionWorkstreamWithOutcome>[0] & {
    workflowClient: Pick<
      SessionWorkflowClient,
      "scheduleSessionArchive" | "scheduleSessionArchiveRestore"
    >;
  },
  context: HumanSessionCommandContext,
  input: {
    archived: boolean;
    /** Sub-chats in use the caller saw and chose to archive too. */
    confirmActiveSubChats?: readonly string[];
    /** Chats marked keep-live the caller chose to archive anyway. */
    confirmKeepLive?: readonly string[];
    /** Verified owning-user proof, for a Personal workspace (see requireSessionArchivePersonalWorkspaceOwner). */
    personalWorkspaceOwnerException?: boolean;
  },
): Promise<{
  changed: boolean;
  undoUntil: string | null;
  /** Chats whose stored content is being restored. */
  restoringSessionIds?: string[];
} | null> {
  await authorizeHumanSessionCommand(deps, context, "session.control");
  await requireSessionArchivePersonalWorkspaceOwner(deps.db, {
    workspaceId: context.workspaceId,
    subjectId: context.subjectId,
    personalWorkspaceOwnerException: input.personalWorkspaceOwnerException === true,
  });
  const scope = {
    accountId: context.accountId,
    workspaceId: context.workspaceId,
    sessionId: context.sessionId,
  };
  if (!input.archived) {
    const requestedAt = new Date();
    const result = await unarchiveSession(deps.db, scope, requestedAt);
    if (result === null) return null;
    // Chats that are live again take new messages at once; stored ones do
    // when their content is back (the restore workflow does the same). Also
    // run when nothing was archived, so restoring again repairs a chat an
    // interrupted earlier restore left stopped.
    await reviveRestoredArchivedSessions(deps, {
      ...scope,
      actor: { type: "human", subjectId: context.subjectId },
    });
    if (result.restoringSessionIds.length > 0) {
      // Durable: putting the content back must not depend on this process.
      await deps.workflowClient.scheduleSessionArchiveRestore?.({
        ...scope,
        subjectId: context.subjectId,
        requestedAt: requestedAt.toISOString(),
      });
    }
    return {
      changed: result.outcome !== "not_archived",
      undoUntil: null,
      restoringSessionIds: result.restoringSessionIds,
    };
  }
  const request = await requestSessionArchive(deps.db, {
    ...scope,
    subjectId: context.subjectId,
    ...(input.confirmActiveSubChats ? { confirmActiveSubChats: input.confirmActiveSubChats } : {}),
    ...(input.confirmKeepLive ? { confirmKeepLive: input.confirmKeepLive } : {}),
  });
  if (!request) return null;
  if (!request.alreadyArchived) {
    // Durable: stopping work and storing must not depend on this process.
    await deps.workflowClient.scheduleSessionArchive?.({
      ...scope,
      subjectId: context.subjectId,
      archivedAt: request.archivedAt.toISOString(),
      runAt: request.storeAfter,
    });
  }
  return {
    changed: !request.alreadyArchived,
    undoUntil: request.undoUntil.getTime() > Date.now() ? request.undoUntil.toISOString() : null,
  };
}

/**
 * Once an Archive's undo window has ended, stop what still runs in the chat
 * and its sub-chats so the archiver can store them: one-time waits are
 * retired, active goals paused, and running work cancelled (as the person who
 * archived it), which also settles undelivered updates, unanswered questions
 * and input waits. Works the same for a sub-chat archived on its own. Does
 * nothing when the Archive was undone or the chat is stored already. Returns
 * whether the chat is still waiting to be stored.
 */
export async function stopArchivedSessionWork(
  deps: {
    db: Database;
    bus: EventBus;
    workflowClient: Pick<
      SessionWorkflowClient,
      "requestSessionWorkflowWakeDispatch" | "wakeSessionWorkflow"
    >;
  } & SessionCommandPostCommitDeps,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    subjectId: string;
    archivedAt: string;
  },
): Promise<{ pending: boolean }> {
  const tree = await readSessionArchiveTree(deps.db, input);
  const root = tree.find((row) => row.id === input.sessionId);
  if (
    !root ||
    root.contentArchiveState !== null ||
    root.archivedAt?.toISOString() !== input.archivedAt
  ) {
    return { pending: false };
  }
  await retireArchivedChatWaits(deps.db, {
    workspaceId: input.workspaceId,
    rootSessionId: input.sessionId,
  });
  const live = tree.filter((row) => row.contentArchiveState === null);
  for (const session of live) {
    const goal = await getSessionGoal(deps.db, input.workspaceId, session.id);
    if (goal?.status !== "active") continue;
    const { events } = await setSessionGoalStatusWithEvent(deps.db, input.workspaceId, session.id, {
      status: "paused",
      pausedReason: "archived",
      event: { type: "goal.paused", actor: "api", reason: "archived" },
    });
    if (events.length > 0) await deps.bus.publish(input.workspaceId, session.id, events);
  }
  const active =
    (await withWorkspaceSessionActivityRls(deps.db, input.workspaceId, (scoped) =>
      sessionWorkstreamHasActiveWork(scoped, input.workspaceId, input.sessionId),
    )) ||
    (await archivedSessionsHavePendingInput(deps.db, {
      workspaceId: input.workspaceId,
      sessionIds: live.map((row) => row.id),
    }));
  if (active) {
    const result = await runSessionCommandPersistenceTransaction(
      deps,
      { workspaceId: input.workspaceId },
      {
        stage: "session_commands.archive_stop_work",
        eventTypes: ["session.control.paused"],
        transaction: async (tx) =>
          await mutateSessionControlInTransaction(tx, {
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            sessionId: input.sessionId,
            actor: { type: "human", subjectId: input.subjectId },
            operationKey: `archive-stop:${input.sessionId}:${input.archivedAt}`,
            action: "cancel",
            // Clients read this cancellation as the archive, never as "cancelled".
            reason: SESSION_ARCHIVE_STOP_REASON,
          }),
      },
    );
    scheduleHumanControlPostCommit(deps, input.workspaceId, result, "cancel");
  }
  return { pending: true };
}

/** How long replacing one waiting run may wait for the workspace control lock. */
const REPLACE_WAITING_RUN_LOCK_TIMEOUT_MS = 2_000;

/**
 * A schedule keeps at most one run waiting for model or sandbox capacity: the
 * newer occurrence replaces the older waiting ones. Each is recorded as
 * skipped and its parked turn stopped in one transaction, so a run that starts
 * meanwhile is left alone. A run that can't be replaced now keeps waiting, as
 * it would without this; `onError` hears why. Returns the replaced run ids.
 */
export async function replaceWaitingScheduledRuns(
  deps: Parameters<typeof stopArchivedSessionWork>[0],
  input: NewerScheduledOccurrence,
  onError: (runId: string, error: unknown) => void,
): Promise<string[]> {
  const replaced: string[] = [];
  for (const waiting of await listReplaceableWaitingScheduledRuns(deps.db, input)) {
    try {
      const result = await runSessionCommandPersistenceTransaction(
        deps,
        { workspaceId: input.workspaceId },
        {
          stage: "session_commands.scheduled_run_replaced",
          eventTypes: ["session.status.changed", "turn.cancelled"],
          transaction: async (tx) => await replaceWaitingScheduledRunInTransaction(tx, waiting),
        },
      );
      if (!result) continue;
      replaced.push(waiting.runId);
      scheduleHumanControlPostCommit(deps, input.workspaceId, result, "stop");
    } catch (error) {
      onError(waiting.runId, error);
    }
  }
  return replaced;
}

/** Skip one waiting run and stop its parked turn, or null when it no longer only waits. */
async function replaceWaitingScheduledRunInTransaction(
  tx: SessionActivityDatabase,
  waiting: ReplaceableWaitingScheduledRun,
) {
  const skipped = await skipReplacedWaitingRunInTransaction(tx, {
    ...waiting,
    controlLockTimeoutMs: REPLACE_WAITING_RUN_LOCK_TIMEOUT_MS,
  });
  if (!skipped) return null;
  return await stopSessionWorkstreamInTransaction(tx, {
    accountId: waiting.accountId,
    workspaceId: waiting.workspaceId,
    sessionId: waiting.sessionId,
    actor: { type: "service", subjectId: "scheduler" },
    operationKey: `scheduled-run-replaced:${waiting.runId}`,
    expectOnlyReply: true,
    keepCapacityWaitNotice: true,
  });
}

/** Rolls a replacement back when the newer occurrence was not accepted. */
class NewerOccurrenceRefused extends Error {}

/**
 * Replace a waiting run and accept the newer occurrence in one transaction,
 * for a newer one that can only be accepted once the older gave way. Null
 * changes nothing: the older run keeps waiting because it started meanwhile,
 * `accept` returned null (refused), or something failed (`onError` hears why).
 * `accept` may run again on a transient conflict, so it must only use its `tx`.
 */
export async function acceptInPlaceOfWaitingScheduledRun<T>(
  deps: Parameters<typeof stopArchivedSessionWork>[0],
  waiting: ReplaceableWaitingScheduledRun,
  accept: (tx: Database) => Promise<T | null>,
  onError: (runId: string, error: unknown) => void,
): Promise<T | null> {
  try {
    const result = await runSessionCommandPersistenceTransaction(
      deps,
      { workspaceId: waiting.workspaceId },
      {
        stage: "session_commands.scheduled_run_replaced",
        eventTypes: ["session.status.changed", "turn.cancelled"],
        // Creating an Only me chat in `accept` takes it too.
        organizationMembershipFence: "shared",
        transaction: async (tx) => {
          const stopped = await replaceWaitingScheduledRunInTransaction(tx, waiting);
          if (!stopped) return null;
          const accepted = await accept(tx);
          if (accepted === null) throw new NewerOccurrenceRefused();
          return { stopped, accepted };
        },
      },
    );
    if (!result) return null;
    scheduleHumanControlPostCommit(deps, waiting.workspaceId, result.stopped, "stop");
    return result.accepted;
  } catch (error) {
    if (!(error instanceof NewerOccurrenceRefused)) onError(waiting.runId, error);
    return null;
  }
}

/**
 * Make a restored chat (and its restored sub-chats) take new messages again.
 * Its Archive stopped any running work the way Cancel does, which leaves the
 * tree cancelled and paused: put the chats it cancelled back to idle, then
 * Resume the topmost chat it paused (as `actor`), which lifts the pause below
 * it too. A turn the Archive cut off stays as it ended and reads as
 * interrupted; goals it paused stay paused. Chats still archived or in
 * storage, or cancelled for another reason, are left alone. Safe to repeat:
 * a later call finishes what an earlier one could not.
 */
export async function reviveRestoredArchivedSessions(
  deps: Parameters<typeof stopArchivedSessionWork>[0],
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    actor: Exclude<SessionCommandActor, { type: "agent_attempt" }>;
  },
): Promise<{ reopened: number; resumed: number; settling: number }> {
  const scope = {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
  };
  const { reopened, settling } = await reopenArchiveStoppedSessions(deps.db, scope);
  for (const session of reopened) {
    await publishSessionEventIds(
      deps,
      input.workspaceId,
      session.sessionId,
      session.eventIds,
    ).catch(() => undefined);
  }
  let resumed = 0;
  for (const paused of await listArchivePausedSessions(deps.db, scope)) {
    try {
      const result = await runSessionCommandPersistenceTransaction(
        deps,
        { workspaceId: input.workspaceId },
        {
          stage: "session_commands.archive_restore_resume",
          eventTypes: ["session.control.resumed"],
          transaction: async (tx) =>
            await mutateSessionControlInTransaction(tx, {
              accountId: input.accountId,
              workspaceId: input.workspaceId,
              sessionId: paused.sessionId,
              actor: input.actor,
              operationKey: `archive-restore:${paused.sessionId}:${paused.pauseRevision}`,
              action: "resume",
              reason: null,
            }),
        },
      );
      scheduleHumanControlPostCommit(deps, input.workspaceId, result, "resume");
      resumed += 1;
    } catch (error) {
      // A chat above it was cancelled for another reason: it stays as it is.
      if (!(error instanceof SessionControlConflictError)) throw error;
    }
  }
  return { reopened: reopened.length, resumed, settling };
}

/** Backward-compatible response path used by the REST control route. */
export async function controlHumanSessionWorkstream(
  deps: Parameters<typeof controlHumanSessionWorkstreamWithOutcome>[0],
  context: Parameters<typeof controlHumanSessionWorkstreamWithOutcome>[1],
  input: Parameters<typeof controlHumanSessionWorkstreamWithOutcome>[2],
): Promise<SessionControlResponse> {
  return (await controlHumanSessionWorkstreamWithOutcome(deps, context, input)).response;
}

export async function controlHumanWorkspace(
  deps: {
    db: Database;
    bus: EventBus;
    workflowClient: Pick<SessionWorkflowClient, "requestSessionWorkflowWakeDispatch">;
  } & SessionCommandPostCommitDeps,
  context: Omit<HumanSessionCommandContext, "sessionId">,
  input: WorkspaceInferenceControlRequest,
): Promise<WorkspaceInferenceControlResponse> {
  const result = await withWorkspaceSessionActivityRls(deps.db, context.workspaceId, (scoped) =>
    scoped.transaction((tx) =>
      mutateWorkspaceControlInTransaction(tx as unknown as typeof scoped, {
        accountId: context.accountId,
        workspaceId: context.workspaceId,
        actor: { type: "human", subjectId: context.subjectId },
        operationKey: input.clientEventId,
        action: input.action,
        reason: input.reason ?? null,
        expectedRevision: input.expectedRevision ?? null,
        controlLockTimeoutMs: workspaceControlRequestLockTimeoutMs(),
      }),
    ),
  );
  const response = {
    receipt: receipt(result.receipt),
    state: result.workspaceState,
    revision: result.revision,
    interruptionCount: result.interruptionCount,
    wakeCount: result.wakeCount,
  };
  scheduleSessionCommandPostCommit(deps, "human_workspace_control", [
    ...sessionEventFanout(deps, context.workspaceId, result.affectedSessionEvents),
    ...(result.workspaceControlEventId
      ? [
          {
            kind: "workspace_control_fanout" as const,
            run: async () =>
              await publishWorkspaceControlEvent(
                deps,
                context.workspaceId,
                result.workspaceControlEventId!,
              ),
          },
        ]
      : []),
    ...(result.wakeCount > 0
      ? [
          {
            kind: "workflow_wake" as const,
            run: async () => await requestControlWakeDispatch(deps, result.wakeCount),
          },
        ]
      : []),
  ]);
  return response;
}

export async function getHumanComposerDraft(
  deps: SessionAuthorizationCommandDeps,
  context: HumanSessionCommandContext,
): Promise<ComposerDraft> {
  await authorizeHumanSessionCommand(deps, context, "session.composer.read");
  return await withWorkspaceSubjectRls(
    deps.db,
    context.workspaceId,
    context.subjectId,
    async (scoped) => {
      const row = await withEffectiveComposerDraftPolicy(
        scoped,
        await getComposerDraftInTransaction(scoped, {
          workspaceId: context.workspaceId,
          sessionId: context.sessionId,
          subjectId: context.subjectId,
        }),
      );
      const mapped = composerDraft(row);
      if (mapped) return mapped;
      // No stored draft: only the effective composer policy is needed, not
      // the full session, MCP metadata, cursor and control-tree projection.
      const [policy] = await readEffectiveSessionPolicies(scoped, context.workspaceId, [
        context.sessionId,
      ]);
      if (!policy) throw new Error(`Session not found: ${context.sessionId}`);
      return {
        revision: 0,
        text: "",
        annotations: [],
        resources: [],
        model: policy.model,
        reasoningEffort: policy.reasoningEffort as ComposerDraft["reasoningEffort"],
        latencyMode: policy.latencyMode as ComposerDraft["latencyMode"],
        policyFollowsSession: true,
        sourceTurnId: null,
        sourceTurnVersion: null,
        updatedAt: null,
      };
    },
  );
}

export async function saveHumanComposerDraft(
  deps: SessionAuthorizationCommandDeps & { settings?: Settings },
  context: HumanSessionCommandContext,
  input: SaveComposerDraftRequest,
): Promise<ComposerDraft> {
  await authorizeHumanSessionCommand(deps, context, "session.composer.write");
  const annotations = await validateDraftTimelineAnnotations(
    deps.db,
    context.workspaceId,
    context.sessionId,
    input.annotations ?? [],
  );
  const row = await withWorkspaceSubjectRls(
    deps.db,
    context.workspaceId,
    context.subjectId,
    (scoped) =>
      scoped.transaction((tx) =>
        saveComposerDraftInTransaction(tx as unknown as Database, {
          ...context,
          ...input,
          annotations,
          resources: normalizeResources(input.resources),
          subjectId: context.subjectId,
          controlLockTimeoutMs: workspaceControlRequestLockTimeoutMs(),
        }),
      ),
  );
  const saved = composerDraft(row)!;
  if (deps.settings) prepareDraftModel({ db: deps.db, settings: deps.settings }, context, saved);
  return saved;
}

export async function controlHumanWorkspaceTimer(
  deps: Parameters<typeof controlHumanWorkspace>[0],
  context: Parameters<typeof controlHumanWorkspace>[1],
  input: import("@opengeni/contracts").WorkspacePauseTimerRequest,
): Promise<void> {
  const result = await withWorkspaceSessionActivityRls(deps.db, context.workspaceId, (scoped) =>
    scoped.transaction((tx) =>
      setWorkspacePauseTimerInTransaction(tx as unknown as typeof scoped, {
        ...input,
        ...context,
      }),
    ),
  );
  scheduleSessionCommandPostCommit(deps, "human_workspace_timer", [
    ...sessionEventFanout(deps, context.workspaceId, result.affectedSessionEvents),
    ...(result.workspaceControlEventId
      ? [
          {
            kind: "workspace_control_fanout" as const,
            run: async () =>
              await publishWorkspaceControlEvent(
                deps,
                context.workspaceId,
                result.workspaceControlEventId!,
              ),
          },
        ]
      : []),
    { kind: "workflow_wake" as const, run: async () => await requestControlWakeDispatch(deps, 1) },
  ]);
}
