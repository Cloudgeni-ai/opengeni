import { type Database, ORCHESTRATOR_JOBS_SCHEMA_SQL, nestedPostgresSqlState } from "@opengeni/db";
import { rawRows } from "@opengeni/db/raw-rows";
import { type SQL, sql } from "drizzle-orm";
import { nullableNumber } from "./session-rows";

/**
 * Saturation and liveness of the session engine on one control queue: due
 * sessions no loop has claimed (claim lag) and when a session coordinator was
 * last seen: a control process with the Postgres engine running registers in
 * orchestrator_processes every 30 s, in every mode (marker, drain or listed
 * workspaces). Reads the due index only.
 */
export async function orchestratorCoordinatorStatus(
  db: Database,
  input: {
    taskQueue: string;
    /** Also count processed turns past this retention (capped at `purgeBacklogCap`). */
    retentionMs?: number;
    purgeBacklogCap?: number;
    /** Count parked sessions (default true; the API's liveness watch does not). */
    parked?: boolean;
  },
): Promise<{
  dueSessions: number;
  oldestDueAgeMs: number | null;
  coordinatorSeenAgeMs: number | null;
  /** Sessions with no loop waiting on a future wake (timer, hold or a running turn); null when not asked. */
  parkedSessions: number | null;
  /** Processed turns past retention not yet removed (null when not asked). */
  purgeBacklog: number | null;
}> {
  const purgeBacklog =
    input.retentionMs === undefined
      ? sql`null::float8`
      : // Oldest first through the processed index, so the count reads the
        // capped rows only; unordered, the plan is a sequential scan of the
        // whole table, which during a backlog is large.
        sql`(select count(*) from (select 1 from orchestrator_turn_dispatches
          where outcome_processed_at is not null
            and outcome_processed_at < now() - ${input.retentionMs} * interval '1 millisecond'
            and state not in ('queued', 'running')
          order by outcome_processed_at
          limit ${input.purgeBacklogCap ?? 10_000}) b)::float8`;
  const [row] = await rawRows<{
    due: number;
    oldest_ms: number | null;
    seen_ms: number | null;
    parked: number | null;
    purge_backlog: number | null;
  }>(
    db,
    sql`select
      (select count(*) from orchestrator_sessions
        where backend = 'postgres' and task_queue = ${input.taskQueue}
          and lease_owner is null and next_wake_at is not null and next_wake_at <= now())::float8 as due,
      (select (extract(epoch from (now() - min(next_wake_at))) * 1000)::float8 from orchestrator_sessions
        where backend = 'postgres' and task_queue = ${input.taskQueue}
          and lease_owner is null and next_wake_at is not null and next_wake_at <= now()) as oldest_ms,
      (select (extract(epoch from (now() - max(seen_at))) * 1000)::float8
        from orchestrator_processes where role = 'control' and engine_running) as seen_ms,
      ${
        input.parked === false
          ? sql`null::float8`
          : sql`(select count(*) from orchestrator_sessions
        where backend = 'postgres' and task_queue = ${input.taskQueue}
          and lease_owner is null and next_wake_at is not null and next_wake_at > now())::float8`
      } as parked,
      ${purgeBacklog} as purge_backlog`,
  );
  return {
    dueSessions: Number(row?.due ?? 0),
    oldestDueAgeMs: nullableNumber(row?.oldest_ms),
    coordinatorSeenAgeMs: nullableNumber(row?.seen_ms),
    parkedSessions: nullableNumber(row?.parked),
    purgeBacklog: nullableNumber(row?.purge_backlog),
  };
}

/**
 * Open work the Postgres session engine still owns: sessions with a live
 * lease or a timer, and turn dispatches whose outcome no loop processed.
 * Temporal-primary processes with OPENGENI_ORCHESTRATOR_DRAIN=false report it.
 * Also the schedule and job halves: user schedules the Postgres engine owns
 * or is handing over (migration 2015's claims table) and pg-boss jobs not yet
 * finished (created, retry or active). This is the Postgres-owned drain check
 * (the gauge `opengeni_orchestrator_postgres_owned_work`): before an image
 * rollback below the release that added the engine, every count must be 0.
 */
export async function orchestratorPostgresOwnedWork(
  db: Database,
): Promise<OrchestratorPostgresOwnedWork> {
  const [row] = await rawRows<{ sessions: number; dispatches: number; schedules: number }>(
    db,
    // Sessions counted as two disjoint halves, each the predicate of a
    // partial index (leased_idx, due_idx): the combined `or` matches neither
    // and reads the whole table, parked and idle rows alike, on every report.
    sql`select
      ((select count(*) from orchestrator_sessions
          where backend = 'postgres' and lease_owner is not null)
        + (select count(*) from orchestrator_sessions
          where backend = 'postgres' and lease_owner is null and next_wake_at is not null))::float8 as sessions,
      (select count(*) from orchestrator_turn_dispatches
        where outcome_processed_at is null)::float8 as dispatches,
      (select count(*) from scheduled_task_orchestration_claims
        where backend = 'postgres' or handover_pending)::float8 as schedules`,
  );
  const jobs = await orchestratorJobTableCount(db, sql`state in ('created', 'retry', 'active')`);
  return {
    sessions: Number(row?.sessions ?? 0),
    dispatches: Number(row?.dispatches ?? 0),
    schedules: Number(row?.schedules ?? 0),
    jobs: jobs.count,
  };
}

export type OrchestratorPostgresOwnedWork = {
  sessions: number;
  dispatches: number;
  schedules: number;
  jobs: number;
};

/** Total of the Postgres-owned drain check (0: nothing left for the Postgres engine). */
export function orchestratorPostgresOwnedTotal(owned: OrchestratorPostgresOwnedWork): number {
  return owned.sessions + owned.dispatches + owned.schedules + owned.jobs;
}

/**
 * Rows from the pg-boss job table of this connection's data schema (the
 * schema migration 2014 creates, ORCHESTRATOR_JOBS_SCHEMA_SQL). No rows while
 * the table does not exist.
 */
export async function orchestratorJobRows<T extends Record<string, unknown>>(
  db: Database,
  query: (table: SQL) => SQL,
): Promise<T[]> {
  const [schema] = await rawRows<{ jobs_schema: string; present: boolean }>(
    db,
    sql`select s.name as jobs_schema, to_regclass(format('%I.job', s.name)) is not null as present
      from (select ${sql.raw(ORCHESTRATOR_JOBS_SCHEMA_SQL)} as name) s`,
  );
  if (!schema?.present) return [];
  const table = sql.raw(`"${schema.jobs_schema.replaceAll('"', '""')}".job`);
  try {
    return await rawRows<T>(db, query(table));
  } catch (error) {
    if (nestedPostgresSqlState(error) === "42P01") return [];
    throw error;
  }
}

/** Count pg-boss jobs matching `where`, with the age of the oldest `oldestColumn`. */
export async function orchestratorJobTableCount(
  db: Database,
  where: SQL,
  options: { oldestColumn?: "start_after" } = {},
): Promise<{ count: number; oldestAgeMs: number | null }> {
  const oldest = options.oldestColumn
    ? sql.raw(`(extract(epoch from (now() - min(${options.oldestColumn}))) * 1000)::float8`)
    : sql`null::float8`;
  const [row] = await orchestratorJobRows<{ n: number; oldest_ms: number | null }>(
    db,
    (table) =>
      sql`select count(*)::float8 as n, ${oldest} as oldest_ms from ${table} where ${where}`,
  );
  return { count: Number(row?.n ?? 0), oldestAgeMs: nullableNumber(row?.oldest_ms) };
}

/**
 * Postgres-owned work that is overdue: user schedules the Postgres engine
 * owns whose next fire is past `graceMs` with no tick holding them, and
 * pg-boss jobs waiting to start for longer than `graceMs`. Nonzero means no
 * process runs the Postgres engine's ticks or job lanes (or they are far
 * behind). Reads the tick's due index and pg-boss's fetch index.
 */
export async function orchestratorPostgresOverdueWork(
  db: Database,
  input: { graceMs: number },
): Promise<{
  schedules: number;
  oldestScheduleAgeMs: number | null;
  jobs: number;
  oldestJobAgeMs: number | null;
}> {
  const [row] = await rawRows<{ n: number; oldest_ms: number | null }>(
    db,
    sql`select count(*)::float8 as n,
        (extract(epoch from (now() - min(next_fire_at))) * 1000)::float8 as oldest_ms
      from scheduled_task_orchestration_claims
      where backend = 'postgres' and next_fire_at is not null
        and next_fire_at < now() - ${input.graceMs} * interval '1 millisecond'
        and (claim_until is null or claim_until < now())`,
  );
  const jobs = await orchestratorJobTableCount(
    db,
    sql`state in ('created', 'retry')
      and start_after < now() - ${input.graceMs} * interval '1 millisecond'`,
    { oldestColumn: "start_after" },
  );
  return {
    schedules: Number(row?.n ?? 0),
    oldestScheduleAgeMs: nullableNumber(row?.oldest_ms),
    jobs: jobs.count,
    oldestJobAgeMs: jobs.oldestAgeMs,
  };
}

/**
 * Whether this database shows that Temporal ran sessions or schedules here:
 * a session or a scheduled task recorded as Temporal's. Turn attempts are
 * behind workspace RLS, so the runtime role cannot look across tenants for a
 * Temporal (non-`pg:`) attempt; a deployment whose only Temporal history is
 * attempts of sessions that never got an orchestrator row is not detected
 * here (callers also treat a configured Temporal host as history).
 */
export async function orchestratorTemporalHistory(
  db: Database,
): Promise<{ sessions: boolean; schedules: boolean }> {
  const [row] = await rawRows<{ sessions: boolean; schedules: boolean }>(
    db,
    sql`select
      exists (select 1 from orchestrator_sessions where backend = 'temporal') as sessions,
      exists (select 1 from scheduled_task_orchestration_claims where backend = 'temporal') as schedules`,
  );
  return { sessions: row?.sessions === true, schedules: row?.schedules === true };
}

/**
 * An orchestrator failure for a log line, a readiness reason or an operator:
 * the message and, for a database error, its SQLSTATE. Never a statement or
 * its parameters: Drizzle's own message is `Failed query: <sql> params:
 * <values>`, and the values can carry user or provider content (a turn's
 * encoded failure, for one), so a query error is described by its cause, the
 * reason PostgreSQL or the driver gave. Works on errors and on the plain
 * copies pg-boss emits. Log lines carry it in the message text, since plain
 * logs print only the message and structured logs drop an `error` attribute.
 */
export function describeOrchestratorError(error: unknown): string {
  let current = error;
  for (let depth = 0; depth < 8 && isQueryError(current); depth += 1) {
    const cause = (current as { cause?: unknown }).cause;
    if (cause === undefined || cause === null) break;
    current = cause;
  }
  const message = isQueryError(current) ? "database query failed" : errorText(current);
  const state = nestedPostgresSqlState(error);
  return state && !message.includes(state) ? `${message} (SQLSTATE ${state})` : message;
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  const message = (error as { message?: unknown } | null)?.message;
  return typeof message === "string" ? message : String(error);
}

function isQueryError(error: unknown): boolean {
  return errorText(error).startsWith("Failed query:");
}
