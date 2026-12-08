import { sql } from "drizzle-orm";
import { rawRows, withWorkspaceRls, type Database } from "./database";

// Read-only views over scheduled_task_runs for list pages: each reads every
// task it is asked about in one statement, one LATERAL per task on the
// (workspace_id, task_id, created_at) index, so a page of automations costs
// one round trip however many it shows.

/** How many newest finished runs the summary counts (contracts' SCHEDULED_TASK_RUN_SUMMARY_WINDOW). */
export const SCHEDULED_TASK_RUN_SUMMARY_RUNS = 20;
/** How far back the last failure is looked for: the newest runs of any status. */
export const SCHEDULED_TASK_RUN_SUMMARY_FAILURE_DEPTH = 100;
/** At most this many tasks per read; a list page shows fewer. */
export const SCHEDULED_TASK_RUN_SUMMARY_TASKS_MAX = 500;
const RUN_ERROR_MAX = 1000;

export type ScheduledTaskRunSummaryRunRow = {
  id: string;
  status: string;
  triggerType: string;
  firedAt: string;
  completedAt: string | null;
  error: string | null;
};

export type ScheduledTaskRunSummaryRow = {
  recent: { total: number; succeeded: number; failed: number; skipped: number };
  lastRun: ScheduledTaskRunSummaryRunRow | null;
  lastFailure: ScheduledTaskRunSummaryRunRow | null;
};

type RunColumns = {
  id: string | null;
  status: string | null;
  trigger_type: string | null;
  fired_at: Date | string | null;
  completed_at: Date | string | null;
  error: string | null;
};

function iso(value: Date | string): string {
  return new Date(value).toISOString();
}

function run(columns: RunColumns): ScheduledTaskRunSummaryRunRow | null {
  if (!columns.id || !columns.status || !columns.trigger_type || !columns.fired_at) return null;
  return {
    id: columns.id,
    status: columns.status,
    triggerType: columns.trigger_type,
    firedAt: iso(columns.fired_at),
    completedAt: columns.completed_at ? iso(columns.completed_at) : null,
    error: columns.error === null ? null : columns.error.slice(0, RUN_ERROR_MAX),
  };
}

function prefixed(row: Record<string, unknown>, prefix: string): RunColumns {
  return {
    id: row[`${prefix}_id`] as string | null,
    status: row[`${prefix}_status`] as string | null,
    trigger_type: row[`${prefix}_trigger_type`] as string | null,
    fired_at: row[`${prefix}_fired_at`] as Date | string | null,
    completed_at: row[`${prefix}_completed_at`] as Date | string | null,
    error: row[`${prefix}_error`] as string | null,
  };
}

/**
 * Each task's recent run history: counts over its newest finished runs
 * (succeeded, failed or skipped), its newest run of any status, and its newest
 * failed run among its newest {@link SCHEDULED_TASK_RUN_SUMMARY_FAILURE_DEPTH}
 * runs. Tasks with no runs get zero counts. The caller has already decided
 * the reader may see these tasks; nothing here widens that.
 */
export async function getScheduledTaskRunSummaries(
  db: Database,
  workspaceId: string,
  taskIds: readonly string[],
): Promise<Map<string, ScheduledTaskRunSummaryRow>> {
  const result = new Map<string, ScheduledTaskRunSummaryRow>();
  const ids = [...new Set(taskIds)].slice(0, SCHEDULED_TASK_RUN_SUMMARY_TASKS_MAX);
  if (ids.length === 0) return result;
  const rows = await withWorkspaceRls(db, workspaceId, (scopedDb) =>
    rawRows<Record<string, unknown> & { task_id: string }>(
      scopedDb,
      sql`
        select ids.task_id,
          coalesce(recent.succeeded, 0)::int as succeeded,
          coalesce(recent.failed, 0)::int as failed,
          coalesce(recent.skipped, 0)::int as skipped,
          last.id as last_id, last.status as last_status,
          last.trigger_type as last_trigger_type, last.fired_at as last_fired_at,
          last.completed_at as last_completed_at, last.error as last_error,
          failure.id as failure_id, failure.status as failure_status,
          failure.trigger_type as failure_trigger_type, failure.fired_at as failure_fired_at,
          failure.completed_at as failure_completed_at, failure.error as failure_error
        from unnest(array[${sql.join(
          ids.map((id) => sql`${id}::uuid`),
          sql`, `,
        )}]) as ids(task_id)
        left join lateral (
          select count(*) filter (where window_run.status = 'succeeded') as succeeded,
            count(*) filter (where window_run.status = 'failed') as failed,
            count(*) filter (where window_run.status = 'skipped') as skipped
          from (
            select candidate.status
            from scheduled_task_runs candidate
            where candidate.workspace_id = ${workspaceId}::uuid
              and candidate.task_id = ids.task_id
              and candidate.status in ('succeeded', 'failed', 'skipped')
            order by candidate.created_at desc, candidate.id desc
            limit ${SCHEDULED_TASK_RUN_SUMMARY_RUNS}
          ) window_run
        ) recent on true
        left join lateral (
          select candidate.id, candidate.status, candidate.trigger_type, candidate.fired_at,
            candidate.completed_at, candidate.error
          from scheduled_task_runs candidate
          where candidate.workspace_id = ${workspaceId}::uuid
            and candidate.task_id = ids.task_id
          order by candidate.created_at desc, candidate.id desc
          limit 1
        ) last on true
        left join lateral (
          select newest.id, newest.status, newest.trigger_type, newest.fired_at,
            newest.completed_at, newest.error
          from (
            select candidate.id, candidate.status, candidate.trigger_type, candidate.fired_at,
              candidate.completed_at, candidate.error, candidate.created_at
            from scheduled_task_runs candidate
            where candidate.workspace_id = ${workspaceId}::uuid
              and candidate.task_id = ids.task_id
            order by candidate.created_at desc, candidate.id desc
            limit ${SCHEDULED_TASK_RUN_SUMMARY_FAILURE_DEPTH}
          ) newest
          where newest.status = 'failed'
          order by newest.created_at desc, newest.id desc
          limit 1
        ) failure on true`,
    ),
  );
  for (const row of rows) {
    const succeeded = Number(row.succeeded);
    const failed = Number(row.failed);
    const skipped = Number(row.skipped);
    result.set(row.task_id, {
      recent: { total: succeeded + failed + skipped, succeeded, failed, skipped },
      lastRun: run(prefixed(row, "last")),
      lastFailure: run(prefixed(row, "failure")),
    });
  }
  return result;
}

/**
 * How many automations need their owner: ones that paused themselves or were
 * flagged as blocked (shown exactly as `getScheduledTaskBlockers` shows them),
 * and active ones whose newest run failed. `ownerSubjectId` null matches no
 * person's automation; `includeOwnerless` adds automations without an owner.
 */
export async function countScheduledTasksNeedingAttention(
  db: Database,
  workspaceId: string,
  input: { ownerSubjectId: string | null; includeOwnerless: boolean },
): Promise<number> {
  if (input.ownerSubjectId === null && !input.includeOwnerless) return 0;
  const [row] = await withWorkspaceRls(db, workspaceId, (scopedDb) =>
    rawRows<{ count: number | string }>(
      scopedDb,
      sql`
        select count(*)::int as count
        from scheduled_tasks task
        left join scheduled_task_blocker_reviews review
          on review.workspace_id = task.workspace_id and review.task_id = task.id
        left join lateral (
          select candidate.status
          from scheduled_task_runs candidate
          where candidate.workspace_id = task.workspace_id
            and candidate.task_id = task.id
          order by candidate.created_at desc, candidate.id desc
          limit 1
        ) last on task.status = 'active'
        where task.workspace_id = ${workspaceId}::uuid
          and task.deleted_at is null
          and (
            task.owner_subject_id = ${input.ownerSubjectId ?? ""}
            or (${input.includeOwnerless} and task.owner_subject_id is null)
          )
          and (
            (review.state = 'paused' and task.status = 'paused')
            or (review.state = 'notified' and task.status = 'active')
            or last.status = 'failed'
          )`,
    ),
  );
  return Number(row?.count ?? 0);
}
