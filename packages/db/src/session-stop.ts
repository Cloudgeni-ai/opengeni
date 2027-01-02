import { and, eq, inArray, sql } from "drizzle-orm";
import {
  rawRows,
  setSubjectRlsContext,
  withRlsContext,
  withSessionActivitySavepoint,
  type Database,
  type SessionActivityDatabase,
} from "./database";
import { cancelTurnInteractionInterventionsInTransaction } from "./browser-auth/interventions";
import { capacityWaitNoticeWithdrawal } from "./capacity-wait-attention";
import { withLosslessContentWriteVersion } from "./lossless-json";
import * as schema from "./schema";
import { requestSessionBackgroundCommandCancellationsInTransaction } from "./session-background-commands/cancellation";
import { visibleBackgroundCommand } from "./session-background-commands/commands";
import { assertAgentCommandAuthorityInTransaction } from "./session-control/agent-authority";
import {
  canonicalSessionCommandHash,
  reserveSessionCommandReceipt,
  updateSessionCommandReceiptResult,
} from "./session-control/command-receipts";
import {
  enqueueCancelledChildRequiresActionResolvedOutboxInTransaction,
  loadCancellationTurnIds,
  loadSessionSubtreeIds,
} from "./session-control/cancellation";
import { evaluateSessionControl } from "./session-control/effective-control";
import { interruptDescendantAttempts } from "./session-control/interruptions";
import { lockSessionEventWriteRows } from "./session-control/write-lock";
import { lockWorkspaceInferenceControl } from "./session-control/workspace-lock";
import {
  pendingSessionControlWorkflowWake,
  registerInterruptionWakes,
  registerSessionWorkflowWakeInTransaction,
} from "./session-control/wakes";
import { SessionControlInvariantError } from "./session-control/errors";
import { type SessionCommandActor } from "./session-control/types";
import { type SessionControlMutationResult } from "./session-control/session-mutation";
import { withBoundSessionEventPayloads } from "./session-event-write-bounds";
import { SESSION_GOAL_SUPPRESSION_CLEARED } from "./session-goal-pacing";
import { SESSION_STOPPED_REASON } from "./session-input-hold";
import { restoreQueuedPromptsToDraftInTransaction } from "./session-queue-commands/composer-draft";
import {
  mirrorSessionRealtimeContextInTransaction,
  renderRealtimeHumanInputResponseContext,
} from "./session-realtime-mirror";
import { closePendingSessionToolCallsInTransaction } from "./session-tool-call-settlement";
import { deleteSubscriptionCoreWaitersForTurns } from "./subscription-core/waiters";
import { inStates } from "./sql-states";

/** The receipt action of a person's Stop; its interruptions name it. */
export const SESSION_STOP_ACTION = "session.stop";

/**
 * A Stop asked to end only the chat's own reply (`expectOnlyReply`) would
 * also end sub-chats or background commands, so it stopped nothing. The
 * counts are read under the Stop's own locks; asking again without
 * `expectOnlyReply` stops them all.
 */
export class StopNeedsConfirmationError extends Error {
  readonly code = "stop_needs_confirmation";
  constructor(
    readonly subSessionCount: number,
    readonly backgroundCommandCount: number,
  ) {
    const parts = [
      ...(subSessionCount > 0
        ? [`${subSessionCount} working sub-chat${subSessionCount === 1 ? "" : "s"}`]
        : []),
      ...(backgroundCommandCount > 0
        ? [
            `${backgroundCommandCount} running background command${backgroundCommandCount === 1 ? "" : "s"}`,
          ]
        : []),
    ];
    super(
      `Stop would also end ${parts.join(" and ")}. Nothing was stopped; stop again without expectOnlyReply to end them too.`,
    );
    this.name = "StopNeedsConfirmationError";
  }
}

/**
 * Puts another person's waiting messages back in their own composer. Drafts
 * are private to their person, so this writes as them, in a savepoint that
 * restores the stopper's subject afterwards. Null when it can't (for example,
 * they left the workspace): their waiting turns are then withdrawn.
 */
async function restoreToAnotherPersonsDraft(
  db: SessionActivityDatabase,
  input: Parameters<typeof restoreQueuedPromptsToDraftInTransaction>[1],
): Promise<Awaited<ReturnType<typeof restoreQueuedPromptsToDraftInTransaction>>> {
  const [previous] = await rawRows<{ subject: string | null }>(
    db,
    sql`select current_setting('opengeni.subject_id', true) as subject`,
  );
  try {
    return await withSessionActivitySavepoint(db, async (savepoint) => {
      await setSubjectRlsContext(savepoint, input.subjectId);
      try {
        return await restoreQueuedPromptsToDraftInTransaction(savepoint, input);
      } finally {
        await savepoint.execute(
          sql`select set_config('opengeni.subject_id', ${previous?.subject ?? ""}, true)`,
        );
      }
    });
  } catch (error) {
    // Their queued messages are withdrawn instead; keep the reason traceable.
    console.warn("stop could not return queued messages to their sender's draft", {
      sessionId: input.sessionId,
      error: error instanceof Error ? error.message : String(error),
    });
    await db.execute(
      sql`select set_config('opengeni.subject_id', ${previous?.subject ?? ""}, true)`,
    );
    return null;
  }
}

/** Pending machine input a Stop retires instead of holding: each one
 * continues the stopped work and would be stale on the next turn. That a
 * decision card closed by itself, or that a waiting email was decided or sent,
 * is no wait of the stopped work: the agent still has to hear it, so those are
 * held. */
const STOP_RETIRED_UPDATE_KINDS = [
  "agent_steer_instruction",
  "goal_continuation",
  "session_wait_timeout",
] as const;

const WORK_SESSION_STATUSES = new Set([
  "queued",
  "running",
  "requires_action",
  "recovering",
  "waiting_capacity",
]);

type SessionEventInsertWithPayload = typeof schema.sessionEvents.$inferInsert & {
  payload: unknown;
};

/**
 * What a Stop would end beyond the chat's own reply: sub-chats with work (a
 * waiting or running turn, or an active goal that would continue) and
 * running background commands anywhere in the chat's subtree.
 */
async function stopScopeBeyondReply(
  db: SessionActivityDatabase,
  input: {
    workspaceId: string;
    sessionId: string;
    subtreeSessionIds: string[];
    stoppableSessionIds: string[];
    turnSessionIds: string[];
  },
): Promise<{ subSessionCount: number; backgroundCommandCount: number }> {
  const descendants = input.stoppableSessionIds.filter((id) => id !== input.sessionId);
  const working = new Set(input.turnSessionIds.filter((id) => id !== input.sessionId));
  const idle = descendants.filter((id) => !working.has(id));
  if (idle.length > 0) {
    const goals = await db
      .select({ sessionId: schema.sessionGoals.sessionId })
      .from(schema.sessionGoals)
      .where(
        and(
          eq(schema.sessionGoals.workspaceId, input.workspaceId),
          inArray(schema.sessionGoals.sessionId, idle),
          eq(schema.sessionGoals.status, "active"),
        ),
      );
    for (const goal of goals) working.add(goal.sessionId);
  }
  const [commands] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(schema.sessionBackgroundCommands)
    .where(
      and(
        eq(schema.sessionBackgroundCommands.workspaceId, input.workspaceId),
        inArray(schema.sessionBackgroundCommands.sessionId, input.subtreeSessionIds),
        inStates(schema.sessionBackgroundCommands.state, ["running"]),
        visibleBackgroundCommand,
      ),
    );
  return { subSessionCount: working.size, backgroundCommandCount: Number(commands?.count ?? 0) };
}

/**
 * The person whose Stop sent these interruptions, when every terminal
 * interruption of the attempt came from a Stop. The live settlement labels
 * the cancelled turn with it.
 */
export async function sessionStopReceiptForInterruptionsTx(
  db: Database,
  workspaceId: string,
  interruptions: ReadonlyArray<{ kind: string; operationId: string }>,
): Promise<{ actorSubjectId: string } | null> {
  if (interruptions.some((interruption) => interruption.kind === "organization_membership_revoked"))
    return null;
  const operationIds = [
    ...new Set(
      interruptions
        .filter((interruption) => interruption.kind === "authority_change")
        .map((interruption) => interruption.operationId),
    ),
  ];
  if (operationIds.length === 0) return null;
  const receipts = await db
    .select({
      action: schema.sessionCommandReceipts.action,
      actorSubjectId: schema.sessionCommandReceipts.actorSubjectId,
      actorAttemptId: schema.sessionCommandReceipts.actorAttemptId,
    })
    .from(schema.sessionCommandReceipts)
    .where(
      and(
        eq(schema.sessionCommandReceipts.workspaceId, workspaceId),
        inArray(schema.sessionCommandReceipts.id, operationIds),
      ),
    );
  if (
    receipts.length !== operationIds.length ||
    receipts.some((receipt) => receipt.action !== SESSION_STOP_ACTION)
  ) {
    return null;
  }
  const [stop] = receipts;
  return {
    actorSubjectId:
      stop?.actorSubjectId ??
      (stop?.actorAttemptId ? `attempt:${stop.actorAttemptId}` : "system:stopped"),
  };
}

/** Whether a Stop ended this turn attempt, settled yet or not. */
export async function sessionAttemptWasStopped(
  db: Database,
  input: { accountId: string; workspaceId: string; attemptId: string },
): Promise<boolean> {
  return await withRlsContext(db, input, async (scopedDb) => {
    const [stop] = await scopedDb
      .select({ id: schema.sessionAttemptInterruptions.id })
      .from(schema.sessionAttemptInterruptions)
      .innerJoin(
        schema.sessionCommandReceipts,
        and(
          eq(
            schema.sessionCommandReceipts.workspaceId,
            schema.sessionAttemptInterruptions.workspaceId,
          ),
          eq(schema.sessionCommandReceipts.id, schema.sessionAttemptInterruptions.operationId),
        ),
      )
      .where(
        and(
          eq(schema.sessionAttemptInterruptions.workspaceId, input.workspaceId),
          eq(schema.sessionAttemptInterruptions.attemptId, input.attemptId),
          eq(schema.sessionCommandReceipts.action, SESSION_STOP_ACTION),
        ),
      )
      .limit(1);
    return stop !== undefined;
  });
}

/**
 * A person's or an agent's Stop: end everything the chat and the chats it
 * started are doing now, and start nothing again until someone sends a new
 * message. An agent stops only chats it may pause (the same authority check).
 *
 * - A running response is interrupted with the terminal `authority_change`
 *   kind, so its worker cancels the turn instead of parking it (binaries
 *   without Stop do the same). Its settlement records the reason `stopped`.
 * - Turns parked on an approval, a question, capacity or recovery are
 *   cancelled here, closing their tool calls, questions and capacity waits.
 * - The person's own queued messages go back to their composer; other
 *   waiting turns are withdrawn.
 * - Active goals are paused (as a person pausing them), `wait_for_input` ends,
 *   running background commands are asked to stop, and pending Agent Steers,
 *   goal continuations and wait timeouts are retired.
 * - Each chat records a `session.status.changed` marker with reason `stopped`.
 *   Until a turn starts again, only a new message or new intent may start one
 *   (`sessionInputHoldTx`); anything else the stopped work leaves behind
 *   rides along with the next turn.
 *
 * Stop changes no control state: the chat is never paused and there is
 * nothing to resume. A chat paused by someone else stays paused.
 */
export async function stopSessionWorkstreamInTransaction(
  db: SessionActivityDatabase,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    actor: SessionCommandActor;
    operationKey: string;
    reason?: string | null;
    /**
     * End only the chat's own reply: when the Stop would also end a working
     * sub-chat or a running background command, it stops nothing and throws
     * `StopNeedsConfirmationError` with the counts.
     */
    expectOnlyReply?: boolean;
    /**
     * A newer scheduled run takes over from the stopped turns. Their "waiting
     * for capacity" notices stay open for it (`withdrawReplacedRunWaitNotice`),
     * and their `turn.cancelled` isn't marked as the running turn's end, which
     * an API from before PR 9402 would announce as a stop in Slack.
     */
    replacedByNewerRun?: boolean;
    /** Request-scoped callers bound the control prefix wait. */
    controlLockTimeoutMs?: number;
  },
): Promise<SessionControlMutationResult> {
  // The same exclusive control prefix as Pause: no claim, admission or
  // control change interleaves with the subtree read below.
  const workspace = await lockWorkspaceInferenceControl(db, input.workspaceId, "update", {
    ...(input.controlLockTimeoutMs !== undefined
      ? { lockTimeoutMs: input.controlLockTimeoutMs }
      : {}),
  });
  const subtree = await loadSessionSubtreeIds(db, input.workspaceId, input.sessionId);
  const candidateTurnIds = await loadCancellationTurnIds(db, input.workspaceId, subtree.sessionIds);
  const parentSessionId = subtree.rootParentSessionId;
  const caller = input.actor.type === "agent_attempt" ? input.actor : null;
  // An agent's own session, turn and attempt join the one UUID-ordered lock
  // set, as Pause takes them, so the authority check below locks nothing new.
  const locks = await lockSessionEventWriteRows(db, {
    workspaceId: input.workspaceId,
    controlLock: "already_locked",
    sessionIds: [
      ...(caller ? [caller.sessionId] : []),
      ...subtree.sessionIds,
      ...(parentSessionId ? [parentSessionId] : []),
    ],
    turnIds: [...(caller ? [caller.turnId] : []), ...candidateTurnIds],
    attemptIds: caller ? [caller.attemptId] : [],
  });
  const rootSession = locks.sessions.find((session) => session.id === input.sessionId);
  if (!rootSession || rootSession.parentSessionId !== parentSessionId) {
    throw new SessionControlInvariantError(
      `Session ${input.sessionId} parent changed while establishing stop locks`,
    );
  }
  const actor =
    input.actor.type === "agent_attempt"
      ? `attempt:${input.actor.attemptId}`
      : input.actor.subjectId;
  const reserved = await reserveSessionCommandReceipt(db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    actor: input.actor,
    action: SESSION_STOP_ACTION,
    targetSessionId: input.sessionId,
    targetTurnId: null,
    operationKey: input.operationKey,
    canonicalRequestHash: canonicalSessionCommandHash({
      action: "stop",
      reason: input.reason ?? null,
    }),
  });
  if (reserved.replay) {
    const stored = reserved.receipt.result;
    const wakeCount = Number(stored.wakeCount ?? 0);
    return {
      receipt: reserved.receipt,
      control: await evaluateSessionControl(db, input.workspaceId, input.sessionId, {
        workspaceControl: workspace,
      }),
      sessionControlEventId: typeof stored.eventId === "string" ? stored.eventId : null,
      workspaceControlEventId: null,
      interruptionCount: Number(stored.interruptionCount ?? 0),
      backgroundCommandCount: Number(stored.backgroundCommandCount ?? 0),
      wakeCount,
      cancelledSessionCount: 0,
      cancelledTurnCount: Number(stored.cancelledTurnCount ?? 0),
      affectedSessionEvents: Array.isArray(stored.affectedSessionEvents)
        ? (stored.affectedSessionEvents as Array<{ sessionId: string; eventIds: string[] }>)
        : [],
      workflowWake: await pendingSessionControlWorkflowWake(
        db,
        input.workspaceId,
        input.sessionId,
        wakeCount,
      ),
      outcome: "replayed",
      replay: true,
    };
  }
  if (caller) {
    await assertAgentCommandAuthorityInTransaction(db, {
      workspaceId: input.workspaceId,
      actor: caller,
      targetSessionId: input.sessionId,
      action: "pause",
    });
  }

  const now = new Date();
  const subtreeIds = new Set(subtree.sessionIds);
  // A cancelled chat has nothing left to stop, and neither has a sub-chat
  // whose content is stored (archived) or that is an imported history: it
  // runs nothing and refuses every write a Stop makes (its goal, turns and
  // workflow wake), so including it failed the whole Stop. The chat being
  // stopped itself is never skipped: an archived one still gets its honest
  // read-only refusal.
  const sessions = locks.sessions.filter(
    (session) =>
      subtreeIds.has(session.id) &&
      session.status !== "cancelled" &&
      (session.id === input.sessionId ||
        (session.contentArchiveState === null && session.importedArchiveImportId === null)),
  );
  // Only turns of chats this Stop settles: a chat cancelled mid-run still
  // owns its running turn until its worker settles it.
  const stoppableIds = new Set(sessions.map((session) => session.id));
  const turns = locks.turns.filter(
    (turn) => WORK_SESSION_STATUSES.has(turn.status) && stoppableIds.has(turn.sessionId),
  );
  const liveTurnIds = new Set(
    sessions.flatMap((session) => {
      const turn = turns.find((candidate) => candidate.id === session.activeTurnId);
      return turn && turn.activeAttemptId !== null ? [turn.id] : [];
    }),
  );
  if (input.expectOnlyReply === true) {
    const counts = await stopScopeBeyondReply(db, {
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      subtreeSessionIds: subtree.sessionIds,
      stoppableSessionIds: [...stoppableIds],
      turnSessionIds: turns.map((turn) => turn.sessionId),
    });
    // Thrown before anything is written: the transaction, receipt
    // reservation included, rolls back.
    if (counts.subSessionCount > 0 || counts.backgroundCommandCount > 0) {
      throw new StopNeedsConfirmationError(counts.subSessionCount, counts.backgroundCommandCount);
    }
  }

  // Running responses: the worker settles each one as cancelled.
  const interruptionCount = await interruptDescendantAttempts(db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    operationId: reserved.receipt.id,
    kind: "authority_change",
    controlRevision: Number(workspace.revision),
  });
  const backgroundCommandCount = await requestSessionBackgroundCommandCancellationsInTransaction(
    db,
    { workspaceId: input.workspaceId, rootSessionIds: [input.sessionId], subjectId: actor },
  );

  // Waiting messages go back to the composer of whoever sent them (drafts
  // are per person); waiting work nobody typed is withdrawn.
  const restorable = (turn: (typeof turns)[number]) =>
    turn.status === "queued" &&
    turn.sessionId === input.sessionId &&
    (turn.source === "user" || turn.source === "api") &&
    typeof turn.initiatorSubjectId === "string" &&
    turn.initiatorSubjectId.trim().length > 0 &&
    turn.personalResourceAttachmentSummary?.mode !== "once";
  const inQueueOrder = (left: (typeof turns)[number], right: (typeof turns)[number]): number =>
    Number(left.position) - Number(right.position) ||
    left.createdAt.getTime() - right.createdAt.getTime() ||
    left.id.localeCompare(right.id);
  const restorableTurns = turns.filter(restorable).sort(inQueueOrder);
  const senders = [
    ...new Set(restorableTurns.map((turn) => turn.initiatorSubjectId as string)),
  ].sort((left, right) => (left === actor ? -1 : right === actor ? 1 : left.localeCompare(right)));
  const restoredDrafts = new Map<string, { revision: number | string }>();
  const restoredTurns: typeof turns = [];
  for (const sender of senders) {
    const sent = restorableTurns.filter((turn) => turn.initiatorSubjectId === sender);
    const draftInput = {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      subjectId: sender,
      turns: sent,
    };
    const draft =
      sender === actor
        ? await restoreQueuedPromptsToDraftInTransaction(db, draftInput)
        : await restoreToAnotherPersonsDraft(db, draftInput);
    if (!draft) continue;
    restoredDrafts.set(sender, draft);
    restoredTurns.push(...sent);
  }
  restoredTurns.sort(inQueueOrder);
  const restoredTurnIds = new Set(restoredTurns.map((turn) => turn.id));
  const cancelledTurns = turns.filter(
    (turn) => !liveTurnIds.has(turn.id) && !restoredTurnIds.has(turn.id),
  );
  const cancelledTurnIds = cancelledTurns.map((turn) => turn.id);
  if (restoredTurns.length > 0) {
    await db
      .update(schema.sessionTurns)
      .set({
        status: "withdrawn_for_edit",
        cancelledBy: actor,
        cancelReason: SESSION_STOPPED_REASON,
        version: sql`${schema.sessionTurns.version} + 1`,
        finishedAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(schema.sessionTurns.workspaceId, input.workspaceId),
          inArray(schema.sessionTurns.id, [...restoredTurnIds]),
        ),
      );
  }
  let cancelledHumanInputs: Array<{
    id: string;
    sessionId: string;
    turnId: string;
    turnGeneration: number;
    questions: (typeof schema.sessionHumanInputRequests.$inferSelect)["questions"];
  }> = [];
  if (cancelledTurnIds.length > 0) {
    await db
      .update(schema.sessionTurns)
      .set({
        status: "cancelled",
        activeAttemptId: null,
        cancelledBy: actor,
        cancelReason: SESSION_STOPPED_REASON,
        version: sql`${schema.sessionTurns.version} + 1`,
        finishedAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(schema.sessionTurns.workspaceId, input.workspaceId),
          inArray(schema.sessionTurns.id, cancelledTurnIds),
        ),
      );
    cancelledHumanInputs = await db
      .update(schema.sessionHumanInputRequests)
      .set({
        status: "cancelled",
        response: { outcome: "cancelled" },
        respondedBy: actor,
        respondedAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(schema.sessionHumanInputRequests.workspaceId, input.workspaceId),
          inArray(schema.sessionHumanInputRequests.turnId, cancelledTurnIds),
          inStates(schema.sessionHumanInputRequests.status, ["pending"]),
          eq(schema.sessionHumanInputRequests.origin, "tool_call"),
        ),
      )
      .returning({
        id: schema.sessionHumanInputRequests.id,
        sessionId: schema.sessionHumanInputRequests.sessionId,
        turnId: schema.sessionHumanInputRequests.turnId,
        turnGeneration: schema.sessionHumanInputRequests.turnGeneration,
        questions: schema.sessionHumanInputRequests.questions,
      });
    await deleteSubscriptionCoreWaitersForTurns(db, null, {
      workspaceId: input.workspaceId,
      turnIds: cancelledTurnIds,
    });
  }
  const retiredUpdates = await db
    .update(schema.sessionSystemUpdates)
    .set({ state: "cancelled" })
    .where(
      and(
        eq(schema.sessionSystemUpdates.workspaceId, input.workspaceId),
        inArray(
          schema.sessionSystemUpdates.sessionId,
          sessions.map((session) => session.id),
        ),
        eq(schema.sessionSystemUpdates.state, "pending"),
        inArray(schema.sessionSystemUpdates.kind, [...STOP_RETIRED_UPDATE_KINDS]),
        sql`${schema.sessionSystemUpdates.payload} -> 'decisionCard' is null`,
        sql`${schema.sessionSystemUpdates.payload} -> 'connectorAction' is null`,
      ),
    )
    .returning({
      id: schema.sessionSystemUpdates.id,
      sessionId: schema.sessionSystemUpdates.sessionId,
    });
  const activeGoals =
    sessions.length > 0
      ? await db
          .select()
          .from(schema.sessionGoals)
          .where(
            and(
              eq(schema.sessionGoals.workspaceId, input.workspaceId),
              inArray(
                schema.sessionGoals.sessionId,
                sessions.map((session) => session.id),
              ),
              eq(schema.sessionGoals.status, "active"),
            ),
          )
          .orderBy(schema.sessionGoals.sessionId)
          .for("update")
      : [];

  const affectedSessionEvents: Array<{ sessionId: string; eventIds: string[] }> = [];
  let rootMarkerId: string | null = null;
  let wakeCount = 0;
  for (const session of sessions) {
    const sessionLiveTurnId =
      session.activeTurnId && liveTurnIds.has(session.activeTurnId) ? session.activeTurnId : null;
    const sessionCancelled = cancelledTurns.filter((turn) => turn.sessionId === session.id);
    const sessionRestored = restoredTurns.filter((turn) => turn.sessionId === session.id);
    const sessionWithdrawnQueued = [
      ...sessionRestored.map((turn) => ({ turn, operation: "edit" as const })),
      ...sessionCancelled
        .filter((turn) => turn.status === "queued")
        .map((turn) => ({ turn, operation: "delete" as const })),
    ];
    // Stop retires every waiting turn of the chat, so an admission block
    // (which only ever holds back waiting work) has nothing left to block.
    const clearsAdmissionBlock = Boolean(session.admissionBlock) && sessionLiveTurnId === null;
    // A Pause parks its turn with the chat already idle: the held turn is
    // cancelled above, so the chat lets go of it too.
    const heldTurnCancelled = sessionCancelled.some((turn) => turn.id === session.activeTurnId);
    const settleIdle =
      sessionLiveTurnId === null &&
      (WORK_SESSION_STATUSES.has(session.status) || heldTurnCancelled);
    const eventIds: string[] = [];
    let sequence = session.lastSequence;
    const insertEvents = async (values: SessionEventInsertWithPayload[]) => {
      if (values.length === 0) return [];
      const rows = await db
        .insert(schema.sessionEvents)
        .values(
          withLosslessContentWriteVersion(
            withBoundSessionEventPayloads(values),
            "payload",
            "payloadCodecVersion",
          ),
        )
        .returning({ id: schema.sessionEvents.id, sequence: schema.sessionEvents.sequence });
      eventIds.push(
        ...rows.sort((left, right) => left.sequence - right.sequence).map((row) => row.id),
      );
      return rows;
    };
    // The marker comes first: everything this Stop retires or settles is at
    // or after it, and the stop hold is bounded by it.
    await insertEvents([
      {
        accountId: session.accountId,
        workspaceId: input.workspaceId,
        sessionId: session.id,
        sequence: ++sequence,
        type: "session.status.changed",
        payload: {
          status: settleIdle ? "idle" : session.status,
          ...(settleIdle && session.status !== "idle" ? { previousStatus: session.status } : {}),
          reason: SESSION_STOPPED_REASON,
          operationId: reserved.receipt.id,
          actor,
          ...(session.id === input.sessionId ? {} : { stoppedBySessionId: input.sessionId }),
        },
        occurredAt: now,
      },
    ]);
    if (session.id === input.sessionId) rootMarkerId = eventIds[0] ?? null;
    // Closing a turn's tool calls inserts its events right away, so it comes
    // before every event batched below.
    for (const turn of sessionCancelled) {
      await cancelTurnInteractionInterventionsInTransaction(db as unknown as Database, {
        accountId: session.accountId,
        workspaceId: input.workspaceId,
        sessionId: session.id,
        turnId: turn.id,
      });
      if (turn.status === "queued") continue;
      const closedTools = await closePendingSessionToolCallsInTransaction(db, {
        accountId: session.accountId,
        workspaceId: input.workspaceId,
        sessionId: session.id,
        turnId: turn.id,
        reason: SESSION_STOPPED_REASON,
        sequence,
        now,
        turnAssociation: turn.id === session.activeTurnId ? "current" : null,
      });
      sequence = closedTools.sequence;
      eventIds.push(...closedTools.events.map((event) => event.id));
    }
    const values: SessionEventInsertWithPayload[] = [];
    // Cancelled questions are mirrored into a live voice conversation, as Cancel does.
    const cancelledQuestionsBySequence = new Map<number, (typeof cancelledHumanInputs)[number]>();
    for (const update of retiredUpdates
      .filter((candidate) => candidate.sessionId === session.id)
      .sort((left, right) => left.id.localeCompare(right.id))) {
      values.push({
        accountId: session.accountId,
        workspaceId: input.workspaceId,
        sessionId: session.id,
        sequence: ++sequence,
        type: "system.update.cancelled",
        payload: { updateId: update.id, reason: SESSION_STOPPED_REASON },
        occurredAt: now,
      });
    }
    for (const turn of sessionCancelled) {
      if (turn.status === "queued") continue;
      const association =
        turn.id === session.activeTurnId ? { turnAssociation: "current" as const } : {};
      for (const request of cancelledHumanInputs
        .filter((candidate) => candidate.turnId === turn.id)
        .sort((left, right) => left.id.localeCompare(right.id))) {
        cancelledQuestionsBySequence.set(sequence + 1, request);
        values.push({
          accountId: session.accountId,
          workspaceId: input.workspaceId,
          sessionId: session.id,
          sequence: ++sequence,
          type: "user.humanInputResponse",
          turnId: turn.id,
          turnGeneration: turn.executionGeneration,
          ...association,
          payload: { requestId: request.id, response: { outcome: "cancelled" } },
          occurredAt: now,
        });
      }
      values.push({
        accountId: session.accountId,
        workspaceId: input.workspaceId,
        sessionId: session.id,
        sequence: ++sequence,
        type: "turn.cancelled",
        turnId: turn.id,
        turnGeneration: turn.executionGeneration,
        ...(input.replacedByNewerRun ? {} : association),
        payload: { reason: SESSION_STOPPED_REASON, operationId: reserved.receipt.id },
        occurredAt: now,
      });
      // A stopped reply that waited for capacity will not be answered later.
      const waitNotice = input.replacedByNewerRun
        ? null
        : capacityWaitNoticeWithdrawal(turn.metadata);
      if (waitNotice) {
        values.push({
          accountId: session.accountId,
          workspaceId: input.workspaceId,
          sessionId: session.id,
          sequence: ++sequence,
          ...waitNotice,
          occurredAt: now,
        });
      }
    }
    const queueVersion = Number(session.queueVersion) + 1;
    for (const { turn, operation } of sessionWithdrawnQueued) {
      values.push({
        accountId: session.accountId,
        workspaceId: input.workspaceId,
        sessionId: session.id,
        sequence: ++sequence,
        type: "session.queue.changed",
        turnId: turn.id,
        payload: {
          operation,
          queueVersion,
          turnId: turn.id,
          reason: SESSION_STOPPED_REASON,
          ...(operation === "edit" && restoredDrafts.has(turn.initiatorSubjectId ?? "")
            ? {
                draftRevision: Number(restoredDrafts.get(turn.initiatorSubjectId ?? "")!.revision),
              }
            : {}),
        },
        occurredAt: now,
      });
    }
    const goal = activeGoals.find((candidate) => candidate.sessionId === session.id);
    if (goal) {
      // Identical to a person pausing the goal: nothing resumes it by itself.
      const [paused] = await db
        .update(schema.sessionGoals)
        .set({
          status: "paused",
          version: goal.version + 1,
          updatedAt: now,
          ...SESSION_GOAL_SUPPRESSION_CLEARED,
          rationale: null,
          pausedReason: "api",
          continuationObservedRevision: goal.continuationWakeRevision,
        })
        .where(eq(schema.sessionGoals.id, goal.id))
        .returning();
      if (paused) {
        values.push({
          accountId: session.accountId,
          workspaceId: input.workspaceId,
          sessionId: session.id,
          sequence: ++sequence,
          type: "goal.paused",
          payload: {
            goalId: paused.id,
            actor: "api",
            reason: "api",
            autoContinuations: paused.autoContinuations,
            noProgressStreak: paused.noProgressStreak,
          },
          occurredAt: now,
        });
      }
    }
    // A stopped chat waits for nobody: withdraw its open connection cards,
    // as a finished goal does, so the chat and the inbox stop asking.
    for (const key of [...new Set(session.awaitingConnectionKeys ?? [])].sort()) {
      values.push({
        accountId: session.accountId,
        workspaceId: input.workspaceId,
        sessionId: session.id,
        sequence: ++sequence,
        type: "session.notification.withdrawn",
        payload: { key },
        occurredAt: now,
      });
    }
    const inserted = await insertEvents(values);
    for (const row of inserted) {
      const request = cancelledQuestionsBySequence.get(row.sequence);
      if (!request) continue;
      await mirrorSessionRealtimeContextInTransaction(db as unknown as Database, {
        accountId: session.accountId,
        workspaceId: input.workspaceId,
        sessionId: session.id,
        sourceKind: "human_input_response",
        sourceId: row.id,
        turnId: request.turnId,
        channel: null,
        text: renderRealtimeHumanInputResponseContext({
          requestId: request.id,
          questions: request.questions,
          response: { outcome: "cancelled" },
        }),
        payload: { requestId: request.id, outcome: "cancelled", sourceEventId: row.id },
        now,
      });
    }
    const queueChanged = sessionWithdrawnQueued.length > 0;
    await db
      .update(schema.sessions)
      .set({
        ...(settleIdle ? { status: "idle" as const, activeTurnId: null } : {}),
        ...(clearsAdmissionBlock ? { admissionBlock: null } : {}),
        ...(queueChanged ? { queueVersion, queueHeadPosition: 0, queueTailPosition: 0 } : {}),
        // A stopped chat waits for nobody.
        inputWaitTurnId: null,
        inputWaitUntil: null,
        inputWaitReason: null,
        inputWaitSetAt: null,
        // A compaction asked for before the Stop (/compact, the idle
        // checkpoint, or a model switch's rebuild) is part of the stopped
        // work: left set, it would start a maintenance turn once the
        // interrupted response settles. A /compact sent after the Stop still
        // runs, and the next turn on another model than Codex asks for the
        // rebuild again while the chat is still `remote_v2`.
        compactRequested: false,
        compactRequestTrigger: null,
        updatedAt: now,
      })
      .where(
        and(eq(schema.sessions.workspaceId, input.workspaceId), eq(schema.sessions.id, session.id)),
      );
    if (sessionLiveTurnId === null) {
      // A workflow parked on an approval, capacity or dispatch boundary
      // re-reads the settled turns and exits instead of waiting forever.
      await registerSessionWorkflowWakeInTransaction(db, {
        accountId: session.accountId,
        workspaceId: input.workspaceId,
        sessionId: session.id,
        temporalWorkflowId: session.temporalWorkflowId ?? `session-${session.id}`,
        reason: "session_stop_settled",
        controlRequested: true,
      });
      wakeCount += 1;
    }
    affectedSessionEvents.push({ sessionId: session.id, eventIds });
  }
  wakeCount += await registerInterruptionWakes(db, {
    operationId: reserved.receipt.id,
    reason: "session_stop_interruption",
  });
  const parentSession = parentSessionId
    ? (locks.sessions.find((session) => session.id === parentSessionId) ?? null)
    : null;
  await enqueueCancelledChildRequiresActionResolvedOutboxInTransaction(db, {
    workspaceId: input.workspaceId,
    rootSession,
    parentSession,
    cancelledHumanInputs,
  });
  await db.insert(schema.auditEvents).values(
    withLosslessContentWriteVersion(
      {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        subjectId: actor,
        action: "session.control.stop",
        targetType: "session",
        targetId: input.sessionId,
        metadata: {
          operationId: reserved.receipt.id,
          interruptionCount,
          cancelledTurnCount: cancelledTurnIds.length,
          restoredPromptCount: restoredTurns.length,
          pausedGoalCount: activeGoals.length,
          backgroundCommandCount,
          ...(caller
            ? {
                callerSessionId: caller.sessionId,
                callerTurnId: caller.turnId,
                callerAttemptId: caller.attemptId,
                callerExecutionGeneration: caller.executionGeneration,
              }
            : {}),
        },
      },
      "metadata",
      "metadataCodecVersion",
    ),
  );
  const receipt = await updateSessionCommandReceiptResult(db, reserved.receipt.id, {
    result: {
      outcome: "changed",
      eventId: rootMarkerId,
      interruptionCount,
      backgroundCommandCount,
      wakeCount,
      cancelledTurnCount: cancelledTurnIds.length,
      restoredPromptCount: restoredTurns.length,
      affectedSessionEvents,
    },
  });
  return {
    receipt,
    control: await evaluateSessionControl(db, input.workspaceId, input.sessionId, {
      workspaceControl: workspace,
    }),
    sessionControlEventId: rootMarkerId,
    workspaceControlEventId: null,
    interruptionCount,
    backgroundCommandCount,
    wakeCount,
    cancelledSessionCount: 0,
    cancelledTurnCount: cancelledTurnIds.length,
    affectedSessionEvents,
    workflowWake: await pendingSessionControlWorkflowWake(
      db,
      input.workspaceId,
      input.sessionId,
      wakeCount,
    ),
    outcome: "changed",
    replay: false,
  };
}
