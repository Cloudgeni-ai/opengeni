import type { Database } from "@opengeni/db";
import { rawRows } from "@opengeni/db/raw-rows";
import { sql } from "drizzle-orm";
import type { OrchestratorBackend } from "./channels";
import {
  type OrchestratorSessionIdentity,
  type OrchestratorSessionRow,
  SESSION_COLUMNS,
  type SessionSqlRow,
  sessionRow,
} from "./session-rows";
import { hintSessionWake } from "./turn-dispatches";

/**
 * Idle orchestrator rows (no lease, no timer) not changed for a while, oldest
 * first, after `after` (the last row of the previous page). Idle rows of live
 * sessions stay idle, so a caller that skips them must page past them: without
 * a cursor every page would be the same oldest rows.
 */
export async function listIdleOrchestratorSessions(
  db: Database,
  input: {
    limit: number;
    idleForMs: number;
    after?: { updatedAtMs: number; sessionId: string } | null;
  },
): Promise<OrchestratorSessionRow[]> {
  // The cursor time is floored to the millisecond, so a row is re-read at
  // worst (harmless) and never skipped.
  const after = input.after
    ? sql`and (s.updated_at, s.session_id) > (
        timestamptz 'epoch' + floor(${input.after.updatedAtMs}::float8) * interval '1 millisecond',
        ${input.after.sessionId}::uuid)`
    : sql``;
  const rows = await rawRows<SessionSqlRow>(
    db,
    sql`select ${SESSION_COLUMNS} from orchestrator_sessions s
      where s.lease_owner is null and s.next_wake_at is null
        and s.updated_at < now() - ${input.idleForMs} * interval '1 millisecond'
        ${after}
      order by s.updated_at, s.session_id limit ${input.limit}`,
  );
  return rows.map(sessionRow);
}

/**
 * Remove idle rows of sessions that no longer exist, in one statement, each
 * only if it is still idle and unchanged since it was read (`updatedAtMs`):
 * a signal or flip that landed meanwhile keeps it. Returns how many went.
 */
export async function removeIdleOrchestratorSessions(
  db: Database,
  rows: ReadonlyArray<{ sessionId: string; updatedAtMs: number }>,
): Promise<number> {
  if (rows.length === 0) return 0;
  const removed = await rawRows<{ session_id: string }>(
    db,
    sql`delete from orchestrator_sessions o
      using jsonb_to_recordset(${JSON.stringify(
        rows.map((row) => ({ session_id: row.sessionId, updated_at_ms: row.updatedAtMs })),
      )}::jsonb) as r(session_id uuid, updated_at_ms float8)
      where o.session_id = r.session_id
        and o.lease_owner is null and o.next_wake_at is null
        and jsonb_array_length(o.pending_quiescence_proofs) = 0
        and abs(extract(epoch from o.updated_at) * 1000 - r.updated_at_ms) < 1
        and not exists (select 1 from orchestrator_turn_dispatches d
          where d.session_id = o.session_id and d.outcome_processed_at is null)
      returning o.session_id`,
  );
  return removed.length;
}

/** Database clock, for the Temporal not-found check that precedes a flip. */
export async function orchestratorDatabaseNowMs(db: Database): Promise<number> {
  const [row] = await rawRows<{ now_ms: number }>(
    db,
    sql`select (extract(epoch from clock_timestamp()) * 1000)::float8 as now_ms`,
  );
  return Number(row?.now_ms);
}

/**
 * Flip a session from Temporal to Postgres once its Temporal run is known to
 * be closed (signal without start found none at `temporalCheckedAtMs`). Fails
 * if a Temporal run peeked after that check. The row becomes due, so the
 * Postgres loop starts and re-derives every wait from the database.
 */
export async function flipOrchestratorSessionToPostgres(
  db: Database,
  input: OrchestratorSessionIdentity & { temporalCheckedAtMs: number },
): Promise<boolean> {
  const rows = await rawRows<{ session_id: string; task_queue: string }>(
    db,
    sql`with up as (
      insert into orchestrator_sessions as o (session_id, account_id, workspace_id, workflow_id,
        task_queue, backend, epoch, next_wake_at, last_signal_at)
      values (${input.sessionId}::uuid, ${input.accountId}::uuid, ${input.workspaceId}::uuid,
        ${input.workflowId}, ${input.taskQueue}, 'postgres', 1, now(), now())
      on conflict (session_id) do update set backend = 'postgres', epoch = o.epoch + 1,
        account_id = excluded.account_id, workspace_id = excluded.workspace_id,
        workflow_id = excluded.workflow_id,
        lease_owner = null, lease_expires_at = null, next_wake_at = now(), last_signal_at = now(),
        handover_requested_at = null, hold_until = null, task_queue = excluded.task_queue,
        updated_at = now()
        where o.backend = 'temporal' and (o.temporal_seen_at is null
          or o.temporal_seen_at < to_timestamp(${input.temporalCheckedAtMs}::float8 / 1000))
      returning session_id, task_queue)
    select up.session_id, up.task_queue from up`,
  );
  for (const row of rows) {
    hintSessionWake(db, { sessionId: row.session_id, taskQueue: row.task_queue, leased: false });
  }
  return rows.length > 0;
}

/**
 * Flip a Postgres-owned session to Temporal (rollback) once its loop closed:
 * no live lease, no unprocessed or still-running turn dispatch (a turn the
 * loop cancelled keeps running until it stops), no unpersisted proof and no
 * recorded post-turn hold still running (the Temporal run would not know it). The
 * flipped row keeps `next_wake_at` set as "a Temporal start is owed" until
 * `settleOrchestratorTemporalStart`, so a crash between the flip and the
 * signal-with-start is repaired by the migration sweep.
 */
export async function flipOrchestratorSessionToTemporal(
  db: Database,
  input: { sessionId: string },
): Promise<boolean> {
  const rows = await rawRows<{ session_id: string }>(
    db,
    sql`update orchestrator_sessions o set backend = 'temporal', epoch = o.epoch + 1,
      lease_owner = null, lease_expires_at = null, next_wake_at = now(), hold_until = null,
      handover_requested_at = null, temporal_seen_at = null, updated_at = now()
    where o.session_id = ${input.sessionId}::uuid and o.backend = 'postgres'
      and (o.lease_owner is null or o.lease_expires_at < now())
      and (o.hold_until is null or o.hold_until <= now())
      and jsonb_array_length(o.pending_quiescence_proofs) = 0
      and not exists (select 1 from orchestrator_turn_dispatches d
        where d.session_id = o.session_id
          and (d.outcome_processed_at is null or d.state in ('queued', 'running')))
    returning o.session_id`,
  );
  return rows.length > 0;
}

/** The Temporal run owed after a flip to Temporal was started. */
export async function settleOrchestratorTemporalStart(
  db: Database,
  input: { sessionId: string },
): Promise<void> {
  await rawRows(
    db,
    sql`update orchestrator_sessions set next_wake_at = null, updated_at = now()
      where session_id = ${input.sessionId}::uuid and backend = 'temporal'
        and next_wake_at is not null
      returning session_id`,
  );
}

/**
 * Ask a session's current owner to hand over (migration sweep). For a
 * Postgres owner this also makes a live loop re-peek at once (its fence then
 * ends it); the caller interrupts a Temporal owner itself.
 */
export async function requestOrchestratorSessionHandover(
  db: Database,
  input: OrchestratorSessionIdentity & { backend: OrchestratorBackend },
): Promise<boolean> {
  const rows = await rawRows<{
    session_id: string;
    task_queue: string;
    leased: boolean;
    postgres: boolean;
  }>(
    db,
    sql`with up as (
      insert into orchestrator_sessions as o (session_id, account_id, workspace_id, workflow_id,
        task_queue, backend, handover_requested_at)
      values (${input.sessionId}::uuid, ${input.accountId}::uuid, ${input.workspaceId}::uuid,
        ${input.workflowId}, ${input.taskQueue}, ${input.backend}, now())
      on conflict (session_id) do update set
        handover_requested_at = coalesce(o.handover_requested_at, now()),
        account_id = coalesce(o.account_id, excluded.account_id),
        interruption_seq = o.interruption_seq + case when o.backend = 'postgres' then 1 else 0 end,
        next_wake_at = case when o.backend = 'postgres' and o.lease_owner is not null
          then now() else o.next_wake_at end,
        updated_at = now()
        where o.backend = ${input.backend}
      returning session_id, task_queue, backend, lease_owner)
    select up.session_id, up.task_queue, up.lease_owner is not null as leased,
      up.backend = 'postgres' as postgres
    from up`,
  );
  for (const row of rows) {
    if (row.postgres !== true) continue;
    hintSessionWake(db, {
      sessionId: row.session_id,
      taskQueue: row.task_queue,
      leased: row.leased === true,
    });
  }
  return rows.length > 0;
}

/**
 * Withdraw a handover request on a session the given engine owns. During a
 * rolling deploy a sweep of the other primary may have asked for it; the
 * primary that now delivers a wake keeps the session instead of closing its
 * loop on every wake.
 */
export async function withdrawOrchestratorSessionHandover(
  db: Database,
  input: { sessionId: string; backend: OrchestratorBackend },
): Promise<void> {
  await rawRows(
    db,
    sql`update orchestrator_sessions set handover_requested_at = null, updated_at = now()
      where session_id = ${input.sessionId}::uuid and backend = ${input.backend}
        and handover_requested_at is not null
      returning session_id`,
  );
}
