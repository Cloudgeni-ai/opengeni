import { sql } from "drizzle-orm";
import { rawRows, withWorkspaceRls, type Database } from "./database";
import { scheduledTaskBlockerShownSql } from "./scheduled-task-blockers";

// Read-only views over scheduled_task_runs for list pages: each reads every
// task it is asked about in one statement, with bounded LATERAL reads per task
// on the (workspace_id, task_id, created_at) index, so a page of automations
// costs one round trip however many it shows.

/** How many newest finished runs the summary counts (contracts' SCHEDULED_TASK_RUN_SUMMARY_WINDOW). */
export const SCHEDULED_TASK_RUN_SUMMARY_RUNS = 20;
/** At most this many tasks per read; a list page shows fewer. */
export const SCHEDULED_TASK_RUN_SUMMARY_TASKS_MAX = 500;
const RUN_ERROR_MAX = 1000;

/** Run statuses that are final: the summary's counts and the attention count read only these. */
const FINISHED = sql`('succeeded', 'failed', 'skipped')`;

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
 * (succeeded, failed or skipped, at most {@link SCHEDULED_TASK_RUN_SUMMARY_RUNS}),
 * its newest run of any status, and the newest failed run among those counted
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
      scheduledTaskRunSummariesSql(workspaceId, ids),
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
 * The summary statement, exported so tests can check its plan. Per task it
 * reads the counted window once, selecting only id, status and created_at,
 * then fetches the full columns of just two runs (the newest, and the newest
 * failure in the window) by primary key.
 */
export function scheduledTaskRunSummariesSql(workspaceId: string, ids: readonly string[]) {
  return sql`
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
    from unnest(${`{${ids.map((id) => `"${id.replace(/["\\]/g, "")}"`).join(",")}}`}::uuid[]) as ids(task_id)
    left join lateral (
      select count(*) filter (where window_run.status = 'succeeded') as succeeded,
        count(*) filter (where window_run.status = 'failed') as failed,
        count(*) filter (where window_run.status = 'skipped') as skipped,
        (array_agg(window_run.id order by window_run.created_at desc, window_run.id desc)
          filter (where window_run.status = 'failed'))[1] as failure_id
      from (
        select candidate.id, candidate.status, candidate.created_at
        from scheduled_task_runs candidate
        where candidate.workspace_id = ${workspaceId}::uuid
          and candidate.task_id = ids.task_id
          and candidate.status in ${FINISHED}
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
    left join scheduled_task_runs failure
      on failure.id = recent.failure_id and failure.workspace_id = ${workspaceId}::uuid`;
}

/**
 * How many automations need their owner: ones that paused themselves or were
 * flagged as blocked (shown exactly as `getScheduledTaskBlockers` shows them),
 * and active ones whose newest finished run failed (a run still in progress
 * doesn't clear it). `ownerSubjectId` null matches no person's automation;
 * `includeOwnerless` adds automations without an owner.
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
            and candidate.status in ${FINISHED}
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
            ${scheduledTaskBlockerShownSql}
            or last.status = 'failed'
          )`,
    ),
  );
  return Number(row?.count ?? 0);
}
