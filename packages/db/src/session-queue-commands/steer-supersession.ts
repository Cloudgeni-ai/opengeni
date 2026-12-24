import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { humanInputAnswerToolResult } from "@opengeni/contracts";
import * as schema from "../schema";
import { cancelTurnInteractionInterventionsInTransaction } from "../browser-auth/interventions";
import {
  type Database,
  rawRows,
  type SessionActivityDatabase,
  withWorkspaceSessionActivityRls,
} from "../database";
import { withLosslessContentWriteVersion } from "../lossless-json";
import { pauseResponseTrigger } from "../pause-response-trigger";
import { type SequencedSessionRow, lockSessionEventWriteRows } from "../session-control/write-lock";
import { type SessionCommandActor } from "../session-control/types";
import { SessionControlInvariantError } from "../session-control/errors";
import { evaluateSessionControl } from "../session-control/effective-control";
import { lockWorkspaceInferenceControlForAdmission } from "../session-control/admission-lock";
import { registerSessionWorkflowWakeInTransaction } from "../session-control/wakes";
import { withBoundSessionEventPayloads } from "../session-event-write-bounds";
import {
  mirrorSessionRealtimeContextInTransaction,
  renderRealtimeHumanInputResponseContext,
} from "../session-realtime-mirror";
import { closePendingSessionToolCallsInTransaction } from "../session-tool-call-settlement";
import {
  pendingAgentSteerId,
  pendingInterruptingRunUpdateId,
  pendingSteerPromptId,
} from "../sessions/pending-steer";
import { deleteSubscriptionCoreWaitersForTurns } from "../subscription-core/waiters";
import { loadQueuedTurns } from "./queue-order";
import type { QueuedTurnRow, SessionEventInsertWithPayload } from "./types";

export async function lockSession(
  db: Database,
  workspaceId: string,
  sessionId: string,
): Promise<SequencedSessionRow> {
  const locks = await lockSessionEventWriteRows(db, {
    workspaceId,
    controlLock: "already_locked",
    workspaceLock: "already_locked",
    sessionIds: [sessionId],
  });
  const session = locks.sessions[0];
  if (!session) throw new Error(`Session not found: ${sessionId}`);
  return session;
}

type SteerSupersessionResult = {
  interruptionCount: number;
  steerTargetTurn: typeof schema.sessionTurns.$inferSelect | null;
  replacedTurn: typeof schema.sessionTurns.$inferSelect | null;
  liveCurrentTurnId: string | null;
  deferredUntilCompaction: boolean;
  /**
   * The live attempt keeps running and hands over at its next model-step
   * boundary: after the current step's tool calls finish, before the next
   * model request. Nothing in flight is interrupted.
   */
  deferredUntilModelStep: boolean;
  lastSequence: number;
};

/** True when the Steer leaves the live attempt running until a safe boundary. */
export function steerSupersessionIsDeferred(
  supersession: Pick<SteerSupersessionResult, "deferredUntilCompaction" | "deferredUntilModelStep">,
): boolean {
  return supersession.deferredUntilCompaction || supersession.deferredUntilModelStep;
}

/** Durable display facts for a deferred Steer, shared by metadata and events. */
export function steerDeferralFacts(
  supersession: Pick<SteerSupersessionResult, "deferredUntilCompaction" | "deferredUntilModelStep">,
): { deferredUntilCompaction?: true; deferredUntilModelStep?: true } {
  return {
    ...(supersession.deferredUntilCompaction ? { deferredUntilCompaction: true as const } : {}),
    ...(supersession.deferredUntilModelStep ? { deferredUntilModelStep: true as const } : {}),
  };
}

async function turnAttemptIsCompacting(
  db: Database,
  input: {
    workspaceId: string;
    sessionId: string;
    turn: typeof schema.sessionTurns.$inferSelect;
  },
): Promise<boolean> {
  // A standalone operator compaction is maintenance rather than replaceable
  // direction. Once claimed, let it finish even before its provider-visible
  // started landmark is appended.
  if (input.turn.source === "compaction") return true;
  if (!input.turn.activeAttemptId) return false;

  // Automatic/proactive/overflow compaction happens inside an ordinary turn.
  // The latest exact-attempt landmark is durable state: `started` means the
  // checkpoint provider call is still in flight, while compacted/skipped opens
  // ordinary Steer interruption again. Multiple compactions in one attempt are
  // therefore handled by the newest lifecycle event rather than a historical
  // existence test.
  const [latest] = await db
    .select({ type: schema.sessionEvents.type })
    .from(schema.sessionEvents)
    .where(
      and(
        eq(schema.sessionEvents.workspaceId, input.workspaceId),
        eq(schema.sessionEvents.sessionId, input.sessionId),
        eq(schema.sessionEvents.turnId, input.turn.id),
        eq(schema.sessionEvents.turnGeneration, input.turn.executionGeneration),
        eq(schema.sessionEvents.turnAttemptId, input.turn.activeAttemptId),
        inArray(schema.sessionEvents.type, [
          "session.context.compaction.started",
          "session.context.compacted",
          "session.context.compaction.skipped",
        ]),
      ),
    )
    .orderBy(desc(schema.sessionEvents.sequence), desc(schema.sessionEvents.id))
    .limit(1);
  return latest?.type === "session.context.compaction.started";
}

/**
 * Whether a person's answer or approval was accepted for this wait and no
 * attempt has resumed with it yet. The accepting command holds the session and
 * turn locks, as the caller does here, so one of the two always sees the other.
 */
async function waitHasAcceptedAnswer(
  db: Database,
  turn: Pick<
    typeof schema.sessionTurns.$inferSelect,
    "id" | "workspaceId" | "sessionId" | "status" | "triggerEventId"
  >,
): Promise<boolean> {
  if (turn.status !== "requires_action") return false;
  return (
    (await pauseResponseTrigger(db, {
      workspaceId: turn.workspaceId,
      sessionId: turn.sessionId,
      turnId: turn.id,
      triggerEventId: turn.triggerEventId,
    })) !== null
  );
}

/**
 * The accepted answers of a wait that can't resume, by question call, worded as
 * the resumed call would have returned them.
 */
async function acceptedAnswersByCall(
  db: Database,
  turn: Pick<typeof schema.sessionTurns.$inferSelect, "id" | "workspaceId" | "sessionId">,
): Promise<Map<string, string>> {
  const requests = schema.sessionHumanInputRequests;
  const rows = await db
    .select({ id: requests.id, callId: requests.toolCallId, response: requests.response })
    .from(requests)
    .where(
      and(
        eq(requests.workspaceId, turn.workspaceId),
        eq(requests.sessionId, turn.sessionId),
        eq(requests.turnId, turn.id),
        eq(requests.origin, "tool_call"),
        inArray(requests.status, ["answered", "skipped", "expired"]),
      ),
    );
  return new Map(
    rows.flatMap((row) =>
      row.callId && row.response
        ? [
            [
              row.callId,
              humanInputAnswerToolResult({ requestId: row.id, response: row.response }),
            ] as const,
          ]
        : [],
    ),
  );
}

/**
 * The calls a person approved in a wait that never resumed. A resume applies
 * the decisions up to its trigger and makes that the turn's trigger
 * (`pauseResponseTrigger`), so on a turn that still waits, a call with a newer
 * approval has not run.
 */
async function approvedCallsNotResumed(
  db: Database,
  turn: Pick<
    typeof schema.sessionTurns.$inferSelect,
    "id" | "workspaceId" | "sessionId" | "triggerEventId"
  >,
): Promise<string[]> {
  const rows = await rawRows<{ call_id: string | null }>(
    db,
    sql`select distinct decision.payload ->> 'approvalId' as call_id
      from session_events decision
      join session_events applied on applied.workspace_id = decision.workspace_id
        and applied.session_id = decision.session_id and applied.id = ${turn.triggerEventId}
      where decision.workspace_id = ${turn.workspaceId}
        and decision.session_id = ${turn.sessionId} and decision.turn_id = ${turn.id}
        and decision.type = 'user.approvalDecision'
        and decision.payload ->> 'decision' = 'approve'
        and decision.sequence > applied.sequence`,
  );
  return rows.flatMap((row) => (row.call_id ? [row.call_id] : []));
}

/**
 * One canonical replacement transition shared by human row/new-prompt Steer
 * and Agent Steer. A live owner keeps running and hands over at its next
 * model-step boundary (the worker's model-call admission reads the pending
 * Steer, so the current step's tool calls finish and nothing is cut off). With
 * `interrupt`, the live owner is interrupted now and remains current until
 * exact settlement. An ownerless approval/recovery/capacity turn is superseded
 * now either way, except a wait whose answer was already accepted: that turn
 * resumes and applies the answer first, then hands over at its next model step,
 * unless its resume was refused for good (the chat's admission block says so).
 * It is then replaced too, and the answer stays in the chat's history.
 */
export async function supersedeSessionCurrentDirectionInTransaction(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    activeTurnId: string | null;
    actor: SessionCommandActor;
    operationId: string;
    controlRevision: number;
    lastSequence: number;
    /** Interrupt a live attempt now instead of at its next model step. */
    interrupt?: boolean;
    /** Who the ownerless supersession records, when not the acting command actor. */
    supersededBy?: string;
  },
): Promise<SteerSupersessionResult> {
  if (!input.activeTurnId) {
    return {
      interruptionCount: 0,
      steerTargetTurn: null,
      replacedTurn: null,
      liveCurrentTurnId: null,
      deferredUntilCompaction: false,
      deferredUntilModelStep: false,
      lastSequence: input.lastSequence,
    };
  }
  const [preview] = await db
    .select()
    .from(schema.sessionTurns)
    .where(
      and(
        eq(schema.sessionTurns.workspaceId, input.workspaceId),
        eq(schema.sessionTurns.sessionId, input.sessionId),
        eq(schema.sessionTurns.id, input.activeTurnId),
      ),
    )
    .limit(1);
  const locks = await lockSessionEventWriteRows(db, {
    workspaceId: input.workspaceId,
    controlLock: "already_locked",
    workspaceLock: "already_locked",
    sessionIds: [input.sessionId],
    turnIds: [input.activeTurnId],
    attemptIds: preview?.activeAttemptId ? [preview.activeAttemptId] : [],
  });
  const current = locks.turns[0];
  if (!current) {
    throw new SessionControlInvariantError(
      `Session ${input.sessionId} points to missing active turn ${input.activeTurnId}`,
    );
  }
  if (!["running", "requires_action", "recovering", "waiting_capacity"].includes(current.status)) {
    throw new SessionControlInvariantError(
      `Active turn ${current.id} cannot be Steered from ${current.status}`,
    );
  }
  if (current.status === "running" && !current.activeAttemptId) {
    throw new SessionControlInvariantError(
      `Running turn ${current.id} has no first-class attempt owner`,
    );
  }
  if (
    current.activeAttemptId &&
    (await turnAttemptIsCompacting(db, {
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      turn: current,
    }))
  ) {
    return {
      interruptionCount: 0,
      steerTargetTurn: current,
      // An ordinary turn is superseded cooperatively as soon as its checkpoint
      // settles. Standalone maintenance completes normally, then the Steer is
      // already first in line.
      replacedTurn: current.source === "compaction" ? null : current,
      liveCurrentTurnId: current.id,
      deferredUntilCompaction: true,
      deferredUntilModelStep: false,
      lastSequence: input.lastSequence,
    };
  }
  if (current.activeAttemptId) {
    if (current.status !== "running") {
      throw new SessionControlInvariantError(
        `Live attempt ${current.activeAttemptId} owns non-running turn ${current.id}`,
      );
    }
    if (input.interrupt !== true) {
      // No interruption row: the attempt stays authoritative and its next
      // model-call admission hands over (see `hasPendingSteerForTurn`).
      return {
        interruptionCount: 0,
        steerTargetTurn: current,
        replacedTurn: current,
        liveCurrentTurnId: current.id,
        deferredUntilCompaction: false,
        deferredUntilModelStep: true,
        lastSequence: input.lastSequence,
      };
    }
    const [interruption] = await db
      .insert(schema.sessionAttemptInterruptions)
      .values({
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        operationId: input.operationId,
        attemptId: current.activeAttemptId,
        kind: "steer",
        controlRevision: input.controlRevision,
      })
      .onConflictDoNothing()
      .returning({ id: schema.sessionAttemptInterruptions.id });
    return {
      interruptionCount: interruption ? 1 : 0,
      steerTargetTurn: current,
      replacedTurn: current,
      liveCurrentTurnId: current.id,
      deferredUntilCompaction: false,
      deferredUntilModelStep: false,
      lastSequence: input.lastSequence,
    };
  }

  const answered = await waitHasAcceptedAnswer(db, current);
  if (answered && !locks.sessions[0]?.admissionBlock)
    return {
      interruptionCount: 0,
      steerTargetTurn: current,
      replacedTurn: current,
      liveCurrentTurnId: current.id,
      deferredUntilCompaction: false,
      deferredUntilModelStep: true,
      lastSequence: input.lastSequence,
    };

  const now = new Date();
  await cancelTurnInteractionInterventionsInTransaction(db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    turnId: current.id,
  });
  const closedTools = await closePendingSessionToolCallsInTransaction(db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    turnId: current.id,
    reason: "steer",
    sequence: input.lastSequence,
    now,
    ...(answered
      ? {
          answeredCalls: await acceptedAnswersByCall(db, current),
          approvedNotResumedCallIds: await approvedCallsNotResumed(db, current),
        }
      : {}),
  });
  const cancelledHumanInputs = await db
    .update(schema.sessionHumanInputRequests)
    .set({
      status: "cancelled",
      response: { outcome: "cancelled" },
      respondedBy:
        input.supersededBy ??
        (input.actor.type === "agent_attempt"
          ? `attempt:${input.actor.attemptId}`
          : input.actor.subjectId),
      respondedAt: now,
      updatedAt: now,
    })
    .where(
      and(
        eq(schema.sessionHumanInputRequests.workspaceId, input.workspaceId),
        eq(schema.sessionHumanInputRequests.sessionId, input.sessionId),
        eq(schema.sessionHumanInputRequests.turnId, current.id),
        eq(schema.sessionHumanInputRequests.status, "pending"),
        eq(schema.sessionHumanInputRequests.origin, "tool_call"),
      ),
    )
    .returning({
      id: schema.sessionHumanInputRequests.id,
      questions: schema.sessionHumanInputRequests.questions,
    });
  let lastSequence = closedTools.sequence;
  if (cancelledHumanInputs.length > 0) {
    const cancelledHumanInputEvents = await db
      .insert(schema.sessionEvents)
      .values(
        withLosslessContentWriteVersion(
          cancelledHumanInputs.map((request) => ({
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            sessionId: input.sessionId,
            sequence: ++lastSequence,
            type: "user.humanInputResponse",
            turnId: current.id,
            turnGeneration: current.executionGeneration,
            turnAssociation: "current",
            payload: {
              requestId: request.id,
              response: { outcome: "cancelled" },
            },
            occurredAt: now,
          })),
          "payload",
          "payloadCodecVersion",
        ),
      )
      .returning();
    const requestsById = new Map(cancelledHumanInputs.map((request) => [request.id, request]));
    for (const event of cancelledHumanInputEvents) {
      const payload = event.payload as { requestId?: unknown };
      const request =
        typeof payload.requestId === "string" ? requestsById.get(payload.requestId) : null;
      if (!request) continue;
      await mirrorSessionRealtimeContextInTransaction(db, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        sourceKind: "human_input_response",
        sourceId: event.id,
        turnId: current.id,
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
  }
  await db
    .update(schema.sessionTurns)
    .set({
      status: "superseded",
      cancelledBy:
        input.supersededBy ??
        (input.actor.type === "agent_attempt"
          ? `attempt:${input.actor.attemptId}`
          : input.actor.subjectId),
      cancelReason: "steer",
      version: current.version + 1,
      finishedAt: now,
      updatedAt: now,
    })
    .where(eq(schema.sessionTurns.id, current.id));
  if (current.status === "waiting_capacity") {
    // SuperGrok's and Claude's legacy waiters are read-only after their
    // cutover receipts, which this binary requires: none can be waiting (each
    // cutover moved or superseded every one). The shared subscription core's
    // waiter (of whichever provider) exists
    // only while its turn waits; the Steer ends that wait, so the row goes
    // with it (its pending wake deliveries cascade).
    await deleteSubscriptionCoreWaitersForTurns(db, null, {
      workspaceId: input.workspaceId,
      turnIds: [current.id],
    });
  }
  return {
    interruptionCount: 0,
    steerTargetTurn: current,
    replacedTurn: current,
    liveCurrentTurnId: null,
    deferredUntilCompaction: false,
    deferredUntilModelStep: false,
    lastSequence,
  };
}

export type WaitingSteerResolution = {
  wakeRevision: number;
  workflowId: string;
  /** Committed events to fan out live (closed calls, supersession, status). */
  eventIds: string[];
};

/**
 * A Steer accepted while the current turn was running, or while it was still
 * queued and about to start, waits for that turn's next model step. If the turn
 * stops in an ownerless wait first (an approval, a structured question or a
 * capacity wait), there is no next model step to hand over at, so the waiting
 * Steer replaces the wait now, exactly as a Steer accepted after the wait began
 * would: unexecuted approvals and questions are closed and the Steer runs next.
 * The worker calls this right after it settles such a wait, or when it recovers
 * an attempt that ended before it could. Returns null when no Steer is waiting,
 * the turn moved on, or the session is paused (the Steer then stays first in
 * line). Also null once the wait has its answer: that answer resumes the turn,
 * so what the person approved runs, and the Steer takes over at the resumed
 * turn's next model step. When that resume was refused for good, the worker
 * calls this again and the Steer replaces the wait.
 */
export async function resolveWaitingSteerInTransaction(
  db: SessionActivityDatabase,
  input: { accountId: string; workspaceId: string; sessionId: string; turnId: string },
): Promise<WaitingSteerResolution | null> {
  const admission = await lockWorkspaceInferenceControlForAdmission(db, {
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    resumePausedBranch: false,
  });
  // Canonical event-write prefix after admission: workspace, session, then the
  // ownerless turn this Steer replaces (the supersession re-reads it locked).
  const locks = await lockSessionEventWriteRows(db, {
    workspaceId: input.workspaceId,
    controlLock: "already_locked",
    sessionIds: [input.sessionId],
    turnIds: [input.turnId],
  });
  const session = locks.sessions[0];
  if (!session) throw new Error(`Session not found: ${input.sessionId}`);
  if (session.activeTurnId !== input.turnId) return null;
  const control = await evaluateSessionControl(db, input.workspaceId, input.sessionId, {
    workspaceControl: admission.control,
  });
  if (control.state !== "active") return null;
  const [current] = await db
    .select()
    .from(schema.sessionTurns)
    .where(
      and(
        eq(schema.sessionTurns.workspaceId, input.workspaceId),
        eq(schema.sessionTurns.sessionId, input.sessionId),
        eq(schema.sessionTurns.id, input.turnId),
      ),
    )
    .limit(1);
  if (
    !current ||
    current.activeAttemptId ||
    !["requires_action", "waiting_capacity"].includes(current.status)
  ) {
    return null;
  }
  if (!session.admissionBlock && (await waitHasAcceptedAnswer(db, current))) return null;
  const rows = await loadQueuedTurns(db, input.workspaceId, input.sessionId, true);
  const waitingId = await pendingSteerPromptId(
    db,
    input.workspaceId,
    input.sessionId,
    input.turnId,
  );
  const waiting = rows.find((row) => row.id === waitingId);
  const agentSteerId = waiting
    ? null
    : await pendingAgentSteerId(db, input.workspaceId, input.sessionId, input.turnId);
  // An automation run that interrupts the chat replaces the wait the same way.
  const runUpdateId =
    waiting || agentSteerId !== null
      ? null
      : await pendingInterruptingRunUpdateId(db, input.workspaceId, input.sessionId, input.turnId);
  if (!waiting && agentSteerId === null && runUpdateId === null) return null;
  const steeredBy = waiting
    ? (waiting.initiatingHumanSubjectId ?? waiting.initiatorSubjectId ?? "steer")
    : agentSteerId !== null
      ? "agent_steer"
      : "automation_steer";
  const operationId = crypto.randomUUID();
  const supersession = await supersedeSessionCurrentDirectionInTransaction(db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    activeTurnId: input.turnId,
    actor: { type: "operator", subjectId: steeredBy },
    supersededBy: steeredBy,
    operationId,
    controlRevision: 0,
    lastSequence: session.lastSequence,
  });
  if (supersession.liveCurrentTurnId !== null) {
    throw new SessionControlInvariantError(
      `Ownerless turn ${input.turnId} stayed current after a waiting Steer replaced it`,
    );
  }
  const now = new Date();
  let sequence = supersession.lastSequence;
  const eventValues: SessionEventInsertWithPayload[] = [
    {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      sequence: ++sequence,
      type: "turn.superseded",
      turnId: input.turnId,
      payload: waiting
        ? { reason: "steer", targetTurnId: waiting.id }
        : agentSteerId !== null
          ? { reason: "agent_steer", targetUpdateId: agentSteerId }
          : { reason: "steer", targetUpdateId: runUpdateId },
      occurredAt: now,
    },
    {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      sequence: ++sequence,
      type: "session.status.changed",
      payload: { status: "queued" },
      occurredAt: now,
    },
  ];
  let queueVersion = session.queueVersion;
  if (waiting) {
    // The Steer no longer waits for a model step: clear its deferral facts so
    // clients stop showing it as waiting.
    const {
      deferredUntilCompaction: _compactionDeferral,
      deferredUntilModelStep: _modelStepDeferral,
      ...metadata
    } = waiting.metadata as Record<string, unknown>;
    await db
      .update(schema.sessionTurns)
      .set({ version: waiting.version + 1, metadata, updatedAt: now })
      .where(eq(schema.sessionTurns.id, waiting.id));
    queueVersion += 1;
  }
  const eventRows = await db
    .insert(schema.sessionEvents)
    .values(
      withLosslessContentWriteVersion(
        withBoundSessionEventPayloads(eventValues),
        "payload",
        "payloadCodecVersion",
      ),
    )
    .returning({ id: schema.sessionEvents.id });
  await db
    .update(schema.sessions)
    .set({
      activeTurnId: null,
      status: "queued",
      queueVersion,
      // A block here refused the replaced turn, not the Steer.
      admissionBlock: null,
      updatedAt: now,
    })
    .where(eq(schema.sessions.id, input.sessionId));
  const workflowId = session.temporalWorkflowId ?? `session-${input.sessionId}`;
  const wakeRevision = await registerSessionWorkflowWakeInTransaction(db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    temporalWorkflowId: workflowId,
    reason: "waiting_steer",
  });
  return { wakeRevision, workflowId, eventIds: eventRows.map((row) => row.id) };
}

/** {@link resolveWaitingSteerInTransaction} in its own session-activity transaction. */
export async function resolveWaitingSteer(
  db: Database,
  input: { accountId: string; workspaceId: string; sessionId: string; turnId: string },
): Promise<WaitingSteerResolution | null> {
  return await withWorkspaceSessionActivityRls(db, input.workspaceId, (scoped) =>
    // The scope already runs in its own transaction.
    resolveWaitingSteerInTransaction(scoped, input),
  );
}

/**
 * Queue order for newly Steered rows (one, or several Steered together, kept
 * in their queue order). Steers waiting for the live turn's next boundary are
 * read in the order they were sent, so later waiting Steers join the end of
 * that leading run; an interrupting Steer (and any Steer with nothing live to
 * wait for) goes first. Queued Sends always stay behind every Steer.
 */
export function steerQueueOrder(
  target: QueuedTurnRow | readonly QueuedTurnRow[],
  others: QueuedTurnRow[],
  supersession: Pick<
    SteerSupersessionResult,
    "liveCurrentTurnId" | "deferredUntilCompaction" | "deferredUntilModelStep"
  >,
): QueuedTurnRow[] {
  const steered: QueuedTurnRow[] = Array.isArray(target) ? [...target] : [target as QueuedTurnRow];
  if (!supersession.liveCurrentTurnId || !steerSupersessionIsDeferred(supersession)) {
    return [...steered, ...others];
  }
  let waiting = 0;
  while (waiting < others.length) {
    const metadata = others[waiting]!.metadata as Record<string, unknown> | null;
    const waitingSteer =
      metadata?.delivery === "steer" &&
      (metadata.deferredUntilModelStep === true || metadata.deferredUntilCompaction === true);
    if (!waitingSteer) break;
    waiting += 1;
  }
  return [...others.slice(0, waiting), ...steered, ...others.slice(waiting)];
}

/** {@link resolveWaitingSteer} for whichever turn is the chat's current one. */
export async function resolveCurrentWaitingSteer(
  db: Database,
  input: { accountId: string; workspaceId: string; sessionId: string },
): Promise<WaitingSteerResolution | null> {
  return await withWorkspaceSessionActivityRls(db, input.workspaceId, async (scoped) => {
    // Unlocked: the resolution re-checks under the lock that it is still current.
    const [session] = await scoped
      .select({ turnId: schema.sessions.activeTurnId })
      .from(schema.sessions)
      .where(
        and(
          eq(schema.sessions.workspaceId, input.workspaceId),
          eq(schema.sessions.id, input.sessionId),
        ),
      )
      .limit(1);
    if (!session?.turnId) return null;
    return await resolveWaitingSteerInTransaction(scoped, { ...input, turnId: session.turnId });
  });
}
