import { sql } from "drizzle-orm";
import { rawRows, type Database } from "@opengeni/db";
import type {
  OrchestratorQuiescenceProof,
  OrchestratorSessionCounters,
  OrchestratorSessionIdentity,
  OrchestratorSessionSignalKind,
} from "../sql/sessions";

/**
 * SQL of the DBOS session engine spike (docs/dbos-session-spike.md). The
 * session row keeps only what DBOS has no lost-wake-safe home for: the
 * signal counters, quiescence proofs and a generation (`epoch`). A loop run
 * is the DBOS workflow `<workflowId>:g<epoch>`; closing it is a
 * compare-and-set on the counters that also bumps the generation, so a
 * signal that lands after the close starts the next generation, and one
 * that lands before it fails the close.
 */

const COUNTER_COLUMN: Record<OrchestratorSessionSignalKind, string> = {
  userMessage: "wake_seq",
  queueChanged: "wake_seq",
  approvalDecision: "approval_seq",
  sessionControl: "interruption_seq",
  codexCapacityChanged: "capacity_seq",
  sessionAttemptQuiesced: "proof_seq",
};

export function dbosLoopWorkflowId(workflowId: string, generation: number): string {
  return `${workflowId}:g${generation}`;
}

export type DbosSignalRow = {
  generation: number;
  /** A loop generation was already open (enqueued or running) before this signal. */
  wasOpen: boolean;
  counters: OrchestratorSessionCounters;
};

/**
 * Bump the signal's counter (signal-with-start creates the row). Without
 * `start` only an open loop receives it. Returns null when nothing changed.
 */
export async function signalDbosSessionRow(
  db: Database,
  input: OrchestratorSessionIdentity & {
    kind: OrchestratorSessionSignalKind;
    proof?: OrchestratorQuiescenceProof;
    start: boolean;
  },
): Promise<DbosSignalRow | null> {
  const column = sql.raw(COUNTER_COLUMN[input.kind]);
  const key = input.proof
    ? `${input.proof.attemptId}:${input.proof.workflowRunId}:${input.proof.activityId}`
    : "";
  const proofEntry = input.proof ? JSON.stringify([{ ...input.proof, key }]) : "[]";
  const clearsHold =
    input.kind === "userMessage" ||
    input.kind === "queueChanged" ||
    input.kind === "sessionControl";
  const bump =
    input.kind === "sessionAttemptQuiesced"
      ? sql`pending_quiescence_proofs = case
            when s.pending_quiescence_proofs @> ${JSON.stringify([{ key }])}::jsonb
              then s.pending_quiescence_proofs
            else s.pending_quiescence_proofs || ${proofEntry}::jsonb end,
          proof_seq = s.proof_seq + case
            when s.pending_quiescence_proofs @> ${JSON.stringify([{ key }])}::jsonb then 0 else 1 end`
      : sql`${column} = s.${column} + 1`;
  const openOnly = input.start ? sql`` : sql`and s.next_wake_at is not null`;
  type Row = {
    epoch: number;
    was_open: boolean;
    wake_seq: number;
    interruption_seq: number;
    approval_seq: number;
    capacity_seq: number;
    proof_seq: number;
  };
  // Read the old open state under the row lock the update takes.
  let rows = await rawRows<Row>(
    db,
    sql`with old as (
        select session_id, next_wake_at is not null as was_open from orchestrator_sessions
        where session_id = ${input.sessionId}::uuid and backend = 'postgres' for no key update),
      up as (
        update orchestrator_sessions s set ${bump},
          next_wake_at = coalesce(s.next_wake_at, now()), last_signal_at = now(),
          hold_until = ${clearsHold ? sql`null` : sql`s.hold_until`}, updated_at = now()
        from old where s.session_id = old.session_id ${openOnly}
        returning s.epoch, old.was_open, s.wake_seq, s.interruption_seq, s.approval_seq,
          s.capacity_seq, s.proof_seq)
      select epoch::float8 as epoch, was_open, wake_seq::float8 as wake_seq,
        interruption_seq::float8 as interruption_seq, approval_seq::float8 as approval_seq,
        capacity_seq::float8 as capacity_seq, proof_seq::float8 as proof_seq from up`,
  );
  if (rows.length === 0 && input.start) {
    rows = await rawRows<Row>(
      db,
      sql`insert into orchestrator_sessions (session_id, account_id, workspace_id, workflow_id,
          task_queue, backend, ${column}, pending_quiescence_proofs, next_wake_at, last_signal_at)
        values (${input.sessionId}::uuid, ${input.accountId}::uuid, ${input.workspaceId}::uuid,
          ${input.workflowId}, ${input.taskQueue}, 'postgres', 1, ${proofEntry}::jsonb, now(), now())
        on conflict (session_id) do nothing
        returning epoch::float8 as epoch, false as was_open, wake_seq::float8 as wake_seq,
          interruption_seq::float8 as interruption_seq, approval_seq::float8 as approval_seq,
          capacity_seq::float8 as capacity_seq, proof_seq::float8 as proof_seq`,
    );
    // Lost the insert race: the row exists now, signal it.
    if (rows.length === 0) return await signalDbosSessionRow(db, input);
  }
  const [row] = rows;
  if (!row) return null;
  return {
    generation: Number(row.epoch),
    wasOpen: row.was_open === true,
    counters: {
      wake: Number(row.wake_seq),
      interruption: Number(row.interruption_seq),
      approval: Number(row.approval_seq),
      capacity: Number(row.capacity_seq),
      proof: Number(row.proof_seq),
    },
  };
}

/** Close a loop generation: compare-and-set on its counters; bumps the generation. */
export async function closeDbosSession(
  db: Database,
  input: {
    sessionId: string;
    generation: number;
    counters: OrchestratorSessionCounters;
    remove?: boolean;
  },
): Promise<boolean> {
  const match = sql`session_id = ${input.sessionId}::uuid and epoch = ${input.generation}
    and wake_seq = ${input.counters.wake} and interruption_seq = ${input.counters.interruption}
    and approval_seq = ${input.counters.approval} and capacity_seq = ${input.counters.capacity}
    and proof_seq = ${input.counters.proof}`;
  const rows = input.remove
    ? await rawRows<{ session_id: string }>(
        db,
        sql`delete from orchestrator_sessions where ${match}
          and jsonb_array_length(pending_quiescence_proofs) = 0 returning session_id`,
      )
    : await rawRows<{ session_id: string }>(
        db,
        sql`update orchestrator_sessions set next_wake_at = null, hold_until = null,
          epoch = epoch + 1, updated_at = now() where ${match} returning session_id`,
      );
  return rows.length > 0;
}

/** A loop that failed: end its generation unconditionally (the next signal starts a fresh one). */
export async function failDbosSession(
  db: Database,
  input: { sessionId: string; generation: number },
): Promise<void> {
  await rawRows(
    db,
    sql`update orchestrator_sessions set next_wake_at = null, epoch = epoch + 1, updated_at = now()
      where session_id = ${input.sessionId}::uuid and epoch = ${input.generation}
      returning session_id`,
  );
}

/**
 * Open sessions (a signal made them due) whose current generation has no
 * live DBOS workflow: the signaller died between its commit and the enqueue,
 * or its wake raced a loop that was finishing. Cheap safety net.
 */
export async function dbosOrphanedSessions(
  db: Database,
  input: { taskQueue: string; graceMs: number; limit: number; schema: string },
): Promise<
  Array<{
    sessionId: string;
    accountId: string;
    workspaceId: string;
    workflowId: string;
    generation: number;
  }>
> {
  const rows = await rawRows<{
    session_id: string;
    account_id: string;
    workspace_id: string;
    workflow_id: string;
    epoch: number;
  }>(
    db,
    sql`select s.session_id, s.account_id, s.workspace_id, s.workflow_id, s.epoch::float8 as epoch
      from orchestrator_sessions s
      where s.task_queue = ${input.taskQueue} and s.backend = 'postgres' and s.lease_owner is null
        and s.next_wake_at <= now() - ${input.graceMs} * interval '1 millisecond'
        and not exists (select 1 from ${sql.identifier(input.schema)}.workflow_status w
          where w.workflow_uuid = s.workflow_id || ':g' || s.epoch
            and w.status in ('ENQUEUED', 'PENDING', 'DELAYED'))
      limit ${input.limit}`,
  );
  return rows.map((row) => ({
    sessionId: row.session_id,
    accountId: row.account_id,
    workspaceId: row.workspace_id,
    workflowId: row.workflow_id,
    generation: Number(row.epoch),
  }));
}

// ---------------------------------------------------------------------------
// Executor registry: DBOS has no executor liveness without Conductor.

export async function ensureDbosExecutorTable(db: Database): Promise<void> {
  await rawRows(
    db,
    sql`create table if not exists dbos_spike_executors (
      executor_id text primary key, role text not null, seen_at timestamptz not null default now())`,
  );
  await rawRows(db, sql`grant all on dbos_spike_executors to opengeni_app`);
}

export async function heartbeatDbosExecutor(
  db: Database,
  input: { executorId: string; role: string },
): Promise<void> {
  await rawRows(
    db,
    sql`insert into dbos_spike_executors (executor_id, role, seen_at)
      values (${input.executorId}, ${input.role}, now())
      on conflict (executor_id) do update set seen_at = now() returning executor_id`,
  );
}

export async function removeDbosExecutor(db: Database, executorId: string): Promise<void> {
  await rawRows(
    db,
    sql`delete from dbos_spike_executors where executor_id = ${executorId} returning executor_id`,
  );
}

/** Claim (delete) executors silent for longer than `timeoutMs`; the caller recovers their work. */
export async function claimDeadDbosExecutors(
  db: Database,
  input: { timeoutMs: number },
): Promise<string[]> {
  const rows = await rawRows<{ executor_id: string }>(
    db,
    sql`delete from dbos_spike_executors
      where seen_at < now() - ${input.timeoutMs} * interval '1 millisecond'
      returning executor_id`,
  );
  return rows.map((row) => row.executor_id);
}
