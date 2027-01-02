import {
  CONTINUATION_FAILED_GOAL_PAUSED_REASON,
  CONTINUATION_FAILURE_LIMIT_GOAL_PAUSED_REASON,
  type DecisionCardPriority,
  GOAL_CONTINUATION_FAILURE_LIMIT,
  GOAL_CONTINUATION_FAILURE_LIMIT_RATIONALE,
  type HumanInputQuestion,
  HumanInputQuestion as HumanInputQuestionContract,
  RequestHumanInteractionToolInput,
  type SessionEvent,
  type SessionStatus,
  type SessionTurnStatus,
  approvalIdentifier,
  canonicalSkillReviewQuestion,
  goalContinuationFailedRationale,
  stableJson,
  turnFailureRecoveryHint,
} from "@opengeni/contracts";
import type { ProviderRefusal } from "@opengeni/contracts/provider-refusal";
import { and, asc, desc, eq, gte, inArray, lt, ne, sql } from "drizzle-orm";
import * as schema from "../schema";
import {
  type InteractionRequestCurrentTarget,
  InteractionRequestRefusedError,
  persistAttemptInteractionInterventionInTransaction,
} from "../browser-auth/attempt-intervention";
import { cancelTurnInteractionInterventionsInTransaction } from "../browser-auth/interventions";
import { settleSessionMaintenanceInTransaction } from "../browser-auth/maintenance-settlement";
import { capacityWaitNoticeWithdrawal } from "../capacity-wait-attention";
import { childLifecycleNoticesEnabled } from "../child-lifecycle-notices";
import { type Database, retrySessionActivityRls } from "../database";
import { setStackRequestPriorityInTransaction } from "../decision-cards/requests";
import { withLosslessContentWriteVersion } from "../lossless-json";
import { runnableQueuedTurnExists } from "../machine-owner-wait";
import { type SessionTurnAttemptOutcome } from "../session-control/command-receipts";
import { closeSessionTurnAttemptInTransaction } from "../session-control/attempts";
import { evaluateSessionControl } from "../session-control/effective-control";
import { lockSessionEventWriteRows } from "../session-control/write-lock";
import { withBoundSessionEventPayloads } from "../session-event-write-bounds";
import { SESSION_GOAL_SUPPRESSION_CLEARED } from "../session-goal-pacing";
import { projectSessionRealtimeDelegationTerminalInTransaction } from "../session-realtime-ledger";
import {
  mirrorRealtimeToolApprovalRequestsInTransaction,
  mirrorSessionRealtimeContextInTransaction,
  realtimeToolApprovalsFromRequiresAction,
  renderRealtimeHumanInputRequestContext,
  renderRealtimeHumanInputResponseContext,
} from "../session-realtime-mirror";
import {
  closePendingSessionToolCallsInTransaction,
  consumeSettledPendingToolCallsForCompletedTurnInTransaction,
  settleInterruptedCodemodeCallsInTransaction,
} from "../session-tool-call-settlement";
import { withoutRepeatedTurnFinalAnswersTx } from "../session-turn-final-answer";
import {
  approvalDecisionKey,
  approvalDecisionsAfterTriggerTx,
  pendingApprovalRound,
} from "./approval-decisions";
import {
  enqueueChildRequiresActionOutboxTx,
  enqueueChildRequiresActionResolvedOutboxTx,
  enqueueFailedChildOutboxForTurnTx,
  lockChildLifecycleOutboxWriteRowsTx,
} from "./child-outbox";
import { supersedeChildResultsConsumedByCompletedAttemptTx } from "./child-results";
import type { AppendEventInput } from "./event-append";
import { mapEvent } from "./event-rows";
import { GOAL_CONTINUATION_FAILURE_LOOKBACK } from "./goals";
import { approvalRunStateSaveViolation } from "./run-state";
import { pendingSteerExists } from "./pending-steer";
import { metadataWithoutTurnDispatchAttempt, sessionEventPayloadRecord } from "./turn-metadata";
import {
  type CanonicalTurnStartupMilestoneReceipt,
  canonicalTurnStartupMilestonesForInsertedEvents,
} from "./turn-startup-milestones";
import { enqueueSessionWorkflowWakeInTransaction } from "./workflow-wakes";

type SessionTurnRecordingSettlementBase = {
  recordingId: string;
  producerId?: string | null;
  producerSeq?: number | null;
  occurredAt?: Date;
};

export type SessionTurnRecordingSettlement =
  | (SessionTurnRecordingSettlementBase & {
      action: "available";
      storageKey: string;
      sizeBytes: number;
      durationSeconds: number;
    })
  | (SessionTurnRecordingSettlementBase & {
      action: "failed";
      reason: string;
      detail: string | null;
    })
  | (SessionTurnRecordingSettlementBase & { action: "discard" });

export type ApplySessionTurnSettlementInput = {
  sessionId: string;
  turnId: string;
  triggerEventId: string;
  attemptId: string;
  fromStatuses?: SessionTurnStatus[];
  turnStatus: SessionTurnStatus;
  sessionStatus: SessionStatus;
  activeTurnId: string | null;
  /**
   * Finish this terminal turn without arming the active goal's autonomous
   * continuation. The goal remains active so explicit later work can proceed,
   * but this exact settlement cannot synthesize another turn from unchanged
   * input after a bounded terminal condition.
   */
  suppressGoalContinuation?: boolean;
  /**
   * Pause an active goal atomically with a recoverable non-failure stop: an
   * allowance stop (default reason `allowance`) or a reached per-task usage
   * limit (`session_usage_limit`), or a turn the harness stopped because its
   * tool calls kept failing (`continuation_failed`). That pause, like a failed
   * continuation's, is skipped while directed input is already waiting.
   */
  allowanceGoalPause?: {
    rationale: string;
    reason?: "allowance" | "session_usage_limit" | typeof CONTINUATION_FAILED_GOAL_PAUSED_REASON;
  };
  events: AppendEventInput[];
  /** Why the provider refused this attempt; stored with it, never on its events. */
  providerRefusal?: ProviderRefusal;
  /**
   * Apply this settlement only while a Steer is still waiting for the turn
   * (see `hasPendingSteerForTurn`), checked under the session lock. Otherwise
   * nothing is written and the result is `pending_steer_withdrawn`, so the
   * caller keeps running the turn.
   */
  requirePendingSteer?: boolean;
  /**
   * A mid-turn requires_action freeze. Human-input rows and interaction
   * interventions are public protocol; ordinary approvals remain in
   * pendingApprovals. Pause attaches the bounded open suffix on
   * `session_pending_tool_calls` and stores the open-suffix sentinel here.
   * Resume uses the suffix plus paired history and must not call
   * `RunState.fromString`.
   */
  runState?: {
    serializedRunState: string;
    pendingApprovals: unknown[];
    humanInputRequests?: Array<{
      id: string;
      toolCallId: string;
      questions: HumanInputQuestion[];
      allowSkip: boolean;
      expiresAt?: Date | null;
      /** Where a new one stands in the person's stack of decision cards; 3 when omitted. */
      priority?: { level: DecisionCardPriority; because: string } | null;
    }>;
    interactionInterventionRequests?: Array<{
      id: string;
      operationId: string;
      toolCallId: string;
      input: RequestHumanInteractionToolInput;
      /** The target as read at this pause, or why it could not be read. */
      currentTarget?: InteractionRequestCurrentTarget | string;
    }>;
  };
  recording?: SessionTurnRecordingSettlement;
  /**
   * Atomically consume an operator /compact request and record why it could
   * not install a replacement. This lives on the terminal turn settlement so
   * a worker crash can never clear the request without also publishing the
   * attempt-owned failure truth.
   */
  compactionRequestFailure?: {
    reason: "summarization_failed";
    producerId?: string | null;
    producerSeq?: number | null;
    occurredAt?: Date;
  };
  /**
   * A standalone maintenance compaction deferred for subscription capacity.
   * An automatic `proactive` request is dropped here, in the same
   * attempt-fenced transaction, and settled with a `capacity_unavailable`
   * skipped landmark: kept, it would win every later claim ahead of pending
   * machine input and goal continuations without any capacity waiter to wake
   * it. The person's next turn compacts at its ordinary threshold check
   * instead. An operator request is kept, as before. Decided from the label
   * read under the session lock; a `turn.cancelled` event's
   * `requestPreserved` flag is rewritten to match.
   */
  dropProactiveCompactionRequest?: {
    producerId?: string | null;
    producerSeq?: number | null;
  };
  /** In-flight calls with call-scoped proof that their command never started. */
  notStartedToolCallIds?: readonly string[];
  /**
   * The verbatim `reply` of the `wait_for_input` call that ended this turn,
   * whoever started it. Not stored: `turn.completed` keeps its own `reply`
   * rule. A live voice call relays it as the turn's answer (see
   * `projectSessionRealtimeDelegationTerminalInTransaction`).
   */
  inputWaitReply?: string | null;
};

export type ApplySessionTurnSettlementResult =
  | {
      action: "settled";
      events: SessionEvent[];
      canonicalStartupMilestones: CanonicalTurnStartupMilestoneReceipt[];
      recordingMutationApplied: boolean;
    }
  | {
      action: "stale";
      events: [];
      turnStatus: SessionTurnStatus | null;
      activeTurnId: string | null;
    }
  | {
      /** `requirePendingSteer` found no waiting Steer; nothing was written. */
      action: "pending_steer_withdrawn";
      events: [];
    };

/**
 * Where one settlement spent its time, in milliseconds. Phases describe the
 * last transaction attempt; `admissionMs` also covers earlier retried attempts.
 * `validateMs`, `writeMs` and `commitMs` pass while the session row is locked.
 */
export type SessionTurnSettlementTiming = {
  action: ApplySessionTurnSettlementResult["action"];
  attempts: number;
  /** From the call until the row locks were requested (pool, BEGIN, RLS setup). */
  admissionMs: number;
  /** Waiting for the control, workspace, session, turn and attempt row locks. */
  lockWaitMs: number;
  /** Fence checks, reads and run-state writes after the locks, before the turn writes. */
  validateMs: number | null;
  /** Settlement writes and their triggers. */
  writeMs: number | null;
  /** From the transaction body's return until COMMIT was acknowledged. */
  commitMs: number;
  totalMs: number;
};

export type ApplySessionTurnSettlementHooks = {
  /** Test-only failure injection after terminal projection but before commit. */
  afterRealtimeDelegationProjection?:
    | ((projection: { entryId: string; turnId: string }) => void | Promise<void>)
    | undefined;
  /** Observes where a resolved settlement spent its time. A throw or a
   * rejected promise is ignored. */
  onTiming?: ((timing: SessionTurnSettlementTiming) => unknown) | undefined;
};

type SessionTurnSettlementPhases = {
  startedAt: number;
  attempts: number;
  lockRequestedAt: number | null;
  lockedAt: number | null;
  writeStartedAt: number | null;
  bodyReturnedAt: number | null;
};

function markSessionTurnSettlementPhase(
  phase: SessionTurnSettlementPhases,
  mark: "lockRequestedAt" | "lockedAt" | "writeStartedAt" | "bodyReturnedAt",
): void {
  phase[mark] = performance.now();
}

function reportSessionTurnSettlementTiming(
  onTiming: ApplySessionTurnSettlementHooks["onTiming"],
  phase: SessionTurnSettlementPhases,
  action: SessionTurnSettlementTiming["action"],
): void {
  if (!onTiming) return;
  const finishedAt = performance.now();
  const span = (from: number | null, to: number | null) =>
    from === null || to === null ? null : Math.max(0, Math.round(to - from));
  // An early (stale) return leaves later marks unset: its remaining time is
  // reported as commit, during which the row locks were still held.
  const bodyEnd = phase.bodyReturnedAt ?? phase.lockedAt ?? finishedAt;
  const timing: SessionTurnSettlementTiming = {
    action,
    attempts: phase.attempts,
    admissionMs: span(phase.startedAt, phase.lockRequestedAt ?? finishedAt) ?? 0,
    lockWaitMs: span(phase.lockRequestedAt, phase.lockedAt ?? finishedAt) ?? 0,
    validateMs: span(phase.lockedAt, phase.writeStartedAt ?? phase.bodyReturnedAt),
    writeMs: span(phase.writeStartedAt, phase.bodyReturnedAt),
    commitMs: span(bodyEnd, finishedAt) ?? 0,
    totalMs: span(phase.startedAt, finishedAt) ?? 0,
  };
  // Timing is diagnostic; neither a throw nor a rejection from the observer
  // changes the settlement's outcome or escapes as an unhandled rejection.
  try {
    void Promise.resolve(onTiming(timing)).catch(() => {});
  } catch {
    // Ignored, as above.
  }
}

function attemptOutcomeForTurnStatus(status: SessionTurnStatus): SessionTurnAttemptOutcome | null {
  switch (status) {
    case "completed":
    case "failed":
    case "cancelled":
    case "superseded":
    case "requires_action":
      return status;
    default:
      return null;
  }
}

type TerminalSessionTurnStatus = "completed" | "failed" | "cancelled" | "superseded";

type TerminalSessionTurnEventType =
  | "turn.completed"
  | "turn.failed"
  | "turn.cancelled"
  | "turn.superseded";

function terminalSessionTurnEventType(
  status: TerminalSessionTurnStatus,
): TerminalSessionTurnEventType {
  switch (status) {
    case "completed":
      return "turn.completed";
    case "failed":
      return "turn.failed";
    case "cancelled":
      return "turn.cancelled";
    case "superseded":
      return "turn.superseded";
  }
}

export function isTerminalSessionTurnStatus(
  status: SessionTurnStatus,
): status is TerminalSessionTurnStatus {
  return ["completed", "failed", "cancelled", "superseded"].includes(status);
}

/**
 * Atomically append terminal/requires-action truth, update the exact turn, and
 * transition the owning session. A superseded dispatch or closed control gate
 * is an event-free stale result. This prevents a zombie
 * from appending a terminal event before losing a later turn/session CAS.
 */
export async function applySessionTurnSettlement(
  db: Database,
  workspaceId: string,
  input: ApplySessionTurnSettlementInput,
  hooks: ApplySessionTurnSettlementHooks = {},
): Promise<ApplySessionTurnSettlementResult> {
  if (
    input.suppressGoalContinuation &&
    (!isTerminalSessionTurnStatus(input.turnStatus) || input.activeTurnId !== null)
  ) {
    throw new Error(
      "Goal continuation suppression requires a terminal turn with no active turn pointer",
    );
  }
  const fromStatuses = input.fromStatuses ?? ["running", "requires_action"];
  const eventTypes = [
    ...input.events.map((event) => event.type),
    ...(input.recording?.action === "available"
      ? ["recording.available"]
      : input.recording?.action === "failed"
        ? ["recording.failed"]
        : []),
    ...(input.compactionRequestFailure || input.dropProactiveCompactionRequest
      ? ["session.context.compaction.skipped"]
      : []),
    ...(input.turnStatus === "failed" ? ["child_terminal_result"] : []),
    ...(input.turnStatus === "requires_action" ? ["child_requires_action"] : []),
  ];
  const persistence = {
    stage: "session_lifecycle_outbox.settle_turn",
    eventTypes,
    maxAttempts: 3,
  };
  const terminalTurn = isTerminalSessionTurnStatus(input.turnStatus);
  // Measured once, before the transaction and its retries, so no lock is held
  // while it runs. Stale and superseded attempts still settle as before.
  const runStateViolation = input.runState
    ? approvalRunStateSaveViolation(
        input.runState.serializedRunState,
        input.runState.pendingApprovals,
      )
    : null;
  const phase: SessionTurnSettlementPhases = {
    startedAt: performance.now(),
    attempts: 0,
    lockRequestedAt: null,
    lockedAt: null,
    writeStartedAt: null,
    bodyReturnedAt: null,
  };
  const settled = await retrySessionActivityRls(db, workspaceId, persistence, async (scopedDb) => {
    phase.attempts += 1;
    phase.lockRequestedAt = phase.lockedAt = phase.writeStartedAt = phase.bodyReturnedAt = null;
    // A terminal settlement cancels the turn's still-pending human-input rows.
    // Their parent resolution notices need the parent held with the child,
    // so peek (unlocked) for such rows first; they are created only by this
    // same turn's earlier requires_action settlement, which the session lock
    // serialized before this attempt.
    const terminalHumanInputNotices =
      terminalTurn &&
      input.turnStatus !== "failed" &&
      childLifecycleNoticesEnabled() &&
      (
        await scopedDb
          .select({ id: schema.sessionHumanInputRequests.id })
          .from(schema.sessionHumanInputRequests)
          .where(
            and(
              eq(schema.sessionHumanInputRequests.workspaceId, workspaceId),
              eq(schema.sessionHumanInputRequests.sessionId, input.sessionId),
              eq(schema.sessionHumanInputRequests.turnId, input.turnId),
              eq(schema.sessionHumanInputRequests.status, "pending"),
              eq(schema.sessionHumanInputRequests.origin, "tool_call"),
            ),
          )
          .limit(1)
      ).length > 0;
    return await scopedDb.transaction(async (tx) => {
      markSessionTurnSettlementPhase(phase, "lockRequestedAt");
      const locks =
        input.turnStatus === "failed" ||
        input.turnStatus === "requires_action" ||
        terminalHumanInputNotices
          ? await lockChildLifecycleOutboxWriteRowsTx(tx as unknown as Database, workspaceId, {
              sessionId: input.sessionId,
              turnId: input.turnId,
              attemptId: input.attemptId,
              // A new question is routed, and held for the agent, by the
              // parent's status. A failure or a resolution follows a fixed route.
              parentLock: input.turnStatus === "requires_action" ? "write" : "identity",
            })
          : await lockSessionEventWriteRows(tx as unknown as Database, {
              workspaceId,
              controlLock: "share",
              sessionIds: [input.sessionId],
              turnIds: [input.turnId],
              attemptIds: [input.attemptId],
            });
      markSessionTurnSettlementPhase(phase, "lockedAt");
      const session = locks.sessions.find((row) => row.id === input.sessionId);
      const turn = locks.turns.find((row) => row.id === input.turnId);
      const attempt = locks.attempts.find((row) => row.id === input.attemptId);
      if (!session) {
        throw new Error(`Session not found: ${input.sessionId}`);
      }
      const effectiveControl = await evaluateSessionControl(
        tx as unknown as Database,
        workspaceId,
        input.sessionId,
        { workspaceControl: locks.control ?? undefined },
      );
      const turnStatus = (turn?.status as SessionTurnStatus | undefined) ?? null;
      const [pendingInterruption] = turn
        ? await tx
            .select({ id: schema.sessionAttemptInterruptions.id })
            .from(schema.sessionAttemptInterruptions)
            .where(
              and(
                eq(schema.sessionAttemptInterruptions.workspaceId, workspaceId),
                eq(schema.sessionAttemptInterruptions.sessionId, input.sessionId),
                eq(schema.sessionAttemptInterruptions.attemptId, input.attemptId),
                inArray(schema.sessionAttemptInterruptions.state, [
                  "pending",
                  "delivered",
                  "acknowledged",
                ]),
              ),
            )
            .limit(1)
        : [];
      if (
        !turn ||
        !attempt ||
        !locks.workspace ||
        turn.accountId !== session.accountId ||
        turn.sessionId !== input.sessionId ||
        attempt.accountId !== session.accountId ||
        attempt.sessionId !== input.sessionId ||
        attempt.turnId !== input.turnId ||
        attempt.executionGeneration !== turn.executionGeneration ||
        effectiveControl.state !== "active" ||
        pendingInterruption !== undefined ||
        session.activeTurnId !== input.turnId ||
        !fromStatuses.includes(turnStatus as SessionTurnStatus) ||
        turn.activeAttemptId !== input.attemptId ||
        (input.compactionRequestFailure !== undefined && !session.compactRequested)
      ) {
        return {
          action: "stale" as const,
          events: [] as [],
          turnStatus,
          activeTurnId: session.activeTurnId,
        };
      }

      if (
        input.requirePendingSteer &&
        !(await pendingSteerExists(tx, workspaceId, input.sessionId, input.turnId))
      ) {
        // The session row lock serializes this with queue edits, deletes,
        // claims and Agent Steer replacement, so the Steer this settlement
        // yields to is still waiting.
        return { action: "pending_steer_withdrawn" as const, events: [] as [] };
      }

      // Secret approval cards are Opengeni's own (origin secret_use_approval),
      // never an agent's request: the runtime refuses to ask with one.
      const humanInputRequests = (input.runState?.humanInputRequests ?? []).map((request) => ({
        ...request,
        questions: request.questions.map((question) => {
          const parsed = HumanInputQuestionContract.parse(question);
          if (parsed.skillReview) {
            const canonical = canonicalSkillReviewQuestion(question);
            if (!canonical || request.questions.length !== 1 || request.allowSkip) {
              throw new Error("Skill review requires the exact dedicated confirmation contract");
            }
            return canonical;
          }
          return parsed.kind === "text" || parsed.allowOther
            ? parsed
            : { ...parsed, allowOther: true };
        }),
      }));
      const interactionInterventionRequests = input.runState?.interactionInterventionRequests ?? [];
      let interactionRefusalEvent: AppendEventInput | null = null;
      // Decisions recorded while this attempt resumed (after its trigger) are
      // applied by the next resume. Their approvals stay in the frozen run
      // state for it, but are never shown or announced as waiting again.
      // When every approval was decided that way, the pause is still written
      // as requires_action with nothing shown; the workflow's immediate
      // re-peek resumes it from those decisions.
      const decidedSinceTrigger =
        input.runState && input.turnStatus === "requires_action"
          ? await approvalDecisionsAfterTriggerTx(tx as unknown as Database, {
              workspaceId,
              sessionId: input.sessionId,
              turnId: input.turnId,
              triggerEventId: input.triggerEventId,
            })
          : null;
      const undecided = (approval: unknown) =>
        !decidedSinceTrigger?.has(
          approvalDecisionKey(approvalIdentifier(approval), pendingApprovalRound(approval)),
        );
      if (input.runState) {
        if (input.turnStatus !== "requires_action" || input.sessionStatus !== "requires_action") {
          throw new Error("A frozen run state requires a requires_action settlement");
        }
        for (const request of humanInputRequests) {
          if (Buffer.byteLength(JSON.stringify(request.questions)) > 49_152) {
            throw new Error("Human-input request questions exceed the durable payload limit");
          }
          if (
            Buffer.byteLength(request.toolCallId) < 1 ||
            Buffer.byteLength(request.toolCallId) > 1024
          ) {
            throw new Error("Human-input tool call id exceeds the durable payload limit");
          }
        }
        for (const request of interactionInterventionRequests) {
          RequestHumanInteractionToolInput.parse(request.input);
          if (
            Buffer.byteLength(request.toolCallId) < 1 ||
            Buffer.byteLength(request.toolCallId) > 1_024
          ) {
            throw new Error(
              "Interaction intervention tool call id exceeds the durable payload limit",
            );
          }
        }
        const [{ maxVersion } = { maxVersion: 0 }] = await tx
          .select({
            maxVersion: sql<number>`coalesce(max(${schema.agentRunStates.stateVersion}), 0)`,
          })
          .from(schema.agentRunStates)
          .where(
            and(
              eq(schema.agentRunStates.workspaceId, workspaceId),
              eq(schema.agentRunStates.sessionId, input.sessionId),
            ),
          );
        if (runStateViolation) throw runStateViolation;
        await tx.insert(schema.agentRunStates).values(
          withLosslessContentWriteVersion(
            withLosslessContentWriteVersion(
              {
                accountId: session.accountId,
                workspaceId,
                sessionId: input.sessionId,
                turnId: input.turnId,
                stateVersion: Number(maxVersion) + 1,
                serializedRunState: input.runState.serializedRunState,
                pendingApprovals: input.runState.pendingApprovals,
              },
              "serializedRunState",
              "serializedRunStateCodecVersion",
            ),
            "pendingApprovals",
            "pendingApprovalsCodecVersion",
          ),
        );
        const newHumanInputRequestIds: string[] = [];
        if (humanInputRequests.length > 0) {
          for (const request of humanInputRequests) {
            if (request.questions.length === 1 && request.questions[0]!.skillReview) {
              const [existing] = await tx
                .select()
                .from(schema.sessionHumanInputRequests)
                .where(
                  and(
                    eq(schema.sessionHumanInputRequests.accountId, session.accountId),
                    eq(schema.sessionHumanInputRequests.workspaceId, workspaceId),
                    eq(schema.sessionHumanInputRequests.sessionId, input.sessionId),
                    eq(schema.sessionHumanInputRequests.turnId, input.turnId),
                    eq(schema.sessionHumanInputRequests.toolCallId, request.toolCallId),
                  ),
                )
                .for("update");
              if (existing) {
                const canonical =
                  existing.questions.length === 1
                    ? canonicalSkillReviewQuestion(existing.questions[0]!)
                    : null;
                if (
                  existing.id !== request.id ||
                  !canonical ||
                  stableJson(canonical) !== stableJson(request.questions[0])
                ) {
                  throw new Error(
                    `Human-input request ${request.id} changed contract before re-freeze`,
                  );
                }
                // Preserve immutable displayed/audited bytes. The unchanged
                // UPSERT predicate below still fences pending status, skip and
                // exact deadline; only generation ownership can advance.
                request.questions = existing.questions;
              }
            }
            const [persistedRequest] = await tx
              .insert(schema.sessionHumanInputRequests)
              .values({
                id: request.id,
                accountId: session.accountId,
                workspaceId,
                sessionId: input.sessionId,
                turnId: input.turnId,
                turnGeneration: turn.executionGeneration,
                creationAttemptId: input.attemptId,
                toolCallId: request.toolCallId,
                questions: request.questions,
                allowSkip: request.allowSkip,
                expiresAt: request.expiresAt ?? null,
              })
              .onConflictDoUpdate({
                target: [
                  schema.sessionHumanInputRequests.workspaceId,
                  schema.sessionHumanInputRequests.sessionId,
                  schema.sessionHumanInputRequests.turnId,
                  schema.sessionHumanInputRequests.toolCallId,
                ],
                set: {
                  // A different interruption may be answered first. The same
                  // tool call then re-freezes under the turn's next execution
                  // generation; preserve its stable request id/deadline and
                  // advance only the ownership generation.
                  turnGeneration: turn.executionGeneration,
                  updatedAt: new Date(),
                },
                setWhere: sql`
                  ${schema.sessionHumanInputRequests.status} = 'pending'
                  and ${schema.sessionHumanInputRequests.allowSkip} = ${request.allowSkip}
                  and ${schema.sessionHumanInputRequests.questions} = ${JSON.stringify(request.questions)}::jsonb
                  and ${schema.sessionHumanInputRequests.expiresAt}
                    is not distinct from ${request.expiresAt?.toISOString() ?? null}::timestamptz
                `,
              })
              .returning({
                id: schema.sessionHumanInputRequests.id,
                inserted: sql<boolean>`(xmax = 0)`,
              });
            if (!persistedRequest) {
              throw new Error(
                `Human-input request ${request.id} changed contract or settled before re-freeze`,
              );
            }
            if (persistedRequest.inserted) {
              newHumanInputRequestIds.push(persistedRequest.id);
              if (request.priority) {
                await setStackRequestPriorityInTransaction(
                  tx as unknown as Database,
                  {
                    accountId: session.accountId,
                    workspaceId,
                    sessionId: input.sessionId,
                    kind: "question",
                    sourceKey: persistedRequest.id,
                  },
                  {
                    subjectId: null,
                    priority: request.priority.level,
                    byPerson: false,
                    reason: { agentSessionId: input.sessionId, because: request.priority.because },
                  },
                );
              }
            }
          }
        }
        // A resume that settled only some of the step's calls pauses again
        // without listing its other questions. They stay open under this pause,
        // so its generation owns them; an older one could never be answered.
        const carriedRequests = await tx
          .update(schema.sessionHumanInputRequests)
          .set({ turnGeneration: turn.executionGeneration, updatedAt: new Date() })
          .where(
            and(
              eq(schema.sessionHumanInputRequests.workspaceId, workspaceId),
              eq(schema.sessionHumanInputRequests.sessionId, input.sessionId),
              eq(schema.sessionHumanInputRequests.turnId, input.turnId),
              eq(schema.sessionHumanInputRequests.status, "pending"),
              eq(schema.sessionHumanInputRequests.origin, "tool_call"),
              lt(schema.sessionHumanInputRequests.turnGeneration, turn.executionGeneration),
            ),
          )
          .returning({
            id: schema.sessionHumanInputRequests.id,
            questions: schema.sessionHumanInputRequests.questions,
            allowSkip: schema.sessionHumanInputRequests.allowSkip,
            expiresAt: schema.sessionHumanInputRequests.expiresAt,
          });
        carriedRequests.sort((left, right) => left.id.localeCompare(right.id));
        for (const request of interactionInterventionRequests) {
          try {
            // A savepoint, so a refused request leaves nothing behind.
            await tx.transaction(async (savepoint) => {
              await persistAttemptInteractionInterventionInTransaction(
                savepoint as unknown as Database,
                {
                  ...request,
                  accountId: session.accountId,
                  workspaceId,
                  originatingSessionId: input.sessionId,
                  originatingTurnId: input.turnId,
                  originatingAttemptId: input.attemptId,
                },
              );
            });
          } catch (error) {
            if (!(error instanceof InteractionRequestRefusedError)) throw error;
            // The agent learns why as this call's result: the pause records
            // a system rejection, so the turn resumes at once instead of
            // failing. Only one refusal is recorded per pause, so a second
            // refused call stays pending; a later resume's re-freeze passes
            // it here again and it is refused the same way.
            interactionRefusalEvent ??= {
              type: "user.approvalDecision",
              payload: {
                approvalId: request.toolCallId,
                decision: "reject",
                refusal: error.refusal,
              },
              clientEventId: `system:interaction-request-refused:${request.id}:${turn.executionGeneration}`,
            };
          }
        }
        // The child is now blocked on a human. Tell its parent through the
        // durable outbox (the worker delivers it): one row per exact
        // (child, turn, generation), so a same-generation re-freeze after an
        // activity retry dedupes and a later generation is a new notice.
        // A refused request resumes the turn at once, so nobody is waited on.
        // Carried questions are listed again: one still held for the parent
        // reaches the person when the parent is done with this notice.
        if (!interactionRefusalEvent) {
          await enqueueChildRequiresActionOutboxTx(
            tx as unknown as Database,
            workspaceId,
            session,
            {
              turnId: input.turnId,
              turnGeneration: turn.executionGeneration,
              humanInputRequests: [...humanInputRequests, ...carriedRequests],
              newHumanInputRequestIds,
              pendingApprovals: input.runState.pendingApprovals.filter(undecided),
            },
          );
        }
      }

      let recordingEvent: AppendEventInput | null = null;
      let recordingMutationApplied = false;
      if (input.recording) {
        const [recording] = await tx
          .select()
          .from(schema.sessionRecordings)
          .where(
            and(
              eq(schema.sessionRecordings.accountId, session.accountId),
              eq(schema.sessionRecordings.workspaceId, workspaceId),
              eq(schema.sessionRecordings.sessionId, input.sessionId),
              eq(schema.sessionRecordings.turnId, input.turnId),
              eq(schema.sessionRecordings.id, input.recording.recordingId),
              eq(schema.sessionRecordings.mode, "on-turn"),
              inArray(schema.sessionRecordings.state, ["recording", "finalizing"]),
            ),
          )
          .for("update")
          .limit(1);
        if (recording) {
          const recordingInput = input.recording;
          if (recordingInput.action === "discard") {
            await tx
              .delete(schema.sessionRecordings)
              .where(eq(schema.sessionRecordings.id, recording.id));
          } else if (recordingInput.action === "available") {
            await tx
              .update(schema.sessionRecordings)
              .set(
                withLosslessContentWriteVersion(
                  {
                    state: "available",
                    storageKey: recordingInput.storageKey,
                    sizeBytes: recordingInput.sizeBytes,
                    durationSeconds: recordingInput.durationSeconds,
                    reason: null,
                    finalizedAt: new Date(),
                  },
                  "reason",
                  "reasonCodecVersion",
                ),
              )
              .where(eq(schema.sessionRecordings.id, recording.id));
            recordingEvent = {
              type: "recording.available",
              payload: {
                recordingId: recording.id,
                turnId: input.turnId,
                codec: recording.codec,
                contentType: recording.codec === "vp9-webm" ? "video/webm" : "video/mp4",
                storageKey: recordingInput.storageKey,
                durationSeconds: recordingInput.durationSeconds,
                sizeBytes: recordingInput.sizeBytes,
                dimensions: [recording.width, recording.height],
              },
              ...(recordingInput.producerId != null
                ? { producerId: recordingInput.producerId }
                : {}),
              ...(recordingInput.producerSeq != null
                ? { producerSeq: recordingInput.producerSeq }
                : {}),
              ...(recordingInput.occurredAt ? { occurredAt: recordingInput.occurredAt } : {}),
            };
          } else {
            await tx
              .update(schema.sessionRecordings)
              .set(
                withLosslessContentWriteVersion(
                  {
                    state: "failed",
                    reason: recordingInput.detail,
                    finalizedAt: new Date(),
                  },
                  "reason",
                  "reasonCodecVersion",
                ),
              )
              .where(eq(schema.sessionRecordings.id, recording.id));
            recordingEvent = {
              type: "recording.failed",
              payload: {
                recordingId: recording.id,
                turnId: input.turnId,
                reason: recordingInput.reason,
                detail: recordingInput.detail,
              },
              ...(recordingInput.producerId != null
                ? { producerId: recordingInput.producerId }
                : {}),
              ...(recordingInput.producerSeq != null
                ? { producerSeq: recordingInput.producerSeq }
                : {}),
              ...(recordingInput.occurredAt ? { occurredAt: recordingInput.occurredAt } : {}),
            };
          }
          recordingMutationApplied = true;
        }
      }

      let effectiveSessionStatus = input.sessionStatus;
      if (input.sessionStatus === "idle" && input.activeTurnId === null) {
        // Messages waiting for the personal machine's owner leave it idle.
        const waitingPrompt = await runnableQueuedTurnExists(tx as unknown as Database, {
          accountId: session.accountId,
          workspaceId,
          sessionId: input.sessionId,
          sources: ["user", "api"],
        });
        if (waitingPrompt) effectiveSessionStatus = "queued";
      }
      markSessionTurnSettlementPhase(phase, "writeStartedAt");
      const now = new Date();
      const terminal = isTerminalSessionTurnStatus(input.turnStatus);
      const attemptOutcome = attemptOutcomeForTurnStatus(input.turnStatus);
      if (attemptOutcome) {
        await closeSessionTurnAttemptInTransaction(tx as unknown as Database, {
          id: input.attemptId,
          accountId: session.accountId,
          workspaceId,
          sessionId: input.sessionId,
          turnId: input.turnId,
          executionGeneration: turn.executionGeneration,
          outcome: attemptOutcome,
          closedAt: now,
          ...(input.providerRefusal ? { providerRefusal: input.providerRefusal } : {}),
        });
      }
      if (terminal) {
        await cancelTurnInteractionInterventionsInTransaction(tx as unknown as Database, {
          accountId: session.accountId,
          workspaceId,
          sessionId: input.sessionId,
          turnId: input.turnId,
        });
        if (["idle", "failed", "cancelled"].includes(effectiveSessionStatus)) {
          await settleSessionMaintenanceInTransaction(tx as unknown as Database, {
            accountId: session.accountId,
            workspaceId,
            sessionId: input.sessionId,
          });
        }
      }
      let sequence = session.lastSequence;
      const closesAttempt = ["failed", "cancelled", "superseded"].includes(input.turnStatus);
      const closedTools = closesAttempt
        ? await closePendingSessionToolCallsInTransaction(tx as unknown as Database, {
            accountId: session.accountId,
            workspaceId,
            sessionId: input.sessionId,
            turnId: input.turnId,
            reason: `turn_${input.turnStatus}`,
            sequence,
            now,
            ...(input.notStartedToolCallIds?.length
              ? { notStartedCallIds: input.notStartedToolCallIds }
              : {}),
          })
        : { sequence, events: [] as SessionEvent[], closed: 0, interrupted: 0 };
      sequence = closedTools.sequence;
      const compactionRequestEvent: AppendEventInput | null = input.compactionRequestFailure
        ? {
            type: "session.context.compaction.skipped",
            payload: { reason: input.compactionRequestFailure.reason },
            ...(input.compactionRequestFailure.producerId != null
              ? { producerId: input.compactionRequestFailure.producerId }
              : {}),
            ...(input.compactionRequestFailure.producerSeq != null
              ? { producerSeq: input.compactionRequestFailure.producerSeq }
              : {}),
            ...(input.compactionRequestFailure.occurredAt
              ? { occurredAt: input.compactionRequestFailure.occurredAt }
              : {}),
          }
        : null;
      const dropProactiveCompaction =
        input.dropProactiveCompactionRequest !== undefined &&
        input.compactionRequestFailure === undefined &&
        session.compactRequested &&
        session.compactRequestTrigger === "proactive";
      const proactiveCompactionDropEvent: AppendEventInput | null = dropProactiveCompaction
        ? {
            type: "session.context.compaction.skipped",
            payload: { reason: "capacity_unavailable", trigger: "proactive" },
            ...(input.dropProactiveCompactionRequest?.producerId != null
              ? { producerId: input.dropProactiveCompactionRequest.producerId }
              : {}),
            ...(input.dropProactiveCompactionRequest?.producerSeq != null
              ? { producerSeq: input.dropProactiveCompactionRequest.producerSeq }
              : {}),
          }
        : null;
      const projectedInputEvents =
        input.dropProactiveCompactionRequest === undefined
          ? input.events
          : input.events.map((event) =>
              event.type === "turn.cancelled" &&
              event.payload &&
              typeof event.payload === "object" &&
              "requestPreserved" in event.payload
                ? {
                    ...event,
                    payload: { ...event.payload, requestPreserved: !dropProactiveCompaction },
                  }
                : event,
            );
      const inputEvents =
        decidedSinceTrigger && decidedSinceTrigger.size > 0
          ? projectedInputEvents.flatMap((event) => {
              if (event.type !== "session.requiresAction") return [event];
              const payload =
                event.payload && typeof event.payload === "object"
                  ? (event.payload as Record<string, unknown>)
                  : {};
              const approvals = Array.isArray(payload.approvals) ? payload.approvals : [];
              const waiting = approvals.filter(undecided);
              if (waiting.length === approvals.length) return [event];
              return waiting.length > 0
                ? [{ ...event, payload: { ...payload, approvals: waiting } }]
                : [];
            })
          : projectedInputEvents;
      if (input.turnStatus === "completed") {
        await settleInterruptedCodemodeCallsInTransaction(tx as unknown as Database, {
          workspaceId,
          sessionId: input.sessionId,
          turnId: input.turnId,
          reason: "turn_completed",
          now,
        });
        await consumeSettledPendingToolCallsForCompletedTurnInTransaction(
          tx as unknown as Database,
          {
            workspaceId,
            sessionId: input.sessionId,
            turnId: input.turnId,
          },
        );
      }
      const terminalHumanInputRows = ["completed", "failed", "cancelled", "superseded"].includes(
        input.turnStatus,
      )
        ? await tx
            .update(schema.sessionHumanInputRequests)
            .set({
              status: "cancelled",
              response: { outcome: "cancelled" },
              respondedBy: `system:turn_${input.turnStatus}`,
              respondedAt: now,
              updatedAt: now,
            })
            .where(
              and(
                eq(schema.sessionHumanInputRequests.workspaceId, workspaceId),
                eq(schema.sessionHumanInputRequests.sessionId, input.sessionId),
                eq(schema.sessionHumanInputRequests.turnId, input.turnId),
                eq(schema.sessionHumanInputRequests.status, "pending"),
                eq(schema.sessionHumanInputRequests.origin, "tool_call"),
              ),
            )
            .returning({
              id: schema.sessionHumanInputRequests.id,
              questions: schema.sessionHumanInputRequests.questions,
              turnGeneration: schema.sessionHumanInputRequests.turnGeneration,
            })
        : [];
      for (const request of terminalHumanInputRows) {
        // The child's blocked boundary is gone with the turn: its parent's
        // still-pending child_requires_action notice is stale. Lock prefix:
        // the terminal peek above already chose the child-lifecycle lock.
        await enqueueChildRequiresActionResolvedOutboxTx(
          tx as unknown as Database,
          workspaceId,
          session,
          {
            turnId: input.turnId,
            turnGeneration: request.turnGeneration,
            requestId: request.id,
            approvalId: null,
            outcome: "cancelled",
            respondedByKind: "system",
          },
        );
      }
      const terminalHumanInputEvents: AppendEventInput[] = terminalHumanInputRows.map(
        (request) => ({
          type: "user.humanInputResponse",
          payload: {
            requestId: request.id,
            response: { outcome: "cancelled" },
          },
        }),
      );
      const settledMachineInputs = ["completed", "failed", "cancelled", "superseded"].includes(
        input.turnStatus,
      )
        ? await tx
            .select({
              id: schema.sessionSystemUpdates.id,
              historyItemId: schema.sessionSystemUpdates.deliveredHistoryItemId,
            })
            .from(schema.sessionSystemUpdates)
            .where(
              and(
                eq(schema.sessionSystemUpdates.workspaceId, workspaceId),
                eq(schema.sessionSystemUpdates.sessionId, input.sessionId),
                eq(schema.sessionSystemUpdates.deliveredTurnId, input.turnId),
                eq(schema.sessionSystemUpdates.state, "delivered"),
              ),
            )
            .orderBy(
              asc(schema.sessionSystemUpdates.createdAt),
              asc(schema.sessionSystemUpdates.id),
            )
        : [];
      const machineInputSettlementEvent: AppendEventInput | null =
        settledMachineInputs.length > 0
          ? {
              type: "system.update.settled",
              payload: {
                updateIds: settledMachineInputs.map((update) => update.id),
                count: settledMachineInputs.length,
                historyItemId: settledMachineInputs[0]!.historyItemId,
                outcome: input.turnStatus,
              },
            }
          : null;
      // The model now durably holds each child answer this attempt returned
      // to it whole. A pending result repeating only those answers would start
      // an inference that repeats them, so it is superseded before any claim.
      const consumedChildResultIds =
        input.turnStatus === "completed"
          ? await supersedeChildResultsConsumedByCompletedAttemptTx(tx as unknown as Database, {
              workspaceId,
              sessionId: input.sessionId,
              turnId: input.turnId,
              attemptId: input.attemptId,
              turnMetadata: turn.metadata,
            })
          : [];
      const consumedChildResultEvent: AppendEventInput | null =
        consumedChildResultIds.length > 0
          ? {
              type: "system.update.cancelled",
              payload: {
                updateIds: consumedChildResultIds,
                count: consumedChildResultIds.length,
                reason: "consumed_by_parent_read",
              },
            }
          : null;
      // Every failed turn records what its recovery needs (`recoveryHint`, see
      // `turnFailureRecoveryHint`). A failed automatic goal continuation
      // (source `goal`) whose recovery needs a person, or that ends a run of
      // `GOAL_CONTINUATION_FAILURE_LIMIT` failed continuations, pauses the goal
      // in this same commit instead of arming another continuation into the
      // same failure. A failure that recovers by itself keeps the paced
      // continuation (the materializer waits for its `resetsAt`). A turn that
      // only waited for capacity or a lease (`wait`) is not a failure of the
      // goal's work: it neither counts toward nor breaks the run. A person's
      // own turn never pauses the goal.
      const failedPayload =
        input.turnStatus === "failed"
          ? input.events.find((event) => event.type === "turn.failed")?.payload
          : undefined;
      const sessionFailed = effectiveSessionStatus === "failed";
      const recoveryHint =
        failedPayload !== undefined
          ? turnFailureRecoveryHint(failedPayload, { sessionFailed })
          : null;
      // A settlement that repeats the answer the stream already completed (or a
      // retried settlement after a lost commit acknowledgement) writes it once.
      const answeredInputEvents = await withoutRepeatedTurnFinalAnswersTx(
        tx,
        { workspaceId, sessionId: input.sessionId, turnId: input.turnId },
        inputEvents,
      );
      const stampedInputEvents = recoveryHint
        ? answeredInputEvents.map((event) =>
            event.type === "turn.failed" && event.payload && typeof event.payload === "object"
              ? { ...event, payload: { ...(event.payload as object), recoveryHint } }
              : event,
          )
        : answeredInputEvents;
      // A failure pause applies only while the goal still points at this turn
      // as its latest continuation. Resuming, setting the goal again or
      // clearing it mid-turn resets that pointer, so a stale failure never
      // pauses a goal the person has acted on since. The backstop also needs
      // this epoch's continuation count to reach the limit, so a goal resumed
      // after earlier failures gets the full run again.
      let failurePause: { reason: string; rationale: string; minAutoContinuations: number } | null =
        null;
      if (recoveryHint && turn.source === "goal") {
        if (recoveryHint === "user") {
          failurePause = {
            reason: CONTINUATION_FAILED_GOAL_PAUSED_REASON,
            rationale: goalContinuationFailedRationale(failedPayload, { sessionFailed }),
            minAutoContinuations: 0,
          };
        } else if (recoveryHint !== "wait") {
          // Read past interleaved `wait` turns, a bounded window back.
          const previous = await tx
            .select({
              id: schema.sessionTurns.id,
              status: schema.sessionTurns.status,
              source: schema.sessionTurns.source,
            })
            .from(schema.sessionTurns)
            .where(
              and(
                eq(schema.sessionTurns.workspaceId, workspaceId),
                eq(schema.sessionTurns.sessionId, input.sessionId),
                ne(schema.sessionTurns.id, input.turnId),
                sql`${schema.sessionTurns.finishedAt} is not null`,
              ),
            )
            .orderBy(
              desc(schema.sessionTurns.finishedAt),
              desc(schema.sessionTurns.position),
              desc(schema.sessionTurns.createdAt),
            )
            .limit(GOAL_CONTINUATION_FAILURE_LOOKBACK);
          const failedGoalTurnIds = previous
            .filter((row) => row.status === "failed" && row.source === "goal")
            .map((row) => row.id);
          const failures =
            failedGoalTurnIds.length > 0
              ? await tx
                  .select({
                    turnId: schema.sessionEvents.turnId,
                    failure: sql<Record<string, unknown> | null>`jsonb_build_object(
                      'recoveryHint', ${schema.sessionEvents.payload} -> 'recoveryHint',
                      'recovery', ${schema.sessionEvents.payload} -> 'recovery',
                      'resetsAt', ${schema.sessionEvents.payload} -> 'resetsAt'
                    )`,
                  })
                  .from(schema.sessionEvents)
                  .where(
                    and(
                      eq(schema.sessionEvents.workspaceId, workspaceId),
                      inArray(schema.sessionEvents.turnId, failedGoalTurnIds),
                      eq(schema.sessionEvents.type, "turn.failed"),
                    ),
                  )
              : [];
          const waitedTurnIds = new Set(
            failures
              .filter(
                (row) => turnFailureRecoveryHint(row.failure, { sessionFailed: false }) === "wait",
              )
              .map((row) => row.turnId),
          );
          // The run is this turn plus the newest previous turns up to the 4th
          // counted one, with any `wait` turns between them.
          const counted: typeof previous = [];
          let span = 1;
          for (const row of previous) {
            if (counted.length === GOAL_CONTINUATION_FAILURE_LIMIT - 1) break;
            span += 1;
            if (!waitedTurnIds.has(row.id)) counted.push(row);
          }
          if (
            counted.length === GOAL_CONTINUATION_FAILURE_LIMIT - 1 &&
            counted.every((row) => row.status === "failed" && row.source === "goal")
          ) {
            failurePause = {
              reason: CONTINUATION_FAILURE_LIMIT_GOAL_PAUSED_REASON,
              rationale: GOAL_CONTINUATION_FAILURE_LIMIT_RATIONALE,
              // Every turn of the run, waits included, must be a continuation
              // of this epoch: a Resume restarts the count.
              minAutoContinuations: span,
            };
          }
        }
      }
      const completedPause =
        input.allowanceGoalPause && input.turnStatus === "completed"
          ? {
              reason: input.allowanceGoalPause.reason ?? "allowance",
              rationale: input.allowanceGoalPause.rationale,
            }
          : null;
      // Directed input already waiting (a person's prompt, an Agent message
      // or Steer) continues the goal: it would have resumed this pause had it
      // arrived after it, so the failure does not pause the goal under it.
      let skipCompletedPause = false;
      if (failurePause || completedPause?.reason === CONTINUATION_FAILED_GOAL_PAUSED_REASON) {
        const promptWaiting = await runnableQueuedTurnExists(tx as unknown as Database, {
          accountId: session.accountId,
          workspaceId,
          sessionId: input.sessionId,
          sources: ["user", "api"],
        });
        const [agentInputWaiting] = promptWaiting
          ? [{ id: "prompt" }]
          : await tx
              .select({ id: schema.sessionSystemUpdates.id })
              .from(schema.sessionSystemUpdates)
              .where(
                and(
                  eq(schema.sessionSystemUpdates.workspaceId, workspaceId),
                  eq(schema.sessionSystemUpdates.sessionId, input.sessionId),
                  eq(schema.sessionSystemUpdates.state, "pending"),
                  inArray(schema.sessionSystemUpdates.kind, [
                    "agent_message",
                    "agent_steer_instruction",
                  ]),
                ),
              )
              .limit(1);
        if (agentInputWaiting) {
          failurePause = null;
          skipCompletedPause = true;
        }
      }
      const goalPause = completedPause
        ? skipCompletedPause
          ? null
          : completedPause
        : failurePause;
      let goalPauseEvent: AppendEventInput | null = null;
      if (goalPause) {
        const [pausedGoal] = await tx
          .update(schema.sessionGoals)
          .set({
            status: "paused",
            pausedReason: goalPause.reason,
            rationale: goalPause.rationale,
            continuationObservedRevision: sql`${schema.sessionGoals.continuationWakeRevision}`,
            version: sql`${schema.sessionGoals.version} + 1`,
            updatedAt: now,
          })
          .where(
            and(
              eq(schema.sessionGoals.workspaceId, workspaceId),
              eq(schema.sessionGoals.sessionId, input.sessionId),
              eq(schema.sessionGoals.status, "active"),
              ...(failurePause
                ? [
                    eq(schema.sessionGoals.lastContinuationTurnId, input.turnId),
                    gte(schema.sessionGoals.autoContinuations, failurePause.minAutoContinuations),
                  ]
                : []),
            ),
          )
          .returning({
            id: schema.sessionGoals.id,
            autoContinuations: schema.sessionGoals.autoContinuations,
            noProgressStreak: schema.sessionGoals.noProgressStreak,
          });
        if (pausedGoal) {
          goalPauseEvent = {
            type: "goal.paused",
            payload: {
              goalId: pausedGoal.id,
              actor: "system",
              reason: goalPause.reason,
              rationale: goalPause.rationale,
              autoContinuations: pausedGoal.autoContinuations,
              noProgressStreak: pausedGoal.noProgressStreak,
            },
          };
        }
      }
      const settlementEvents: AppendEventInput[] = [
        ...(recordingEvent ? [recordingEvent] : []),
        ...(compactionRequestEvent ? [compactionRequestEvent] : []),
        ...(proactiveCompactionDropEvent ? [proactiveCompactionDropEvent] : []),
        ...terminalHumanInputEvents,
        ...(machineInputSettlementEvent ? [machineInputSettlementEvent] : []),
        ...(consumedChildResultEvent ? [consumedChildResultEvent] : []),
        ...stampedInputEvents,
        ...(interactionRefusalEvent ? [interactionRefusalEvent] : []),
        ...(goalPauseEvent ? [goalPauseEvent] : []),
        ...(["completed", "failed", "cancelled", "superseded"].includes(input.turnStatus)
          ? [capacityWaitNoticeWithdrawal(turn.metadata)].filter((event) => event !== null)
          : []),
      ];
      const values = settlementEvents.map((event) => {
        const payload =
          event.payload && typeof event.payload === "object"
            ? (event.payload as Record<string, unknown>)
            : {};
        return {
          accountId: session.accountId,
          workspaceId,
          sessionId: input.sessionId,
          sequence: ++sequence,
          type: event.type,
          payload:
            event.type === "session.status.changed" &&
            payload.status === input.sessionStatus &&
            effectiveSessionStatus !== input.sessionStatus
              ? { ...payload, status: effectiveSessionStatus }
              : payload,
          clientEventId: event.clientEventId ?? null,
          turnId: input.turnId,
          turnGeneration: turn.executionGeneration,
          turnAttemptId: input.attemptId,
          turnAssociation: "current" as const,
          producerId: event.producerId ?? null,
          producerSeq: event.producerSeq ?? null,
          occurredAt: event.occurredAt ?? now,
        };
      });
      const inserted =
        values.length > 0
          ? await tx
              .insert(schema.sessionEvents)
              .values(
                withLosslessContentWriteVersion(
                  withBoundSessionEventPayloads(values),
                  "payload",
                  "payloadCodecVersion",
                ),
              )
              .returning()
          : [];
      const canonicalStartupMilestones = await canonicalTurnStartupMilestonesForInsertedEvents(
        tx as unknown as Database,
        {
          accountId: session.accountId,
          workspaceId,
          sessionId: input.sessionId,
          turnId: input.turnId,
          turnCreatedAt: turn.createdAt,
          inserted,
          terminalTurnFailed: input.turnStatus === "failed",
        },
      );
      const requestedEvents = inserted.filter(
        (event) => event.type === "session.humanInput.requested",
      );
      if (requestedEvents.length > 0) {
        const requestedIds = new Set(
          requestedEvents.flatMap((event) => {
            const request = sessionEventPayloadRecord(
              event.payload,
              event.payloadCodecVersion,
            ).request;
            if (!request || typeof request !== "object" || Array.isArray(request)) return [];
            const id = (request as Record<string, unknown>).id;
            return typeof id === "string" ? [id] : [];
          }),
        );
        const requests = humanInputRequests.filter((request) => requestedIds.has(request.id));
        if (requests.length !== requestedIds.size) {
          throw new Error("Human-input realtime projection lost its durable request contract");
        }
        await mirrorSessionRealtimeContextInTransaction(tx as unknown as Database, {
          accountId: session.accountId,
          workspaceId,
          sessionId: input.sessionId,
          sourceKind: "human_input_request",
          sourceId: requestedEvents.map((event) => event.id).join(":"),
          turnId: input.turnId,
          channel: "speakable",
          text: renderRealtimeHumanInputRequestContext({ requests }),
          payload: {
            status: "waiting_for_user",
            requestIds: requests.map((request) => request.id),
            sourceEventIds: requestedEvents.map((event) => event.id),
          },
          now,
        });
      }
      // A tool call waiting for the person's approval reaches the voice the
      // same way: the card's own title, once per approval.
      for (const event of inserted) {
        if (event.type !== "session.requiresAction") continue;
        await mirrorRealtimeToolApprovalRequestsInTransaction(tx as unknown as Database, {
          accountId: session.accountId,
          workspaceId,
          sessionId: input.sessionId,
          turnId: input.turnId,
          approvals: realtimeToolApprovalsFromRequiresAction(
            sessionEventPayloadRecord(event.payload, event.payloadCodecVersion),
          ),
          sourceEventId: event.id,
          now,
        });
      }
      const terminalHumanInputById = new Map(
        terminalHumanInputRows.map((request) => [request.id, request]),
      );
      for (const event of inserted) {
        if (event.type !== "user.humanInputResponse") continue;
        const payload = sessionEventPayloadRecord(event.payload, event.payloadCodecVersion);
        const requestId = typeof payload.requestId === "string" ? payload.requestId : null;
        const request = requestId ? terminalHumanInputById.get(requestId) : null;
        if (!request) continue;
        await mirrorSessionRealtimeContextInTransaction(tx as unknown as Database, {
          accountId: session.accountId,
          workspaceId,
          sessionId: input.sessionId,
          sourceKind: "human_input_response",
          sourceId: event.id,
          turnId: input.turnId,
          channel: null,
          text: renderRealtimeHumanInputResponseContext({
            requestId: request.id,
            questions: request.questions,
            response: { outcome: "cancelled" },
          }),
          payload: {
            requestId: request.id,
            outcome: "cancelled",
            sourceEventId: event.id,
          },
          now,
        });
      }
      if (isTerminalSessionTurnStatus(input.turnStatus)) {
        const terminalType = terminalSessionTurnEventType(input.turnStatus);
        const terminalEventIndex = settlementEvents.findIndex(
          (event) => event.type === terminalType,
        );
        const persistedTerminal =
          terminalEventIndex >= 0 ? inserted[terminalEventIndex] : undefined;
        const terminalInput =
          terminalEventIndex >= 0 ? settlementEvents[terminalEventIndex] : undefined;
        const projection = await projectSessionRealtimeDelegationTerminalInTransaction(
          tx as unknown as Database,
          {
            accountId: session.accountId,
            workspaceId,
            sessionId: input.sessionId,
            turnId: input.turnId,
            turnStatus: input.turnStatus,
            terminalEvent: {
              id: persistedTerminal?.id ?? null,
              type: terminalType,
              payload: persistedTerminal
                ? sessionEventPayloadRecord(
                    persistedTerminal.payload,
                    persistedTerminal.payloadCodecVersion,
                  )
                : {
                    code: "delegation_terminal_event_missing",
                    error: `Delegated turn reached ${input.turnStatus} without its canonical terminal event.`,
                  },
            },
            retainedOutputEvidence: terminalInput?.retainedOutputEvidence,
            inputWaitReply: input.inputWaitReply ?? null,
            now,
          },
        );
        if (projection) {
          await hooks.afterRealtimeDelegationProjection?.({
            entryId: projection.entry.id,
            turnId: input.turnId,
          });
        }
      }
      if (input.turnStatus === "running") {
        // Approval resume re-enters the same logical turn after a new fenced
        // dispatch has advanced its trigger. It is an authorized inference
        // transition, just like the initial claim, and must pass the database
        // guard without opening a second mutation path.
        await tx.execute(sql`set local opengeni.session_inference_claim = '1'`);
      }
      await tx
        .update(schema.sessionTurns)
        .set({
          status: input.turnStatus,
          activeAttemptId:
            terminal || input.turnStatus === "requires_action" ? null : turn.activeAttemptId,
          version: turn.version + 1,
          // A requires_action result is a completed activity attempt. Keep the
          // generation for monotonic fencing, but remove the old activity id so
          // a later typed SCHEDULE_TO_START timeout can recover an approval
          // dispatch that never registered without taking over a newer one.
          ...(input.turnStatus === "requires_action" || input.turnStatus === "superseded"
            ? { metadata: metadataWithoutTurnDispatchAttempt(turn.metadata) }
            : {}),
          finishedAt:
            input.turnStatus === "queued" ||
            input.turnStatus === "running" ||
            input.turnStatus === "requires_action"
              ? null
              : now,
          updatedAt: now,
        })
        .where(
          and(
            eq(schema.sessionTurns.workspaceId, workspaceId),
            eq(schema.sessionTurns.sessionId, input.sessionId),
            eq(schema.sessionTurns.id, input.turnId),
          ),
        );
      if (input.turnStatus === "failed") {
        await enqueueFailedChildOutboxForTurnTx(
          tx as unknown as Database,
          workspaceId,
          session,
          turn,
          input.events.find((event) => event.type === "turn.failed")?.payload,
        );
      }
      await tx
        .update(schema.sessions)
        .set({
          status: effectiveSessionStatus,
          activeTurnId: input.activeTurnId,
          ...(input.compactionRequestFailure || dropProactiveCompaction
            ? { compactRequested: false, compactRequestTrigger: null }
            : {}),
          queueVersion: session.queueVersion + 1,
          updatedAt: now,
        })
        .where(
          and(
            eq(schema.sessions.workspaceId, workspaceId),
            eq(schema.sessions.id, input.sessionId),
          ),
        );
      // Supersession already has newer human/Agent direction waiting. It must
      // not also arm or suppress an autonomous goal continuation behind that
      // Steer.
      if (
        terminal &&
        input.turnStatus !== "superseded" &&
        input.activeTurnId === null &&
        input.suppressGoalContinuation
      ) {
        await tx
          .update(schema.sessionGoals)
          .set({ continuationSuppressedTurnId: input.turnId, updatedAt: now })
          .where(
            and(
              eq(schema.sessionGoals.workspaceId, workspaceId),
              eq(schema.sessionGoals.sessionId, input.sessionId),
              eq(schema.sessionGoals.status, "active"),
            ),
          );
      }
      if (
        terminal &&
        input.turnStatus !== "superseded" &&
        input.activeTurnId === null &&
        !input.suppressGoalContinuation
      ) {
        const [armedGoal] = await tx
          .update(schema.sessionGoals)
          .set({
            continuationWakeRevision: sql`${schema.sessionGoals.continuationWakeRevision} + 1`,
            ...SESSION_GOAL_SUPPRESSION_CLEARED,
            updatedAt: now,
          })
          .where(
            and(
              eq(schema.sessionGoals.workspaceId, workspaceId),
              eq(schema.sessionGoals.sessionId, input.sessionId),
              eq(schema.sessionGoals.status, "active"),
            ),
          )
          .returning({ id: schema.sessionGoals.id });
        if (armedGoal) {
          // The obligation and its repairable Temporal nudge commit with the
          // terminal turn/session boundary. A worker death or lost activity
          // response after COMMIT therefore cannot strand an active idle goal.
          await enqueueSessionWorkflowWakeInTransaction(tx as unknown as Database, {
            accountId: session.accountId,
            workspaceId,
            sessionId: input.sessionId,
            temporalWorkflowId: session.temporalWorkflowId ?? `session-${input.sessionId}`,
            reason: "goal_turn_settled",
          });
        }
      }
      markSessionTurnSettlementPhase(phase, "bodyReturnedAt");
      return {
        action: "settled" as const,
        events: [...closedTools.events, ...inserted.map(mapEvent)],
        canonicalStartupMilestones,
        recordingMutationApplied,
      };
    });
  });
  reportSessionTurnSettlementTiming(hooks.onTiming, phase, settled.action);
  return settled;
}
