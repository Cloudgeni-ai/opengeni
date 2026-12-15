import { sql } from "drizzle-orm";
import { rawRows, withWorkspaceRls, type Database } from "./database";

/**
 * The attempt time of an entry the scheduler can never accept as written:
 * never due, and finite so queue wake hints and due-time reads stay ordinary
 * numbers on every PostgreSQL version.
 */
export const PARKED_SCHEDULE_RECONCILIATION_AT = "9999-12-31T00:00:00Z";

/** Identity-only system inventory; all mutation is tenant-scoped and rechecked. */
export async function listExhaustedScheduledTasks(db: Database, limit = 32) {
  return rawRows<{ id: string; workspace_id: string }>(
    db,
    sql`select * from opengeni_private.list_exhausted_scheduled_tasks(${limit})`,
  );
}

/**
 * Pause only settled, truly exhausted work and enqueue external reconciliation.
 *
 * A final run that did not succeed is reviewed for its owner notice first
 * (`scheduled_task_blocker_reviews`, the inventory's own unreviewed test), so
 * retiring never hides a failed last run. A notice already sent stays: the
 * review is kept as `paused` with the retired schedule, never read as a
 * person's pause that withdraws it.
 */
export async function retireExhaustedScheduledTask(
  db: Database,
  workspaceId: string,
  taskId: string,
): Promise<boolean> {
  return withWorkspaceRls(db, workspaceId, async (scopedDb) =>
    scopedDb.transaction(async (tx) => {
      // Run admission uses the same task lock, so the pending-run test cannot
      // race a freshly accepted delivery. Edits are rechecked under that lock.
      await tx.execute(
        sql`select id from scheduled_tasks where workspace_id = ${workspaceId} and id = ${taskId} for update`,
      );
      const rows = await rawRows<{ id: string }>(
        tx as unknown as Database,
        sql`
      with retired as (
        update scheduled_tasks set status = 'paused', updated_at = now()
        where workspace_id = ${workspaceId} and id = ${taskId}
          and status = 'active' and deleted_at is null and scheduled_task_is_exhausted(id)
          and not exists (
            select 1
            from (
              select run.id, run.status from scheduled_task_runs run
              where run.workspace_id = ${workspaceId} and run.task_id = ${taskId}
                and run.account_id = scheduled_tasks.account_id
                and run.trigger_type in ('scheduled', 'event') and run.action_kind = 'agent_turn'
              order by run.created_at desc, run.id desc limit 1
            ) latest
            left join scheduled_task_blocker_reviews review
              on review.workspace_id = ${workspaceId} and review.task_id = ${taskId}
            where latest.status in ('succeeded', 'failed', 'skipped')
              and latest.id is distinct from review.reviewed_run_id
              and (latest.status <> 'succeeded' or review.state = 'notified'))
        returning id, account_id, workspace_id, temporal_schedule_id
      ), kept_notice as (
        update scheduled_task_blocker_reviews set state = 'paused', updated_at = now()
        where workspace_id = ${workspaceId} and task_id in (select id from retired)
          and state = 'notified'
      ), enqueued as (
        insert into scheduled_task_schedule_outbox(account_id, workspace_id, temporal_schedule_id, task_id)
        select account_id, workspace_id, temporal_schedule_id, id from retired
        on conflict (task_id) do update set id = gen_random_uuid(), created_at = now(), next_attempt_at = now()
      ) select id from retired`,
      );
      return rows.length === 1;
    }),
  );
}

export async function listScheduledTaskScheduleReconciliations(db: Database, limit = 32) {
  return rawRows<{
    id: string;
    task_id: string;
    workspace_id: string;
    temporal_schedule_id: string;
  }>(
    db,
    sql`select * from opengeni_private.list_scheduled_task_schedule_reconciliations(${limit})`,
  );
}

/**
 * Ask the lifecycle pump to bring the Temporal schedule in line with the saved
 * task. The pump rereads the newest committed row under the schedule writer
 * lock, so the entry carries identity only and never a desired state.
 */
export async function enqueueScheduledTaskScheduleReconciliation(
  db: Database,
  workspaceId: string,
  taskId: string,
): Promise<void> {
  const rows = await withWorkspaceRls(db, workspaceId, (scopedDb) =>
    rawRows<{ task_id: string }>(
      scopedDb,
      sql`
      insert into scheduled_task_schedule_outbox(account_id, workspace_id, temporal_schedule_id, task_id)
      select account_id, workspace_id, temporal_schedule_id, id from scheduled_tasks
      where workspace_id = ${workspaceId} and id = ${taskId}
      on conflict (task_id) do update set id = gen_random_uuid(), created_at = now(), next_attempt_at = now()
      returning task_id`,
    ),
  );
  if (rows.length !== 1) throw new Error("Scheduled task not found for schedule reconciliation");
}

/** The task's pending reconciliation entry id, or null when none is queued. */
export async function pendingScheduledTaskScheduleReconciliationId(
  db: Database,
  workspaceId: string,
  taskId: string,
): Promise<string | null> {
  const [row] = await withWorkspaceRls(db, workspaceId, (scopedDb) =>
    rawRows<{ id: string }>(
      scopedDb,
      sql`select id::text from scheduled_task_schedule_outbox
        where workspace_id = ${workspaceId} and task_id = ${taskId}`,
    ),
  );
  return row?.id ?? null;
}

/**
 * Where a task's schedule stands with the scheduler, read from its
 * reconciliation entry: none left (`registered`), one still to write
 * (`pending`, retried until it is), or one the scheduler can never accept as
 * written (`failed`, parked until the task's schedule or status changes).
 */
export async function scheduledTaskScheduleRegistration(
  db: Database,
  workspaceId: string,
  taskId: string,
): Promise<"registered" | "pending" | "failed"> {
  const [row] = await withWorkspaceRls(db, workspaceId, (scopedDb) =>
    rawRows<{ parked: boolean }>(
      scopedDb,
      sql`select next_attempt_at >= ${PARKED_SCHEDULE_RECONCILIATION_AT}::timestamptz as parked
        from scheduled_task_schedule_outbox
        where workspace_id = ${workspaceId} and task_id = ${taskId}`,
    ),
  );
  return !row ? "registered" : row.parked ? "failed" : "pending";
}

/**
 * Stop retrying an entry the scheduler can never accept as written. It stays,
 * never due, as the record that the task's schedule isn't registered. Any
 * change to the task's schedule or status queues it again (a new id, due
 * now), so a fix is tried at once. Matches only this entry: one queued since
 * by a newer write is left to be tried. True when this entry was parked.
 */
export async function parkScheduledTaskScheduleReconciliation(
  db: Database,
  workspaceId: string,
  id: string,
): Promise<boolean> {
  const rows = await withWorkspaceRls(db, workspaceId, (scopedDb) =>
    rawRows<{ id: string }>(
      scopedDb,
      sql`update scheduled_task_schedule_outbox
        set next_attempt_at = ${PARKED_SCHEDULE_RECONCILIATION_AT}::timestamptz
        where workspace_id = ${workspaceId} and id = ${id}
        returning id::text`,
    ),
  );
  return rows.length === 1;
}

/** Drop every reconciliation entry of a task whose creation was undone. */
export async function discardScheduledTaskScheduleReconciliation(
  db: Database,
  workspaceId: string,
  taskId: string,
): Promise<void> {
  await withWorkspaceRls(db, workspaceId, (scopedDb) =>
    scopedDb.execute(
      sql`delete from scheduled_task_schedule_outbox where workspace_id = ${workspaceId} and task_id = ${taskId}`,
    ),
  );
}

export async function acknowledgeScheduledTaskScheduleReconciliation(
  db: Database,
  workspaceId: string,
  id: string,
): Promise<void> {
  await withWorkspaceRls(db, workspaceId, (scopedDb) =>
    scopedDb.execute(
      sql`delete from scheduled_task_schedule_outbox where workspace_id = ${workspaceId} and id = ${id}`,
    ),
  );
}

export async function deferScheduledTaskScheduleReconciliation(
  db: Database,
  workspaceId: string,
  id: string,
): Promise<void> {
  await withWorkspaceRls(db, workspaceId, (scopedDb) =>
    scopedDb.execute(
      sql`update scheduled_task_schedule_outbox set next_attempt_at = now() + interval '1 minute' where workspace_id = ${workspaceId} and id = ${id}`,
    ),
  );
}
