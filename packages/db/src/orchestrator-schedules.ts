import type { ScheduledTaskScheduleSpec } from "@opengeni/contracts";
import { sql, type SQL } from "drizzle-orm";
import { withRlsContext, type Database } from "./database";

/**
 * SQL for the Postgres orchestrator's user schedules
 * (docs/postgres-orchestrator.md §2.4, migration 1875): one
 * `scheduled_task_orchestration` row per task the orchestrator has taken
 * over. A task without a row is owned by Temporal.
 *
 * Every reader and writer here except the two cross-workspace definers runs
 * inside a workspace RLS scope (`withScheduledTaskScope`). Times are epoch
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
  next_fire_at: number | null;
  processed_through: number;
  spec_updated_at: number;
  buffered_fire_at: number | null;
  running_fire_key: string | null;
  remaining_actions: number | null;
  claim_until: number | null;
  handover: ScheduledTaskHandoverState | null;
};

function rows<T>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[];
  const found = (result as { rows?: T[] } | null)?.rows;
  return Array.isArray(found) ? found : [];
}

const epochMs = (column: SQL) => sql`round(extract(epoch from ${column}) * 1000)::float8`;
const timestamp = (ms: number | null) =>
  ms === null
    ? sql`null::timestamptz`
    : sql`(timestamptz 'epoch' + ${ms}::float8 * interval '1 millisecond')`;

const SELECT_COLUMNS = sql`
  task_id::text as task_id, account_id::text as account_id, workspace_id::text as workspace_id,
  backend, temporal_schedule_id, applied_schedule, overlap_policy, paused,
  ${epochMs(sql`next_fire_at`)} as next_fire_at,
  ${epochMs(sql`processed_through`)} as processed_through,
  ${epochMs(sql`spec_updated_at`)} as spec_updated_at,
  ${epochMs(sql`buffered_fire_at`)} as buffered_fire_at,
  running_fire_key, remaining_actions,
  ${epochMs(sql`claim_until`)} as claim_until,
  handover`;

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
export async function withScheduledTaskScope<T>(
  db: Database,
  scope: { accountId: string; workspaceId: string },
  fn: (tx: Database) => Promise<T>,
): Promise<T> {
  return await withRlsContext(db, scope, fn);
}

/** The database clock, so every process ticks on the same time. */
export async function databaseClockMs(tx: Database): Promise<number> {
  const [row] = rows<{ now: number }>(
    await tx.execute(sql`select ${epochMs(sql`clock_timestamp()`)} as now`),
  );
  return Number(row!.now);
}

/** A task's row, locked for this transaction. Call inside its workspace scope. */
export async function lockScheduledTaskOrchestration(
  tx: Database,
  taskId: string,
): Promise<ScheduledTaskOrchestration | null> {
  const [row] = rows<OrchestrationRow>(
    await tx.execute(sql`
      select ${SELECT_COLUMNS} from scheduled_task_orchestration
      where task_id = ${taskId}::uuid
      for update
    `),
  );
  return row ? fromRow(row) : null;
}

/** A task's row, unlocked. Call inside its workspace scope. */
export async function readScheduledTaskOrchestration(
  tx: Database,
  taskId: string,
): Promise<ScheduledTaskOrchestration | null> {
  const [row] = rows<OrchestrationRow>(
    await tx.execute(sql`
      select ${SELECT_COLUMNS} from scheduled_task_orchestration where task_id = ${taskId}::uuid
    `),
  );
  return row ? fromRow(row) : null;
}

/** Insert or replace a task's row (the caller holds its lock). */
export async function saveScheduledTaskOrchestration(
  tx: Database,
  row: ScheduledTaskOrchestration,
): Promise<void> {
  await tx.execute(sql`
    insert into scheduled_task_orchestration (
      task_id, account_id, workspace_id, backend, temporal_schedule_id, applied_schedule,
      overlap_policy, paused, next_fire_at, processed_through, spec_updated_at,
      buffered_fire_at, running_fire_key, remaining_actions, claim_until, handover
    ) values (
      ${row.taskId}::uuid, ${row.accountId}::uuid, ${row.workspaceId}::uuid, ${row.backend},
      ${row.temporalScheduleId}, ${JSON.stringify(row.appliedSchedule)}::jsonb,
      ${row.overlapPolicy}, ${row.paused}, ${timestamp(row.nextFireAtMs)},
      ${timestamp(row.processedThroughMs)}, ${timestamp(row.specUpdatedAtMs)},
      ${timestamp(row.bufferedFireAtMs)}, ${row.runningFireKey}, ${row.remainingActions},
      ${timestamp(row.claimUntilMs)},
      ${row.handover === null ? null : JSON.stringify(row.handover)}::jsonb
    )
    on conflict (task_id) do update set
      backend = excluded.backend,
      temporal_schedule_id = excluded.temporal_schedule_id,
      applied_schedule = excluded.applied_schedule,
      overlap_policy = excluded.overlap_policy,
      paused = excluded.paused,
      next_fire_at = excluded.next_fire_at,
      processed_through = excluded.processed_through,
      spec_updated_at = excluded.spec_updated_at,
      buffered_fire_at = excluded.buffered_fire_at,
      running_fire_key = excluded.running_fire_key,
      remaining_actions = excluded.remaining_actions,
      claim_until = excluded.claim_until,
      handover = excluded.handover,
      updated_at = now()
  `);
}

/** Remove a task's row (deleted task, or a schedule that became manual). */
export async function deleteScheduledTaskOrchestration(
  tx: Database,
  taskId: string,
): Promise<void> {
  await tx.execute(sql`delete from scheduled_task_orchestration where task_id = ${taskId}::uuid`);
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
  const updated = rows<{ task_id: string }>(
    await tx.execute(sql`
      update scheduled_task_orchestration
      set backend = ${input.to},
          handover = ${input.handover === null ? null : JSON.stringify(input.handover)}::jsonb,
          claim_until = null,
          updated_at = now()
      where task_id = ${input.taskId}::uuid and backend = ${input.from}
      returning task_id::text as task_id
    `),
  );
  return updated.length === 1;
}

/**
 * Claim due rows the Postgres orchestrator owns, across workspaces, for
 * `leaseSeconds` (claim_due_scheduled_task_fires_v1). A claim only keeps
 * other ticks away; the tick still locks and re-checks the row.
 */
export async function claimDueScheduledTaskFires(
  db: Database,
  input: { limit: number; leaseSeconds: number },
): Promise<ScheduledTaskRef[]> {
  const claimed = rows<{ account_id: string; workspace_id: string; task_id: string }>(
    await db.execute(sql`
      select account_id::text as account_id, workspace_id::text as workspace_id,
        task_id::text as task_id
      from opengeni_private.claim_due_scheduled_task_fires_v1(${input.limit}, ${input.leaseSeconds})
    `),
  );
  return claimed.map((row) => ({
    accountId: row.account_id,
    workspaceId: row.workspace_id,
    taskId: row.task_id,
  }));
}

/**
 * Live scheduled tasks whose recorded owner is not `backend` (a task without
 * a row counts as Temporal's), and tasks with an unfinished handover, after
 * `after` in task id order (list_scheduled_task_handover_candidates_v1).
 */
export async function listScheduledTaskHandoverCandidates(
  db: Database,
  input: { backend: ScheduledTaskOrchestrationBackend; after: string | null; limit: number },
): Promise<ScheduledTaskRef[]> {
  const listed = rows<{ account_id: string; workspace_id: string; task_id: string }>(
    await db.execute(sql`
      select account_id::text as account_id, workspace_id::text as workspace_id,
        task_id::text as task_id
      from opengeni_private.list_scheduled_task_handover_candidates_v1(
        ${input.backend}, ${input.after}::uuid, ${input.limit}
      )
    `),
  );
  return listed.map((row) => ({
    accountId: row.account_id,
    workspaceId: row.workspace_id,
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
    const nudged = rows<{ task_id: string }>(
      await tx.execute(sql`
        update scheduled_task_orchestration
        set next_fire_at = least(coalesce(next_fire_at, now()), now()), updated_at = now()
        where task_id = ${task.taskId}::uuid
          and backend = 'postgres'
          and buffered_fire_at is not null
        returning task_id::text as task_id
      `),
    );
    return nudged.length === 1;
  });
}

export const SCHEDULED_TASK_ORCHESTRATION_ROUTINES = [
  "opengeni_private.claim_due_scheduled_task_fires_v1(integer,integer)",
  "opengeni_private.list_scheduled_task_handover_candidates_v1(text,uuid,integer)",
] as const;

/**
 * Whether this role may run the cross-workspace claim and listing. Migration
 * 1875 creates them withheld from the runtime until a later migration grants
 * them, and the tick and the sweep stay idle (and say so) until then.
 */
export async function scheduledTaskOrchestrationRoutinesGranted(db: Database): Promise<boolean> {
  const [row] = rows<{ granted: boolean }>(
    await db.execute(sql`
      select coalesce(bool_and(
        to_regprocedure(signature) is not null
        and has_function_privilege(to_regprocedure(signature), 'EXECUTE')
      ), false) as granted
      from unnest(${sql.raw(
        `array[${SCHEDULED_TASK_ORCHESTRATION_ROUTINES.map((name) => `'${name}'`).join(",")}]`,
      )}::text[]) as signature
    `),
  );
  return row?.granted === true;
}

/** Named in logs, readiness details and errors while the routines are withheld. */
export const SCHEDULED_TASK_ORCHESTRATION_GRANT_MISSING =
  "Postgres-owned scheduled tasks cannot fire: this database role may not execute " +
  "opengeni_private.claim_due_scheduled_task_fires_v1 and " +
  "opengeni_private.list_scheduled_task_handover_candidates_v1. Migration 1875 creates them " +
  "withheld; the Opengeni release with the follow-up grant migration grants them";

/** What an operator runs, as the application role, to see whether the grant is present. */
export const SCHEDULED_TASK_ORCHESTRATION_GRANT_CHECK_SQL =
  "select has_function_privilege('opengeni_private.claim_due_scheduled_task_fires_v1(integer,integer)', 'EXECUTE')";

/** How often a withheld grant is checked again, so the grant migration takes effect without a restart. */
export const SCHEDULED_TASK_ORCHESTRATION_GRANT_RECHECK_MS = 60_000;

export type ScheduledTaskOrchestrationGrantProbe = {
  /**
   * Whether the routines are granted, as of the last check. A granted answer
   * is final (grants are not revoked at runtime); a withheld answer is
   * checked again once `recheckMs` has passed. A failed check throws and is
   * not cached, so a transient database error never moves a schedule.
   */
  granted(): Promise<boolean>;
};

/**
 * A cached grant check for one process. Synchronizers, the handover sweep
 * and the tick ask it before every decision that would hand a schedule to
 * the Postgres engine, so a withheld grant keeps schedules where they can fire.
 */
export function scheduledTaskOrchestrationGrantProbe(
  db: Database,
  options: { recheckMs?: number; now?: () => number } = {},
): ScheduledTaskOrchestrationGrantProbe {
  const recheckMs = options.recheckMs ?? SCHEDULED_TASK_ORCHESTRATION_GRANT_RECHECK_MS;
  const now = options.now ?? Date.now;
  let granted = false;
  let checkedAt = Number.NEGATIVE_INFINITY;
  let inFlight: Promise<boolean> | null = null;
  return {
    async granted() {
      if (granted || now() - checkedAt < recheckMs) return granted;
      inFlight ??= scheduledTaskOrchestrationRoutinesGranted(db)
        .then((answer) => {
          granted = answer;
          checkedAt = now();
          return answer;
        })
        .finally(() => {
          inFlight = null;
        });
      return await inFlight;
    },
  };
}
