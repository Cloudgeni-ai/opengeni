import { CHILD_LIFECYCLE_SYSTEM_UPDATE_KINDS } from "@opengeni/contracts";
import { and, eq, sql, type SQL } from "drizzle-orm";
import { rawRows, withSessionActivityRlsContext, type Database } from "./database";
import { pauseResponseTrigger } from "./pause-response-trigger";
import { nestedPostgresSqlState } from "./persistence-errors";
import { evaluateSessionControl } from "./session-control/effective-control";
import {
  GOAL_IDLE_BACKOFF_WAKE_REASON,
  registerSessionWorkflowWakeInTransaction,
} from "./session-control/wakes";
import { lockSessionEventWriteRows } from "./session-control/write-lock";
import * as schema from "./schema";

/**
 * What a workflow wake would do for a session right now, or why the session
 * "has work". The root's `sessionHasWork` is the one definition: the admission
 * peek (`peekSessionWork`) plus the machine-input wake policy its producers
 * apply (`systemUpdateMayWakeSession`). Every other state is a durable wait
 * whose own unblocking transaction or timer commits its wake: a live attempt,
 * Pause, an admission block, a recovery backoff, a capacity, approval or
 * input wait, a held machine input, an archived or idle session.
 */
export type SessionWorkReason =
  /** An interruption or a quiescence receipt to settle; DB-only, so it is
   * work even under Pause. */
  | "control_settlement"
  /** An answer recorded for the turn that requires action. */
  | "approval"
  /** A `wait_for_input` whose deadline passed or that newer input superseded. */
  | "input_wait"
  /** The current turn may be admitted again (recovering, waiting for capacity). */
  | "active_turn"
  /** A queued prompt. */
  | "prompt"
  /** A requested context compaction. */
  | "compaction"
  /** A pending machine input whose producer policy wakes the session. */
  | "machine_input"
  /** An armed continuation of the session's active goal, which its wake
   * materializes (or paces). */
  | "goal_continuation";

/** The root's `sessionHasWork`, injected so this module never imports the root
 * barrel that re-exports it. */
export type SessionHasWork = (
  db: Database,
  workspaceId: string,
  sessionId: string,
) => Promise<SessionWorkReason | null>;

export type SessionWorkReconcileCursor = { workspaceId: string; sessionId: string };
type Candidate = SessionWorkReconcileCursor & { accountId: string };

/**
 * Why one candidate's reconciliation failed, without its IDs or error message
 * (a PostgreSQL message can quote row values): the error's class name and the
 * SQLSTATE found on it or its causes, with the SQLSTATE's two-character class.
 */
export type SessionWorkReconcileFailure = {
  errorName: string;
  sqlState: string | null;
  sqlStateClass: string | null;
};

const ERROR_NAME = /^[A-Za-z_$][\w$]{0,63}$/;

/** The SQLSTATE may sit under drizzle's wrapper; transport codes are not SQLSTATEs. */
export function classifySessionWorkReconcileFailure(error: unknown): SessionWorkReconcileFailure {
  const name = error instanceof Error ? error.name : null;
  const sqlState = nestedPostgresSqlState(error);
  return {
    errorName: name && ERROR_NAME.test(name) ? name : error instanceof Error ? "Error" : "NonError",
    sqlState,
    sqlStateClass: sqlState ? sqlState.slice(0, 2) : null,
  };
}

/**
 * How long after the session's latest attempt closed it becomes a candidate.
 * The woken workflow can prove a dead activity gone only once Temporal's
 * server-owned `runAgentTurn` heartbeat lease (two minutes after the last
 * heartbeat, which precedes the close) has expired, so an earlier wake would
 * only be paced away. Must be at least that heartbeat timeout. The discovery
 * inventory uses the same interval.
 */
export const SESSION_WORK_RECONCILE_CLOSE_GRACE_SECONDS = 120;

/**
 * How long the session's latest wake must have been delivered before the
 * reconciler wakes it again: one wake per window while it stays stranded. A
 * wake delivered after the activity lease expired already ran the exact
 * reconciliation, so the stranding wake is never later than the close grace
 * and a repair lands within close grace + this window (plus one dispatcher
 * period). `OpenGeniSessionRecoveryBacklogStale` must clearly outlast that, so
 * a self-repair within the designed time never pages; apps/worker's
 * recovery-repair alert test holds the two together. The discovery inventory
 * uses the same interval.
 */
export const SESSION_WORK_RECONCILE_WAKE_QUIET_SECONDS = 120;

/**
 * How long, after its dead worker's process-exit deadline, a worker loss may
 * still be resumed. Until that deadline the dead worker's requests can't be
 * settled; after it a normal worker loss resumes within the close grace and
 * the wake quiet window. The 15 minutes equal the longest backoff any
 * recovery may request (`SESSION_TURN_RECOVERY_RETRY_MAX_MS`), so every normal
 * recovery fits. Only the reconciler applies it, to a loss nothing else
 * resumed: Pause, Resume and blocker waits resume through their own wakes and
 * never count against it.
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

/** Turn metadata the reconciler sets on an expired worker loss it must still
 * wake for its reconciliation; the claim then stops the turn instead of
 * running it. */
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

/** One expired worker loss the reconciler stops: the exact recovering turn. */
export type ExpiredWorkerLoss = Candidate & {
  workflowId: string;
  turnId: string;
  executionGeneration: number;
  windowMs: number;
};

/** Expiry of unresumed worker losses; without it the reconciler only wakes. */
export type WorkerLossExpiry = {
  /** The turn worker's process-exit deadline, as reconciliation uses it. */
  processExitDeadlineMs: number;
  /** The root's stopExpiredWorkerLoss, injected like `sessionHasWork`. */
  stop: (db: Database, loss: ExpiredWorkerLoss) => Promise<boolean>;
};

/**
 * One current turn stranded before the session-work cutover that the
 * reconciler stops instead of running weeks later: recovering, waiting for
 * capacity, or requiring action with an answer recorded. The cutover is the
 * time the reconciler's migration ran (`opengeni_private.session_work_cutover_v1()`);
 * a session is stranded before it while it was created before it and has had
 * no wake registered or delivered, and no attempt started, since.
 */
export type StrandedBeforeCutover = Candidate & {
  workflowId: string;
  turnId: string;
  executionGeneration: number;
  cutoverAt: Date;
  parentSessionId: string | null;
};

/** The root's stopStrandedBeforeCutover, injected like `sessionHasWork`. */
export type StopStrandedBeforeCutover = (
  db: Database,
  stranded: StrandedBeforeCutover,
) => Promise<boolean>;

/**
 * Whether a session is stranded before the session-work cutover: created
 * before it, and since then no wake registered or delivered, no attempt
 * started, no prompt queued and no input added other than a child's notice
 * (a child's notice is model memory, not new intent, and the cutover's own
 * stop of a stranded child sends one). Anything newer makes the session
 * ordinary again, so its lost wakes are repaired. The inventory migration
 * repeats this predicate in SQL.
 */
export function strandedBeforeCutoverSql(
  workspaceId: string,
  sessionId: string,
  cutover: SQL,
): SQL {
  return sql`(exists (
      select 1 from sessions created
      where created.workspace_id = ${workspaceId} and created.id = ${sessionId}
        and created.created_at < ${cutover}
    ) and not exists (
      select 1 from session_workflow_wake_outbox wake
      where wake.workspace_id = ${workspaceId} and wake.session_id = ${sessionId}
        and wake.updated_at >= ${cutover}
    ) and not exists (
      select 1 from session_turn_attempts attempt
      where attempt.workspace_id = ${workspaceId} and attempt.session_id = ${sessionId}
        and attempt.started_at >= ${cutover}
    ) and not exists (
      select 1 from session_turns queued
      where queued.workspace_id = ${workspaceId} and queued.session_id = ${sessionId}
        and queued.status = 'queued' and queued.created_at >= ${cutover}
    ) and not exists (
      select 1 from session_system_updates input
      where input.workspace_id = ${workspaceId} and input.session_id = ${sessionId}
        and input.state = 'pending' and input.created_at >= ${cutover}
        and input.kind not in (${sql.join(
          CHILD_LIFECYCLE_SYSTEM_UPDATE_KINDS.map((kind) => sql`${kind}`),
          sql`, `,
        )})
    ))`;
}

type ReconcileOutcome = {
  registered: boolean;
  /** Schedule fires stranded before the cutover, superseded. */
  superseded: number;
  stop:
    | { kind: "expired_worker_loss"; loss: ExpiredWorkerLoss }
    | { kind: "stranded_before_cutover"; stranded: StrandedBeforeCutover }
    | null;
};

/** The schedule run's recorded reason when its fire is superseded. */
const SUPERSEDED_FIRE_RUN_ERROR = "scheduled_update_superseded";

/**
 * A session moves only when a workflow wake arrives. Every producer commits
 * its wake in the transaction that creates the work, and the dispatcher
 * delivers committed wakes. A wake can still be lost after it is delivered:
 * a closing activity can die before it commits its receipt and wake, a
 * workflow can accept a signal and close without reclaiming the turn, a
 * worker can die (its requests become settleable only after its process-exit
 * deadline, long after the reconciliation right after the death let the
 * workflow close).
 *
 * This wakes a session that has work by the one definition and no wake
 * pending or recently delivered, once its latest attempt has been closed for
 * the grace. It only registers an ordinary queue wake: it writes no turn, no
 * receipt and no control state, and the woken workflow does exactly what its
 * peek says. Discovery is not admission: every condition is rechecked here
 * under the canonical session locks, and `sessionHasWork` again inside them.
 *
 * Work stranded before the cutover is never woken to run (see
 * `StrandedBeforeCutover`). Such a session is settled once instead: a current
 * turn that would run again is stopped, or, while it cannot be stopped yet
 * (its receipt is owed, or an ancestor's or the workspace's Pause holds it),
 * marked so that no claim runs it. Everything else it holds stays pending for
 * its next wake. A pending schedule fire from before the cutover is dropped
 * on any quiet session, stranded or not. `strandedOnly` (the settlement
 * selection) does only this settlement and wakes nothing else.
 */
async function reconcileCandidate(
  sessionHasWork: SessionHasWork,
  db: Database,
  candidate: Candidate,
  expiry: WorkerLossExpiry | undefined,
  strandedOnly = false,
): Promise<ReconcileOutcome> {
  const none: ReconcileOutcome = { registered: false, superseded: 0, stop: null };
  // Most candidates are legitimate waits; decide those without the session
  // locks. The definition still takes the shared workspace-control lock, so
  // it waits as briefly as the locked recheck below: a busy workspace is
  // retried on the next lap instead of holding up every later one.
  const precheck = await db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('lock_timeout', '100ms', true)`);
    return await sessionHasWork(
      tx as unknown as Database,
      candidate.workspaceId,
      candidate.sessionId,
    );
  });
  // The cutover settlement also covers a paused session's old schedule fire.
  if (precheck === null && !strandedOnly) return none;
  return withSessionActivityRlsContext(db, candidate, (scoped) =>
    scoped.transaction(async (tx): Promise<ReconcileOutcome> => {
      // A busy target is retried on the next inventory lap rather than holding
      // the deployment-wide reconciler behind an unrelated transaction.
      await tx.execute(sql`select set_config('lock_timeout', '100ms', true)`);
      const locks = await lockSessionEventWriteRows(tx as unknown as Database, {
        workspaceId: candidate.workspaceId,
        controlLock: "share",
        sessionIds: [candidate.sessionId],
      });
      const session = locks.sessions[0];
      if (!session || session.accountId !== candidate.accountId) return none;
      const turn = session.activeTurnId
        ? (
            await lockSessionEventWriteRows(tx as unknown as Database, {
              workspaceId: candidate.workspaceId,
              controlLock: "already_locked",
              workspaceLock: "already_locked",
              turnIds: [session.activeTurnId],
            })
          ).turns[0]
        : null;
      if (session.activeTurnId && (!turn || turn.sessionId !== session.id)) return none;
      // Serialize with wake producers and the dispatcher before deciding.
      const [lockedWake] = await tx
        .select({
          reason: schema.sessionWorkflowWakeOutbox.reason,
          nextAttemptAt: schema.sessionWorkflowWakeOutbox.nextAttemptAt,
        })
        .from(schema.sessionWorkflowWakeOutbox)
        .where(
          and(
            eq(schema.sessionWorkflowWakeOutbox.workspaceId, candidate.workspaceId),
            eq(schema.sessionWorkflowWakeOutbox.sessionId, candidate.sessionId),
          ),
        )
        .for("update")
        .limit(1);
      // No wake pending or recently delivered, no live attempt, and the latest
      // attempt closed before the grace.
      const [quiet] = await rawRows<{ quiet: boolean }>(
        tx as unknown as Database,
        sql`
        select not exists (
          select 1 from session_workflow_wake_outbox wake
          where wake.workspace_id = ${candidate.workspaceId}
            and wake.session_id = ${candidate.sessionId}
            and (wake.wake_revision > wake.delivered_revision
              or wake.updated_at >= now() - make_interval(secs => ${SESSION_WORK_RECONCILE_WAKE_QUIET_SECONDS}))
        ) and not exists (
          select 1 from session_turn_attempts live
          where live.workspace_id = ${candidate.workspaceId}
            and live.session_id = ${candidate.sessionId}
            and live.state in ('claimed', 'running')
        ) and not exists (
          select 1 from (
            select coalesce(latest.closed_at, latest.updated_at) as closed_at
            from session_turn_attempts latest
            where latest.workspace_id = ${candidate.workspaceId}
              and latest.session_id = ${candidate.sessionId}
            order by latest.started_at desc, latest.id desc
            limit 1
          ) latest
          where latest.closed_at >= now() - make_interval(secs => ${SESSION_WORK_RECONCILE_CLOSE_GRACE_SECONDS})
        ) as quiet`,
      );
      if (!quiet?.quiet) return none;
      const [cutover] = await rawRows<{ cutover_at: Date | string; stranded: boolean }>(
        tx as unknown as Database,
        sql`
        select cutover.at as cutover_at,
          ${strandedBeforeCutoverSql(candidate.workspaceId, candidate.sessionId, sql`cutover.at`)} as stranded
        from (select opengeni_private.session_work_cutover_v1() as at) cutover`,
      );
      const stranded = cutover?.stranded === true;
      const cutoverAt = new Date(cutover!.cutover_at);
      // A schedule fire from before the cutover is dropped on a quiet session
      // whether or not the session is still stranded: a settlement-only wake
      // under Pause (from either release) or a new message does not make a
      // weeks-old fire current. The schedule's next fire runs normally.
      const superseded = await supersedeScheduledFiresBeforeCutover(tx as unknown as Database, {
        accountId: candidate.accountId,
        workspaceId: candidate.workspaceId,
        sessionId: candidate.sessionId,
      });
      const outcome: ReconcileOutcome = { ...none, superseded };
      if (strandedOnly && !stranded) return outcome;
      const reason = await sessionHasWork(
        tx as unknown as Database,
        candidate.workspaceId,
        candidate.sessionId,
      );
      const temporalWorkflowId = session.temporalWorkflowId ?? `session-${session.id}`;
      if (stranded) {
        // The current turn would run again and the cutover has not settled
        // this execution of it yet. A turn parked on a live subscription
        // capacity waiter is not stranded: that waiter's own capacity
        // transaction resumes it (as `sessionHasWork` leaves it to), so the
        // cutover neither stops nor marks it.
        const wouldRun =
          turn !== null &&
          turn !== undefined &&
          (turn.status === "recovering" ||
            turn.status === "waiting_capacity" ||
            turn.status === "requires_action") &&
          workerLossResumeExpiredFromTurnMetadata(turn.metadata) !== turn.executionGeneration &&
          (turn.status !== "waiting_capacity" ||
            !(await hasCapacityWaiter(tx as unknown as Database, candidate)));
        const control = await evaluateSessionControl(
          tx as unknown as Database,
          candidate.workspaceId,
          candidate.sessionId,
          { workspaceControl: locks.control ?? undefined },
        );
        if (control.state !== "active") {
          // Under a direct Pause a wake only settles (a missing quiescence
          // receipt, a recovering projection parked idle) and runs nothing;
          // Resume is the person's own decision.
          if (!strandedOnly) {
            if (reason === null) return outcome;
          } else {
            // Held by an ancestor's or the workspace's Pause instead: the
            // expiry marker makes the claim after a Resume stop a recovering
            // turn rather than run it, and takes the session out of the
            // settlement selection either way.
            // A direct Pause (selected only for its old fire) keeps its turn
            // for the person's Resume.
            if (wouldRun && session.directControlState !== "paused") {
              await markWorkerLossResumeExpired(tx as unknown as Database, candidate, turn);
            }
            return outcome;
          }
        } else {
          if (!wouldRun) return outcome;
          // An approval or question still waiting for its person (an older
          // answer belongs to an earlier pause of the same turn) is not
          // stale work: it keeps waiting.
          if (
            turn.status === "requires_action" &&
            (await pauseResponseTrigger(tx as unknown as Database, {
              workspaceId: candidate.workspaceId,
              sessionId: candidate.sessionId,
              turnId: turn.id,
              triggerEventId: turn.triggerEventId,
            })) === null
          ) {
            return outcome;
          }
          // Stop it, so the person sees it ended and continues it themselves.
          if (reason !== "control_settlement") {
            // No marker here: a stop that fails or is interrupted leaves the
            // turn selected for the next lap. The stop writes the marker in
            // its own transaction when it declines only for a writer the
            // attempt still owes.
            outcome.stop = {
              kind: "stranded_before_cutover",
              stranded: {
                ...candidate,
                workflowId: temporalWorkflowId,
                turnId: turn.id,
                executionGeneration: turn.executionGeneration,
                cutoverAt,
                parentSessionId: session.parentSessionId,
              },
            };
            return outcome;
          }
          // Its attempt still owes its quiescence receipt, which only a woken
          // workflow can settle, so it cannot be stopped yet. The worker-loss
          // expiry marker makes every release's claim stop a recovering turn
          // instead of running it; for a turn waiting for capacity or an
          // answered action it only ends the settlement (the claim honours
          // the marker for recovering turns alone, as before). The wake is
          // registered only when nothing else is pending, which the claim
          // loop would otherwise run right after the stop; else the marker
          // waits for the session's next wake.
          await markWorkerLossResumeExpired(tx as unknown as Database, candidate, turn);
          if (turn.status !== "recovering") return outcome;
          const [pending] = await rawRows<{ pending: boolean }>(
            tx as unknown as Database,
            sql`
            select exists (
              select 1 from session_turns queued
              where queued.workspace_id = ${candidate.workspaceId}
                and queued.session_id = ${candidate.sessionId} and queued.status = 'queued'
            ) or exists (
              select 1 from session_system_updates input
              where input.workspace_id = ${candidate.workspaceId}
                and input.session_id = ${candidate.sessionId} and input.state = 'pending'
            ) as pending`,
          );
          if (pending?.pending) return outcome;
        }
        await registerSessionWorkflowWakeInTransaction(tx as unknown as Database, {
          accountId: candidate.accountId,
          workspaceId: candidate.workspaceId,
          sessionId: candidate.sessionId,
          temporalWorkflowId,
          reason: `session_work_reconcile:${reason ?? "control_settlement"}`,
        });
        return { ...outcome, registered: true };
      }
      if (reason === null) return outcome;
      // A worker loss nothing resumed within its window is not run again.
      // Pause is the person's own wait: a paused one still parks idle and
      // Resume continues it.
      if (expiry && turn && turn.status === "recovering") {
        const windowMs = workerLossResumeWindowMs(expiry.processExitDeadlineMs);
        const [loss] = await rawRows<{ expired: boolean }>(
          tx as unknown as Database,
          sql`
          select coalesce((
            select attempt.state = 'closed' and attempt.outcome = 'lease_lost_recoverable'
              and coalesce(attempt.closed_at, attempt.updated_at)
                < now() - make_interval(secs => ${windowMs / 1000}::double precision)
            from session_turn_attempts attempt
            where attempt.workspace_id = ${candidate.workspaceId}
              and attempt.session_id = ${candidate.sessionId}
              and attempt.turn_id = ${turn.id}
            order by attempt.execution_generation desc, attempt.updated_at desc, attempt.id desc
            limit 1
          ), false) as expired`,
        );
        if (
          loss?.expired &&
          (
            await evaluateSessionControl(
              tx as unknown as Database,
              candidate.workspaceId,
              candidate.sessionId,
              { workspaceControl: locks.control ?? undefined },
            )
          ).state === "active"
        ) {
          const expired: ExpiredWorkerLoss = {
            ...candidate,
            workflowId: temporalWorkflowId,
            turnId: turn.id,
            executionGeneration: turn.executionGeneration,
            windowMs,
          };
          // Nothing left to settle: stop it now, without a wake that a worker
          // still on the previous release could claim.
          if (reason === "active_turn") {
            return { ...outcome, stop: { kind: "expired_worker_loss", loss: expired } };
          }
          // Its dead worker's requests still need this wake's reconciliation;
          // the marker makes the claim after it stop the turn instead.
          await markWorkerLossResumeExpired(tx as unknown as Database, candidate, turn);
        }
      }
      await registerSessionWorkflowWakeInTransaction(tx as unknown as Database, {
        accountId: candidate.accountId,
        workspaceId: candidate.workspaceId,
        sessionId: candidate.sessionId,
        temporalWorkflowId,
        reason: `session_work_reconcile:${reason}`,
      });
      // A paced goal continuation whose delayed wake was lost (acknowledged
      // before its deadline) keeps that deadline, as the materializer would
      // re-arm it, without an extra workflow activation to learn it.
      if (reason === "goal_continuation" && lockedWake?.reason === GOAL_IDLE_BACKOFF_WAKE_REASON) {
        await tx
          .update(schema.sessionWorkflowWakeOutbox)
          .set({ reason: GOAL_IDLE_BACKOFF_WAKE_REASON, nextAttemptAt: lockedWake.nextAttemptAt })
          .where(
            and(
              eq(schema.sessionWorkflowWakeOutbox.workspaceId, candidate.workspaceId),
              eq(schema.sessionWorkflowWakeOutbox.sessionId, candidate.sessionId),
            ),
          );
      }
      // Reserve the accepted machine input as its producer does when it
      // wakes an idle session; the claim's ACK gate keeps it until then.
      if (reason === "machine_input" && session.status === "idle") {
        await tx
          .update(schema.sessions)
          .set({ status: "queued", updatedAt: new Date() })
          .where(
            and(
              eq(schema.sessions.workspaceId, candidate.workspaceId),
              eq(schema.sessions.id, candidate.sessionId),
            ),
          );
      }
      return { ...outcome, registered: true };
    }),
  );
}

/** Set the worker-loss expiry marker on this execution of the turn: the
 * claim after the next wake stops it instead of running it. */
async function markWorkerLossResumeExpired(
  tx: Database,
  candidate: Candidate,
  turn: {
    id: string;
    metadata: Record<string, unknown>;
    executionGeneration: number;
    version: number;
  },
): Promise<void> {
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

/** Whether the session's turn is parked on a subscription capacity waiter,
 * which its own capacity transaction resumes. */
async function hasCapacityWaiter(tx: Database, candidate: Candidate): Promise<boolean> {
  const [row] = await rawRows<{ waiting: boolean }>(
    tx,
    sql`
    select exists (
      select 1 from subscription_capacity_waiters waiter
      where waiter.workspace_id = ${candidate.workspaceId}
        and waiter.session_id = ${candidate.sessionId}
    ) as waiting`,
  );
  return row?.waiting === true;
}

/**
 * Drop this session's pending schedule fires from before the session-work
 * cutover, skipping their runs with `scheduled_update_superseded`; the
 * schedule's next fire runs normally. A weeks-old fire is stale whatever woke
 * the session since, so both the reconciler's settlement and every claim
 * (before admission) call this: no claim of this release delivers one.
 * Returns how many fires were dropped.
 */
export async function supersedeScheduledFiresBeforeCutover(
  tx: Database,
  target: { accountId: string; workspaceId: string; sessionId: string },
): Promise<number> {
  const fires = await rawRows<{ run_id: string | null }>(
    tx,
    sql`
    update session_system_updates fire set state = 'superseded'
    where fire.workspace_id = ${target.workspaceId} and fire.session_id = ${target.sessionId}
      and fire.state = 'pending' and fire.kind = 'scheduled_occurrence'
      and fire.created_at < opengeni_private.session_work_cutover_v1()
    returning fire.scheduled_task_run_id::text as run_id`,
  );
  for (const runId of [...new Set(fires.flatMap((fire) => fire.run_id ?? []))].sort()) {
    await tx.execute(sql`select transition_scheduled_agent_run(
      ${target.accountId}::uuid, ${target.workspaceId}::uuid, ${runId}::uuid,
      ${target.sessionId}::uuid, null::uuid, 'skipped'::text,
      ${SUPERSEDED_FIRE_RUN_ERROR}::text)`);
  }
  return fires.length;
}

/** Stop a session stranded before the cutover after its stranded ancestors,
 * so a parent is settled before its child's terminal result reaches it (a
 * failed parent is not woken by a child's result). */
async function stopStrandedWithAncestors(
  sessionHasWork: SessionHasWork,
  db: Database,
  stranded: StrandedBeforeCutover,
  stop: StopStrandedBeforeCutover,
  depth = 0,
): Promise<number> {
  let stopped = 0;
  if (stranded.parentSessionId && depth < 32) {
    const parent = await reconcileCandidate(
      sessionHasWork,
      db,
      {
        accountId: stranded.accountId,
        workspaceId: stranded.workspaceId,
        sessionId: stranded.parentSessionId,
      },
      undefined,
      true,
    );
    if (parent.stop?.kind === "stranded_before_cutover") {
      stopped += await stopStrandedWithAncestors(
        sessionHasWork,
        db,
        parent.stop.stranded,
        stop,
        depth + 1,
      );
    }
  }
  if (await stop(db, stranded)) stopped++;
  return stopped;
}

/** A keyset cursor lets busy candidates coexist with later eligible sessions.
 * It is inventory progress only; every target is rechecked and a restart
 * safely begins another idempotent lap. */
export async function reconcileSessionWorkWith(
  sessionHasWork: SessionHasWork,
  db: Database,
  limit = 100,
  after: SessionWorkReconcileCursor | null = null,
  expiry?: WorkerLossExpiry,
  stopStranded?: StopStrandedBeforeCutover,
): Promise<{
  examined: number;
  registered: number;
  /** Expired worker losses, and turns stranded before the cutover, stopped
   * instead of woken. */
  stopped: number;
  /** Schedule fires stranded before the cutover, superseded. */
  superseded: number;
  failed: number;
  /** One entry per failed candidate, in inventory order. */
  failures: SessionWorkReconcileFailure[];
  cursor: SessionWorkReconcileCursor | null;
}> {
  const batchLimit = Math.max(1, Math.min(100, Math.floor(limit)));
  let registered = 0;
  let stopped = 0;
  let superseded = 0;
  const failures: SessionWorkReconcileFailure[] = [];
  const settle = async (candidate: Candidate, strandedOnly: boolean) => {
    try {
      const outcome = await reconcileCandidate(
        sessionHasWork,
        db,
        candidate,
        strandedOnly ? undefined : expiry,
        strandedOnly,
      );
      if (outcome.registered) registered++;
      superseded += outcome.superseded;
      // Its own transaction, after the reconciler's locks are released; it
      // rechecks every condition under the canonical settlement locks.
      if (outcome.stop?.kind === "expired_worker_loss" && expiry) {
        if (await expiry.stop(db, outcome.stop.loss)) stopped++;
      } else if (outcome.stop?.kind === "stranded_before_cutover" && stopStranded) {
        stopped += await stopStrandedWithAncestors(
          sessionHasWork,
          db,
          outcome.stop.stranded,
          stopStranded,
        );
      }
    } catch (error) {
      // Lock conflicts are safely retryable on the next lap; anything else
      // stays visible to the caller.
      const failure = classifySessionWorkReconcileFailure(error);
      if (failure.sqlState !== "55P03") failures.push(failure);
    }
  };
  // Each lap begins with the one-time cutover settlement: sessions stranded
  // before the cutover that only this release may settle. The inventory
  // lists them instead of its ordinary candidates only while its caller's
  // transaction sets opengeni.session_work_cutover_settlement, which the
  // previous release's repair never does. Once settled they leave the
  // selection, so it is empty in steady state.
  if (after === null) {
    let settlementAfter: SessionWorkReconcileCursor | null = null;
    for (;;) {
      type SettlementRow = { account_id: string; workspace_id: string; session_id: string };
      const page: SessionWorkReconcileCursor | null = settlementAfter;
      const settlements: SettlementRow[] = await db.transaction(async (tx) => {
        await tx.execute(
          sql`select set_config('opengeni.session_work_cutover_settlement', 'on', true)`,
        );
        return await rawRows<SettlementRow>(
          tx as unknown as Database,
          sql`
          select * from opengeni_private.list_quiescence_receipt_wake_repairs_v1(
            ${batchLimit}, ${page?.workspaceId ?? null}::uuid,
            ${page?.sessionId ?? null}::uuid)`,
        );
      });
      for (const row of settlements) {
        await settle(
          { accountId: row.account_id, workspaceId: row.workspace_id, sessionId: row.session_id },
          true,
        );
      }
      const last: SettlementRow | undefined = settlements.at(-1);
      if (settlements.length < batchLimit || !last) break;
      settlementAfter = { workspaceId: last.workspace_id, sessionId: last.session_id };
    }
  }
  // The inventory keeps its historical name (it began as the quiescence
  // receipt inventory) so the previous release's caller keeps its grant. This
  // release selects the session-work inventory for its transaction; the
  // previous release's call, which does not, keeps its original candidates.
  type InventoryRow = { account_id: string; workspace_id: string; session_id: string };
  const rows: InventoryRow[] = await db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('opengeni.session_work_inventory', 'v2', true)`);
    return await rawRows<InventoryRow>(
      tx as unknown as Database,
      sql`
      select * from opengeni_private.list_quiescence_receipt_wake_repairs_v1(
        ${batchLimit}, ${after?.workspaceId ?? null}::uuid, ${after?.sessionId ?? null}::uuid)`,
    );
  });
  for (const row of rows) {
    await settle(
      { accountId: row.account_id, workspaceId: row.workspace_id, sessionId: row.session_id },
      false,
    );
  }
  const last = rows.at(-1);
  return {
    examined: rows.length,
    registered,
    stopped,
    superseded,
    failed: failures.length,
    failures,
    cursor:
      rows.length === batchLimit && last
        ? { workspaceId: last.workspace_id, sessionId: last.session_id }
        : null,
  };
}
