import type { ScheduledTaskScheduleSpec } from "@opengeni/contracts";
import { sql, type SQL } from "drizzle-orm";
import {
  withRlsContext,
  withWorkspaceRls,
  WorkspaceNotFoundError,
  type Database,
} from "@opengeni/db";
import { rawRows } from "@opengeni/db/raw-rows";

/**
 * SQL for the Postgres orchestrator's user schedules
 * (docs/postgres-orchestrator.md §2.4, migration 2013): one
 * `scheduled_task_orchestration` row per task the orchestrator has taken
 * over, and its content-free `scheduled_task_orchestration_claims` row (ids,
 * owner, next fire time, a tick's claim, an unfinished handover). A task
 * without a row is owned by Temporal.
 *
 * Every reader and writer of a task's schedule runs inside its workspace RLS
 * scope (`withScheduledTaskScope`) and writes both rows in one transaction.
 * Only the tick's claim and the handover sweep's listing read the claims
 * table across workspaces, and they return ids only. Times are epoch
 * milliseconds; the database stores them as timestamptz.
 *
 * Only processes that run the Postgres engine call into this module, so a
 * default (Temporal-only) install never queries the table.
 */

export type ScheduledTaskOrchestrationBackend = "temporal" | "postgres";
/** The Temporal overlap policy the schedule was applied with. */
export type ScheduledTaskAppliedOverlap = "skip" | "buffer_one" | "allow_all";

/**
 * An unfinished handover, so a crashed one resumes exactly where it stopped.
 * - `to_postgres` / `pausing`: the owner is still temporal; the Temporal
 *   Schedule is being paused. `nextActionMs` is its first upcoming action
 *   time read just before the pause, so every nominal time from it on is
 *   the Postgres side's.
 * - `to_postgres` / `deleting`: the owner is already postgres; the paused
 *   Temporal Schedule still has to be deleted.
 * - `to_temporal`: the owner is already temporal; the Temporal Schedule still
 *   has to be created and every nominal time after `fromMs` (the last time
 *   the Postgres side processed) up to the new schedule's creation
 *   backfilled.
 */
export type ScheduledTaskHandoverState =
  | { direction: "to_postgres"; phase: "pausing"; atMs: number; nextActionMs: number | null }
  | { direction: "to_postgres"; phase: "deleting"; atMs: number }
  | { direction: "to_temporal"; atMs: number; fromMs: number };

export type ScheduledTaskOrchestration = {
  taskId: string;
  accountId: string;
  workspaceId: string;
  backend: ScheduledTaskOrchestrationBackend;
  temporalScheduleId: string;
  appliedSchedule: ScheduledTaskScheduleSpec;
  overlapPolicy: ScheduledTaskAppliedOverlap;
  paused: boolean;
  /**
   * The task's clock revision read with `appliedSchedule` (in one snapshot).
   * Every fire of the applied schedule carries it, so once a timing edit has
   * committed, fires of the schedule it replaces are obsolete at admission.
   */
  appliedClockRevision: number;
  nextFireAtMs: number | null;
  processedThroughMs: number;
  specUpdatedAtMs: number;
  bufferedFireAtMs: number | null;
  runningFireKey: string | null;
  remainingActions: number | null;
  claimUntilMs: number | null;
  handover: ScheduledTaskHandoverState | null;
};

export type ScheduledTaskRef = { accountId: string; workspaceId: string; taskId: string };

type OrchestrationRow = {
  task_id: string;
  account_id: string;
  workspace_id: string;
  backend: ScheduledTaskOrchestrationBackend;
  temporal_schedule_id: string;
  applied_schedule: ScheduledTaskScheduleSpec;
  overlap_policy: ScheduledTaskAppliedOverlap;
  paused: boolean;
  applied_clock_revision: number;
  next_fire_at: number | null;
  processed_through: number;
  spec_updated_at: number;
  buffered_fire_at: number | null;
  running_fire_key: string | null;
  remaining_actions: number | null;
  claim_until: number | null;
  handover: ScheduledTaskHandoverState | null;
};

const epochMs = (column: SQL) => sql`round(extract(epoch from ${column}) * 1000)::float8`;
const timestamp = (ms: number | null) =>
  ms === null
    ? sql`null::timestamptz`
    : sql`(timestamptz 'epoch' + ${ms}::float8 * interval '1 millisecond')`;

const SELECT_COLUMNS = sql`
  o.task_id::text as task_id, o.account_id::text as account_id,
  o.workspace_id::text as workspace_id, o.backend, o.temporal_schedule_id,
  o.applied_schedule, o.overlap_policy, o.paused, o.applied_clock_revision,
  ${epochMs(sql`c.next_fire_at`)} as next_fire_at,
  ${epochMs(sql`o.processed_through`)} as processed_through,
  ${epochMs(sql`o.spec_updated_at`)} as spec_updated_at,
  ${epochMs(sql`o.buffered_fire_at`)} as buffered_fire_at,
  o.running_fire_key, o.remaining_actions,
  ${epochMs(sql`c.claim_until`)} as claim_until,
  o.handover`;

const FROM_ROWS = sql`
  scheduled_task_orchestration o
  left join scheduled_task_orchestration_claims c on c.task_id = o.task_id`;

function fromRow(row: OrchestrationRow): ScheduledTaskOrchestration {
  return {
    taskId: row.task_id,
    accountId: row.account_id,
    workspaceId: row.workspace_id,
    backend: row.backend,
    temporalScheduleId: row.temporal_schedule_id,
    appliedSchedule: row.applied_schedule,
    overlapPolicy: row.overlap_policy,
    paused: row.paused,
    appliedClockRevision: Number(row.applied_clock_revision),
    nextFireAtMs: row.next_fire_at === null ? null : Number(row.next_fire_at),
    processedThroughMs: Number(row.processed_through),
    specUpdatedAtMs: Number(row.spec_updated_at),
    bufferedFireAtMs: row.buffered_fire_at === null ? null : Number(row.buffered_fire_at),
    runningFireKey: row.running_fire_key,
    remainingActions: row.remaining_actions,
    claimUntilMs: row.claim_until === null ? null : Number(row.claim_until),
    handover: row.handover,
  };
}

/** Run `fn` in a transaction scoped to the task's workspace (RLS). */
export const withScheduledTaskScope = withRlsContext;

/** The database clock, so every process ticks on the same time. */
export async function databaseClockMs(tx: Database): Promise<number> {
  const [row] = await rawRows<{ now: number }>(
    tx,
    sql`select ${epochMs(sql`clock_timestamp()`)} as now`,
  );
  return Number(row!.now);
}

/** A task's row, locked for this transaction. Call inside its workspace scope. */
export async function lockScheduledTaskOrchestration(
  tx: Database,
  taskId: string,
): Promise<ScheduledTaskOrchestration | null> {
  const [row] = await rawRows<OrchestrationRow>(
    tx,
    sql`
      select ${SELECT_COLUMNS} from ${FROM_ROWS}
      where o.task_id = ${taskId}::uuid
      for update of o
    `,
  );
  return row ? fromRow(row) : null;
}

/** A task's row, unlocked. Call inside its workspace scope. */
export async function readScheduledTaskOrchestration(
  tx: Database,
  taskId: string,
): Promise<ScheduledTaskOrchestration | null> {
  const [row] = await rawRows<OrchestrationRow>(
    tx,
    sql`select ${SELECT_COLUMNS} from ${FROM_ROWS} where o.task_id = ${taskId}::uuid`,
  );
  return row ? fromRow(row) : null;
}

/** What the tick needs to know about the task itself (not its content). */
export type ScheduledTaskFireTarget = {
  /** False when this scope cannot see the task (it still fires, as its Temporal Schedule would). */
  visible: boolean;
  deleted: boolean;
  manual: boolean;
};

/**
 * The tick's read of one claimed task, in one statement: its row, locked for
 * this transaction; the database clock once the lock is held; and whether
 * the task was deleted or became manual. The lock waits at most
 * `lockTimeoutMs` (set for the rest of the transaction before the lock is
 * taken: the lock is applied to rows of the join with that setting). Call
 * inside its workspace scope.
 */
export async function lockScheduledTaskFire(
  tx: Database,
  taskId: string,
  lockTimeoutMs = 5_000,
): Promise<{
  row: ScheduledTaskOrchestration;
  nowMs: number;
  task: ScheduledTaskFireTarget;
} | null> {
  const [row] = await rawRows<
    OrchestrationRow & {
      now_ms: number;
      task_visible: boolean;
      task_deleted: boolean;
      task_manual: boolean;
    }
  >(
    tx,
    sql`
      with timeout as materialized (
        select set_config('lock_timeout', ${`${Math.max(1, Math.trunc(lockTimeoutMs))}ms`}, true)
          as lock_timeout
      ),
      locked as materialized (
        select ${SELECT_COLUMNS} from ${FROM_ROWS} cross join timeout
        where o.task_id = ${taskId}::uuid
        for update of o
      )
      select locked.*, ${epochMs(sql`clock_timestamp()`)} as now_ms,
        t.id is not null as task_visible,
        coalesce(t.deleted_at is not null, false) as task_deleted,
        coalesce(t.schedule->>'type' = 'manual', false) as task_manual
      from locked
      left join scheduled_tasks t
        on t.id = locked.task_id::uuid and t.workspace_id = locked.workspace_id::uuid
    `,
  );
  if (!row) return null;
  return {
    row: fromRow(row),
    nowMs: Number(row.now_ms),
    task: { visible: row.task_visible, deleted: row.task_deleted, manual: row.task_manual },
  };
}

/** Insert or replace a task's rows (the caller holds its lock). */
export async function saveScheduledTaskOrchestration(
  tx: Database,
  row: ScheduledTaskOrchestration,
): Promise<void> {
  // One statement for both rows: the claims row's foreign key is checked at
  // the end of the statement, after the task's row is written.
  await tx.execute(sql`
    with saved as (
    insert into scheduled_task_orchestration (
      task_id, account_id, workspace_id, backend, temporal_schedule_id, applied_schedule,
      overlap_policy, paused, applied_clock_revision, processed_through, spec_updated_at,
      buffered_fire_at, running_fire_key, remaining_actions, handover
    ) values (
      ${row.taskId}::uuid, ${row.accountId}::uuid, ${row.workspaceId}::uuid, ${row.backend},
      ${row.temporalScheduleId}, ${JSON.stringify(row.appliedSchedule)}::jsonb,
      ${row.overlapPolicy}, ${row.paused}, ${row.appliedClockRevision}::integer,
      ${timestamp(row.processedThroughMs)}, ${timestamp(row.specUpdatedAtMs)},
      ${timestamp(row.bufferedFireAtMs)}, ${row.runningFireKey}, ${row.remainingActions},
      ${row.handover === null ? null : JSON.stringify(row.handover)}::jsonb
    )
    on conflict (task_id) do update set
      backend = excluded.backend,
      temporal_schedule_id = excluded.temporal_schedule_id,
      applied_schedule = excluded.applied_schedule,
      overlap_policy = excluded.overlap_policy,
      paused = excluded.paused,
      applied_clock_revision = excluded.applied_clock_revision,
      processed_through = excluded.processed_through,
      spec_updated_at = excluded.spec_updated_at,
      buffered_fire_at = excluded.buffered_fire_at,
      running_fire_key = excluded.running_fire_key,
      remaining_actions = excluded.remaining_actions,
      handover = excluded.handover,
      updated_at = now()
    returning task_id
    )
    insert into scheduled_task_orchestration_claims (
      task_id, account_id, workspace_id, backend, next_fire_at, claim_until, handover_pending
    )
    select saved.task_id, ${row.accountId}::uuid, ${row.workspaceId}::uuid, ${row.backend},
      ${timestamp(row.nextFireAtMs)}, ${timestamp(row.claimUntilMs)}, ${row.handover !== null}
    from saved
    on conflict (task_id) do update set
      account_id = excluded.account_id,
      workspace_id = excluded.workspace_id,
      backend = excluded.backend,
      next_fire_at = excluded.next_fire_at,
      claim_until = excluded.claim_until,
      handover_pending = excluded.handover_pending,
      updated_at = now()
  `);
}

/** Remove a task's rows (deleted task, or a schedule that became manual). */
export async function deleteScheduledTaskOrchestration(
  tx: Database,
  taskId: string,
): Promise<void> {
  // The claims row goes with it (ON DELETE CASCADE).
  await tx.execute(sql`delete from scheduled_task_orchestration where task_id = ${taskId}::uuid`);
}

/**
 * The task (tombstoned ones included) that has `temporalScheduleId` in the
 * workspace, in the caller's workspace scope; the pair is unique.
 */
export async function scheduledTaskIdForSchedule(
  tx: Database,
  workspaceId: string,
  temporalScheduleId: string,
): Promise<string | null> {
  const [found] = await rawRows<{ id: string }>(
    tx,
    sql`
      select id::text as id from scheduled_tasks
      where workspace_id = ${workspaceId}::uuid and temporal_schedule_id = ${temporalScheduleId}
      limit 1
    `,
  );
  return found?.id ?? null;
}

/**
 * Flip the recorded owner only from the expected one, recording the
 * handover's next step in the same statement. False when the row changed.
 */
export async function compareAndSetScheduledTaskOwner(
  tx: Database,
  input: {
    taskId: string;
    from: ScheduledTaskOrchestrationBackend;
    to: ScheduledTaskOrchestrationBackend;
    handover: ScheduledTaskHandoverState | null;
  },
): Promise<boolean> {
  const updated = await rawRows<{ task_id: string }>(
    tx,
    sql`
      with flipped as (
        update scheduled_task_orchestration
        set backend = ${input.to},
            handover = ${input.handover === null ? null : JSON.stringify(input.handover)}::jsonb,
            updated_at = now()
        where task_id = ${input.taskId}::uuid and backend = ${input.from}
        returning task_id, account_id, workspace_id
      ), mirrored as (
        insert into scheduled_task_orchestration_claims (
          task_id, account_id, workspace_id, backend, handover_pending
        )
        select task_id, account_id, workspace_id, ${input.to}, ${input.handover !== null}
        from flipped
        on conflict (task_id) do update set
          backend = excluded.backend,
          claim_until = null,
          handover_pending = excluded.handover_pending,
          updated_at = now()
        returning task_id
      )
      select flipped.task_id::text as task_id from flipped
    `,
  );
  return updated.length === 1;
}

/**
 * The tick's claim statement. Its time bound is statement_timestamp() (stable
 * within the statement), not clock_timestamp() (volatile), so the planner can
 * use it as a bound on the due index and a tick reads only due rows instead of
 * every Postgres-owned task. Exported for the plan regression test.
 *
 * After the claimed rows it returns one more row without ids: how long until
 * the earliest Postgres-owned fire that is not due yet (null when none), read
 * from the same due index, so the tick can sleep until then without a second
 * statement.
 */
export function scheduledTaskFireClaimQuery(input: { limit: number; leaseSeconds: number }) {
  if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 500) {
    throw new Error("A scheduled task fire claim takes 1 to 500 tasks");
  }
  if (!Number.isInteger(input.leaseSeconds) || input.leaseSeconds < 5 || input.leaseSeconds > 600) {
    throw new Error("A scheduled task fire claim lasts 5 to 600 seconds");
  }
  return sql`
      with candidates as (
        select task_id
        from scheduled_task_orchestration_claims
        where backend = 'postgres'
          and next_fire_at <= statement_timestamp()
          and (claim_until is null or claim_until <= statement_timestamp())
        order by next_fire_at, task_id
        for update skip locked
        limit ${input.limit}
      ),
      updated as (
        update scheduled_task_orchestration_claims claims
        set claim_until = statement_timestamp() + make_interval(secs => ${input.leaseSeconds})
        from candidates
        where claims.task_id = candidates.task_id
        returning claims.account_id, claims.workspace_id, claims.task_id
      )
      select account_id::text as account_id, workspace_id::text as workspace_id,
        task_id::text as task_id, null::float8 as next_due_in_ms
      from updated
      union all
      select null::text, null::text, null::text, (
        select (extract(epoch from (next_fire_at - statement_timestamp())) * 1000)::float8
        from scheduled_task_orchestration_claims
        where backend = 'postgres'
          and next_fire_at > statement_timestamp()
        order by next_fire_at, task_id
        limit 1
      )
    `;
}

/**
 * Claim due rows the Postgres orchestrator owns, across workspaces, for
 * `leaseSeconds`. Reads and writes only the content-free claims rows; a
 * claim only keeps other ticks away, and the tick still locks and re-checks
 * the task's row inside its workspace scope.
 */
export async function claimDueScheduledTaskFires(
  db: Database,
  input: { limit: number; leaseSeconds: number },
): Promise<ScheduledTaskRef[]> {
  return (await claimDueScheduledTaskFiresWithNextDue(db, input)).claimed;
}

/**
 * `claimDueScheduledTaskFires`, plus the milliseconds (database clock) until
 * the earliest Postgres-owned fire that was not due yet, or null when none is
 * known. Rows another tick holds locked are in neither.
 */
export async function claimDueScheduledTaskFiresWithNextDue(
  db: Database,
  input: { limit: number; leaseSeconds: number },
): Promise<{ claimed: ScheduledTaskRef[]; nextDueInMs: number | null }> {
  const returned = await rawRows<{
    account_id: string | null;
    workspace_id: string | null;
    task_id: string | null;
    next_due_in_ms: number | string | null;
  }>(db, scheduledTaskFireClaimQuery(input));
  const claimed: ScheduledTaskRef[] = [];
  let nextDueInMs: number | null = null;
  for (const row of returned) {
    if (row.task_id !== null && row.account_id !== null && row.workspace_id !== null) {
      claimed.push({
        accountId: row.account_id,
        workspaceId: row.workspace_id,
        taskId: row.task_id,
      });
    } else if (row.next_due_in_ms !== null) {
      const value = Number(row.next_due_in_ms);
      if (Number.isFinite(value)) nextDueInMs = value;
    }
  }
  return { claimed, nextDueInMs };
}

/**
 * Tasks with a row whose recorded owner is not `backend`, and tasks with an
 * unfinished handover, after `after` in task id order (ids only). A task
 * without a row is Temporal's; a transitional sweep finds those from the
 * Temporal schedules themselves.
 */
export async function listScheduledTaskHandoverCandidates(
  db: Database,
  input: {
    backend: ScheduledTaskOrchestrationBackend;
    after: string | null;
    limit: number;
    /** Workspaces whose schedules stay where they are (per-workspace selection, §3.1). */
    excludeWorkspaceIds?: readonly string[];
  },
): Promise<ScheduledTaskRef[]> {
  const excluded = input.excludeWorkspaceIds ?? [];
  const listed = await rawRows<{ account_id: string; workspace_id: string; task_id: string }>(
    db,
    sql`
      select account_id::text as account_id, workspace_id::text as workspace_id,
        task_id::text as task_id
      from scheduled_task_orchestration_claims
      where (backend <> ${input.backend} or handover_pending)
        and (${input.after}::uuid is null or task_id > ${input.after}::uuid)
        ${
          excluded.length > 0
            ? sql`and not (workspace_id = any(string_to_array(${excluded.join(",")}, ',')::uuid[]))`
            : sql``
        }
      order by task_id
      limit ${input.limit}
    `,
  );
  return listed.map((row) => ({
    accountId: row.account_id,
    workspaceId: row.workspace_id,
    taskId: row.task_id,
  }));
}

/**
 * One workspace's live (not deleted, not manual) tasks that Postgres does not
 * own yet or that are mid-handover: what a move of the workspace to Postgres
 * (§3.1) still has to hand over. Read inside the workspace's RLS scope.
 */
export async function listWorkspaceScheduledTasksNotOnPostgres(
  db: Database,
  input: { workspaceId: string; after: string | null; limit: number },
): Promise<ScheduledTaskRef[]> {
  // A listed workspace that does not exist (or no longer) has no tasks.
  const listed = await withWorkspaceRls(db, input.workspaceId, async (tx) =>
    rawRows<{ account_id: string; task_id: string }>(
      tx,
      sql`
        select t.account_id::text as account_id, t.id::text as task_id
        from scheduled_tasks t
        left join scheduled_task_orchestration_claims c on c.task_id = t.id
        where t.workspace_id = ${input.workspaceId}::uuid and t.deleted_at is null
          and t.schedule->>'type' <> 'manual'
          and (c.task_id is null or c.backend <> 'postgres' or c.handover_pending)
          and (${input.after}::uuid is null or t.id > ${input.after}::uuid)
        order by t.id
        limit ${input.limit}
      `,
    ),
  ).catch((error: unknown) => {
    if (error instanceof WorkspaceNotFoundError) return [];
    throw error;
  });
  return listed.map((row) => ({
    accountId: row.account_id,
    workspaceId: input.workspaceId,
    taskId: row.task_id,
  }));
}

/**
 * Bring a buffered fire's check forward: the fire job calls this when a fire
 * ends, so a BUFFER_ONE start waiting for it starts at the next tick instead
 * of at the periodic recheck. True when a buffered fire was waiting.
 */
export async function nudgeScheduledTaskFire(
  db: Database,
  task: ScheduledTaskRef,
): Promise<boolean> {
  return await withScheduledTaskScope(db, task, async (tx) => {
    const nudged = await rawRows<{ task_id: string }>(
      tx,
      sql`
        update scheduled_task_orchestration_claims claims
        set next_fire_at = least(coalesce(claims.next_fire_at, now()), now()), updated_at = now()
        from scheduled_task_orchestration o
        where claims.task_id = ${task.taskId}::uuid
          and o.task_id = claims.task_id
          and o.backend = 'postgres'
          and o.buffered_fire_at is not null
        returning claims.task_id::text as task_id
      `,
    );
    return nudged.length === 1;
  });
}
