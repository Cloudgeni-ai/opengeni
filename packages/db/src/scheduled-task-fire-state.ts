import { sql } from "drizzle-orm";
import { rawRows, withWorkspaceRls, type Database } from "./database";

export class ObsoleteScheduledTaskFire extends Error {
  constructor() {
    super("Scheduled task clock changed before admission");
  }
}

/** Caller holds the task lock. Use a fresh statement snapshot after any lock wait. */
export async function requireCurrentScheduledTaskClock(
  tx: Database,
  taskId: string,
  clockRevision: number | undefined,
): Promise<void> {
  if (clockRevision === undefined) return; // non-clock producer
  const [row] = await rawRows<{ clock_revision: number }>(
    tx,
    sql`
    select clock_revision from scheduled_task_fire_state where task_id = ${taskId}::uuid`,
  );
  if ((row?.clock_revision ?? 0) !== clockRevision) throw new ObsoleteScheduledTaskFire();
}

/**
 * The task's current clock revision (zero before its first clock change),
 * read in `db`'s snapshot. The Postgres orchestrator stamps it on the fires
 * it enqueues and on the Temporal schedule it hands a task back to.
 */
export async function readScheduledTaskClockRevision(
  db: Database,
  input: { workspaceId: string; taskId: string },
): Promise<number> {
  return await withWorkspaceRls(db, input.workspaceId, async (scoped) => {
    const [row] = await rawRows<{ clock_revision: number }>(
      scoped,
      sql`select clock_revision from scheduled_task_fire_state where task_id = ${input.taskId}::uuid`,
    );
    return row?.clock_revision ?? 0;
  });
}

/**
 * How long a Temporal spec written by the API stays current. The API writes
 * each calendar schedule's spring-forward fires a few years ahead
 * (`SCHEDULED_TASK_SPEC_HORIZON_MS` in the API); a fire of a schedule whose
 * spec is older than this, or was written by a release without those fires,
 * asks the API to write it again.
 */
export const SCHEDULED_TASK_TEMPORAL_SPEC_REFRESH_MS = 365 * 24 * 60 * 60 * 1000;

export type ScheduledTaskFireClaim = {
  /**
   * False when the fire is not run: a fire at the same or a later time
   * already ran, the fire was already due when a catch-up run started, or a
   * calendar schedule fired again for the same occurrence (clocks went back).
   */
  runs: boolean;
  /** The task's Temporal spec should be written again by the API. */
  temporalSpecStale: boolean;
};

/**
 * Claim one clock fire of a scheduled task (docs/scheduled-task-access.md,
 * "Missed and repeated fires"), atomically across control workers.
 *
 * A fire runs when no fire at the same or a later nominal time ran before it,
 * and no catch-up run started at or after its nominal time. A fire processed
 * once the schedule's next fire (`nextFireAt`) was already due runs as the
 * catch-up run and records when it ran; every other fire that was due by then
 * is merged into it, so a backlog of any length gives one run, whatever order
 * Temporal starts it in. A fire that ran keeps its claim, so a retry of the
 * same fire runs again.
 *
 * `localTime` (calendar schedules) is the local wall time, to the minute, of
 * the schedule occurrence the fire belongs to: Temporal matches a local time
 * twice on the night clocks go back, and fires some schedules again at
 * another minute that night (Oslo 01:30 at 02:30 summer time); a later fire
 * of the same occurrence is the same fire. Any other fire's is its own local
 * minute (`scheduledTaskCalendarOccurrence`).
 */
export async function claimScheduledTaskFire(
  db: Database,
  input: {
    workspaceId: string;
    taskId: string;
    clockRevision?: number;
    firedAt: Date;
    /** When the schedule fires next after this fire. */
    nextFireAt: Date;
    localTime: string | null;
  },
): Promise<ScheduledTaskFireClaim> {
  if (Number.isNaN(input.firedAt.getTime()) || Number.isNaN(input.nextFireAt.getTime())) {
    throw new Error("Invalid scheduled task fire claim");
  }
  const firedAt = input.firedAt.toISOString();
  const nextFireAt = input.nextFireAt.toISOString();
  const refreshAfter = sql`(${SCHEDULED_TASK_TEMPORAL_SPEC_REFRESH_MS}::bigint * interval '1 millisecond')`;
  return await withWorkspaceRls(db, input.workspaceId, async (scoped) => {
    if (input.clockRevision !== undefined) {
      // Never let a superseded fire advance the replacement's catch-up cursor.
      await scoped.execute(sql`select id from scheduled_tasks where id = ${input.taskId}::uuid
        and workspace_id = ${input.workspaceId}::uuid for update`);
      await requireCurrentScheduledTaskClock(scoped, input.taskId, input.clockRevision);
    }
    // The outer select reads the row as it was before this statement; a task
    // without a row has never had its spec written by this release.
    const [row] = await rawRows<{ runs: boolean; spec_stale: boolean | null }>(
      scoped,
      sql`
        with claimed as (
          insert into scheduled_task_fire_state as state (
            task_id, account_id, workspace_id, last_fire_at, last_fire_local_time,
            caught_up_through, updated_at
          )
          select
            task.id, task.account_id, task.workspace_id, ${firedAt}::timestamptz,
            ${input.localTime}::text,
            case
              when statement_timestamp() >= ${nextFireAt}::timestamptz then statement_timestamp()
            end,
            statement_timestamp()
          from scheduled_tasks task
          where task.workspace_id = ${input.workspaceId}::uuid and task.id = ${input.taskId}::uuid
          on conflict (task_id) do update set
            caught_up_through = case
              when state.last_fire_at = excluded.last_fire_at then state.caught_up_through
              else excluded.caught_up_through
            end,
            last_fire_at = excluded.last_fire_at,
            last_fire_local_time = excluded.last_fire_local_time,
            updated_at = excluded.updated_at
          where state.last_fire_at is null
            or state.last_fire_at = excluded.last_fire_at
            or (
              excluded.last_fire_at > state.last_fire_at
              and (state.caught_up_through is null
                or excluded.last_fire_at > state.caught_up_through)
              and (excluded.last_fire_local_time is null
                or state.last_fire_local_time is distinct from excluded.last_fire_local_time)
            )
          returning 1
        )
        select
          exists (select 1 from claimed) as runs,
          (
            select synced.temporal_spec_synced_at is null
              or synced.temporal_spec_synced_at < statement_timestamp() - ${refreshAfter}
            from scheduled_task_fire_state synced
            where synced.task_id = ${input.taskId}::uuid
          ) as spec_stale`,
    );
    return { runs: row?.runs === true, temporalSpecStale: row?.spec_stale !== false };
  });
}

/**
 * Record that the API wrote this task's Temporal spec now. Called in the
 * schedule writer's transaction after Temporal accepted the spec.
 */
export async function markScheduledTaskTemporalSpecSynced(
  db: Database,
  input: { workspaceId: string; taskId: string; clockRevision?: number },
): Promise<void> {
  await withWorkspaceRls(db, input.workspaceId, async (scoped) => {
    await scoped.execute(sql`
      insert into scheduled_task_fire_state as state (
        task_id, account_id, workspace_id, temporal_spec_synced_at, versioned_spec_synced_at, updated_at
      )
      select task.id, task.account_id, task.workspace_id, statement_timestamp(), statement_timestamp(), statement_timestamp()
      from scheduled_tasks task
      where task.workspace_id = ${input.workspaceId}::uuid and task.id = ${input.taskId}::uuid
      on conflict (task_id) do update set
        temporal_spec_synced_at = excluded.temporal_spec_synced_at,
        versioned_spec_synced_at = excluded.versioned_spec_synced_at,
        updated_at = excluded.updated_at
      where state.clock_revision = ${input.clockRevision ?? 0}`);
  });
}
