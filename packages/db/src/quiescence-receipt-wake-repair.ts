import { and, eq, sql } from "drizzle-orm";
import { rawRows, withSessionActivityRlsContext, type Database } from "./database";
import { nestedPostgresSqlState } from "./persistence-errors";
import {
  evaluateSessionControl,
  lockSessionEventWriteRows,
  registerSessionWorkflowWakeInTransaction,
} from "./session-control";
import * as schema from "./schema";

export type QuiescenceReceiptWakeRepairCursor = { workspaceId: string; sessionId: string };
export type SessionWakeRepairCandidate = QuiescenceReceiptWakeRepairCursor & { accountId: string };
type Candidate = SessionWakeRepairCandidate;

/**
 * Why one candidate's repair failed, without its IDs or error message (a
 * PostgreSQL message can quote row values): the error's class name and the
 * SQLSTATE found on it or its causes, with the SQLSTATE's two-character class.
 */
export type QuiescenceReceiptWakeRepairFailure = {
  errorName: string;
  sqlState: string | null;
  sqlStateClass: string | null;
};

const ERROR_NAME = /^[A-Za-z_$][\w$]{0,63}$/;

/** The SQLSTATE may sit under drizzle's wrapper; transport codes are not SQLSTATEs. */
export function classifyQuiescenceReceiptWakeRepairFailure(
  error: unknown,
): QuiescenceReceiptWakeRepairFailure {
  const name = error instanceof Error ? error.name : null;
  const sqlState = nestedPostgresSqlState(error);
  return {
    errorName: name && ERROR_NAME.test(name) ? name : error instanceof Error ? "Error" : "NonError",
    sqlState,
    sqlStateClass: sqlState ? sqlState.slice(0, 2) : null,
  };
}

/**
 * How long after its attempt closed a recovering session becomes a repair
 * candidate. The woken workflow can prove a dead activity gone only once
 * Temporal's server-owned `runAgentTurn` heartbeat lease (two minutes after
 * the last heartbeat, which precedes the close) has expired, so an earlier
 * wake would only be paced away. Must be at least that heartbeat timeout.
 * Migration 1260's inventory uses the same interval.
 */
export const QUIESCENCE_REPAIR_CLOSE_GRACE_SECONDS = 120;

/**
 * How long the session's latest wake must have been delivered before the
 * reaper wakes it again: one repair wake per window while it stays stranded.
 * A wake delivered after the activity lease expired already ran the exact
 * reconciliation, so the stranding wake is never later than the close grace
 * and a repair lands within close grace + this window (plus one dispatcher
 * period). `OpenGeniSessionRecoveryBacklogStale` must clearly outlast that, so
 * a self-repair within the designed time never pages; apps/worker's
 * recovery-repair alert test holds the two together.
 * Migration 1260's inventory uses the same interval.
 */
export const QUIESCENCE_REPAIR_WAKE_QUIET_SECONDS = 120;

/**
 * How long, after its dead worker's process-exit deadline, a worker loss may
 * still be resumed. Until that deadline the dead worker's requests can't be
 * settled; after it a normal worker loss resumes within the close grace and
 * the wake quiet window. The 15 minutes equal the longest backoff any
 * recovery may request (`SESSION_TURN_RECOVERY_RETRY_MAX_MS`), so every normal
 * recovery fits. Only this repair applies it, to a loss nothing else resumed:
 * Pause, Resume and blocker waits resume through their own wakes and never
 * count against it.
 */
export const WORKER_LOSS_RESUME_WINDOW_MS = 15 * 60_000;

/** The window measured from the attempt's close (`closed_at`, written when the
 * heartbeat-timeout recovery runs, so an outage of the workers that detect the
 * loss does not count; a turn-worker backlog longer than the window does). */
export function workerLossResumeWindowMs(processExitDeadlineMs: number): number {
  return processExitDeadlineMs + WORKER_LOSS_RESUME_WINDOW_MS;
}

/** Person-facing (and model-facing) reason for a worker loss stopped after its window. */
export const WORKER_LOST_STOPPED_ERROR =
  "Stopped: this reply was cut off too long ago to resume. Send a message to continue.";

/** Turn metadata the repair sets on an expired worker loss it must still wake
 * for its reconciliation; the claim then stops the turn instead of running it. */
export const WORKER_LOSS_RESUME_EXPIRED_METADATA_KEY = "workerLossResumeExpired";

/** The execution generation the expiry marker was set for, if any. */
export function workerLossResumeExpiredFromTurnMetadata(
  metadata: Record<string, unknown> | null | undefined,
): number | null {
  const value = metadata?.[WORKER_LOSS_RESUME_EXPIRED_METADATA_KEY];
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const generation = (value as Record<string, unknown>).executionGeneration;
  return Number.isSafeInteger(generation) ? (generation as number) : null;
}

/** One expired worker loss the repair stops: the exact recovering turn. */
export type ExpiredWorkerLoss = Candidate & {
  workflowId: string;
  turnId: string;
  executionGeneration: number;
  windowMs: number;
};

/** Expiry of unresumed worker losses; without it the repair only wakes. */
export type WorkerLossExpiry = {
  /** The turn worker's process-exit deadline, as reconciliation uses it. */
  processExitDeadlineMs: number;
  /** The root's stopExpiredWorkerLoss, injected like the peek. */
  stop: (db: Database, loss: ExpiredWorkerLoss) => Promise<boolean>;
};

/** The root's peekSessionWork, injected so this module never imports the root
 * barrel that re-exports it. */
export type QuiescenceRepairWorkPeek = (
  db: Database,
  workspaceId: string,
  sessionId: string,
) => Promise<{ kind: string }>;

/** Peek kinds whose workflow wake performs work: admission of the preserved
 * turn, or DB-only control settlement. Control settlement never executes the
 * turn, so it is permitted under Pause: a paused turn whose receipt is durable
 * but whose projection still says `recovering` is parked idle by exactly this
 * wake. Every other kind is a durable wait owned by its own unblocking wake. */
const ACTIONABLE_RECOVERY_PEEK_KINDS = new Set([
  "runnable",
  "interruption-pending",
  "cancellation-wait",
]);

/**
 * A recovering session whose interrupted attempt never received its physical
 * quiescence receipt is revisited only by a workflow wake. The closing activity
 * normally commits that receipt and wake atomically; if it died first, or the
 * workflow observed a still-leased activity and closed, nothing else wakes the
 * session and it strands in `recovering` forever.
 * A received physical receipt can strand too: accepting its transport signal
 * does not prove the workflow reclaimed the logical turn.
 * A worker death (`lease_lost_recoverable`, closed after Temporal's heartbeat
 * timeout) strands the same way: its dead worker's sandbox requests can be
 * settled only once its process-exit deadline has passed, after the
 * reconciliation right after the closure has already let the workflow close.
 * Its later wake settles them, then admits the turn again, or parks it idle
 * under Pause.
 *
 * This repair only registers an ordinary queue wake. It writes no receipt, no
 * turn, and no control state: the woken workflow routes the exact attempt
 * through `reconcileSessionAttemptQuiescence` when its receipt is missing,
 * proving through Temporal that the activity is gone and rechecking both writer
 * gates. Quiesced turns must pass ordinary peek admission. Discovery is not admission; every predicate is rechecked here
 * under the canonical session locks.
 *
 * Discovery (migration 0880) omits quiesced turns parked behind Pause, an
 * admission block or a sandbox setup marker. Those are legitimate waits whose
 * unblocking transaction commits its own wake, not lost wakes.
 */
export async function repairSessionRecoveryWakeCandidate(
  db: Database,
  peekSessionWork: QuiescenceRepairWorkPeek,
  candidate: Candidate,
  expiry: WorkerLossExpiry | undefined,
): Promise<{ registered: boolean; stop: ExpiredWorkerLoss | null }> {
  const none = { registered: false, stop: null };
  const windowMs = expiry ? workerLossResumeWindowMs(expiry.processExitDeadlineMs) : null;
  return withSessionActivityRlsContext(db, candidate, (scoped) =>
    scoped.transaction(async (tx) => {
      // A busy target is retried on the next inventory lap rather than holding
      // the deployment-wide reconciler behind an unrelated transaction.
      await tx.execute(sql`select set_config('lock_timeout', '100ms', true)`);
      const locks = await lockSessionEventWriteRows(tx as unknown as Database, {
        workspaceId: candidate.workspaceId,
        controlLock: "share",
        sessionIds: [candidate.sessionId],
      });
      const session = locks.sessions[0];
      if (!session || session.accountId !== candidate.accountId || session.activeTurnId === null)
        return none;
      const turnLocks = await lockSessionEventWriteRows(tx as unknown as Database, {
        workspaceId: candidate.workspaceId,
        controlLock: "already_locked",
        workspaceLock: "already_locked",
        turnIds: [session.activeTurnId],
      });
      const turn = turnLocks.turns[0];
      if (!turn || turn.sessionId !== session.id) return none;
      // Serialize with wake producers and the dispatcher before deciding.
      await tx
        .select({ sessionId: schema.sessionWorkflowWakeOutbox.sessionId })
        .from(schema.sessionWorkflowWakeOutbox)
        .where(
          and(
            eq(schema.sessionWorkflowWakeOutbox.workspaceId, candidate.workspaceId),
            eq(schema.sessionWorkflowWakeOutbox.sessionId, candidate.sessionId),
          ),
        )
        .for("update")
        .limit(1);
      const [eligible] = await rawRows<{
        eligible: boolean;
        receipt_missing: boolean;
        worker_death: boolean;
        loss_expired: boolean;
      }>(
        tx as unknown as Database,
        sql`
        select exists (
          select 1
          from session_turns turn
          join lateral (
            select candidate.id, candidate.state, candidate.outcome, candidate.quiesced_at,
              coalesce(candidate.closed_at, candidate.updated_at) as closed_at
            from session_turn_attempts candidate
            where candidate.workspace_id = turn.workspace_id
              and candidate.session_id = turn.session_id
              and candidate.turn_id = turn.id
            order by candidate.execution_generation desc, candidate.updated_at desc, candidate.id desc
            limit 1
          ) attempt on true
          where turn.workspace_id = ${candidate.workspaceId}
            and turn.session_id = ${candidate.sessionId}
            and turn.id = ${session.activeTurnId}
            and turn.status = 'recovering'
            and turn.active_attempt_id is null
            and attempt.state = 'closed'
            and attempt.outcome in ('interrupted_recoverable', 'lease_lost_recoverable')
            and (attempt.quiesced_at is not null or ${session.status} = 'recovering')
            and attempt.closed_at < now() - make_interval(secs => ${QUIESCENCE_REPAIR_CLOSE_GRACE_SECONDS})
            and (
              exists (
                select 1 from session_attempt_interruptions interruption
                where interruption.workspace_id = turn.workspace_id
                  and interruption.session_id = turn.session_id
                  and interruption.attempt_id = attempt.id
                  and interruption.state in ('settled', 'rejected_stale'))
              or exists (
                select 1 from session_events event
                where event.workspace_id = turn.workspace_id
                  and event.session_id = turn.session_id
                  and event.turn_id = turn.id
                  and event.turn_attempt_id = attempt.id
                  and event.type = 'turn.recovery.requested')
            )
        ) and not exists (
          select 1 from session_workflow_wake_outbox wake
          where wake.workspace_id = ${candidate.workspaceId}
            and wake.session_id = ${candidate.sessionId}
            and (wake.wake_revision > wake.delivered_revision
              or wake.updated_at >= now() - make_interval(secs => ${QUIESCENCE_REPAIR_WAKE_QUIET_SECONDS}))
        ) as eligible,
        coalesce(latest.receipt_missing, false) as receipt_missing,
        coalesce(latest.worker_death, false) as worker_death,
        coalesce(latest.worker_death and latest.closed_at < now() - make_interval(
          secs => ${windowMs === null ? null : windowMs / 1000}::double precision), false) as loss_expired
        from (select 1) one
        left join lateral (
          select attempt.quiesced_at is null as receipt_missing,
            attempt.outcome = 'lease_lost_recoverable' as worker_death,
            attempt.closed_at
          from session_turn_attempts attempt
          where attempt.workspace_id = ${candidate.workspaceId}
            and attempt.session_id = ${candidate.sessionId}
            and attempt.turn_id = ${session.activeTurnId}
          order by attempt.execution_generation desc, attempt.updated_at desc, attempt.id desc
          limit 1
        ) latest on true`,
      );
      if (!eligible?.eligible) return none;
      // An interrupted attempt's missing receipt must still be reconciled
      // under Pause. A durable receipt, however, permits execution only
      // through ordinary admission; do not wake intentionally paused or
      // independently blocked work. A paused stale `recovering` projection
      // still needs its DB-only park. A worker death without a receipt is
      // woken only when the peek routes it somewhere: to its reconciliation
      // (open requests, or Pause) or to admission. Otherwise it waits on a
      // blocker whose own clearing wakes it.
      const peekKind =
        !eligible.receipt_missing || eligible.worker_death
          ? (
              await peekSessionWork(
                tx as unknown as Database,
                candidate.workspaceId,
                candidate.sessionId,
              )
            ).kind
          : null;
      if (peekKind !== null && !ACTIONABLE_RECOVERY_PEEK_KINDS.has(peekKind)) return none;
      // A worker loss nothing resumed within its window is not run again.
      // Pause is the person's own wait: a paused one still parks idle and
      // Resume continues it.
      if (
        expiry &&
        windowMs !== null &&
        eligible.loss_expired &&
        (
          await evaluateSessionControl(
            tx as unknown as Database,
            candidate.workspaceId,
            candidate.sessionId,
            { workspaceControl: locks.control ?? undefined },
          )
        ).state === "active"
      ) {
        const loss: ExpiredWorkerLoss = {
          ...candidate,
          workflowId: session.temporalWorkflowId ?? `session-${session.id}`,
          turnId: turn.id,
          executionGeneration: turn.executionGeneration,
          windowMs,
        };
        // Nothing left to settle: stop it now, without a wake that a worker
        // still on the previous release could claim.
        if (peekKind === "runnable") return { registered: false, stop: loss };
        // Its dead worker's requests still need this wake's reconciliation;
        // the marker makes the claim after it stop the turn instead.
        await tx
          .update(schema.sessionTurns)
          .set({
            metadata: {
              ...turn.metadata,
              [WORKER_LOSS_RESUME_EXPIRED_METADATA_KEY]: {
                executionGeneration: turn.executionGeneration,
              },
            },
            version: turn.version + 1,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(schema.sessionTurns.workspaceId, candidate.workspaceId),
              eq(schema.sessionTurns.sessionId, candidate.sessionId),
              eq(schema.sessionTurns.id, turn.id),
            ),
          );
      }
      await registerSessionWorkflowWakeInTransaction(tx as unknown as Database, {
        accountId: candidate.accountId,
        workspaceId: candidate.workspaceId,
        sessionId: candidate.sessionId,
        temporalWorkflowId: session.temporalWorkflowId ?? `session-${session.id}`,
        reason: eligible.receipt_missing ? "attempt_quiescence_repair" : "turn_recovery_repair",
      });
      return { registered: true, stop: null };
    }),
  );
}

/** A keyset cursor lets busy candidates coexist with later eligible sessions.
 * It is inventory progress only; every target is rechecked and a restart
 * safely begins another idempotent lap. */
export async function repairMissingQuiescenceReceiptWakesWith(
  peekSessionWork: QuiescenceRepairWorkPeek,
  db: Database,
  limit = 100,
  after: QuiescenceReceiptWakeRepairCursor | null = null,
  expiry?: WorkerLossExpiry,
): Promise<{
  examined: number;
  registered: number;
  /** Expired worker losses stopped instead of woken. */
  stopped: number;
  failed: number;
  /** One entry per failed candidate, in inventory order. */
  failures: QuiescenceReceiptWakeRepairFailure[];
  cursor: QuiescenceReceiptWakeRepairCursor | null;
}> {
  const batchLimit = Math.max(1, Math.min(100, Math.floor(limit)));
  const rows = await rawRows<{ account_id: string; workspace_id: string; session_id: string }>(
    db,
    sql`
    select * from opengeni_private.list_quiescence_receipt_wake_repairs_v1(
      ${batchLimit}, ${after?.workspaceId ?? null}::uuid, ${after?.sessionId ?? null}::uuid)`,
  );
  let registered = 0;
  let stopped = 0;
  const failures: QuiescenceReceiptWakeRepairFailure[] = [];
  for (const row of rows) {
    try {
      const outcome = await repairSessionRecoveryWakeCandidate(
        db,
        peekSessionWork,
        {
          accountId: row.account_id,
          workspaceId: row.workspace_id,
          sessionId: row.session_id,
        },
        expiry,
      );
      if (outcome.registered) registered++;
      // Its own transaction, after the repair's locks are released; it
      // rechecks every condition under the canonical settlement locks.
      if (outcome.stop && expiry && (await expiry.stop(db, outcome.stop))) stopped++;
    } catch (error) {
      // Lock conflicts are safely retryable on the next lap; anything else
      // stays visible to the caller.
      const failure = classifyQuiescenceReceiptWakeRepairFailure(error);
      if (failure.sqlState !== "55P03") failures.push(failure);
    }
  }
  const last = rows.at(-1);
  return {
    examined: rows.length,
    registered,
    stopped,
    failed: failures.length,
    failures,
    cursor:
      rows.length === batchLimit && last
        ? { workspaceId: last.workspace_id, sessionId: last.session_id }
        : null,
  };
}
