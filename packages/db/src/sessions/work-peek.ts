import {
  SESSION_SYSTEM_UPDATE_WAKE_CLASS,
  type SessionSystemUpdateKind,
} from "@opengeni/contracts";
import { type SQL, and, asc, desc, eq, gt, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import * as schema from "../schema";
import { compactionFailureHoldSequenceTx } from "../compaction-failure-hold";
import { type Database, withRlsContext, withWorkspaceRls } from "../database";
import { runnableQueuedTurnExists } from "../machine-owner-wait";
import { pauseResponseTrigger } from "../pause-response-trigger";
import { IDLE_COMMAND_CONTAINMENT_REASON } from "../sandbox/command-containment";
import { sessionMayHaveClosedAttemptAwaitingQuiescence } from "../sandbox/workspace-mutation-authority";
import type { SessionAdmissionFence } from "../session-admission-block";
import {
  sessionAttemptPendingWritersSql,
  sessionQuiescenceCandidateAttemptIdsSql,
} from "../session-attempt-writers";
import { SessionControlInvariantError } from "../session-control/errors";
import {
  evaluateSessionControl,
  evaluateSessionControls,
} from "../session-control/effective-control";
import {
  type SessionInputHold,
  sessionInputHoldTx,
  systemUpdatePastHoldSql,
} from "../session-input-hold";
import { sessionRealtimeIsActiveInTransaction } from "../session-realtime";
import type { SessionWorkReason } from "../session-work-reconciler";
import {
  readSubscriptionCoreWaiterInTransaction,
  subscriptionCoreCodexCapacityWaitRef,
} from "../subscriptions/capacity-waits";
import { systemUpdateMayWakeSession } from "../system-update-wake-policy";
import { sessionInputWaitDecidingTurnSql, sessionInputWaitStateTx } from "./input-wait-state";
import { scheduledHumanWaitDeadlineInRlsContext } from "./scheduled-human-wait";
import {
  type SandboxLifecycleWait,
  type SandboxSetupOutcomeUnknown,
  type SandboxSetupRecoveryExhausted,
  type SessionTurnRecoveryRetry,
  recoveryHoldUntil,
  sandboxLifecycleWaitFromTurnMetadata,
  sandboxLifecycleWaitIsPending,
  sandboxSetupOutcomeUnknownFromTurnMetadata,
  sandboxSetupRecoveryExhaustedFromTurnMetadata,
  sessionTurnRecoveryRetryFromMetadata,
} from "./turn-metadata";
import { inStates } from "../sql-states";

export type SessionAttemptActivityRef = {
  workflowId: string;
  workflowRunId: string;
  activityId: string;
  quiesced: boolean;
};

export type SessionWorkPeek =
  | { kind: "unavailable" }
  | {
      kind: "attempt-owned";
      turnId: string;
      attemptId: string;
      executionGeneration: number;
      activityRef: SessionAttemptActivityRef;
    }
  | {
      kind: "runnable";
      admissionFence?: SessionAdmissionFence;
      /** Wake revision observed with the fence; a later wake makes a block stale. */
      admissionWakeRevision?: number;
    }
  | {
      kind: "admission-blocked";
      reason?:
        | "sandbox_setup_outcome_unknown"
        | "sandbox_setup_recovery_exhausted"
        | "recovery_backoff";
      ref?: SandboxSetupOutcomeUnknown | SandboxSetupRecoveryExhausted | SessionTurnRecoveryRetry;
    }
  | {
      kind: "sandbox-lifecycle-wait";
      ref: SandboxLifecycleWait;
    }
  | {
      kind: "approval-pending";
      triggerEventId: string;
      admissionFence?: SessionAdmissionFence;
      admissionWakeRevision?: number;
    }
  | {
      kind: "approval-wait";
      humanInputRequestId?: string;
      interactionInterventionId?: string;
      /** The scheduled run's approval timeout is the earliest deadline. */
      scheduledRunTimeout?: { runId: string; turnId: string };
      expiresAt?: string;
    }
  | {
      kind: "capacity-wait";
      ref: {
        provider?: "codex" | "xai" | "claude" | "antigravity" | "cursor" | "api_key";
        waiterId: string;
        generation: number;
        nextCheckAt: string;
        wakeRevision: number;
      };
    }
  | { kind: "interruption-pending"; attemptId: string }
  | { kind: "cancellation-wait"; attemptId: string }
  | {
      kind: "input-wait";
      disposition: "held" | "timeout" | "superseded";
      waitTurnId: string;
      deadlineAt: string;
    }
  | { kind: "read-only" }
  | { kind: "idle" };

/**
 * Return an exact attempt whose logical interruption or same-turn recovery
 * request settled but whose physical quiescence receipt is still missing.
 * Durable Pause/Steer interruptions deliberately search all predecessors: a
 * recovery race can create a newer generation before their receipt arrives.
 * A recovery-only row blocks admission only while it is the session's newest
 * attempt. A later admitted attempt is durable proof that pre-fix code already
 * crossed that recovery boundary; replaying every historical recovery receipt
 * on the user's next prompt would add unbounded critical-path work. Historical
 * rows remain available for the bounded operator cleanup.
 */
export async function nextSessionAttemptAwaitingQuiescence(
  db: Database,
  workspaceId: string,
  sessionId: string,
  writerMode: "physical" | "inference" = "physical",
  settling?: TurnEndSettlingAttempt,
): Promise<{
  attemptId: string;
} | null> {
  if (!(await sessionMayHaveClosedAttemptAwaitingQuiescence(db, { workspaceId, sessionId }))) {
    return null;
  }
  // The attempt's own outcome-unknown writes its quiesced release settles
  // (`releaseLeaseHolder` with `workspaceWritersQuiesced`).
  const ownTurnWriteSettledAtRelease = settling?.ownTurnWritesSettleIn
    ? (admission: SQL) => sql`(${admission}.actor_kind = 'turn'
        and ${admission}.holder_kind = 'turn'
        and ${admission}.holder_id = ${`turn-attempt:${settling.attemptId}`}
        and ${admission}.sandbox_group_id = ${settling.ownTurnWritesSettleIn}
        and ${admission}.provider_outcome is null)`
    : undefined;
  // The settling attempt's open processes are closed with its tools after
  // the turn-end review; only what that close does not settle holds it: an
  // admission of its own still unsettled (an unknown provider outcome its
  // release does not settle) or a settled interruption still owing its
  // receipt. After the close (`strict`) its writers all count, except what
  // its release settles.
  const settlingExclusion =
    settling && settling.writers === "settling"
      ? sql`(${schema.sessionTurnAttempts.id} <> ${settling.attemptId} or exists (
          select 1 from sandbox_workspace_mutation_admissions admission
          where admission.workspace_id = ${workspaceId}
            and admission.session_id = ${sessionId}
            and admission.settled_at is null
            and admission.attempt_id = ${settling.attemptId}
            and admission.actor_kind <> 'process'
            ${ownTurnWriteSettledAtRelease ? sql`and not ${ownTurnWriteSettledAtRelease(sql`admission`)}` : sql``}
            and not exists (
              select 1 from sandbox_retained_processes process
              where process.workspace_id = ${workspaceId}
                and process.session_id = ${sessionId}
                and process.parent_admission_id = admission.id
                and (process.state = 'active' or exists (
                  select 1 from session_background_commands command
                  where command.retained_process_id = process.id
                    and command.state in ('running', 'stopping')
                ))
            )
        ) or exists (
          select 1 from session_attempt_interruptions interruption
          where interruption.workspace_id = ${workspaceId}
            and interruption.session_id = ${sessionId}
            and interruption.attempt_id = ${settling.attemptId}
            and interruption.state in ('settled', 'rejected_stale')
        ))`
      : settling && ownTurnWriteSettledAtRelease
        ? sql`(${schema.sessionTurnAttempts.id} <> ${settling.attemptId}
            or ${schema.sessionTurnAttempts.outcome} = 'interrupted_recoverable'
            or ${sessionAttemptPendingWritersSql(sql`${schema.sessionTurnAttempts}`, writerMode, {
              ignoreAdmission: ownTurnWriteSettledAtRelease,
            })}
            or exists (
              select 1 from session_attempt_interruptions interruption
              where interruption.workspace_id = ${workspaceId}
                and interruption.session_id = ${sessionId}
                and interruption.attempt_id = ${settling.attemptId}
                and interruption.state in ('settled', 'rejected_stale')
            ))`
        : undefined;
  const [row] = await db
    .select({
      attemptId: schema.sessionTurnAttempts.id,
    })
    .from(schema.sessionTurnAttempts)
    .where(
      and(
        eq(schema.sessionTurnAttempts.workspaceId, workspaceId),
        eq(schema.sessionTurnAttempts.sessionId, sessionId),
        eq(schema.sessionTurnAttempts.state, "closed"),
        isNull(schema.sessionTurnAttempts.quiescedAt),
        settlingExclusion,
        // Only rows that can satisfy the predicate below; without this every
        // closed attempt in the session's history runs its subqueries.
        sql`${schema.sessionTurnAttempts.id} in ${sessionQuiescenceCandidateAttemptIdsSql({
          workspaceId,
          sessionId,
        })}`,
        sql`(
          ${sessionAttemptPendingWritersSql(sql`${schema.sessionTurnAttempts}`, writerMode)}
          or exists (
            select 1
            from session_attempt_interruptions interruption
            where interruption.workspace_id = ${schema.sessionTurnAttempts.workspaceId}
              and interruption.session_id = ${schema.sessionTurnAttempts.sessionId}
              and interruption.attempt_id = ${schema.sessionTurnAttempts.id}
              and interruption.state in ('settled', 'rejected_stale')
          )
          or (
            ${schema.sessionTurnAttempts.outcome} = 'interrupted_recoverable'
            and not exists (
              select 1
              from session_turn_attempts successor
              where successor.account_id = ${schema.sessionTurnAttempts.accountId}
                and successor.workspace_id = ${schema.sessionTurnAttempts.workspaceId}
                and successor.session_id = ${schema.sessionTurnAttempts.sessionId}
                and (
                  successor.started_at > ${schema.sessionTurnAttempts.startedAt}
                  or (
                    successor.started_at = ${schema.sessionTurnAttempts.startedAt}
                    and successor.id > ${schema.sessionTurnAttempts.id}
                  )
                )
            )
            and exists (
              select 1
              from session_events event
              where event.account_id = ${schema.sessionTurnAttempts.accountId}
                and event.workspace_id = ${schema.sessionTurnAttempts.workspaceId}
                and event.session_id = ${schema.sessionTurnAttempts.sessionId}
                and event.turn_id = ${schema.sessionTurnAttempts.turnId}
                and event.turn_attempt_id = ${schema.sessionTurnAttempts.id}
                and event.type = 'turn.recovery.requested'
            )
          )
        )`,
      ),
    )
    .orderBy(asc(schema.sessionTurnAttempts.closedAt), asc(schema.sessionTurnAttempts.id))
    .limit(1);
  return row ?? null;
}

/**
 * The closures that keep a logical turn `recovering` for another attempt and
 * record a `turn.recovery.requested` event: an interruption (Pause, provider
 * recovery, worker shutdown) or a worker death found by heartbeat timeout
 * (`lease_lost_recoverable`). Either can carry a quiescence receipt once the
 * exact activity is proven gone with every writer settled, and either parks a
 * paused session idle with its receipt.
 */
export function isRecoverableRecoveryOutcome(outcome: string | null): boolean {
  return outcome === "interrupted_recoverable" || outcome === "lease_lost_recoverable";
}

/**
 * Return the exact current recovering turn's newest recoverable attempt when
 * a paused session is still projected as recovering: an interrupted attempt
 * whose physical receipt is already durable (a pre-fix/partial workflow), or
 * a worker-death closure still waiting for its receipt. This is DB-only
 * settlement work: the turn remains recovering for a later Resume and no
 * claim is admitted.
 */
async function pausedSessionAttemptAwaitingRecoveryProjection(
  db: Database,
  workspaceId: string,
  sessionId: string,
  activeTurnId: string,
): Promise<{ attemptId: string } | null> {
  const [row] = await db
    .select({ attemptId: schema.sessionTurnAttempts.id })
    .from(schema.sessionTurnAttempts)
    .innerJoin(
      schema.sessionTurns,
      and(
        eq(schema.sessionTurns.workspaceId, schema.sessionTurnAttempts.workspaceId),
        eq(schema.sessionTurns.id, schema.sessionTurnAttempts.turnId),
      ),
    )
    .where(
      and(
        eq(schema.sessionTurnAttempts.workspaceId, workspaceId),
        eq(schema.sessionTurnAttempts.sessionId, sessionId),
        eq(schema.sessionTurnAttempts.turnId, activeTurnId),
        eq(schema.sessionTurnAttempts.state, "closed"),
        // An interrupted attempt parks once its receipt is durable. A worker
        // death closure (`lease_lost_recoverable`) gets no receipt from its
        // dead worker: the reconciliation this routes to proves the activity
        // gone and its writers settled, then writes the receipt and parks in
        // one transaction. Only the turn's newest attempt can be that one.
        sql`(
          (${schema.sessionTurnAttempts.outcome} = 'interrupted_recoverable'
            and ${schema.sessionTurnAttempts.quiescedAt} is not null)
          or (${schema.sessionTurnAttempts.outcome} = 'lease_lost_recoverable'
            and not exists (
              select 1 from session_turn_attempts successor
              where successor.workspace_id = ${schema.sessionTurnAttempts.workspaceId}
                and successor.session_id = ${schema.sessionTurnAttempts.sessionId}
                and successor.turn_id = ${schema.sessionTurnAttempts.turnId}
                and (successor.started_at > ${schema.sessionTurnAttempts.startedAt}
                  or (successor.started_at = ${schema.sessionTurnAttempts.startedAt}
                    and successor.id > ${schema.sessionTurnAttempts.id}))))
        )`,
        eq(schema.sessionTurns.status, "recovering"),
        isNull(schema.sessionTurns.activeAttemptId),
        // Provider recovery closes an attempt through its recovery-request
        // event, not an interruption row. Match the receipt transaction's two
        // evidence paths without borrowing an event from another attempt.
        sql`(exists (
          select 1 from session_attempt_interruptions interruption
          where interruption.workspace_id = ${schema.sessionTurnAttempts.workspaceId}
            and interruption.session_id = ${schema.sessionTurnAttempts.sessionId}
            and interruption.attempt_id = ${schema.sessionTurnAttempts.id}
            and interruption.state in ('settled', 'rejected_stale')
        ) or exists (
          select 1 from session_events event
          where event.account_id = ${schema.sessionTurnAttempts.accountId}
            and event.workspace_id = ${schema.sessionTurnAttempts.workspaceId}
            and event.session_id = ${schema.sessionTurnAttempts.sessionId}
            and event.turn_id = ${schema.sessionTurnAttempts.turnId}
            and event.turn_attempt_id = ${schema.sessionTurnAttempts.id}
            and event.type = 'turn.recovery.requested'
        ))`,
      ),
    )
    .orderBy(desc(schema.sessionTurnAttempts.startedAt), desc(schema.sessionTurnAttempts.id))
    .limit(1);
  return row ?? null;
}

export async function latestSessionAttemptInterruption(
  db: Database,
  workspaceId: string,
  sessionId: string,
): Promise<{
  attemptId: string;
  quiescedAt: Date | null;
  interruptionState: string;
} | null> {
  const [latestAttempt] = await db
    .select({
      attemptId: schema.sessionTurnAttempts.id,
      quiescedAt: schema.sessionTurnAttempts.quiescedAt,
    })
    .from(schema.sessionTurnAttempts)
    .where(
      and(
        eq(schema.sessionTurnAttempts.workspaceId, workspaceId),
        eq(schema.sessionTurnAttempts.sessionId, sessionId),
      ),
    )
    .orderBy(desc(schema.sessionTurnAttempts.startedAt), desc(schema.sessionTurnAttempts.id))
    .limit(1);
  if (!latestAttempt) return null;
  const [interruption] = await db
    .select({ state: schema.sessionAttemptInterruptions.state })
    .from(schema.sessionAttemptInterruptions)
    .where(
      and(
        eq(schema.sessionAttemptInterruptions.workspaceId, workspaceId),
        eq(schema.sessionAttemptInterruptions.sessionId, sessionId),
        eq(schema.sessionAttemptInterruptions.attemptId, latestAttempt.attemptId),
      ),
    )
    .orderBy(
      desc(schema.sessionAttemptInterruptions.requestedAt),
      desc(schema.sessionAttemptInterruptions.id),
    )
    .limit(1);
  return interruption
    ? {
        ...latestAttempt,
        interruptionState: interruption.state,
      }
    : null;
}

export async function queuedSteerHasUnquiescedPredecessor(
  db: Database,
  workspaceId: string,
  sessionId: string,
  predecessorAttemptIds: string[],
): Promise<boolean> {
  if (predecessorAttemptIds.length === 0) return false;
  const [row] = await db
    .select({ attemptId: schema.sessionTurnAttempts.id })
    .from(schema.sessionTurnAttempts)
    .innerJoin(
      schema.sessionAttemptInterruptions,
      and(
        eq(schema.sessionAttemptInterruptions.workspaceId, schema.sessionTurnAttempts.workspaceId),
        eq(schema.sessionAttemptInterruptions.sessionId, schema.sessionTurnAttempts.sessionId),
        eq(schema.sessionAttemptInterruptions.attemptId, schema.sessionTurnAttempts.id),
      ),
    )
    .where(
      and(
        eq(schema.sessionTurnAttempts.workspaceId, workspaceId),
        eq(schema.sessionTurnAttempts.sessionId, sessionId),
        inArray(schema.sessionTurnAttempts.id, predecessorAttemptIds),
        isNull(schema.sessionTurnAttempts.quiescedAt),
        inArray(schema.sessionAttemptInterruptions.state, [
          "pending",
          "delivered",
          "acknowledged",
          "settled",
          "rejected_stale",
        ]),
      ),
    )
    .limit(1);
  return row !== undefined;
}

/** A pending background-command result that reports an idle containment
 * stop. Nothing used the box, so the notice wakes nothing on its own, not even
 * a held wait: it rides along with the next turn, which a person, another
 * input or the wait's timeout starts. */
export function passiveCommandNoticeSql() {
  return sql<boolean>`(${schema.sessionSystemUpdates.kind} = 'background_command_result'
    and ${schema.sessionSystemUpdates.payload} ->> 'state' = 'lost'
    and ${schema.sessionSystemUpdates.payload} ->> 'reason' = ${IDLE_COMMAND_CONTAINMENT_REASON})`;
}

/** The in-memory twin of `passiveCommandNoticeSql`, for updates already read. */
export function isPassiveCommandNotice(update: { kind: string; payload: Record<string, unknown> }) {
  return (
    update.kind === "background_command_result" &&
    update.payload.state === "lost" &&
    update.payload.reason === IDLE_COMMAND_CONTAINMENT_REASON
  );
}

async function pendingAgentSteerExistsTx(
  db: Database,
  workspaceId: string,
  sessionId: string,
): Promise<boolean> {
  const [row] = await db
    .select({ id: schema.sessionSystemUpdates.id })
    .from(schema.sessionSystemUpdates)
    .where(
      and(
        eq(schema.sessionSystemUpdates.workspaceId, workspaceId),
        eq(schema.sessionSystemUpdates.sessionId, sessionId),
        eq(schema.sessionSystemUpdates.state, "pending"),
        eq(schema.sessionSystemUpdates.kind, "agent_steer_instruction"),
      ),
    )
    .limit(1);
  return row !== undefined;
}

/**
 * Whether the compaction-failure hold (`compactionFailureHoldSequenceTx`) is
 * what keeps this idle session from running: a hold applies, and neither an
 * Agent Steer nor any input committed after the failure is pending.
 */
export async function sessionHeldByCompactionFailureTx(
  db: Database,
  workspaceId: string,
  sessionId: string,
): Promise<boolean> {
  const holdSequence = await compactionFailureHoldSequenceTx(db, workspaceId, sessionId);
  if (holdSequence === null) return false;
  if (await pendingAgentSteerExistsTx(db, workspaceId, sessionId)) return false;
  const newer = await pendingSystemUpdateWakeClassesTx(db, workspaceId, sessionId, {
    hold: { kind: "compaction_failure", sequence: holdSequence },
  });
  return !newer.immediate && !newer.deferred && !newer.command;
}

/** Read durable session state without reserving a turn-worker slot or mutating it. */
/**
 * Which wake classes are represented among a session's pending machine inputs.
 * `immediate` kinds make the session runnable even against a current
 * `wait_for_input` declaration; deferred child notices only do so without one.
 * Command results are separate: only a current explicit wait lets them wake,
 * and an idle-containment notice never does (see `passiveCommandNoticeSql`).
 * `hold` limits the answer to inputs that may run despite a stop or
 * compaction-failure hold (`sessionInputHoldTx`).
 */
export async function pendingSystemUpdateWakeClassesTx(
  db: Database,
  workspaceId: string,
  sessionId: string,
  options: { hold?: SessionInputHold | null } = {},
): Promise<{ immediate: boolean; deferred: boolean; command: boolean }> {
  const hold = options.hold ?? null;
  const rows = await db
    .selectDistinct({
      kind: schema.sessionSystemUpdates.kind,
      passive: passiveCommandNoticeSql(),
    })
    .from(schema.sessionSystemUpdates)
    .where(
      and(
        eq(schema.sessionSystemUpdates.workspaceId, workspaceId),
        eq(schema.sessionSystemUpdates.sessionId, sessionId),
        eq(schema.sessionSystemUpdates.state, "pending"),
        hold === null ? undefined : systemUpdatePastHoldSql(db, workspaceId, sessionId, hold),
      ),
    );
  let immediate = false;
  let deferred = false;
  let command = false;
  for (const row of rows) {
    if (row.kind === "background_command_result") {
      if (!row.passive) command = true;
      continue;
    }
    const wakeClass =
      SESSION_SYSTEM_UPDATE_WAKE_CLASS[row.kind as SessionSystemUpdateKind] ?? "immediate";
    if (wakeClass === "deferred") deferred = true;
    else immediate = true;
  }
  return { immediate, deferred, command };
}

/**
 * Whether a session workflow acting on this peek starts a turn: runnable work,
 * an answered approval, an input wait whose deadline passed (its timeout is
 * the next turn), or a deadline-bound approval wait whose deadline passed (the
 * workflow expires it, and the expiry answer resumes the turn). A held wait,
 * an approval or capacity wait before its deadline, a pause or an admission
 * block starts nothing.
 */
export function sessionWorkPeekStartsTurn(peek: SessionWorkPeek, nowMs = Date.now()): boolean {
  if (peek.kind === "approval-wait") {
    // The workflows' own condition for timing this wait out.
    return Boolean(
      (peek.humanInputRequestId || peek.interactionInterventionId || peek.scheduledRunTimeout) &&
      peek.expiresAt &&
      Date.parse(peek.expiresAt) <= nowMs,
    );
  }
  return (
    peek.kind === "runnable" ||
    peek.kind === "approval-pending" ||
    (peek.kind === "input-wait" && peek.disposition === "timeout")
  );
}

/**
 * The attempt whose turn just settled while its finalization still runs, and
 * which of its writers a peek ignores (`peekSessionWork`): `settling` before
 * finalization closes the attempt's tools, `strict` after.
 * `ownTurnWritesSettleIn`, a sandbox group, says the attempt's quiesced
 * release will settle its own outcome-unknown writes on that group (its
 * writer drain covers them), so they do not hold the next turn either.
 */
export type TurnEndSettlingAttempt = {
  attemptId: string;
  writers: "settling" | "strict";
  ownTurnWritesSettleIn?: string;
};

type TurnEndWaiting = {
  /** Changes when what may start a turn changes. */
  structural: string;
  /** The event cursor while a turn is open (an answer to it), else null. */
  events: string | null;
  goalArmed: boolean;
  /** Nothing but an armed goal continuation may start a turn. */
  goalOnly: boolean;
  /** Nothing but a compaction request may start a turn. */
  compactionOnly: boolean;
};

/**
 * What may start this session's next turn besides `turnId`: other unfinished
 * turns, pending machine input, a turn still open (waiting on a person or
 * recovering), a passed wait deadline the wait's deciding turn still owns (a
 * superseded wait is cleared, not timed out), a compaction request or, with
 * `goal`, an armed goal continuation. Null when none of these holds. One
 * statement over the session row, the queue and pending-update indexes.
 */
async function sessionInputWaitingBesideTurn(
  db: Database,
  workspaceId: string,
  sessionId: string,
  turnId: string,
  options: { goal: boolean },
): Promise<TurnEndWaiting | null> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb.execute<{
      turns: number | string;
      updates: number | string;
      newest: string | Date | null;
      open_turn: boolean;
      wait_due: boolean;
      compact: boolean;
      goal_armed: boolean;
      sequence: number | string | null;
    }>(sql`select
      (select count(*) from ${schema.sessionTurns}
        where ${schema.sessionTurns.workspaceId} = ${workspaceId}
          and ${schema.sessionTurns.sessionId} = ${sessionId}
          and ${schema.sessionTurns.status} in ('queued', 'running', 'requires_action')
          and ${schema.sessionTurns.id} <> ${turnId}) as turns,
      pending.updates,
      pending.newest,
      ${schema.sessions.activeTurnId} is not null as open_turn,
      case when ${schema.sessions.inputWaitTurnId} is not null
          and ${schema.sessions.inputWaitUntil} <= now()
        then coalesce(${schema.sessions.inputWaitTurnId} = (
          select deciding.id from ${schema.sessionTurns} deciding
          where deciding.workspace_id = ${workspaceId} and deciding.session_id = ${sessionId}
            and deciding.finished_at is not null
            and ${sessionInputWaitDecidingTurnSql(
              {
                id: sql`deciding.id`,
                source: sql`deciding.source`,
                workspaceId: sql`deciding.workspace_id`,
                sessionId: sql`deciding.session_id`,
                finishedAt: sql`deciding.finished_at`,
                metadata: sql`deciding.metadata`,
              },
              sql`${schema.sessions.inputWaitTurnId}`,
            )}
          order by deciding.finished_at desc, deciding.position desc, deciding.created_at desc
          limit 1
        ), false)
        else false end as wait_due,
      ${schema.sessions.compactRequested} as compact,
      ${
        options.goal
          ? sql`exists (select 1 from ${schema.sessionGoals} goal
              where goal.workspace_id = ${workspaceId} and goal.session_id = ${sessionId}
                and goal.status = 'active'
                and goal.continuation_wake_revision > goal.continuation_observed_revision)`
          : sql`false`
      } as goal_armed,
      case when ${schema.sessions.activeTurnId} is not null then
        (select ${schema.sessionEventCursors.lastSequence} from ${schema.sessionEventCursors}
          where ${schema.sessionEventCursors.accountId} = ${schema.sessions.accountId}
            and ${schema.sessionEventCursors.workspaceId} = ${workspaceId}
            and ${schema.sessionEventCursors.sessionId} = ${sessionId})
      end as sequence
      from ${schema.sessions}
      cross join (select count(*) as updates, max(${schema.sessionSystemUpdates.createdAt}) as newest
        from ${schema.sessionSystemUpdates}
        where ${schema.sessionSystemUpdates.workspaceId} = ${workspaceId}
          and ${schema.sessionSystemUpdates.sessionId} = ${sessionId}
          and ${schema.sessionSystemUpdates.state} = 'pending') pending
      where ${schema.sessions.workspaceId} = ${workspaceId}
        and ${schema.sessions.id} = ${sessionId}`);
    if (!row) return null;
    const turns = Number(row.turns);
    const updates = Number(row.updates);
    const besideGoal = turns > 0 || updates > 0 || row.open_turn || row.wait_due || row.compact;
    if (!besideGoal && !row.goal_armed) return null;
    const newest = row.newest instanceof Date ? row.newest.toISOString() : String(row.newest);
    return {
      structural: [
        turns,
        updates,
        newest,
        row.open_turn,
        row.wait_due,
        row.compact,
        row.goal_armed,
      ].join(":"),
      events: row.sequence === null ? null : String(row.sequence),
      goalArmed: row.goal_armed,
      goalOnly: !besideGoal,
      compactionOnly:
        row.compact &&
        turns === 0 &&
        updates === 0 &&
        !row.open_turn &&
        !row.wait_due &&
        !row.goal_armed,
    };
  });
}

/**
 * The session workflow's goal step (`maybeContinueGoal`), run from turn-end
 * review work when only an armed goal continuation is left, so its next turn
 * does not wait for that work. The step is the workflow's own: when it later
 * runs again it finds the continuation already materialized. Paced
 * (`deferred`) it is not run again before its deadline; once it decided
 * nothing (none, paused) or failed it is not run again by this review.
 */
export type TurnEndGoalContinuation = {
  due: (nowMs: number) => boolean;
  /** True when the step materialized a continuation (or found one queued). */
  run: () => Promise<boolean>;
};

export function createTurnEndGoalContinuation(
  step: () => Promise<{ action: string; notBefore?: Date | string | null }>,
  onError?: (error: unknown) => void,
): TurnEndGoalContinuation {
  let retryAt = 0;
  return {
    due: (nowMs) => nowMs >= retryAt,
    run: async () => {
      try {
        const result = await step();
        if (result.action === "continue") {
          retryAt = 0;
          return true;
        }
        if (result.action === "queue") {
          // Work beside the goal holds it; the peek sees that work itself.
          retryAt = Date.now() + 2_000;
          return true;
        }
        const notBefore =
          result.action === "deferred" && result.notBefore
            ? new Date(result.notBefore).getTime()
            : Number.NaN;
        retryAt = Number.isFinite(notBefore) ? notBefore : Number.POSITIVE_INFINITY;
        return false;
      } catch (error) {
        retryAt = Number.POSITIVE_INFINITY;
        onError?.(error);
        return false;
      }
    },
  };
}

/**
 * A probe for the turn-end work (workspace capture, recovery snapshot) of
 * `settling.attemptId`: true when the session peek would start the next turn
 * (`peekSessionWork`, `sessionWorkPeekStartsTurn`), so the work does not
 * delay ready work and does not give way to input that will only wait.
 * `writers` says which of the attempt's writers the peek ignores
 * (`TurnEndSettlingAttempt`). With `goal`, an armed goal continuation is
 * materialized here once the peek finds nothing else to do
 * (`TurnEndGoalContinuation`). The probe is polled while the work runs: one
 * indexed statement reads what may start a turn, and only then does the full
 * peek run, again when that changes or after `recheckMs` (the peek also
 * follows the clock: holds, retry backoff). New events matter only while a
 * turn is open (an answer to it) and re-peek at most every `eventCoalesceMs`.
 * A remembered approval wait is judged against the clock on every poll, so
 * its deadline is seen at once. With `compaction: false` a compaction request
 * alone does not count: that turn compacts the context without the sandbox.
 */
export function createTurnEndNextTurnProbe(
  db: Database,
  workspaceId: string,
  sessionId: string,
  settling: { turnId: string; attemptId: string },
  options: {
    recheckMs?: number;
    eventCoalesceMs?: number;
    writers?: TurnEndSettlingAttempt["writers"];
    ownTurnWritesSettleIn?: string;
    goal?: TurnEndGoalContinuation;
    compaction?: boolean;
  } = {},
): () => Promise<boolean> {
  const recheckMs = options.recheckMs ?? 2_000;
  const eventCoalesceMs = options.eventCoalesceMs ?? 500;
  const goal = options.goal;
  const target: TurnEndSettlingAttempt = {
    attemptId: settling.attemptId,
    writers: options.writers ?? "settling",
    ...(options.ownTurnWritesSettleIn
      ? { ownTurnWritesSettleIn: options.ownTurnWritesSettleIn }
      : {}),
  };
  const peek = async () =>
    await peekSessionWork(db, workspaceId, sessionId, false, undefined, target);
  let last: {
    structural: string;
    events: string | null;
    at: number;
    peek: SessionWorkPeek;
  } | null = null;
  return async () => {
    const waiting = await sessionInputWaitingBesideTurn(
      db,
      workspaceId,
      sessionId,
      settling.turnId,
      { goal: goal !== undefined },
    );
    const at = Date.now();
    if (
      waiting === null ||
      (waiting.goalOnly && !goal?.due(at)) ||
      (waiting.compactionOnly && options.compaction === false)
    ) {
      last = null;
      return false;
    }
    if (
      last &&
      last.structural === waiting.structural &&
      at - last.at < recheckMs &&
      (last.events === waiting.events || at - last.at < eventCoalesceMs)
    ) {
      return sessionWorkPeekStartsTurn(last.peek, at);
    }
    let observed = await peek();
    if (observed.kind === "idle" && waiting.goalArmed && goal?.due(Date.now())) {
      if (await goal.run()) observed = await peek();
    }
    last = { structural: waiting.structural, events: waiting.events, at, peek: observed };
    return sessionWorkPeekStartsTurn(observed, Date.now());
  };
}

/**
 * Whether this session has work: what a workflow wake would do for it right
 * now (`SessionWorkReason`), or null while it waits on something whose own
 * transaction or timer wakes it. This is the one definition the session-work
 * reconciler repairs lost wakes against. It is the admission peek plus the
 * machine-input wake policy the producers apply (`systemUpdateMayWakeSession`),
 * so a wake it asks for is one the workflow acts on and a machine input its
 * producer held stays held.
 */
export async function sessionHasWork(
  db: Database,
  workspaceId: string,
  sessionId: string,
): Promise<SessionWorkReason | null> {
  return await withWorkspaceRls(db, workspaceId, async (scoped) => {
    const [current] = await scoped
      .select({ sessionStatus: schema.sessions.status, turnStatus: schema.sessionTurns.status })
      .from(schema.sessions)
      .leftJoin(
        schema.sessionTurns,
        and(
          eq(schema.sessionTurns.workspaceId, schema.sessions.workspaceId),
          eq(schema.sessionTurns.sessionId, schema.sessions.id),
          eq(schema.sessionTurns.id, schema.sessions.activeTurnId),
        ),
      )
      .where(and(eq(schema.sessions.workspaceId, workspaceId), eq(schema.sessions.id, sessionId)))
      .limit(1);
    // A cancelled session is terminal: its workflow claims nothing more. A
    // running turn belongs to its live attempt, whose settlement wakes.
    if (!current || current.sessionStatus === "cancelled" || current.turnStatus === "running") {
      return null;
    }
    const peek = await peekSessionWork(scoped, workspaceId, sessionId);
    switch (peek.kind) {
      case "interruption-pending":
      case "cancellation-wait":
        return "control_settlement";
      case "approval-pending":
        return "approval";
      case "input-wait":
        return peek.disposition === "held" ? null : "input_wait";
      case "runnable":
        break;
      case "idle":
        // Nothing to admit, but an armed goal continuation is the workflow's
        // own work: its wake materializes it.
        return (await armedGoalContinuationIsWorkTx(scoped, workspaceId, sessionId))
          ? "goal_continuation"
          : null;
      default:
        return null;
    }
    const [session] = await scoped
      .select({
        accountId: schema.sessions.accountId,
        status: schema.sessions.status,
        activeTurnId: schema.sessions.activeTurnId,
        compactRequested: schema.sessions.compactRequested,
        inputWaitTurnId: schema.sessions.inputWaitTurnId,
        inputWaitUntil: schema.sessions.inputWaitUntil,
      })
      .from(schema.sessions)
      .where(and(eq(schema.sessions.workspaceId, workspaceId), eq(schema.sessions.id, sessionId)))
      .limit(1);
    if (!session) return null;
    if (session.activeTurnId) return "active_turn";
    if (
      await runnableQueuedTurnExists(scoped, {
        accountId: session.accountId,
        workspaceId,
        sessionId,
        sources: ["user", "api"],
      })
    ) {
      return "prompt";
    }
    if (session.compactRequested) return "compaction";
    // An expired or superseded input wait is work whether or not a pending
    // machine input may wake the session by itself.
    const wait = await sessionInputWaitStateTx(scoped, workspaceId, sessionId, session);
    if (wait.disposition === "timeout" || wait.disposition === "superseded") return "input_wait";
    if (await pendingMachineInputWakesSessionTx(scoped, workspaceId, sessionId, session)) {
      return "machine_input";
    }
    return (await armedGoalContinuationIsWorkTx(scoped, workspaceId, sessionId))
      ? "goal_continuation"
      : null;
  });
}

/**
 * Whether the session's active goal holds an armed continuation (its wake
 * revision ahead of the observed one) that a workflow wake acts on: the goal
 * materializer (`materializeGoalContinuation`) continues, queues or paces it
 * instead of declining without observing it. It declines, and the
 * obligation's own unblocking wakes it later, while the session is failed,
 * archived, paused, blocked or has a turn in flight or waiting, while a `wait_for_input`
 * holds it, while a terminal compaction failure or an exhausted Codex
 * failover suppresses it, and while a subscription capacity waiter owns it.
 */
export async function armedGoalContinuationIsWorkTx(
  db: Database,
  workspaceId: string,
  sessionId: string,
): Promise<boolean> {
  const [goal] = await db
    .select({
      status: schema.sessionGoals.status,
      armed: sql<boolean>`${schema.sessionGoals.continuationWakeRevision} > ${schema.sessionGoals.continuationObservedRevision}`,
      suppressedTurnId: schema.sessionGoals.continuationSuppressedTurnId,
    })
    .from(schema.sessionGoals)
    .where(
      and(
        eq(schema.sessionGoals.workspaceId, workspaceId),
        eq(schema.sessionGoals.sessionId, sessionId),
      ),
    )
    .limit(1);
  if (!goal || goal.status !== "active" || !goal.armed) return false;
  const [session] = await db
    .select({
      status: schema.sessions.status,
      activeTurnId: schema.sessions.activeTurnId,
      admissionBlock: schema.sessions.admissionBlock,
      inputWaitTurnId: schema.sessions.inputWaitTurnId,
      inputWaitUntil: schema.sessions.inputWaitUntil,
      contentArchiveState: schema.sessions.contentArchiveState,
      importedArchiveImportId: schema.sessions.importedArchiveImportId,
    })
    .from(schema.sessions)
    .where(and(eq(schema.sessions.workspaceId, workspaceId), eq(schema.sessions.id, sessionId)))
    .limit(1);
  if (
    !session ||
    session.status === "failed" ||
    session.status === "cancelled" ||
    session.contentArchiveState !== null ||
    session.importedArchiveImportId !== null ||
    session.activeTurnId !== null ||
    session.admissionBlock
  ) {
    return false;
  }
  // The chat may have been deleted since it was read above: it then has no
  // control, and no work.
  const controls = await evaluateSessionControls(db, workspaceId, [sessionId], {
    lock: "share",
    omitMissing: true,
  });
  if (controls.get(sessionId)?.state !== "active") return false;
  if ((await sessionInputWaitStateTx(db, workspaceId, sessionId, session)).disposition !== "none") {
    return false;
  }
  if ((await compactionFailureHoldSequenceTx(db, workspaceId, sessionId)) !== null) return false;
  const [inFlight] = await db
    .select({ id: schema.sessionTurns.id })
    .from(schema.sessionTurns)
    .where(
      and(
        eq(schema.sessionTurns.workspaceId, workspaceId),
        eq(schema.sessionTurns.sessionId, sessionId),
        inArray(schema.sessionTurns.status, [
          "running",
          "requires_action",
          "recovering",
          "waiting_capacity",
        ]),
      ),
    )
    .limit(1);
  if (inFlight) return false;
  if (await readSubscriptionCoreWaiterInTransaction(db, { workspaceId, sessionId })) return false;
  if (goal.suppressedTurnId) {
    const [latestFinished] = await db
      .select({ id: schema.sessionTurns.id })
      .from(schema.sessionTurns)
      .where(
        and(
          eq(schema.sessionTurns.workspaceId, workspaceId),
          eq(schema.sessionTurns.sessionId, sessionId),
          sql`${schema.sessionTurns.finishedAt} is not null`,
        ),
      )
      .orderBy(
        desc(schema.sessionTurns.finishedAt),
        desc(schema.sessionTurns.position),
        desc(schema.sessionTurns.createdAt),
      )
      .limit(1);
    if (latestFinished?.id === goal.suppressedTurnId) return false;
  }
  return true;
}

/** Whether a pending machine input of this idle, admissible session wakes it
 * by the producers' policy. The peek already said one is admissible. */
async function pendingMachineInputWakesSessionTx(
  db: Database,
  workspaceId: string,
  sessionId: string,
  session: { status: string; inputWaitTurnId: string | null; inputWaitUntil: Date | null },
): Promise<boolean> {
  // A live realtime conversation owns the session's turns.
  if (await sessionRealtimeIsActiveInTransaction(db, workspaceId, sessionId)) return false;
  // While an input hold applies only input past it may start an attempt (as
  // the peek decides).
  const inputHold = await sessionInputHoldTx(db, workspaceId, sessionId);
  const pending = await db
    .selectDistinct({
      kind: schema.sessionSystemUpdates.kind,
      passive: passiveCommandNoticeSql(),
    })
    .from(schema.sessionSystemUpdates)
    .where(
      and(
        eq(schema.sessionSystemUpdates.workspaceId, workspaceId),
        eq(schema.sessionSystemUpdates.sessionId, sessionId),
        eq(schema.sessionSystemUpdates.state, "pending"),
        inputHold === null
          ? undefined
          : systemUpdatePastHoldSql(db, workspaceId, sessionId, inputHold),
      ),
    );
  if (pending.length === 0) return false;
  const waitHeld =
    (await sessionInputWaitStateTx(db, workspaceId, sessionId, session)).disposition === "held";
  const [goal] = await db
    .select({ status: schema.sessionGoals.status })
    .from(schema.sessionGoals)
    .where(
      and(
        eq(schema.sessionGoals.workspaceId, workspaceId),
        eq(schema.sessionGoals.sessionId, sessionId),
      ),
    )
    .limit(1);
  return pending.some((input) =>
    systemUpdateMayWakeSession({
      kind: input.kind,
      passive: input.passive,
      waitHeld,
      goalStatus: goal?.status ?? null,
      sessionFailed: session.status === "failed",
    }),
  );
}

async function sessionRowExists(
  db: Database,
  workspaceId: string,
  sessionId: string,
): Promise<boolean> {
  const [row] = await db
    .select({ id: schema.sessions.id })
    .from(schema.sessions)
    .where(and(eq(schema.sessions.workspaceId, workspaceId), eq(schema.sessions.id, sessionId)))
    .limit(1);
  return row !== undefined;
}

export async function peekSessionWork(
  db: Database,
  workspaceId: string,
  sessionId: string,
  includeAdmissionFence = false,
  observerAccountId?: string,
  /**
   * The attempt whose turn just settled and whose finalization is still
   * running (turn-end review work). Peek as the session workflow will once
   * that work is done: a wait a later turn superseded counts as cleared, as
   * the workflow settles it before it peeks again. With `writers: "settling"`
   * (a bare attempt id) the attempt's open processes, which finalization
   * closes with its tools, do not count as awaiting quiescence; with
   * `"strict"` (after that close) nothing of the attempt is excluded.
   */
  settlingAttempt?: string | TurnEndSettlingAttempt,
): Promise<SessionWorkPeek> {
  const settling: TurnEndSettlingAttempt | undefined =
    typeof settlingAttempt === "string"
      ? { attemptId: settlingAttempt, writers: "settling" }
      : settlingAttempt;
  const settlingAttemptId = settling?.attemptId;
  const observe = async (scopedDb: Database): Promise<SessionWorkPeek> => {
    const absent: SessionWorkPeek = { kind: observerAccountId ? "unavailable" : "idle" };
    // A deletion shares the workspace-control lock this peek holds, and every
    // read below has its own snapshot, so the session can vanish between two
    // of them. Its rows are then missing because it is absent, observed like
    // any other absent session. Missing rows of a session that still exists
    // are a broken invariant and fail.
    const absentOrThrow = async (error: Error): Promise<SessionWorkPeek> => {
      if (await sessionRowExists(scopedDb, workspaceId, sessionId)) throw error;
      return absent;
    };
    // An observer cannot distinguish absent rows from rows hidden by RLS.
    // Do not infer deletion or settle business state from either condition.
    if (observerAccountId) {
      const [visible] = await scopedDb
        .select({ id: schema.sessions.id })
        .from(schema.sessions)
        .where(and(eq(schema.sessions.workspaceId, workspaceId), eq(schema.sessions.id, sessionId)))
        .limit(1);
      if (!visible) return { kind: "unavailable" };
    }
    let effectiveControl: Awaited<ReturnType<typeof evaluateSessionControl>>;
    try {
      effectiveControl = await evaluateSessionControl(scopedDb, workspaceId, sessionId, {
        lock: "share",
      });
    } catch (error) {
      if (!(error instanceof SessionControlInvariantError)) throw error;
      return await absentOrThrow(error);
    }
    // This is an advisory control observation, not a session/configuration
    // read. Do not transfer frozen prompts, tool catalogs or other payloads
    // that none of the decisions below consumes.
    const [session] = await scopedDb
      .select({
        accountId: schema.sessions.accountId,
        status: schema.sessions.status,
        activeTurnId: schema.sessions.activeTurnId,
        admissionBlock: schema.sessions.admissionBlock,
        compactRequested: schema.sessions.compactRequested,
        inputWaitTurnId: schema.sessions.inputWaitTurnId,
        inputWaitUntil: schema.sessions.inputWaitUntil,
        contentArchiveState: schema.sessions.contentArchiveState,
        importedArchiveImportId: schema.sessions.importedArchiveImportId,
      })
      .from(schema.sessions)
      .where(and(eq(schema.sessions.workspaceId, workspaceId), eq(schema.sessions.id, sessionId)))
      .limit(1);
    if (!session) return absent;
    // An archived (or archiving) or imported session is read-only: the
    // database refuses every turn, attempt and wake write for it, so there is
    // no work to admit and no receipt that could still commit. Restoring its
    // content makes it live again and the next wake peeks it afresh.
    if (session.contentArchiveState !== null || session.importedArchiveImportId !== null) {
      return { kind: "read-only" };
    }
    // Admission settlement fences against the allocation cursor, so observe
    // that same authority here without taking a writer lock during this
    // advisory peek.
    let admissionSequence = 0;
    let admissionWakeRevision = 0;
    if (includeAdmissionFence) {
      const [cursor] = await scopedDb
        .select({ lastSequence: schema.sessionEventCursors.lastSequence })
        .from(schema.sessionEventCursors)
        .where(
          and(
            eq(schema.sessionEventCursors.accountId, session.accountId),
            eq(schema.sessionEventCursors.workspaceId, workspaceId),
            eq(schema.sessionEventCursors.sessionId, sessionId),
          ),
        )
        .limit(1);
      if (!cursor) {
        return await absentOrThrow(
          new SessionControlInvariantError(
            `Session admission cursor is missing for session ${sessionId}`,
          ),
        );
      }
      admissionSequence = cursor.lastSequence;
      const [wake] = await scopedDb
        .select({ wakeRevision: schema.sessionWorkflowWakeOutbox.wakeRevision })
        .from(schema.sessionWorkflowWakeOutbox)
        .where(
          and(
            eq(schema.sessionWorkflowWakeOutbox.workspaceId, workspaceId),
            eq(schema.sessionWorkflowWakeOutbox.sessionId, sessionId),
          ),
        )
        .limit(1);
      admissionWakeRevision = wake ? Number(wake.wakeRevision) : 0;
    }
    const fence = includeAdmissionFence
      ? {
          admissionFence: {
            lastSequence: admissionSequence,
            controlVersion: effectiveControl.controlVersion,
          },
          admissionWakeRevision,
        }
      : {};
    const runnable = { kind: "runnable", ...fence } as const;
    const [interruption] = await scopedDb
      .select({ attemptId: schema.sessionAttemptInterruptions.attemptId })
      .from(schema.sessionAttemptInterruptions)
      .where(
        and(
          eq(schema.sessionAttemptInterruptions.workspaceId, workspaceId),
          eq(schema.sessionAttemptInterruptions.sessionId, sessionId),
          inStates(schema.sessionAttemptInterruptions.state, [
            "pending",
            "delivered",
            "acknowledged",
          ]),
        ),
      )
      .orderBy(
        asc(schema.sessionAttemptInterruptions.requestedAt),
        asc(schema.sessionAttemptInterruptions.id),
      )
      .limit(1);
    if (interruption) {
      return {
        kind: "interruption-pending",
        attemptId: interruption.attemptId,
      };
    }
    // Physical quiescence finishes an already-accepted interruption; it is not
    // new session work. Reconcile the missing receipt even while control stays
    // paused, otherwise the pause itself can strand this session and every
    // ancestor behind a permanent `settlement: stopping` projection.
    const awaitingQuiescence = await nextSessionAttemptAwaitingQuiescence(
      scopedDb,
      workspaceId,
      sessionId,
      "inference",
      settling,
    );
    if (awaitingQuiescence) {
      return {
        kind: "cancellation-wait",
        attemptId: awaitingQuiescence.attemptId,
      };
    }

    if (effectiveControl.state !== "active") {
      // A receipt may already be durable while an older workflow/image left
      // the paused session's public status at `recovering`. Route that exact
      // attempt through the same DB-only reconciliation activity. The activity
      // skips Temporal inspection for a quiesced receipt, parks only the
      // session projection, and preserves the logical turn for Resume.
      if (
        effectiveControl.settlement === null &&
        session.status === "recovering" &&
        session.activeTurnId
      ) {
        const awaitingProjection = await pausedSessionAttemptAwaitingRecoveryProjection(
          scopedDb,
          workspaceId,
          sessionId,
          session.activeTurnId,
        );
        if (awaitingProjection) {
          return {
            kind: "cancellation-wait",
            attemptId: awaitingProjection.attemptId,
          };
        }
      }
      return { kind: "idle" };
    }

    if (session.admissionBlock) return { kind: "admission-blocked" };

    // A core waiter (any provider) is the only waiter written after its
    // provider's cutover; it keeps that provider's legacy reference shape
    // (`provider: "xai"` for SuperGrok, `"claude"` for Claude, none for
    // Codex), so the workflow waits on it exactly as on a legacy waiter. A
    // row that no longer belongs to the session's active waiting turn
    // becomes an immediate check, whose reconcile deletes it, rather than a
    // sleep until its next check.
    const coreCapacityWait = await readSubscriptionCoreWaiterInTransaction(scopedDb, {
      workspaceId,
      sessionId,
    });
    if (coreCapacityWait) {
      return {
        kind: "capacity-wait",
        ref: subscriptionCoreCodexCapacityWaitRef(coreCapacityWait),
      };
    }

    if (session.activeTurnId) {
      const [turn] = await scopedDb
        .select({
          id: schema.sessionTurns.id,
          sessionId: schema.sessionTurns.sessionId,
          status: schema.sessionTurns.status,
          metadata: schema.sessionTurns.metadata,
          triggerEventId: schema.sessionTurns.triggerEventId,
          executionGeneration: schema.sessionTurns.executionGeneration,
          activeAttemptId: schema.sessionTurns.activeAttemptId,
          scheduledTaskRunId: schema.sessionTurns.scheduledTaskRunId,
        })
        .from(schema.sessionTurns)
        .where(
          and(
            eq(schema.sessionTurns.workspaceId, workspaceId),
            eq(schema.sessionTurns.sessionId, sessionId),
            eq(schema.sessionTurns.id, session.activeTurnId),
          ),
        )
        .limit(1);
      if (!turn) {
        return await absentOrThrow(
          new Error(`Session ${sessionId} points to missing active turn ${session.activeTurnId}`),
        );
      }
      if (turn.status === "recovering" || turn.status === "waiting_capacity") {
        const setupUnknown = sandboxSetupOutcomeUnknownFromTurnMetadata(turn.metadata);
        if (turn.status === "recovering" && setupUnknown) {
          // Existing workflow releases already park this wire kind. Do not
          // introduce a new peek kind that an older control worker could
          // mistake for runnable work during a rolling deployment.
          return {
            kind: "admission-blocked",
            reason: "sandbox_setup_outcome_unknown",
            ref: setupUnknown,
          };
        }
        const setupExhausted = sandboxSetupRecoveryExhaustedFromTurnMetadata(turn.metadata);
        if (turn.status === "recovering" && setupExhausted) {
          return {
            kind: "admission-blocked",
            reason: "sandbox_setup_recovery_exhausted",
            ref: setupExhausted,
          };
        }
        const lifecycleWait = sandboxLifecycleWaitFromTurnMetadata(turn.metadata);
        if (turn.status === "recovering" && lifecycleWait) {
          const [lease] = await scopedDb
            .select({
              leaseEpoch: schema.sandboxLeases.leaseEpoch,
              liveness: schema.sandboxLeases.liveness,
              rotationRequestedAt: schema.sandboxLeases.rotationRequestedAt,
            })
            .from(schema.sandboxLeases)
            .where(
              and(
                eq(schema.sandboxLeases.workspaceId, workspaceId),
                eq(schema.sandboxLeases.sandboxGroupId, lifecycleWait.sandboxGroupId),
              ),
            )
            .limit(1);
          if (sandboxLifecycleWaitIsPending(lifecycleWait, lease)) {
            return { kind: "sandbox-lifecycle-wait", ref: lifecycleWait };
          }
        }
        const recoveryRetry =
          turn.status === "recovering" ? sessionTurnRecoveryRetryFromMetadata(turn.metadata) : null;
        const holdUntil = recoveryRetry
          ? await recoveryHoldUntil(scopedDb, recoveryRetry, {
              metadata: turn.metadata,
              executionGeneration: turn.executionGeneration,
            })
          : null;
        if (recoveryRetry && holdUntil) {
          // Wakes are hints; this deadline is the authority. A person's new
          // message is the one thing that ends the backoff early.
          const [newInput] = await scopedDb
            .select({ id: schema.sessionEvents.id })
            .from(schema.sessionEvents)
            .where(
              and(
                eq(schema.sessionEvents.workspaceId, workspaceId),
                eq(schema.sessionEvents.sessionId, sessionId),
                eq(schema.sessionEvents.type, "user.message"),
                gt(schema.sessionEvents.sequence, recoveryRetry.afterSequence),
              ),
            )
            .limit(1);
          if (!newInput) {
            // Existing workflow releases close on this kind and rely on the
            // recovery's delayed wake; current ones wait until the deadline.
            return {
              kind: "admission-blocked",
              reason: "recovery_backoff",
              ref:
                holdUntil === recoveryRetry.notBefore
                  ? recoveryRetry
                  : { ...recoveryRetry, notBefore: holdUntil },
            };
          }
        }
        return runnable;
      }
      if (turn.status === "requires_action") {
        const [currentTrigger] = await scopedDb
          .select({ sequence: schema.sessionEvents.sequence })
          .from(schema.sessionEvents)
          .where(
            and(
              eq(schema.sessionEvents.workspaceId, workspaceId),
              eq(schema.sessionEvents.sessionId, sessionId),
              eq(schema.sessionEvents.id, turn.triggerEventId),
            ),
          )
          .limit(1);
        if (!currentTrigger) {
          return await absentOrThrow(
            new Error(`Turn ${turn.id} points to missing trigger ${turn.triggerEventId}`),
          );
        }
        // Only an answer recorded for this turn resumes it (see
        // pauseResponseTrigger); the claim applies the same rule.
        const actionResponseId = await pauseResponseTrigger(scopedDb as unknown as Database, {
          workspaceId,
          sessionId,
          turnId: turn.id,
          triggerEventId: turn.triggerEventId,
        });
        if (actionResponseId) {
          return {
            kind: "approval-pending",
            triggerEventId: actionResponseId,
            ...fence,
          };
        }
        const [expiringHumanInput] = await scopedDb
          .select({
            id: schema.sessionHumanInputRequests.id,
            expiresAt: schema.sessionHumanInputRequests.expiresAt,
          })
          .from(schema.sessionHumanInputRequests)
          .where(
            and(
              eq(schema.sessionHumanInputRequests.workspaceId, workspaceId),
              eq(schema.sessionHumanInputRequests.sessionId, sessionId),
              eq(schema.sessionHumanInputRequests.turnId, turn.id),
              eq(schema.sessionHumanInputRequests.turnGeneration, turn.executionGeneration),
              eq(schema.sessionHumanInputRequests.status, "pending"),
              eq(schema.sessionHumanInputRequests.origin, "tool_call"),
              isNotNull(schema.sessionHumanInputRequests.expiresAt),
            ),
          )
          .orderBy(
            sql`${schema.sessionHumanInputRequests.expiresAt} asc nulls last`,
            asc(schema.sessionHumanInputRequests.id),
          )
          .limit(1);
        const [expiringInteractionIntervention] = await scopedDb
          .select({
            id: schema.interactionInterventions.id,
            expiresAt: schema.interactionInterventions.expiresAt,
          })
          .from(schema.interactionInterventions)
          .where(
            and(
              eq(schema.interactionInterventions.workspaceId, workspaceId),
              eq(schema.interactionInterventions.originatingSessionId, sessionId),
              eq(schema.interactionInterventions.originatingTurnId, turn.id),
              eq(schema.interactionInterventions.status, "open"),
              isNotNull(schema.interactionInterventions.originatingToolCallId),
            ),
          )
          .orderBy(
            asc(schema.interactionInterventions.expiresAt),
            asc(schema.interactionInterventions.id),
          )
          .limit(1);
        // A scheduled run's frozen approval timeout joins the same earliest-
        // deadline choice; the workflow sleeps on it with a durable timer.
        const scheduledDeadline = await scheduledHumanWaitDeadlineInRlsContext(
          scopedDb,
          workspaceId,
          turn,
        );
        const candidates: Array<{
          at: number;
          wait: Extract<SessionWorkPeek, { kind: "approval-wait" }>;
        }> = [];
        if (expiringHumanInput?.expiresAt) {
          candidates.push({
            at: expiringHumanInput.expiresAt.getTime(),
            wait: {
              kind: "approval-wait",
              humanInputRequestId: expiringHumanInput.id,
              expiresAt: expiringHumanInput.expiresAt.toISOString(),
            },
          });
        }
        if (expiringInteractionIntervention) {
          candidates.push({
            at: expiringInteractionIntervention.expiresAt.getTime(),
            wait: {
              kind: "approval-wait",
              interactionInterventionId: expiringInteractionIntervention.id,
              expiresAt: expiringInteractionIntervention.expiresAt.toISOString(),
            },
          });
        }
        if (scheduledDeadline) {
          candidates.push({
            at: Date.parse(scheduledDeadline.expiresAt),
            wait: {
              kind: "approval-wait",
              scheduledRunTimeout: { runId: scheduledDeadline.runId, turnId: turn.id },
              expiresAt: scheduledDeadline.expiresAt,
            },
          });
        }
        // Stable: on a tie, the per-request deadlines keep their precedence.
        candidates.sort((left, right) => left.at - right.at);
        return candidates[0]?.wait ?? { kind: "approval-wait" };
      }
      if (turn.status === "running") {
        if (observerAccountId && turn.activeAttemptId) {
          const [attempt] = await scopedDb
            .select({
              id: schema.sessionTurnAttempts.id,
              temporalWorkflowId: schema.sessionTurnAttempts.temporalWorkflowId,
              temporalWorkflowRunId: schema.sessionTurnAttempts.temporalWorkflowRunId,
              temporalActivityId: schema.sessionTurnAttempts.temporalActivityId,
              quiescedAt: schema.sessionTurnAttempts.quiescedAt,
            })
            .from(schema.sessionTurnAttempts)
            .where(
              and(
                eq(schema.sessionTurnAttempts.accountId, observerAccountId),
                eq(schema.sessionTurnAttempts.workspaceId, workspaceId),
                eq(schema.sessionTurnAttempts.sessionId, sessionId),
                eq(schema.sessionTurnAttempts.turnId, turn.id),
                eq(schema.sessionTurnAttempts.id, turn.activeAttemptId),
                eq(schema.sessionTurnAttempts.executionGeneration, turn.executionGeneration),
                inArray(schema.sessionTurnAttempts.state, ["claimed", "running"]),
              ),
            )
            .limit(1);
          if (attempt)
            return {
              kind: "attempt-owned",
              turnId: turn.id,
              attemptId: attempt.id,
              executionGeneration: turn.executionGeneration,
              activityRef: {
                workflowId: attempt.temporalWorkflowId,
                workflowRunId: attempt.temporalWorkflowRunId,
                activityId: attempt.temporalActivityId,
                quiesced: attempt.quiescedAt !== null,
              },
            };
        }
        throw new Error(
          `Session workflow reached admission with turn ${turn.id} still owned by attempt ${turn.activeAttemptId ?? "none"}`,
        );
      }
      throw new Error(`Session ${sessionId} has terminal active turn ${turn.id} (${turn.status})`);
    }

    // A message waiting for the personal machine's owner is not work yet.
    const queued = await runnableQueuedTurnExists(scopedDb, {
      accountId: session.accountId,
      workspaceId,
      sessionId,
      sources: ["user", "api"],
    });
    if (queued || session.compactRequested) return runnable;
    const observedWait = await sessionInputWaitStateTx(scopedDb, workspaceId, sessionId, session);
    const waitState =
      settlingAttemptId && observedWait.disposition === "superseded"
        ? ({ disposition: "none" } as const)
        : observedWait;
    const inputWaitPeek =
      session.inputWaitTurnId && session.inputWaitUntil && waitState.disposition !== "none"
        ? ({
            kind: "input-wait",
            disposition: waitState.disposition,
            waitTurnId: session.inputWaitTurnId,
            deadlineAt: session.inputWaitUntil.toISOString(),
          } as const)
        : null;
    const [pendingUpdate] = await scopedDb
      .select({ id: schema.sessionSystemUpdates.id })
      .from(schema.sessionSystemUpdates)
      .where(
        and(
          eq(schema.sessionSystemUpdates.workspaceId, workspaceId),
          eq(schema.sessionSystemUpdates.sessionId, sessionId),
          eq(schema.sessionSystemUpdates.state, "pending"),
        ),
      )
      .limit(1);
    if (!pendingUpdate) return inputWaitPeek ?? { kind: "idle" };
    // Inputs that were already pending when a hold began (a Stop, a terminal
    // compaction failure, a claim refused for good) stay held; only input past
    // the hold is new truth that may start one attempt.
    const inputHold = await sessionInputHoldTx(scopedDb, workspaceId, sessionId);
    // Immediate machine input wakes a wait and becomes the next turn. Deferred
    // child status notices stay parked until the wait times out, is superseded
    // by newer input, or an immediate input arrives.
    const wakeClasses = await pendingSystemUpdateWakeClassesTx(scopedDb, workspaceId, sessionId, {
      hold: inputHold,
    });
    if (wakeClasses.immediate || (wakeClasses.command && waitState.disposition === "held")) {
      return runnable;
    }
    return inputWaitPeek ?? (wakeClasses.deferred ? runnable : { kind: "idle" });
  };
  return observerAccountId
    ? await withRlsContext(db, { accountId: observerAccountId, workspaceId }, observe)
    : await withWorkspaceRls(db, workspaceId, observe);
}
