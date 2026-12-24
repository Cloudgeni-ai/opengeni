import type { SessionEvent } from "@opengeni/contracts";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import * as schema from "../schema";
import {
  type Database,
  type SessionActivityDatabase,
  retrySessionActivityRls,
  withRlsContext,
} from "../database";
import { settleExitedWorkerAdmissions } from "../exited-worker-admissions";
import { withLosslessContentWriteVersion } from "../lossless-json";
import { enrollRetainedCommandContainment } from "../sandbox/command-containment";
import { sessionAttemptPendingWritersSql } from "../session-attempt-writers";
import { type SequencedSessionRow, lockSessionEventWriteRows } from "../session-control/write-lock";
import { SessionControlInvariantError } from "../session-control/errors";
import { type SessionTurnAttemptOutcome } from "../session-control/command-receipts";
import { evaluateSessionControl } from "../session-control/effective-control";
import { mapEvent } from "./event-rows";
import {
  type SessionAttemptActivityRef,
  isRecoverableRecoveryOutcome,
  peekSessionWork,
} from "./work-peek";
import {
  type SessionWorkflowWake,
  enqueueSessionWorkflowWakeInTransaction,
} from "./workflow-wakes";

export type SessionAttemptInterruptionSettlement = {
  action: "paused" | "continue" | "stale";
  events: SessionEvent[];
  attemptId: string;
  turnId: string | null;
  outcome: SessionTurnAttemptOutcome | null;
};

/**
 * Acknowledge that the exact cancelled attempt reached its final quiescence
 * boundary: after this transaction it has no inference, user-visible output,
 * or workspace-persistence authority. Fenced/idempotent cleanup and telemetry
 * may still finish. This may race the workflow's logical settlement transaction
 * in either order; both use the canonical control -> workspace -> session ->
 * exact turn -> exact attempt lock order and require the durable interruption.
 * Temporal activity cancellation/terminalization is transport state only. The
 * workflow admits a replacement from this durable receipt, never from the
 * activity promise. The same boundary also applies when the activity itself
 * durably requested same-turn recovery (for example during a worker rollout):
 * that recovery event is the logical settlement cause in place of a
 * Pause/Steer interruption row.
 */
export type MarkSessionAttemptQuiescedInput = {
  accountId?: string;
  workspaceId: string;
  sessionId: string;
  attemptId: string;
  temporalWorkflowId: string;
  /** When supplied, both values bind an activity-owned recovery proof to the
   * exact persisted Temporal dispatch. Legacy v1 replay callers omit them. */
  temporalWorkflowRunId?: string;
  temporalActivityId?: string;
  /** The dying activity also reaches this boundary for non-control ownership
   * fences. It may no-op when no Pause/Steer interruption exists; replacement
   * admission remains strict because only a durable interruption needs this
   * receipt. */
  allowUninterrupted?: boolean;
};

export type SessionAttemptQuiescenceCommit = {
  events: SessionEvent[];
  /** The exact still-undelivered outbox fact created by this commit, or found
   * on an idempotent replay after a post-commit caller failure. Postgres remains
   * the durable fallback; callers may deliver this fact immediately. */
  workflowWake: SessionWorkflowWake | null;
};

/** Call only after canonical session/turn/attempt locks and proof eligibility. */
export async function recordSessionAttemptQuiescenceInTransaction(
  db: SessionActivityDatabase,
  session: Pick<
    SequencedSessionRow,
    "id" | "accountId" | "workspaceId" | "lastSequence" | "queueVersion"
  >,
  attempt: Pick<
    typeof schema.sessionTurnAttempts.$inferSelect,
    "id" | "turnId" | "executionGeneration"
  >,
  now: Date,
): Promise<SessionEvent> {
  const queueVersion = session.queueVersion + 1;
  const [marked] = await db
    .update(schema.sessionTurnAttempts)
    .set({ quiescedAt: now, updatedAt: now })
    .where(
      and(
        eq(schema.sessionTurnAttempts.accountId, session.accountId),
        eq(schema.sessionTurnAttempts.workspaceId, session.workspaceId),
        eq(schema.sessionTurnAttempts.sessionId, session.id),
        eq(schema.sessionTurnAttempts.turnId, attempt.turnId),
        eq(schema.sessionTurnAttempts.executionGeneration, attempt.executionGeneration),
        eq(schema.sessionTurnAttempts.id, attempt.id),
        isNull(schema.sessionTurnAttempts.quiescedAt),
      ),
    )
    .returning({ id: schema.sessionTurnAttempts.id });
  if (!marked) throw new SessionControlInvariantError(`Attempt ${attempt.id} quiescence CAS lost`);
  const [event] = await db
    .insert(schema.sessionEvents)
    .values(
      withLosslessContentWriteVersion(
        {
          accountId: session.accountId,
          workspaceId: session.workspaceId,
          sessionId: session.id,
          sequence: session.lastSequence + 1,
          type: "session.queue.changed",
          payload: { operation: "attempt_quiesced", attemptId: attempt.id, queueVersion },
          clientEventId: `opengeni:attempt-quiesced:${attempt.id}`,
          turnId: attempt.turnId,
          turnGeneration: attempt.executionGeneration,
          turnAttemptId: attempt.id,
          turnAssociation: null,
          occurredAt: now,
        },
        "payload",
        "payloadCodecVersion",
      ),
    )
    .returning();
  if (!event) throw new Error("Attempt-quiesced queue event was not inserted");
  await db
    .update(schema.sessions)
    .set({ queueVersion, updatedAt: now })
    .where(
      and(eq(schema.sessions.workspaceId, session.workspaceId), eq(schema.sessions.id, session.id)),
    );
  return mapEvent(event);
}

export async function commitSessionAttemptQuiescence(
  db: Database,
  input: MarkSessionAttemptQuiescedInput,
): Promise<SessionAttemptQuiescenceCommit> {
  const persistence = {
    stage: "session_attempts.mark_quiesced",
    eventTypes: ["session.queue.changed"],
    maxAttempts: 3,
  };
  return await retrySessionActivityRls(db, input.workspaceId, persistence, async (scopedDb) => {
    const prefix = await lockSessionEventWriteRows(scopedDb, {
      workspaceId: input.workspaceId,
      controlLock: "share",
      sessionIds: [],
    });
    // The attempt's turn identity is immutable. Read it only to discover the
    // exact suffix, then lock and revalidate every ownership edge below.
    const [attemptPreview] = await scopedDb
      .select({ turnId: schema.sessionTurnAttempts.turnId })
      .from(schema.sessionTurnAttempts)
      .where(
        and(
          eq(schema.sessionTurnAttempts.workspaceId, input.workspaceId),
          eq(schema.sessionTurnAttempts.id, input.attemptId),
        ),
      )
      .limit(1);
    const locks = await lockSessionEventWriteRows(scopedDb, {
      workspaceId: input.workspaceId,
      controlLock: "already_locked",
      workspaceLock: "already_locked",
      sessionIds: [input.sessionId],
      turnIds: attemptPreview ? [attemptPreview.turnId] : [],
      attemptIds: attemptPreview ? [input.attemptId] : [],
    });
    const session = locks.sessions[0];
    const turn = locks.turns[0];
    const attempt = locks.attempts[0];
    // Revalidate immutable ownership only. Control settlement may already have
    // advanced the session/turn workflow identity or turn generation while the
    // exact predecessor attempt is still acknowledging physical quiescence.
    if (
      !session ||
      !turn ||
      !attempt ||
      turn.accountId !== session.accountId ||
      turn.sessionId !== session.id ||
      attempt.accountId !== session.accountId ||
      (input.accountId !== undefined && attempt.accountId !== input.accountId) ||
      attempt.sessionId !== session.id ||
      attempt.turnId !== turn.id ||
      attempt.temporalWorkflowId !== input.temporalWorkflowId ||
      (input.temporalWorkflowRunId !== undefined &&
        attempt.temporalWorkflowRunId !== input.temporalWorkflowRunId) ||
      (input.temporalActivityId !== undefined &&
        attempt.temporalActivityId !== input.temporalActivityId) ||
      (input.temporalWorkflowRunId === undefined) !== (input.temporalActivityId === undefined)
    ) {
      throw new SessionControlInvariantError(
        `Attempt ${input.attemptId} cannot acknowledge quiescence without its session ownership`,
      );
    }
    const [interruption] = attempt
      ? await scopedDb
          .select({
            id: schema.sessionAttemptInterruptions.id,
            state: schema.sessionAttemptInterruptions.state,
          })
          .from(schema.sessionAttemptInterruptions)
          .where(
            and(
              eq(schema.sessionAttemptInterruptions.workspaceId, input.workspaceId),
              eq(schema.sessionAttemptInterruptions.sessionId, input.sessionId),
              eq(schema.sessionAttemptInterruptions.attemptId, input.attemptId),
            ),
          )
          .orderBy(asc(schema.sessionAttemptInterruptions.requestedAt))
          .limit(1)
      : [];
    const [recoveryRequest] =
      attempt && !interruption
        ? await scopedDb
            .select({ id: schema.sessionEvents.id })
            .from(schema.sessionEvents)
            .where(
              and(
                eq(schema.sessionEvents.accountId, attempt.accountId),
                eq(schema.sessionEvents.workspaceId, input.workspaceId),
                eq(schema.sessionEvents.sessionId, input.sessionId),
                eq(schema.sessionEvents.turnId, attempt.turnId),
                eq(schema.sessionEvents.turnAttemptId, input.attemptId),
                eq(schema.sessionEvents.type, "turn.recovery.requested"),
              ),
            )
            .limit(1)
        : [];
    const recoveryQuiescence =
      !interruption &&
      recoveryRequest !== undefined &&
      attempt.state === "closed" &&
      isRecoverableRecoveryOutcome(attempt.outcome);
    if (!interruption && !recoveryQuiescence) {
      if (input.allowUninterrupted) return { events: [], workflowWake: null };
      throw new SessionControlInvariantError(
        `Attempt ${input.attemptId} cannot acknowledge quiescence without its interruption or recovery request`,
      );
    }
    const liveQuiescence =
      interruption !== undefined &&
      (attempt.state === "claimed" || attempt.state === "running") &&
      (interruption.state === "pending" ||
        interruption.state === "delivered" ||
        interruption.state === "acknowledged");
    const settledQuiescence =
      recoveryQuiescence ||
      (interruption !== undefined &&
        attempt.state === "closed" &&
        (interruption.state === "settled" || interruption.state === "rejected_stale"));
    if (!liveQuiescence && !settledQuiescence) {
      throw new SessionControlInvariantError(
        `Attempt ${input.attemptId} cannot acknowledge quiescence from ${attempt.state}/${interruption?.state ?? "recovery"}`,
      );
    }

    const projectPausedRecovery = async (
      events: SessionEvent[],
      lastSequence: number,
    ): Promise<{
      events: SessionEvent[];
      effectiveControl: Awaited<ReturnType<typeof evaluateSessionControl>>;
    }> => {
      const effectiveControl = await evaluateSessionControl(
        scopedDb,
        input.workspaceId,
        input.sessionId,
        { workspaceControl: prefix.control ?? undefined },
      );
      if (
        effectiveControl.state !== "paused" ||
        effectiveControl.settlement !== null ||
        !settledQuiescence ||
        !isRecoverableRecoveryOutcome(attempt.outcome) ||
        session.status !== "recovering" ||
        session.activeTurnId !== turn.id ||
        turn.status !== "recovering" ||
        turn.activeAttemptId !== null
      ) {
        return { events, effectiveControl };
      }

      const clientEventId = `opengeni:paused-recovery-settled:${input.attemptId}`;
      const [existing] = await scopedDb
        .select()
        .from(schema.sessionEvents)
        .where(
          and(
            eq(schema.sessionEvents.workspaceId, input.workspaceId),
            eq(schema.sessionEvents.sessionId, input.sessionId),
            eq(schema.sessionEvents.clientEventId, clientEventId),
          ),
        )
        .limit(1);
      if (existing) {
        // A pre-fix/partially repaired row can retain the old recovering
        // projection even though the exact idempotent status event exists.
        // Repair only the projection; the preserved active turn remains the
        // same recovering logical turn for Resume.
        await scopedDb
          .update(schema.sessions)
          .set({ status: "idle", updatedAt: new Date() })
          .where(
            and(
              eq(schema.sessions.workspaceId, input.workspaceId),
              eq(schema.sessions.id, input.sessionId),
              eq(schema.sessions.status, "recovering"),
              eq(schema.sessions.activeTurnId, turn.id),
            ),
          );
        return {
          events: events.some((event) => event.id === existing.id)
            ? events
            : [...events, mapEvent(existing)],
          effectiveControl,
        };
      }

      const now = new Date();
      const sequence = lastSequence + 1;
      const [parked] = await scopedDb
        .update(schema.sessions)
        .set({
          status: "idle",
          updatedAt: now,
        })
        .where(
          and(
            eq(schema.sessions.workspaceId, input.workspaceId),
            eq(schema.sessions.id, input.sessionId),
            eq(schema.sessions.status, "recovering"),
            eq(schema.sessions.activeTurnId, turn.id),
          ),
        )
        .returning({ id: schema.sessions.id });
      if (!parked) return { events, effectiveControl };
      const [statusEvent] = await scopedDb
        .insert(schema.sessionEvents)
        .values(
          withLosslessContentWriteVersion(
            {
              accountId: session.accountId,
              workspaceId: input.workspaceId,
              sessionId: input.sessionId,
              sequence,
              type: "session.status.changed",
              payload: { status: "idle", reason: "paused_recovery_settled" },
              clientEventId,
              turnId: turn.id,
              turnGeneration: attempt.executionGeneration,
              turnAttemptId: attempt.id,
              turnAssociation: null,
              occurredAt: now,
            },
            "payload",
            "payloadCodecVersion",
          ),
        )
        .returning();
      if (!statusEvent) throw new Error("Paused recovery status event was not inserted");
      return { events: [...events, mapEvent(statusEvent)], effectiveControl };
    };

    const clientEventId = `opengeni:attempt-quiesced:${input.attemptId}`;
    const pendingWorkflowWake = async (): Promise<SessionWorkflowWake | null> => {
      const [wake] = await scopedDb
        .select({
          accountId: schema.sessionWorkflowWakeOutbox.accountId,
          workspaceId: schema.sessionWorkflowWakeOutbox.workspaceId,
          sessionId: schema.sessionWorkflowWakeOutbox.sessionId,
          temporalWorkflowId: schema.sessionWorkflowWakeOutbox.temporalWorkflowId,
          wakeRevision: schema.sessionWorkflowWakeOutbox.wakeRevision,
          deliveredRevision: schema.sessionWorkflowWakeOutbox.deliveredRevision,
          controlRevision: schema.sessionWorkflowWakeOutbox.controlRevision,
        })
        .from(schema.sessionWorkflowWakeOutbox)
        .where(
          and(
            eq(schema.sessionWorkflowWakeOutbox.workspaceId, input.workspaceId),
            eq(schema.sessionWorkflowWakeOutbox.sessionId, input.sessionId),
          ),
        )
        .limit(1);
      if (!wake || wake.wakeRevision <= wake.deliveredRevision) return null;
      return {
        accountId: wake.accountId,
        workspaceId: wake.workspaceId,
        sessionId: wake.sessionId,
        temporalWorkflowId: wake.temporalWorkflowId,
        wakeRevision: wake.wakeRevision,
        interruptionRequested: wake.controlRevision > wake.deliveredRevision,
      };
    };
    if (attempt.quiescedAt) {
      const [existing] = await scopedDb
        .select()
        .from(schema.sessionEvents)
        .where(
          and(
            eq(schema.sessionEvents.workspaceId, input.workspaceId),
            eq(schema.sessionEvents.sessionId, input.sessionId),
            eq(schema.sessionEvents.clientEventId, clientEventId),
          ),
        )
        .limit(1);
      // Migration 0065 seeds quiesced_at for interrupted attempts that were
      // already closed before queue-event receipts existed. A replaying
      // workflow may still execute this idempotent fallback after rollout. It
      // has no queue receipt to republish, but paused recovery projection still
      // converges through the same exact-attempt transaction.
      const projected = await projectPausedRecovery(
        existing ? [mapEvent(existing)] : [],
        session.lastSequence,
      );
      return {
        events: projected.events,
        workflowWake:
          projected.effectiveControl.state === "active" ? await pendingWorkflowWake() : null,
      };
    }

    const now = new Date();
    const event = await recordSessionAttemptQuiescenceInTransaction(
      scopedDb,
      session,
      attempt,
      now,
    );
    const projected = await projectPausedRecovery([event], event.sequence);
    const effectiveControl = projected.effectiveControl;
    let workflowWake: SessionWorkflowWake | null = null;
    if (effectiveControl.state === "active") {
      await enqueueSessionWorkflowWakeInTransaction(scopedDb, {
        accountId: session.accountId,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        temporalWorkflowId: input.temporalWorkflowId,
        reason: "attempt_quiesced",
      });
      // Derive the transport kind from the coalesced row. An older undelivered
      // control revision keeps priority even though this producer is an
      // ordinary queue wake.
      workflowWake = await pendingWorkflowWake();
      if (!workflowWake) {
        throw new Error(`Attempt-quiescence wake was not pending for session ${input.sessionId}`);
      }
    }
    return { events: projected.events, workflowWake };
  });
}

/** Compatibility projection for callers that only publish the committed
 * events. The turn activity uses `commitSessionAttemptQuiescence` so it can
 * immediately deliver the returned durable wake without waiting for repair. */
export async function markSessionAttemptQuiesced(
  db: Database,
  input: MarkSessionAttemptQuiescedInput,
): Promise<SessionEvent[]> {
  return (await commitSessionAttemptQuiescence(db, input)).events;
}

export type ReconcileSessionAttemptQuiescenceResult =
  | { action: "quiesced"; events: SessionEvent[] }
  | { action: "pending"; events: [] }
  | { action: "stale"; events: [] };

export async function getSessionAttemptActivityRef(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    attemptId: string;
    temporalWorkflowId: string;
  },
): Promise<SessionAttemptActivityRef | null> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const [attempt] = await scopedDb
        .select({
          workflowId: schema.sessionTurnAttempts.temporalWorkflowId,
          workflowRunId: schema.sessionTurnAttempts.temporalWorkflowRunId,
          activityId: schema.sessionTurnAttempts.temporalActivityId,
          quiescedAt: schema.sessionTurnAttempts.quiescedAt,
        })
        .from(schema.sessionTurnAttempts)
        .where(
          and(
            eq(schema.sessionTurnAttempts.accountId, input.accountId),
            eq(schema.sessionTurnAttempts.workspaceId, input.workspaceId),
            eq(schema.sessionTurnAttempts.sessionId, input.sessionId),
            eq(schema.sessionTurnAttempts.id, input.attemptId),
            eq(schema.sessionTurnAttempts.temporalWorkflowId, input.temporalWorkflowId),
          ),
        )
        .limit(1);
      return attempt
        ? {
            workflowId: attempt.workflowId,
            workflowRunId: attempt.workflowRunId,
            activityId: attempt.activityId,
            quiesced: attempt.quiescedAt !== null,
          }
        : null;
    },
  );
}

/**
 * Recover the quiescence receipt when the original activity disappeared after
 * its attempt was durably interrupted. The caller first proves through
 * Temporal that the exact activity is absent or its server-owned heartbeat
 * lease expired. The closed attempt then cannot admit another workspace writer,
 * and every writer it did admit (including retained-process child writes) must
 * carry a physical settlement before the ordinary receipt transaction is
 * allowed to run.
 *
 * With that proof, every request that the attempt's provably exited worker
 * left unsettled is settled first (`settleExitedWorkerAdmissions`), and the
 * session is woken when any was. `workerProcessExitDeadlineMs` is the turn
 * worker's process-exit deadline after a shutdown signal; without it a crashed
 * worker's requests keep their gate.
 */
export async function reconcileSessionAttemptQuiescence(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    attemptId: string;
    temporalWorkflowId: string;
    temporalWorkflowRunId: string;
    temporalActivityId: string;
    activitySettled: boolean;
    workerProcessExitDeadlineMs?: number;
  },
): Promise<ReconcileSessionAttemptQuiescenceResult> {
  if (input.activitySettled && (await settleExitedWorkerAdmissions(db, input)) > 0) {
    // The receipt below is written in its own transaction, and the workflow
    // run may already be closing; the wake brings it back either way.
    await withRlsContext(db, { accountId: input.accountId, workspaceId: input.workspaceId }, (tx) =>
      enqueueSessionWorkflowWakeInTransaction(tx, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        temporalWorkflowId: input.temporalWorkflowId,
        reason: "exited_worker_admissions_settled",
      }),
    );
  }
  const eligibility = await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const rows = await scopedDb.execute<{
        account_id: string;
        state: string;
        outcome: string | null;
        quiesced_at: Date | string | null;
        temporal_workflow_id: string;
        temporal_workflow_run_id: string;
        temporal_activity_id: string;
        interruption_settled: boolean;
        interruption_pending: boolean;
        recovery_requested: boolean;
        writer_pending: boolean;
      }>(sql`
        select
          attempt.account_id,
          attempt.state,
          attempt.outcome,
          attempt.quiesced_at,
          attempt.temporal_workflow_id,
          attempt.temporal_workflow_run_id,
          attempt.temporal_activity_id,
          exists (
            select 1
            from session_attempt_interruptions interruption
            where interruption.workspace_id = attempt.workspace_id
              and interruption.session_id = attempt.session_id
              and interruption.attempt_id = attempt.id
              and interruption.state in ('settled', 'rejected_stale')
          ) as interruption_settled,
          exists (
            select 1
            from session_attempt_interruptions interruption
            where interruption.workspace_id = attempt.workspace_id
              and interruption.session_id = attempt.session_id
              and interruption.attempt_id = attempt.id
              and interruption.state in ('pending', 'delivered', 'acknowledged')
          ) as interruption_pending,
          exists (
            select 1
            from session_events event
            where event.account_id = attempt.account_id
              and event.workspace_id = attempt.workspace_id
              and event.session_id = attempt.session_id
              and event.turn_id = attempt.turn_id
              and event.turn_attempt_id = attempt.id
              and event.type = 'turn.recovery.requested'
          ) as recovery_requested,
          ${sessionAttemptPendingWritersSql(sql`attempt`)} as writer_pending
        from session_turn_attempts attempt
        where attempt.account_id = ${input.accountId}
          and attempt.workspace_id = ${input.workspaceId}
          and attempt.session_id = ${input.sessionId}
          and attempt.id = ${input.attemptId}
        limit 1
      `);
      return rows[0] ?? null;
    },
  );
  if (
    !eligibility ||
    eligibility.account_id !== input.accountId ||
    eligibility.temporal_workflow_id !== input.temporalWorkflowId ||
    eligibility.temporal_workflow_run_id !== input.temporalWorkflowRunId ||
    eligibility.temporal_activity_id !== input.temporalActivityId ||
    eligibility.state !== "closed" ||
    (!eligibility.writer_pending &&
      !eligibility.interruption_settled &&
      (!eligibility.recovery_requested || !isRecoverableRecoveryOutcome(eligibility.outcome))) ||
    eligibility.interruption_pending
  ) {
    return { action: "stale", events: [] };
  }
  if (eligibility.quiesced_at) {
    // The receipt may predate the paused-session projection fix. Re-enter the
    // exact idempotent receipt transaction only when the work peeker proves
    // this same paused recovery still needs projection. Ordinary idempotent
    // reconciliations retain their established event-free result.
    const peek = await peekSessionWork(db, input.workspaceId, input.sessionId);
    if (peek.kind !== "cancellation-wait" || peek.attemptId !== input.attemptId) {
      return { action: "quiesced", events: [] };
    }
    const events = await markSessionAttemptQuiesced(db, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      attemptId: input.attemptId,
      temporalWorkflowId: input.temporalWorkflowId,
      temporalWorkflowRunId: input.temporalWorkflowRunId,
      temporalActivityId: input.temporalActivityId,
    });
    return {
      action: "quiesced",
      events: events.filter(
        (event) => event.clientEventId === `opengeni:paused-recovery-settled:${input.attemptId}`,
      ),
    };
  }
  if (!input.activitySettled || eligibility.writer_pending) {
    if (input.activitySettled && eligibility.writer_pending) {
      const group = await withRlsContext(db, input, async (tx) => {
        const [row] = await tx
          .select({ id: schema.sessions.sandboxGroupId })
          .from(schema.sessions)
          .where(
            and(
              eq(schema.sessions.workspaceId, input.workspaceId),
              eq(schema.sessions.id, input.sessionId),
            ),
          )
          .limit(1);
        return row?.id;
      });
      if (group)
        await enrollRetainedCommandContainment(db, {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sandboxGroupId: group,
          settledOwner: input,
        });
    }
    return { action: "pending", events: [] };
  }
  const events = await markSessionAttemptQuiesced(db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    attemptId: input.attemptId,
    temporalWorkflowId: input.temporalWorkflowId,
    temporalWorkflowRunId: input.temporalWorkflowRunId,
    temporalActivityId: input.temporalActivityId,
  });
  return { action: "quiesced", events };
}
