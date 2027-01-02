import { childPausedClassification } from "@opengeni/contracts";
import { and, eq, inArray, sql } from "drizzle-orm";
import * as schema from "../schema";
import {
  boundedChildPausedReason,
  childLifecycleNoticesEnabled,
  childPausedDedupeKey,
  childPausedSummary,
  childRequiresActionDedupeKey,
  childRequiresActionResolvedDedupeKey,
  childRequiresActionResolvedSummary,
} from "../child-lifecycle-notices";
import {
  type ChildRequiresActionRoute,
  childTurnLimitTx,
  childRequiresActionRouteTx,
  parentOutboxAuthorityTx,
  recordedChildNoticeTargetTx,
} from "../child-outbox-authority";
import type { Database, SessionActivityDatabase } from "../database";
import { withLosslessContentWriteVersion } from "../lossless-json";
import { withBoundSessionEventPayloads } from "../session-event-write-bounds";
import {
  mirrorSessionRealtimeContextInTransaction,
  renderRealtimeHumanInputResponseContext,
} from "../session-realtime-mirror";
import { closePendingSessionToolCallsInTransaction } from "../session-tool-call-settlement";
import { copySubscriptionAuthorityCompatInTransaction } from "../subscription-core-acceptance-authority";
import { deleteSubscriptionCoreWaitersForTurns } from "../subscription-core/waiters";
import { SessionControlConflictError, SessionControlInvariantError } from "./errors";
import { SESSION_ANCESTRY_LIMIT, type SessionEventInsertWithPayload } from "./types";
import { type SequencedSessionRow, lockSessionEventWriteRows } from "./write-lock";
import { inStates } from "../sql-states";

export async function loadSessionSubtreeIds(
  db: Database,
  workspaceId: string,
  rootSessionId: string,
): Promise<{ sessionIds: string[]; rootParentSessionId: string | null }> {
  const rows: Array<{
    id: string;
    rootParentSessionId: string | null;
    depth: number | string;
    cycle: boolean;
  }> = await db.execute(sql`
    with recursive subtree(id, root_parent_session_id, depth, path, cycle) as (
      select session.id, session.parent_session_id, 0::integer, array[session.id]::uuid[], false
      from ${schema.sessions} session
      where session.workspace_id = ${workspaceId} and session.id = ${rootSessionId}
      union all
      select child.id, parent.root_parent_session_id, parent.depth + 1,
             parent.path || child.id, child.id = any(parent.path)
      from subtree parent
      join ${schema.sessions} child
        on child.workspace_id = ${workspaceId} and child.parent_session_id = parent.id
      where parent.depth < ${SESSION_ANCESTRY_LIMIT} and not parent.cycle
    )
    select id, root_parent_session_id as "rootParentSessionId", depth, cycle
    from subtree
    order by id
  `);
  if (rows.length === 0) {
    throw new SessionControlInvariantError(`Session ${rootSessionId} does not exist`);
  }
  if (rows.some((row) => row.cycle || Number(row.depth) >= SESSION_ANCESTRY_LIMIT)) {
    throw new SessionControlInvariantError(`Session ${rootSessionId} subtree is invalid`);
  }
  return {
    sessionIds: rows.map((row) => row.id),
    rootParentSessionId: rows[0]?.rootParentSessionId ?? null,
  };
}

const TERMINAL_CANCELLATION_LIVE_TURN_STATUSES = [
  "queued",
  "running",
  "requires_action",
  "recovering",
  "waiting_capacity",
];

export async function loadCancellationTurnIds(
  db: Database,
  workspaceId: string,
  sessionIds: string[],
): Promise<string[]> {
  const rows = await db
    .select({ id: schema.sessionTurns.id })
    .from(schema.sessionTurns)
    .where(
      and(
        eq(schema.sessionTurns.workspaceId, workspaceId),
        inArray(schema.sessionTurns.sessionId, sessionIds),
        inArray(schema.sessionTurns.status, TERMINAL_CANCELLATION_LIVE_TURN_STATUSES),
      ),
    )
    .orderBy(schema.sessionTurns.id);
  return rows.map((row) => row.id);
}

/**
 * The sessions whose active turn waits for subscription capacity: among
 * `sessionIds`, or across the whole workspace when it is null.
 */
export async function loadCapacityWaitingTurns(
  db: Database,
  workspaceId: string,
  sessionIds: string[] | null,
): Promise<Array<{ sessionId: string; turnId: string }>> {
  if (sessionIds !== null && sessionIds.length === 0) return [];
  const rows = await db
    .select({ sessionId: schema.sessions.id, turnId: schema.sessionTurns.id })
    .from(schema.sessions)
    .innerJoin(
      schema.sessionTurns,
      and(
        eq(schema.sessionTurns.workspaceId, schema.sessions.workspaceId),
        eq(schema.sessionTurns.id, schema.sessions.activeTurnId),
      ),
    )
    .where(
      and(
        eq(schema.sessions.workspaceId, workspaceId),
        sessionIds === null ? undefined : inArray(schema.sessions.id, sessionIds),
        eq(schema.sessions.status, "waiting_capacity"),
        eq(schema.sessionTurns.status, "waiting_capacity"),
      ),
    )
    .orderBy(schema.sessions.id);
  return rows;
}

/**
 * The one control-plane child -> parent outbox insert (terminal cancellation,
 * direct Pause, and cancelled human-input resolutions). The caller holds the
 * canonical prefix with the child and its parent locked UUID-ordered; the
 * causal parent-turn personal delegation snapshot is copied verbatim.
 */
async function insertChildOutboxRowInTransaction(
  db: Database,
  input: {
    workspaceId: string;
    childSession: typeof schema.sessions.$inferSelect;
    parentSession: typeof schema.sessions.$inferSelect | null;
    dedupeKey: string;
    kind: "child_terminal_result" | "child_paused" | "child_requires_action_resolved";
    classification: "info" | "action_required";
    summary: string;
    payload: Record<string, unknown> & { type: string };
    lineage?: Record<string, unknown>;
    /** A resolution follows its question to the ancestor that received it. */
    route?: ChildRequiresActionRoute;
  },
): Promise<void> {
  const parentSessionId = input.childSession.parentSessionId;
  if (!parentSessionId) return;
  if (!input.parentSession || input.parentSession.id !== parentSessionId) {
    throw new SessionControlInvariantError(
      `Parent session ${parentSessionId} was not locked with child ${input.childSession.id}`,
    );
  }
  if (input.parentSession.status === "cancelled") return;
  if (input.payload.type !== input.kind) {
    throw new SessionControlInvariantError(
      `Child outbox ${input.kind} payload discriminator mismatch`,
    );
  }
  const targetSessionId = input.route?.targetSessionId ?? parentSessionId;
  const authority = await parentOutboxAuthorityTx(db, input.workspaceId, {
    ...(input.route?.via ?? input.childSession),
    parentSessionId: targetSessionId,
  });
  const routeLineage =
    targetSessionId !== parentSessionId ? { childSessionId: input.childSession.id } : {};
  const limit = await childTurnLimitTx(
    db,
    input.workspaceId,
    input.childSession,
    input.lineage?.turnId,
  );
  const inserted = await db
    .insert(schema.sessionSystemUpdateOutbox)
    .values(
      withLosslessContentWriteVersion(
        withLosslessContentWriteVersion(
          {
            accountId: input.childSession.accountId,
            workspaceId: input.workspaceId,
            sourceSessionId: input.childSession.id,
            targetSessionId,
            dedupeKey: input.dedupeKey,
            kind: input.kind,
            classification: input.classification,
            sourceId: input.childSession.id,
            summary: input.summary,
            payload: input.payload,
            ...authority,
            lineage: {
              ...authority.lineage,
              ...routeLineage,
              ...(input.lineage ?? {}),
              ...limit,
            },
          },
          "summary",
          "summaryCodecVersion",
        ),
        "payload",
        "payloadCodecVersion",
      ),
    )
    .onConflictDoNothing({
      target: [
        schema.sessionSystemUpdateOutbox.workspaceId,
        schema.sessionSystemUpdateOutbox.dedupeKey,
      ],
    })
    .returning({ id: schema.sessionSystemUpdateOutbox.id });
  await copySubscriptionAuthorityCompatInTransaction(
    db,
    inserted.map((row) => ({
      kind: "session_system_update_outbox" as const,
      workspaceId: input.workspaceId,
      id: row.id,
    })),
  );
}

async function enqueueCancelledChildOutboxInTransaction(
  db: Database,
  input: {
    workspaceId: string;
    rootSession: typeof schema.sessions.$inferSelect;
    parentSession: typeof schema.sessions.$inferSelect | null;
  },
): Promise<void> {
  await insertChildOutboxRowInTransaction(db, {
    workspaceId: input.workspaceId,
    childSession: input.rootSession,
    parentSession: input.parentSession,
    dedupeKey: `child-completion:${input.rootSession.id}:cancelled`,
    kind: "child_terminal_result",
    classification: "info",
    summary: "Child session was terminally cancelled.",
    payload: {
      type: "child_terminal_result",
      childSessionId: input.rootSession.id,
      status: "cancelled",
    },
  });
}

/** child_paused notice for a direct Pause of a child; gated by the rollout flag. */
export async function enqueueChildPausedOutboxInTransaction(
  db: Database,
  input: {
    workspaceId: string;
    childSession: typeof schema.sessions.$inferSelect;
    parentSession: typeof schema.sessions.$inferSelect;
    operationId: string;
    actorKind: "human" | "api" | "agent";
    reason: string | null;
  },
): Promise<void> {
  if (!childLifecycleNoticesEnabled()) return;
  const payload = {
    type: "child_paused" as const,
    childSessionId: input.childSession.id,
    operationId: input.operationId,
    actorKind: input.actorKind,
    reason: boundedChildPausedReason(input.reason),
  };
  await insertChildOutboxRowInTransaction(db, {
    workspaceId: input.workspaceId,
    childSession: input.childSession,
    parentSession: input.parentSession,
    dedupeKey: childPausedDedupeKey({
      childSessionId: input.childSession.id,
      receiptId: input.operationId,
    }),
    kind: "child_paused",
    classification: childPausedClassification(input.actorKind),
    summary: childPausedSummary(input.childSession.id, payload),
    payload,
  });
}

/**
 * Terminal cancellation of the selected root's pending human-input rows: each
 * becomes one child_requires_action_resolved notice for the surviving parent
 * so its pending child_requires_action can be superseded. Cancelled
 * descendants do not notify parents inside the same terminal subtree.
 */
export async function enqueueCancelledChildRequiresActionResolvedOutboxInTransaction(
  db: Database,
  input: {
    workspaceId: string;
    rootSession: typeof schema.sessions.$inferSelect;
    parentSession: typeof schema.sessions.$inferSelect | null;
    cancelledHumanInputs: ReadonlyArray<{
      id: string;
      sessionId: string;
      turnId: string;
      turnGeneration: number;
    }>;
  },
): Promise<void> {
  if (!childLifecycleNoticesEnabled() || !input.parentSession) return;
  for (const humanInput of input.cancelledHumanInputs) {
    if (humanInput.sessionId !== input.rootSession.id) continue;
    const payload = {
      type: "child_requires_action_resolved" as const,
      childSessionId: input.rootSession.id,
      childTurnId: humanInput.turnId,
      childTurnGeneration: humanInput.turnGeneration,
      requestId: humanInput.id,
      approvalId: null,
      outcome: "cancelled" as const,
      respondedByKind: "system" as const,
    };
    const parentSessionId = input.rootSession.parentSessionId;
    const recordedTarget = parentSessionId
      ? await recordedChildNoticeTargetTx(
          db,
          input.workspaceId,
          childRequiresActionDedupeKey({
            childSessionId: input.rootSession.id,
            turnId: humanInput.turnId,
            turnGeneration: humanInput.turnGeneration,
          }),
        )
      : null;
    const route =
      parentSessionId && recordedTarget && recordedTarget !== parentSessionId
        ? await childRequiresActionRouteTx(
            db,
            input.workspaceId,
            { ...input.rootSession, parentSessionId },
            recordedTarget,
          )
        : undefined;
    await insertChildOutboxRowInTransaction(db, {
      workspaceId: input.workspaceId,
      childSession: input.rootSession,
      parentSession: input.parentSession,
      dedupeKey: childRequiresActionResolvedDedupeKey({
        childSessionId: input.rootSession.id,
        turnId: humanInput.turnId,
        turnGeneration: humanInput.turnGeneration,
        requestId: humanInput.id,
        approvalId: null,
      }),
      kind: "child_requires_action_resolved",
      classification: "info",
      summary: childRequiresActionResolvedSummary(input.rootSession.id, payload),
      payload,
      lineage: { turnId: humanInput.turnId },
      ...(route ? { route } : {}),
    });
  }
}

export async function assertSessionBranchIsNotCancelled(
  db: Database,
  workspaceId: string,
  sessionId: string,
): Promise<void> {
  const rows = await db.execute<{
    cancelled: boolean;
    invalid: boolean;
  }>(sql`
    with recursive ancestry(id, parent_id, status, depth, path, cycle) as (
      select session.id, session.parent_session_id, session.status, 0::integer,
             array[session.id]::uuid[], false
      from ${schema.sessions} session
      where session.workspace_id = ${workspaceId} and session.id = ${sessionId}
      union all
      select parent.id, parent.parent_session_id, parent.status, child.depth + 1,
             child.path || parent.id, parent.id = any(child.path)
      from ancestry child
      join ${schema.sessions} parent
        on parent.workspace_id = ${workspaceId} and parent.id = child.parent_id
      where child.depth < ${SESSION_ANCESTRY_LIMIT} and not child.cycle
    )
    select
      coalesce(bool_or(status = 'cancelled'), false) as cancelled,
      count(*) = 0 or coalesce(bool_or(cycle), false)
        or coalesce(max(depth), 0) >= ${SESSION_ANCESTRY_LIMIT} as invalid
    from ancestry
  `);
  if (rows[0]?.invalid) {
    throw new SessionControlInvariantError(`Session ${sessionId} ancestry is invalid`);
  }
  if (rows[0]?.cancelled) {
    throw new SessionControlConflictError("Cancelled session subtree cannot accept work");
  }
}

export async function cancelSessionSubtreeInTransaction(
  db: SessionActivityDatabase,
  input: {
    accountId: string;
    workspaceId: string;
    rootSessionId: string;
    sessionIds: string[];
    lockedSessions: Array<SequencedSessionRow>;
    candidateTurnIds: string[];
    lockedTurns: Array<typeof schema.sessionTurns.$inferSelect>;
    actor: string;
    reason: string | null;
    operationId: string;
    rootControlEventId: string;
  },
): Promise<{
  cancelledSessionCount: number;
  cancelledTurnCount: number;
  affectedSessionEvents: Array<{ sessionId: string; eventIds: string[] }>;
}> {
  const candidateTurnIdSet = new Set(input.candidateTurnIds);
  const candidateTurns = input.lockedTurns.filter((turn) => candidateTurnIdSet.has(turn.id));
  if (candidateTurns.length !== candidateTurnIdSet.size) {
    throw new SessionControlInvariantError("Cancellation candidate turns changed while locking");
  }
  // The outer command acquired every session and candidate turn in one UUID-
  // sorted call before the actor attempt. Repeat only those already-held locks
  // so this event-writing suffix retains a directly auditable lock contract;
  // this call must never discover or acquire a new row.
  const suffixLocks = await lockSessionEventWriteRows(db, {
    workspaceId: input.workspaceId,
    controlLock: "already_locked",
    workspaceLock: "already_locked",
    sessionIds: input.lockedSessions.map((session) => session.id),
    turnIds: input.candidateTurnIds,
  });
  if (
    suffixLocks.sessions.length !== input.lockedSessions.length ||
    suffixLocks.turns.length !== candidateTurnIdSet.size
  ) {
    throw new SessionControlInvariantError("Cancellation rows changed under canonical locks");
  }
  const sessionIdSet = new Set(input.sessionIds);
  const rootSession = input.lockedSessions.find((session) => session.id === input.rootSessionId);
  if (!rootSession) {
    throw new SessionControlInvariantError(
      `Cancellation root ${input.rootSessionId} was not locked with its subtree`,
    );
  }
  const rootParentSession = rootSession.parentSessionId
    ? (input.lockedSessions.find((session) => session.id === rootSession.parentSessionId) ?? null)
    : null;
  const candidateTurnById = new Map(candidateTurns.map((turn) => [turn.id, turn]));
  const liveTurnIds = new Set(
    input.lockedSessions
      .filter((session) => session.activeTurnId !== null)
      .flatMap((session) => {
        const turn = session.activeTurnId ? candidateTurnById.get(session.activeTurnId) : undefined;
        if (turn?.activeAttemptId === null) return [];
        return turn ? [turn.id] : [];
      }),
  );
  const immediatelyCancelledTurns = candidateTurns.filter((turn) => !liveTurnIds.has(turn.id));
  const cancelledTurnsBySession = new Map<string, typeof immediatelyCancelledTurns>();
  for (const turn of immediatelyCancelledTurns) {
    const turns = cancelledTurnsBySession.get(turn.sessionId);
    if (turns) turns.push(turn);
    else cancelledTurnsBySession.set(turn.sessionId, [turn]);
  }
  const immediatelyCancelledTurnIds = immediatelyCancelledTurns.map((turn) => turn.id);
  const now = new Date();
  let cancelledHumanInputs: Array<{
    id: string;
    sessionId: string;
    turnId: string;
    turnGeneration: number;
    questions: (typeof schema.sessionHumanInputRequests.$inferSelect)["questions"];
  }> = [];
  if (immediatelyCancelledTurnIds.length > 0) {
    await db
      .update(schema.sessionTurns)
      .set({
        status: "cancelled",
        activeAttemptId: null,
        cancelledBy: input.actor,
        cancelReason: input.reason ?? "session_cancelled",
        version: sql`${schema.sessionTurns.version} + 1`,
        finishedAt: now,
        updatedAt: now,
      })
      .where(inArray(schema.sessionTurns.id, immediatelyCancelledTurnIds));
    cancelledHumanInputs = await db
      .update(schema.sessionHumanInputRequests)
      .set({
        status: "cancelled",
        response: { outcome: "cancelled" },
        respondedBy: input.actor,
        respondedAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(schema.sessionHumanInputRequests.workspaceId, input.workspaceId),
          inArray(schema.sessionHumanInputRequests.turnId, immediatelyCancelledTurnIds),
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
    // A core waiter (of whichever provider) exists only while its turn
    // waits; cancelling the turn removes it (and its pending wake
    // deliveries) in the same commit.
    await deleteSubscriptionCoreWaitersForTurns(db, null, {
      workspaceId: input.workspaceId,
      turnIds: immediatelyCancelledTurnIds,
    });
  }
  const cancelledSystemUpdates = await db
    .update(schema.sessionSystemUpdates)
    .set({ state: "cancelled" })
    .where(
      and(
        eq(schema.sessionSystemUpdates.workspaceId, input.workspaceId),
        inArray(schema.sessionSystemUpdates.sessionId, input.sessionIds),
        eq(schema.sessionSystemUpdates.state, "pending"),
      ),
    )
    .returning({
      id: schema.sessionSystemUpdates.id,
      sessionId: schema.sessionSystemUpdates.sessionId,
    });
  const humanInputsByTurn = new Map<string, typeof cancelledHumanInputs>();
  for (const humanInput of cancelledHumanInputs) {
    const inputs = humanInputsByTurn.get(humanInput.turnId);
    if (inputs) inputs.push(humanInput);
    else humanInputsByTurn.set(humanInput.turnId, [humanInput]);
  }
  const systemUpdatesBySession = new Map<string, typeof cancelledSystemUpdates>();
  for (const update of cancelledSystemUpdates) {
    const updates = systemUpdatesBySession.get(update.sessionId);
    if (updates) updates.push(update);
    else systemUpdatesBySession.set(update.sessionId, [update]);
  }

  const affectedSessionEvents: Array<{
    sessionId: string;
    eventIds: string[];
  }> = [];
  for (const session of input.lockedSessions) {
    if (!sessionIdSet.has(session.id)) continue;
    let sequence = session.lastSequence + (session.id === input.rootSessionId ? 1 : 0);
    const cancelledTurns = cancelledTurnsBySession.get(session.id) ?? [];
    const preinsertedEvents: Array<{ id: string; sequence: number }> = [];
    // Closing a turn's pending tool calls inserts its events right away, so
    // it comes before every event batched below: the cursor accepts only
    // inserts that continue it exactly.
    for (const turn of cancelledTurns) {
      const closedTools = await closePendingSessionToolCallsInTransaction(db, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: session.id,
        turnId: turn.id,
        reason: "session_cancelled",
        sequence,
        now,
      });
      sequence = closedTools.sequence;
      preinsertedEvents.push(
        ...closedTools.events.map((event) => ({
          id: event.id,
          sequence: event.sequence,
        })),
      );
    }
    const eventValues: SessionEventInsertWithPayload[] = [];
    for (const update of (systemUpdatesBySession.get(session.id) ?? []).sort((left, right) =>
      left.id.localeCompare(right.id),
    )) {
      eventValues.push({
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: session.id,
        sequence: ++sequence,
        type: "system.update.cancelled",
        payload: { updateId: update.id, reason: "session_cancelled" },
        occurredAt: now,
      });
    }
    for (const turn of cancelledTurns) {
      for (const humanInput of (humanInputsByTurn.get(turn.id) ?? []).sort((left, right) =>
        left.id.localeCompare(right.id),
      )) {
        eventValues.push({
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sessionId: session.id,
          sequence: ++sequence,
          type: "user.humanInputResponse",
          turnId: turn.id,
          turnGeneration: turn.executionGeneration,
          ...(turn.id === session.activeTurnId ? { turnAssociation: "current" as const } : {}),
          payload: {
            requestId: humanInput.id,
            response: { outcome: "cancelled" },
          },
          occurredAt: now,
        });
      }
      eventValues.push({
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: session.id,
        sequence: ++sequence,
        type: "turn.cancelled",
        turnId: turn.id,
        turnGeneration: turn.executionGeneration,
        ...(turn.id === session.activeTurnId ? { turnAssociation: "current" as const } : {}),
        payload: {
          reason: input.reason ?? "session_cancelled",
          operationId: input.operationId,
        },
        occurredAt: now,
      });
    }
    if (session.status !== "cancelled") {
      eventValues.push({
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: session.id,
        sequence: ++sequence,
        type: "session.status.changed",
        payload: {
          status: "cancelled",
          reason: input.reason ?? "session_cancelled",
          operationId: input.operationId,
        },
        occurredAt: now,
      });
    }
    const inserted =
      eventValues.length > 0
        ? await db
            .insert(schema.sessionEvents)
            .values(
              withLosslessContentWriteVersion(
                withBoundSessionEventPayloads(eventValues),
                "payload",
                "payloadCodecVersion",
              ),
            )
            .returning({
              id: schema.sessionEvents.id,
              sequence: schema.sessionEvents.sequence,
              type: schema.sessionEvents.type,
              turnId: schema.sessionEvents.turnId,
              payload: schema.sessionEvents.payload,
            })
        : [];
    const cancelledHumanInputsById = new Map(
      cancelledHumanInputs
        .filter((request) => request.sessionId === session.id)
        .map((request) => [request.id, request]),
    );
    for (const event of inserted) {
      if (event.type !== "user.humanInputResponse") continue;
      const payload = event.payload as { requestId?: unknown };
      const request =
        typeof payload.requestId === "string"
          ? cancelledHumanInputsById.get(payload.requestId)
          : null;
      if (!request) continue;
      await mirrorSessionRealtimeContextInTransaction(db, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: session.id,
        sourceKind: "human_input_response",
        sourceId: event.id,
        turnId: event.turnId,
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
    const liveTurnId =
      session.activeTurnId && liveTurnIds.has(session.activeTurnId) ? session.activeTurnId : null;
    await db
      .update(schema.sessions)
      .set({
        status: "cancelled",
        activeTurnId: liveTurnId,
        queueVersion: sql`${schema.sessions.queueVersion} + 1`,
        queueHeadPosition: 0,
        queueTailPosition: 0,
        // A cancelled chat has no turn left to wake: its input wait ends with
        // it, so it no longer counts as waiting (nor keeps it from storage).
        inputWaitTurnId: null,
        inputWaitUntil: null,
        inputWaitReason: null,
        inputWaitSetAt: null,
        updatedAt: now,
      })
      .where(
        and(eq(schema.sessions.workspaceId, input.workspaceId), eq(schema.sessions.id, session.id)),
      );
    const eventIds = [...preinsertedEvents, ...inserted]
      .sort((left, right) => left.sequence - right.sequence)
      .map((event) => event.id);
    if (session.id === input.rootSessionId) eventIds.unshift(input.rootControlEventId);
    if (eventIds.length > 0) affectedSessionEvents.push({ sessionId: session.id, eventIds });
  }
  await enqueueCancelledChildRequiresActionResolvedOutboxInTransaction(db, {
    workspaceId: input.workspaceId,
    rootSession,
    parentSession: rootParentSession,
    cancelledHumanInputs,
  });
  await enqueueCancelledChildOutboxInTransaction(db, {
    workspaceId: input.workspaceId,
    rootSession,
    parentSession: rootParentSession,
  });
  return {
    cancelledSessionCount: input.sessionIds.length,
    cancelledTurnCount: candidateTurns.length,
    affectedSessionEvents,
  };
}
