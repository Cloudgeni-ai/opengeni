import { sql } from "drizzle-orm";
import {
  nestedPostgresSqlState,
  rawRows,
  withWorkspaceRls,
  WorkspaceNotFoundError,
  type Database,
} from "@opengeni/db";
import {
  orchestratorCutoverMarkerExists,
  orchestratorJobTableCount,
  type OrchestratorBackend,
} from "./sessions";

/**
 * Per-workspace engine selection (migration 1898, docs/postgres-orchestrator.md
 * §3.1): while the deployment default is Temporal, a workspace listed with
 * engine 'postgres' runs on the Postgres engine.
 */

export type OrchestratorWorkspaceEngineRow = {
  workspaceId: string;
  engine: OrchestratorBackend;
  state: "moving" | "settled";
  requestedAtMs: number;
  /** When routing starts using `engine` (a move to Postgres waits for every process to start its engine). */
  effectiveAtMs: number;
  settledAtMs: number | null;
};

/**
 * How long after a move to Postgres is requested routing starts using it:
 * two of the Temporal-only processes' 30 s activation checks plus margin, so
 * every process runs its Postgres engine (peek fence and ownership routing)
 * before the first session of the workspace moves.
 */
export const ORCHESTRATOR_WORKSPACE_ACTIVATION_MS = 75_000;

/**
 * How long a settled move back to Temporal stays listed before its row is
 * deleted: longer than the routing refresh, so no process still routes the
 * workspace to Postgres when the table empties and the engine stops.
 */
export const ORCHESTRATOR_WORKSPACE_FORGET_MS = 2 * 60_000;

type WorkspaceSqlRow = {
  workspace_id: string;
  engine: OrchestratorBackend;
  state: "moving" | "settled";
  requested_ms: number;
  effective_ms: number;
  settled_ms: number | null;
};

const COLUMNS = sql`workspace_id::text as workspace_id, engine, state,
  (extract(epoch from requested_at) * 1000)::float8 as requested_ms,
  (extract(epoch from effective_at) * 1000)::float8 as effective_ms,
  (extract(epoch from settled_at) * 1000)::float8 as settled_ms`;

function workspaceRow(row: WorkspaceSqlRow): OrchestratorWorkspaceEngineRow {
  return {
    workspaceId: row.workspace_id,
    engine: row.engine,
    state: row.state,
    requestedAtMs: Number(row.requested_ms),
    effectiveAtMs: Number(row.effective_ms),
    settledAtMs: row.settled_ms === null ? null : Number(row.settled_ms),
  };
}

/**
 * Move a workspace to `engine`. Requesting the engine it already targets
 * changes nothing; a new target starts a new move (state 'moving').
 */
export async function requestOrchestratorWorkspaceEngine(
  db: Database,
  input: { workspaceId: string; engine: OrchestratorBackend; activationMs?: number },
): Promise<OrchestratorWorkspaceEngineRow> {
  const delayMs =
    input.engine === "postgres" ? (input.activationMs ?? ORCHESTRATOR_WORKSPACE_ACTIVATION_MS) : 0;
  const [row] = await rawRows<WorkspaceSqlRow>(
    db,
    sql`insert into orchestrator_workspace_engines as o
        (workspace_id, engine, state, requested_at, effective_at)
      values (${input.workspaceId}::uuid, ${input.engine}, 'moving', now(),
        now() + make_interval(secs => ${delayMs}::float8 / 1000))
      on conflict (workspace_id) do update set
        engine = excluded.engine,
        state = case when o.engine = excluded.engine then o.state else 'moving' end,
        requested_at = case when o.engine = excluded.engine then o.requested_at else now() end,
        effective_at = case when o.engine = excluded.engine then o.effective_at
          else excluded.effective_at end,
        settled_at = case when o.engine = excluded.engine then o.settled_at else null end,
        updated_at = now()
      returning ${COLUMNS}`,
  );
  return workspaceRow(row!);
}

/** Every listed workspace and the database clock. */
export async function listOrchestratorWorkspaceEngines(
  db: Database,
): Promise<{ rows: OrchestratorWorkspaceEngineRow[]; nowMs: number }> {
  const rows = await rawRows<WorkspaceSqlRow & { now_ms: number }>(
    db,
    sql`select ${COLUMNS}, (extract(epoch from now()) * 1000)::float8 as now_ms
      from orchestrator_workspace_engines order by workspace_id`,
  );
  if (rows.length === 0) {
    const [clock] = await rawRows<{ now_ms: number }>(
      db,
      sql`select (extract(epoch from now()) * 1000)::float8 as now_ms`,
    );
    return { rows: [], nowMs: Number(clock!.now_ms) };
  }
  return { rows: rows.map(workspaceRow), nowMs: Number(rows[0]!.now_ms) };
}

/**
 * What a Temporal-only process checks every 30 s, in one statement: the
 * cutover marker exists, or a workspace is listed. Before migration 1898 is
 * applied only the marker counts.
 */
export async function orchestratorEngineActivation(
  db: Database,
): Promise<{ marker: boolean; workspaces: boolean }> {
  try {
    const [row] = await rawRows<{ marker: boolean; workspaces: boolean }>(
      db,
      sql`select exists (select 1 from orchestrator_cutover_marker) as marker,
        exists (select 1 from orchestrator_workspace_engines) as workspaces`,
    );
    return { marker: row?.marker === true, workspaces: row?.workspaces === true };
  } catch (error) {
    if (nestedPostgresSqlState(error) !== "42P01") throw error;
    return { marker: await orchestratorCutoverMarkerExists(db), workspaces: false };
  }
}

/** What a workspace still has on each engine (a move settles when the old engine's side is 0). */
export type OrchestratorWorkspaceWork = {
  /** Session rows the Postgres engine owns. */
  postgresSessions: number;
  /** Temporal-owned sessions asked to hand over to Postgres and not flipped yet. */
  temporalHandovers: number;
  /** Turns whose outcome the Postgres engine has not processed. */
  dispatches: number;
  /** Schedules Postgres owns or that are mid-handover. */
  postgresSchedules: number;
  /** Live schedules (not deleted, not manual) Postgres does not own yet, or mid-handover. */
  temporalSchedules: number;
  /** pg-boss jobs of the workspace waiting or running. */
  jobs: number;
};

export async function orchestratorWorkspaceWork(
  db: Database,
  workspaceId: string,
): Promise<OrchestratorWorkspaceWork> {
  const [row] = await rawRows<{
    postgres_sessions: number;
    temporal_handovers: number;
    dispatches: number;
    postgres_schedules: number;
  }>(
    db,
    sql`select
      (select count(*) from orchestrator_sessions
        where workspace_id = ${workspaceId}::uuid and backend = 'postgres')::float8
        as postgres_sessions,
      (select count(*) from orchestrator_sessions
        where workspace_id = ${workspaceId}::uuid and backend = 'temporal'
          and handover_requested_at is not null)::float8 as temporal_handovers,
      (select count(*) from orchestrator_turn_dispatches
        where workspace_id = ${workspaceId}::uuid and outcome_processed_at is null)::float8
        as dispatches,
      (select count(*) from scheduled_task_orchestration_claims
        where workspace_id = ${workspaceId}::uuid and (backend = 'postgres' or handover_pending))::float8
        as postgres_schedules`,
  );
  // The task rows are behind workspace RLS (a workspace that does not exist has none).
  const [temporal] = await withWorkspaceRls(db, workspaceId, (scoped) =>
    rawRows<{ n: number }>(
      scoped,
      sql`select count(*)::float8 as n from scheduled_tasks t
        left join scheduled_task_orchestration_claims c on c.task_id = t.id
        where t.workspace_id = ${workspaceId}::uuid and t.deleted_at is null
          and t.schedule->>'type' <> 'manual'
          and (c.task_id is null or c.backend <> 'postgres' or c.handover_pending)`,
    ),
  ).catch((error: unknown) => {
    if (error instanceof WorkspaceNotFoundError) return [{ n: 0 }];
    throw error;
  });
  const jobs = await orchestratorJobTableCount(
    db,
    sql`state in ('created', 'retry', 'active') and data->'input'->>'workspaceId' = ${workspaceId}`,
  );
  return {
    postgresSessions: Number(row?.postgres_sessions ?? 0),
    temporalHandovers: Number(row?.temporal_handovers ?? 0),
    dispatches: Number(row?.dispatches ?? 0),
    postgresSchedules: Number(row?.postgres_schedules ?? 0),
    temporalSchedules: Number(temporal?.n ?? 0),
    jobs: jobs.count,
  };
}

/**
 * Record a move as settled, unless a newer move of the workspace replaced it
 * (compare-and-set on the request time). True when this call settled it.
 */
export async function settleOrchestratorWorkspaceEngine(
  db: Database,
  input: { workspaceId: string; engine: OrchestratorBackend; requestedAtMs: number },
): Promise<boolean> {
  const rows = await rawRows<{ workspace_id: string }>(
    db,
    sql`update orchestrator_workspace_engines set state = 'settled', settled_at = now(),
        updated_at = now()
      where workspace_id = ${input.workspaceId}::uuid and engine = ${input.engine}
        and state = 'moving'
        and abs(extract(epoch from requested_at) * 1000 - ${input.requestedAtMs}::float8) < 1
      returning workspace_id::text as workspace_id`,
  );
  return rows.length > 0;
}

/** Delete moves back to Temporal settled more than `graceMs` ago; returns how many. */
export async function forgetSettledOrchestratorWorkspaces(
  db: Database,
  graceMs: number = ORCHESTRATOR_WORKSPACE_FORGET_MS,
): Promise<number> {
  const rows = await rawRows<{ workspace_id: string }>(
    db,
    sql`delete from orchestrator_workspace_engines
      where engine = 'temporal' and state = 'settled'
        and settled_at < now() - make_interval(secs => ${graceMs}::float8 / 1000)
      returning workspace_id::text as workspace_id`,
  );
  return rows.length;
}
