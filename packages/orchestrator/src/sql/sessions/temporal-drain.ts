import type { Database } from "@opengeni/db";
import { rawRows } from "@opengeni/db/raw-rows";
import { sql } from "drizzle-orm";
import {
  type OrchestratorSessionIdentity,
  type OrchestratorSessionRow,
  SESSION_COLUMNS,
  type SessionSqlRow,
  sessionRow,
} from "./session-rows";
import { hintSessionWake } from "./turn-dispatches";

/**
 * Whether no Temporal turn can still be running: the last process that ran
 * the Temporal engine was seen more than `quietMs` ago. When none was ever
 * seen (the drain phase was skipped), the Postgres engine must have started
 * more than `unrecordedMs` ago.
 */
export async function orchestratorTemporalEngineQuiet(
  db: Database,
  input: { quietMs: number; unrecordedMs: number },
): Promise<boolean> {
  const [row] = await rawRows<{ quiet: boolean }>(
    db,
    sql`select case
        when temporal_engine_seen_at is not null
          then temporal_engine_seen_at < now() - ${input.quietMs} * interval '1 millisecond'
        else first_postgres_start_at < now() - ${input.unrecordedMs} * interval '1 millisecond'
      end as quiet
    from orchestrator_cutover_marker limit 1`,
  );
  return row?.quiet === true;
}

/**
 * The SQL half of the Temporal drain check (docs/postgres-orchestrator.md §3):
 * Temporal-owned sessions still owed a Temporal start or asked to hand over.
 * The other half, running Temporal session workflows, comes from Temporal.
 */
export async function orchestratorTemporalDrainCounts(
  db: Database,
  input: { taskQueue: string },
): Promise<{ startOwed: number; handoverPending: number }> {
  const [row] = await rawRows<{ start_owed: number; handover_pending: number }>(
    db,
    sql`select
      count(*) filter (where next_wake_at is not null)::float8 as start_owed,
      count(*) filter (where handover_requested_at is not null)::float8 as handover_pending
    from orchestrator_sessions
    where backend = 'temporal' and task_queue = ${input.taskQueue}
      and (next_wake_at is not null or handover_requested_at is not null)`,
  );
  return {
    startOwed: Number(row?.start_owed ?? 0),
    handoverPending: Number(row?.handover_pending ?? 0),
  };
}

/**
 * The schedule half of the drain check: scheduled tasks recorded as owned by
 * Temporal, or with a handover in progress (migration 2015's content-free
 * claims table). Tasks with no orchestration row at all are Temporal's too;
 * those only Temporal's schedule list shows, so the gauge also counts
 * `scheduled-task-*` Temporal Schedules.
 */
export async function orchestratorTemporalScheduleDrainCount(db: Database): Promise<number> {
  const [row] = await rawRows<{ rows: number }>(
    db,
    sql`select count(*)::float8 as rows from scheduled_task_orchestration_claims
      where backend = 'temporal' or handover_pending`,
  );
  return Number(row?.rows ?? 0);
}

/**
 * A Temporal session workflow's peek fence (both engines running). Records
 * that a Temporal run is live for the session and whether it may continue:
 * false once the session is owned by Postgres or asked to hand over.
 *
 * An allowed peek changes only unindexed columns (temporal_seen_at, a
 * learned account_id), so it is a HOT update.
 *
 * A denied run ends without running another turn, so in the same statement a
 * session asked to hand over moves to Postgres, and a Postgres-owned session
 * is woken: whatever woke this Temporal run (a router delivering to the run
 * before it saw the request, or an older release that still signals
 * Temporal) is passed on, and ending the Temporal run never drops it.
 */
export async function orchestratorTemporalPeekFence(
  db: Database,
  input: Omit<OrchestratorSessionIdentity, "accountId"> & { accountId?: string },
): Promise<boolean> {
  // The Postgres loop needs the account, so a Temporal row that never learned
  // it waits for the migration sweep instead.
  const handover = sql`(o.backend = 'temporal' and o.handover_requested_at is not null
    and coalesce(o.account_id, excluded.account_id) is not null)`;
  // The pass-on wake is a hint of unknown origin, so a recorded post-turn
  // hold is kept: the loop resumes when the hold ends and its peek finds any
  // durable work (a direct signal of a new message still ends the hold).
  const held = sql`(o.backend = 'postgres' and o.hold_until is not null and o.hold_until > now())`;
  const wakes = sql`(o.backend = 'postgres' and not ${held})`;
  const [row] = await rawRows<{
    allowed: boolean;
    handed_over: boolean | null;
    task_queue: string | null;
  }>(
    db,
    sql`with up as (
      insert into orchestrator_sessions as o (session_id, account_id, workspace_id, workflow_id,
        task_queue, backend, temporal_seen_at)
      values (${input.sessionId}::uuid, ${input.accountId ?? null}::uuid, ${input.workspaceId}::uuid,
        ${input.workflowId}, ${input.taskQueue}, 'temporal', now())
      on conflict (session_id) do update set
        account_id = coalesce(o.account_id, excluded.account_id),
        temporal_seen_at = case when o.backend = 'temporal' and o.handover_requested_at is null
          then now() else o.temporal_seen_at end,
        backend = case when ${handover} then 'postgres' else o.backend end,
        epoch = case when ${handover} then o.epoch + 1 else o.epoch end,
        handover_requested_at = case when ${handover} then null else o.handover_requested_at end,
        lease_owner = case when ${handover} then null else o.lease_owner end,
        lease_expires_at = case when ${handover} then null else o.lease_expires_at end,
        wake_seq = case when ${wakes} then o.wake_seq + 1 else o.wake_seq end,
        next_wake_at = case when ${handover} or ${wakes} then now()
          when ${held} then coalesce(o.next_wake_at, o.hold_until) else o.next_wake_at end,
        hold_until = case when ${handover} or ${wakes} then null else o.hold_until end,
        last_signal_at = case when ${handover} or ${wakes} then now() else o.last_signal_at end,
        -- updated_at is indexed: an allowed peek leaves it, so the update stays HOT.
        updated_at = case when ${handover} or ${wakes} then now() else o.updated_at end
      returning session_id, task_queue, backend, handover_requested_at)
    select coalesce((select backend = 'temporal' and handover_requested_at is null from up), false)
        as allowed,
      (select backend = 'postgres' from up) as handed_over,
      (select task_queue from up) as task_queue`,
  );
  if (row?.handed_over === true && row.task_queue) {
    hintSessionWake(db, { sessionId: input.sessionId, taskQueue: row.task_queue, leased: false });
  }
  return row?.allowed === true;
}

/** Temporal-owned sessions whose Temporal start is still owed (rollback sweep). */
export async function listOwedOrchestratorTemporalStarts(
  db: Database,
  input: { taskQueue: string; limit: number; olderThanMs: number },
): Promise<OrchestratorSessionRow[]> {
  const rows = await rawRows<SessionSqlRow>(
    db,
    sql`select ${SESSION_COLUMNS} from orchestrator_sessions s
      where s.backend = 'temporal' and s.task_queue = ${input.taskQueue} and s.next_wake_at is not null
        and s.next_wake_at < now() - make_interval(secs => ${input.olderThanMs}::float8 / 1000)
      order by s.next_wake_at limit ${input.limit}`,
  );
  return rows.map(sessionRow);
}
