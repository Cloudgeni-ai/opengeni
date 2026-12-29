import { randomUUID } from "node:crypto";
import { sql, type SQL } from "drizzle-orm";
import {
  nestedPostgresSqlState,
  withWorkspaceRls,
  WorkspaceNotFoundError,
  type Database,
} from "@opengeni/db";
import { rawRows } from "@opengeni/db/raw-rows";
import {
  describeOrchestratorError,
  orchestratorCutoverMarkerExists,
  orchestratorJobRows,
  orchestratorJobTableCount,
  type OrchestratorBackend,
} from "./sessions";
import {
  ORCHESTRATOR_JOB_QUEUE_NAMES,
  type OrchestratorJobData,
  type OrchestratorWorkflowCatalogue,
  type OrchestratorWorkflowEntry,
  type WorkflowIdReusePolicy,
} from "./jobs";

/**
 * Per-workspace engine selection (migration 2016, docs/postgres-orchestrator.md
 * §3.1): while the deployment default is Temporal, a workspace listed with
 * engine 'postgres' runs on the Postgres engine.
 */

export type OrchestratorWorkspaceEngineRow = {
  workspaceId: string;
  engine: OrchestratorBackend;
  state: "moving" | "settled";
  requestedAtMs: number;
  /**
   * When routing starts using `engine`. A move to Postgres starts at
   * Infinity and becomes effective once every live process acknowledged it
   * (acknowledgeOrchestratorWorkspaceMoves).
   */
  effectiveAtMs: number;
  settledAtMs: number | null;
  /** The move's identity in orchestrator_processes.moves_seen (workspace and request time). */
  moveKey: string;
};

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
  move_key: string;
};

/** A move's key: workspace and request time in microseconds (exact, unlike float ms). */
const moveKey = (alias = "") =>
  sql.raw(
    `(${alias}workspace_id::text || '@' || (extract(epoch from ${alias}requested_at) * 1000000)::bigint::text)`,
  );

const COLUMNS = sql`workspace_id::text as workspace_id, engine, state,
  (extract(epoch from requested_at) * 1000)::float8 as requested_ms,
  (extract(epoch from effective_at) * 1000)::float8 as effective_ms,
  (extract(epoch from settled_at) * 1000)::float8 as settled_ms,
  ${moveKey()} as move_key`;

function workspaceRow(row: WorkspaceSqlRow): OrchestratorWorkspaceEngineRow {
  return {
    workspaceId: row.workspace_id,
    engine: row.engine,
    state: row.state,
    requestedAtMs: Number(row.requested_ms),
    effectiveAtMs: Number(row.effective_ms),
    settledAtMs: row.settled_ms === null ? null : Number(row.settled_ms),
    moveKey: row.move_key,
  };
}

/** How often a process running the Postgres engine re-reads the workspace list. */
export const ORCHESTRATOR_WORKSPACE_REFRESH_MS = 5_000;
/**
 * A move switches engines this long after it becomes effective (two routing
 * refreshes): every process has read the new row by then and switches at the
 * same moment on the database clock, so no start goes to both engines.
 */
export const ORCHESTRATOR_MOVE_SWITCH_DELAY_MS = 2 * ORCHESTRATOR_WORKSPACE_REFRESH_MS;

/** Whether a move to Postgres still waits for every live process to read it. */
export const orchestratorWorkspaceMoveWaiting = (row: OrchestratorWorkspaceEngineRow) =>
  row.engine === "postgres" && !Number.isFinite(row.effectiveAtMs);

/**
 * Move a workspace to `engine`. Requesting the engine it already targets
 * changes nothing; a new target starts a new move (state 'moving'). A move to
 * Postgres routes nothing there until every live process acknowledged it
 * (effective_at stays 'infinity' until then, then is set
 * ORCHESTRATOR_MOVE_SWITCH_DELAY_MS ahead). A move back to Temporal from a
 * workspace on Postgres is effective that far ahead, when every process
 * switches; one that cancels a move to Postgres not in effect yet, at once.
 * A new target while the current move's switch time is still ahead (a finite
 * effective_at after now) is refused with OrchestratorWorkspaceMoveSwitchPending:
 * processes that read the move switch at that time, so changing it would let
 * them switch at different moments.
 * Operator-only (@opengeni/orchestrator/operator): the runtime role cannot
 * insert.
 */
export async function requestOrchestratorWorkspaceEngine(
  db: Database,
  input: { workspaceId: string; engine: OrchestratorBackend },
): Promise<OrchestratorWorkspaceEngineRow> {
  const effective = input.engine === "postgres" ? sql`'infinity'::timestamptz` : sql`now()`;
  const [row] = await rawRows<WorkspaceSqlRow>(
    db,
    sql`insert into orchestrator_workspace_engines as o
        (workspace_id, engine, state, requested_at, effective_at)
      values (${input.workspaceId}::uuid, ${input.engine}, 'moving', now(), ${effective})
      on conflict (workspace_id) do update set
        engine = excluded.engine,
        state = case when o.engine = excluded.engine then o.state else 'moving' end,
        requested_at = case when o.engine = excluded.engine then o.requested_at else now() end,
        effective_at = case when o.engine = excluded.engine then o.effective_at
          when o.engine = 'postgres' and o.effective_at <= now()
            then now() + ${ORCHESTRATOR_MOVE_SWITCH_DELAY_MS}::float8 * interval '1 millisecond'
          else excluded.effective_at end,
        settled_at = case when o.engine = excluded.engine then o.settled_at else null end,
        updated_at = now()
      where o.engine = excluded.engine or not isfinite(o.effective_at) or o.effective_at <= now()
      returning ${COLUMNS}`,
  );
  if (row) return workspaceRow(row);
  const [current] = await rawRows<WorkspaceSqlRow>(
    db,
    sql`select ${COLUMNS} from orchestrator_workspace_engines
      where workspace_id = ${input.workspaceId}::uuid`,
  );
  // Removed meanwhile (retention): request again.
  if (!current) return requestOrchestratorWorkspaceEngine(db, input);
  throw new OrchestratorWorkspaceMoveSwitchPending(workspaceRow(current));
}

/** A move request refused while the workspace's current move has not switched yet. */
export class OrchestratorWorkspaceMoveSwitchPending extends Error {
  constructor(readonly current: OrchestratorWorkspaceEngineRow) {
    super(
      `Workspace ${current.workspaceId} switches to ${current.engine === "postgres" ? "Postgres" : "Temporal"} at ${new Date(current.effectiveAtMs).toISOString()}; retry after that.`,
    );
    this.name = "OrchestratorWorkspaceMoveSwitchPending";
  }
}

/** Every listed workspace, whether the cutover marker exists, and the database clock. */
export async function listOrchestratorWorkspaceEngines(
  db: Database,
): Promise<{ rows: OrchestratorWorkspaceEngineRow[]; marker: boolean; nowMs: number }> {
  const rows = await rawRows<
    Omit<WorkspaceSqlRow, "workspace_id"> & {
      workspace_id: string | null;
      marker: boolean;
      now_ms: number;
    }
  >(
    db,
    sql`select ${COLUMNS}, (extract(epoch from now()) * 1000)::float8 as now_ms,
        exists (select 1 from orchestrator_cutover_marker) as marker
      from (select 1) clock left join orchestrator_workspace_engines on true
      order by workspace_id`,
  );
  return {
    rows: rows.flatMap((row) => (row.workspace_id ? [workspaceRow(row as WorkspaceSqlRow)] : [])),
    marker: rows[0]?.marker === true,
    nowMs: Number(rows[0]!.now_ms),
  };
}

/** A process that can run the Postgres engine, as it registers in orchestrator_processes. */
export type OrchestratorProcess = {
  processId: string;
  role: "api" | "control" | "turn";
  /** OPENGENI_SERVER_VERSION, else the deployment revision. */
  release: string;
  /** OPENGENI_ORCHESTRATOR_DRAIN. */
  drain: string;
};

/** A new registration identity for this process (one per runtime). */
export function orchestratorProcess(
  settings: {
    serverVersion?: string | undefined;
    deploymentRevision: string;
    orchestratorDrain: string;
  },
  role: OrchestratorProcess["role"],
): OrchestratorProcess {
  return {
    processId: randomUUID(),
    role,
    release: settings.serverVersion ?? settings.deploymentRevision,
    drain: settings.orchestratorDrain,
  };
}

/** How long a process counts as live after its last registration. */
export const ORCHESTRATOR_PROCESS_LIVE_MS = 90_000;

/**
 * `listReadAtMs` "now": a Postgres-primary process, which routes every
 * workspace to Postgres (it acknowledges every move). `movesSeen`: the
 * waiting moves (moveKey) in the list read at `listReadAtMs`.
 */
type ProcessState = {
  engineRunning: boolean;
  listReadAtMs: number | null | "now";
  movesSeen?: readonly string[];
};

function registration(process: OrchestratorProcess, state: ProcessState) {
  const listReadAt =
    state.listReadAtMs === null
      ? sql`null::timestamptz`
      : state.listReadAtMs === "now"
        ? sql`now()`
        : sql`to_timestamp(${state.listReadAtMs}::float8 / 1000)`;
  const seen = state.listReadAtMs === "now" ? ["*"] : (state.movesSeen ?? []);
  const movesSeen = seen.length
    ? sql`array[${sql.join(
        seen.map((key) => sql`${key}`),
        sql`, `,
      )}]::text[]`
    : sql`'{}'::text[]`;
  return sql`insert into orchestrator_processes as p
      (process_id, role, release, drain, engine_running, list_read_at, moves_seen, seen_at)
    values (${process.processId}, ${process.role}, ${process.release}, ${process.drain},
      ${state.engineRunning}, ${listReadAt}, ${movesSeen}, now())
    on conflict (process_id) do update set role = excluded.role, release = excluded.release,
      drain = excluded.drain, engine_running = excluded.engine_running,
      list_read_at = excluded.list_read_at, moves_seen = excluded.moves_seen, seen_at = now()`;
}

/** Rows unseen for a day (a process that died without deregistering). */
const forgetStale = (process: OrchestratorProcess) =>
  sql`delete from orchestrator_processes where seen_at < now() - interval '1 day'
    and process_id <> ${process.processId}`;

/**
 * Register this process (its routing calls this while its Postgres engine
 * runs). Before migration 2017 is applied there is nothing to register.
 */
export async function registerOrchestratorProcess(
  db: Database,
  process: OrchestratorProcess,
  state: ProcessState,
): Promise<void> {
  try {
    await db.execute(
      sql`with registered as (${registration(process, state)}) ${forgetStale(process)}`,
    );
  } catch (error) {
    if (nestedPostgresSqlState(error) !== "42P01") throw error;
  }
}

/** Remove a process's registration when it shuts down. */
export async function deregisterOrchestratorProcess(
  db: Database,
  process: OrchestratorProcess,
): Promise<void> {
  try {
    await db.execute(
      sql`delete from orchestrator_processes where process_id = ${process.processId}`,
    );
  } catch (error) {
    if (nestedPostgresSqlState(error) !== "42P01") throw error;
  }
}

/**
 * Whether `process` is the oldest live control process running the engine,
 * the one that reports deployment-wide gauges. Sticky: a newer process never
 * takes over from a live one. False while the process is not registered (its
 * registration failed); true for every process before migration 2017.
 */
export async function orchestratorProcessLeads(
  db: Database,
  process: OrchestratorProcess,
): Promise<boolean> {
  try {
    const [row] = await rawRows<{ leads: boolean }>(
      db,
      sql`select me.process_id is not null and not exists (select 1 from orchestrator_processes p
          where p.role = 'control' and p.engine_running and p.process_id <> me.process_id
            and p.seen_at > now() - make_interval(secs => ${ORCHESTRATOR_PROCESS_LIVE_MS}::float8 / 1000)
            and (p.started_at, p.process_id) < (me.started_at, me.process_id)) as leads
        from (select 1) one
        left join orchestrator_processes me on me.process_id = ${process.processId}`,
    );
    return row?.leads === true;
  } catch (error) {
    if (nestedPostgresSqlState(error) !== "42P01") throw error;
    return true;
  }
}

export type OrchestratorProcessRow = OrchestratorProcess & {
  engineRunning: boolean;
  listReadAtMs: number | null;
  /** The waiting moves its last list read contained ('*': all). */
  movesSeen: string[];
  seenAgeMs: number;
};

/** Processes seen in the last 90 s (the operator's status). */
export async function listLiveOrchestratorProcesses(
  db: Database,
): Promise<OrchestratorProcessRow[]> {
  const rows = await rawRows<{
    process_id: string;
    role: OrchestratorProcess["role"];
    release: string;
    drain: string;
    engine_running: boolean;
    list_read_ms: number | null;
    moves_seen: string[];
    seen_age_ms: number;
  }>(
    db,
    sql`select process_id, role, release, drain, engine_running, moves_seen,
        (extract(epoch from list_read_at) * 1000)::float8 as list_read_ms,
        (extract(epoch from now() - seen_at) * 1000)::float8 as seen_age_ms
      from orchestrator_processes
      where seen_at > now() - make_interval(secs => ${ORCHESTRATOR_PROCESS_LIVE_MS}::float8 / 1000)
      order by role, process_id`,
  );
  return rows.map((row) => ({
    processId: row.process_id,
    role: row.role,
    release: row.release,
    drain: row.drain,
    engineRunning: row.engine_running,
    listReadAtMs: row.list_read_ms === null ? null : Number(row.list_read_ms),
    movesSeen: row.moves_seen,
    seenAgeMs: Number(row.seen_age_ms),
  }));
}

/**
 * Whether a live process acknowledged a waiting move to Postgres: its engine
 * runs (peek fence and routing) and the last list it read contained the move
 * (its `moveKey`). The same rule as acknowledgeOrchestratorWorkspaceMoves.
 */
export function orchestratorProcessAcknowledged(
  row: Pick<OrchestratorProcessRow, "engineRunning" | "movesSeen">,
  key: string,
): boolean {
  return row.engineRunning && (row.movesSeen.includes("*") || row.movesSeen.includes(key));
}

/**
 * Make pending moves to Postgres effective once every live process
 * acknowledged them (compare-and-set; the routing of any process with the
 * engine runs it while a move waits). Returns the workspaces that became
 * effective.
 */
export async function acknowledgeOrchestratorWorkspaceMoves(db: Database): Promise<string[]> {
  const rows = await rawRows<{ workspace_id: string }>(
    db,
    sql`update orchestrator_workspace_engines o
      set effective_at = now() + ${ORCHESTRATOR_MOVE_SWITCH_DELAY_MS}::float8 * interval '1 millisecond',
        updated_at = now()
      where o.engine = 'postgres' and o.effective_at = 'infinity'
        and not exists (select 1 from orchestrator_processes p
          where p.seen_at > now() - make_interval(secs => ${ORCHESTRATOR_PROCESS_LIVE_MS}::float8 / 1000)
            and not (p.engine_running
              and ('*' = any(p.moves_seen) or ${moveKey("o.")} = any(p.moves_seen))))
      returning workspace_id::text as workspace_id`,
  );
  return rows.map((row) => row.workspace_id);
}

export type OrchestratorEngineActivationState = {
  marker: boolean;
  /** Workspaces listed in orchestrator_workspace_engines (any engine or state). */
  workspaceIds: string[];
  /**
   * Listed workspaces whose new work must not start on Temporal unrouted:
   * on Postgres or acknowledged to switch there, or moving back and not
   * settled yet (switched or not: its Postgres work may still run until it
   * settles, and only a routed start checks it). A move to Postgres still
   * waiting for acknowledgement is not held: it cannot switch before this
   * process acknowledges it, after the starts it tracks
   * (OrchestratorStartsInFlight).
   */
  heldWorkspaceIds: string[];
};

/**
 * What a Temporal-only process checks every 30 s, in one statement: it
 * registers (engine not running) and reads whether the cutover marker exists
 * and which workspaces are listed. Before migrations 2016 and 2017 are
 * applied, or while the runtime role lacks their grants (42501, between a
 * migration and role provisioning), it falls back to one statement per table
 * and says through `warn` which one it cannot read: a table is named only
 * after its own statement failed. The marker itself must be readable (see
 * orchestratorCutoverMarkerExists): otherwise the check fails with its cause.
 */
export async function orchestratorEngineActivation(
  db: Database,
  input: { process?: OrchestratorProcess; warn?: (message: string) => void } = {},
): Promise<OrchestratorEngineActivationState> {
  type Row = { marker: boolean; workspace_ids: string | null; held_ids: string | null };
  const list = sql`(select string_agg(workspace_id::text, ',') from orchestrator_workspace_engines)`;
  const heldList = sql`(select string_agg(workspace_id::text, ',') from orchestrator_workspace_engines
    where not ((engine = 'postgres' and not isfinite(effective_at))
      or (engine = 'temporal' and state = 'settled')))`;
  const both = sql`select exists (select 1 from orchestrator_cutover_marker) as marker,
      ${list} as workspace_ids, ${heldList} as held_ids`;
  const state = (row: Row | undefined): OrchestratorEngineActivationState => ({
    marker: row?.marker === true,
    workspaceIds: row?.workspace_ids ? row.workspace_ids.split(",") : [],
    heldWorkspaceIds: row?.held_ids ? row.held_ids.split(",") : [],
  });
  // Reported only once the check succeeds: when the marker itself is
  // unreadable the check fails with that cause instead.
  const unreadable: string[] = [];
  const missingOrDenied = (error: unknown) => {
    const code = nestedPostgresSqlState(error);
    if (code !== "42P01" && code !== "42501") throw error;
    return code;
  };
  const fallBack = (error: unknown, what: string) => {
    if (missingOrDenied(error) === "42501") {
      unreadable.push(
        `Postgres orchestrator cannot read ${what} (permission denied: role provisioning has not granted it yet): ${describeOrchestratorError(error)}`,
      );
    }
  };
  const read = async (): Promise<OrchestratorEngineActivationState> => {
    const register = (process: OrchestratorProcess) =>
      sql`with registered as (${registration(process, { engineRunning: false, listReadAtMs: null })}),
        forgotten as (${forgetStale(process)})`;
    try {
      const [row] = await rawRows<Row>(
        db,
        input.process ? sql`${register(input.process)} ${both}` : both,
      );
      return state(row);
    } catch (error) {
      missingOrDenied(error);
    }
    // One statement per table from here.
    if (input.process) {
      try {
        await db.execute(sql`${register(input.process)} select 1`);
      } catch (error) {
        fallBack(error, "the process registry (migration 2017)");
      }
    }
    // Throws when the marker is the table it cannot read.
    const marker = await orchestratorCutoverMarkerExists(db);
    try {
      const [row] = await rawRows<Row>(
        db,
        sql`select ${list} as workspace_ids, ${heldList} as held_ids`,
      );
      return state({
        marker,
        workspace_ids: row?.workspace_ids ?? null,
        held_ids: row?.held_ids ?? null,
      });
    } catch (error) {
      fallBack(error, "the workspace list (migration 2016)");
      return { marker, workspaceIds: [], heldWorkspaceIds: [] };
    }
  };
  const result = await read();
  for (const message of unreadable) input.warn?.(message);
  return result;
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
  /** Of `jobs`, those waiting for a later start (a delayed workflow step). */
  delayedJobs: number;
  /** When the first delayed job starts (null without one). */
  firstDelayedJobAtMs: number | null;
  /** Of `jobs`, delayed starts handed to Temporal whose start is not confirmed yet. */
  handedJobs: number;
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
    orchestratorWorkspaceLiveJobs(workspaceId, ["created", "retry", "active"]),
  );
  // Jobs parked while handed to Temporal (start_after 'infinity') count as jobs only.
  const delayed = await orchestratorJobTableCount(
    db,
    sql`${orchestratorWorkspaceLiveJobs(workspaceId, ["created", "retry"])}
      and start_after > now() and start_after < 'infinity'`,
    { oldestColumn: "start_after" },
  );
  const handed = await orchestratorJobTableCount(
    db,
    sql`${orchestratorWorkspaceLiveJobs(workspaceId, ["created"])}
      and start_after = 'infinity' and output ? ${HANDED}`,
  );
  return {
    postgresSessions: Number(row?.postgres_sessions ?? 0),
    temporalHandovers: Number(row?.temporal_handovers ?? 0),
    dispatches: Number(row?.dispatches ?? 0),
    postgresSchedules: Number(row?.postgres_schedules ?? 0),
    temporalSchedules: Number(temporal?.n ?? 0),
    jobs: jobs.count,
    delayedJobs: delayed.count,
    // The "oldest age" of a future start is negative: the time until it.
    firstDelayedJobAtMs: delayed.oldestAgeMs === null ? null : Date.now() - delayed.oldestAgeMs,
    handedJobs: handed.count,
  };
}

/** A workflow start the Postgres engine has not begun, due `delayMs` from now. */
export type OrchestratorDelayedWorkflowStart = {
  jobId: string;
  workflowType: string;
  workflowId: string;
  input: unknown;
  lane: OrchestratorWorkflowEntry["lane"];
  delayMs: number;
  /** The Temporal task queue and id reuse policy its starter named, when recorded. */
  taskQueue?: string;
  reusePolicy?: WorkflowIdReusePolicy;
  /** An earlier pass already tried to start it: that start may have happened. */
  redrive: boolean;
  /** When it was first handed over (epoch ms), when recorded. */
  handedAtMs?: number;
};

/**
 * A job handed to Temporal is parked until its Temporal start is confirmed:
 * still 'created' (so the workspace's move cannot settle) but with
 * start_after 'infinity', so no lane fetches it, and its original start in
 * `output`. Its later pass re-drives the start.
 */
const HANDED = sql.raw("'handedToTemporal'");
const HANDED_AT = sql.raw("'handedAt'");
const HANDOVER_ATTEMPTS = sql.raw("'handoverAttempts'");

/**
 * The workspace of a pg-boss job's start input (`data`, the job's data
 * column), by the rule of orchestratorStartWorkspaceId: `workspaceId`, else
 * `target.workspaceId`.
 */
export const orchestratorJobWorkspaceIdSql = (data: SQL) =>
  sql`coalesce(${data}->'input'->>'workspaceId', ${data}->'input'->'target'->>'workspaceId')`;

/**
 * Live jobs (pg-boss's job_i14: name, state, blocked, start_after) of the
 * workspace on the engine's queues, so the read never touches retained
 * history. `states` must be live states. A job belongs to the workspace its
 * start input names, by the rule of orchestratorStartWorkspaceId: `workspaceId`,
 * else `target.workspaceId`.
 */
export const orchestratorWorkspaceLiveJobs = (
  workspaceId: string,
  states: readonly ("created" | "retry" | "active")[],
) =>
  sql`name in (${sql.join(
    ORCHESTRATOR_JOB_QUEUE_NAMES.map((name) => sql`${name}`),
    sql`, `,
  )}) and state in (${sql.join(
    states.map((state) => sql`${state}`),
    sql`, `,
  )}) and ${orchestratorJobWorkspaceIdSql(sql.raw("data"))} = ${workspaceId}`;

/**
 * On a move back to Temporal (§3.1), hand the workspace's delayed workflow
 * starts to `start` (Temporal, with the remaining delay) instead of keeping
 * the move open until they run: jobs at their workflow's first step, never
 * attempted and due more than `minDelayMs` from now. Delayed later steps of
 * a running workflow stay, including a repeat of the first step (`continued`)
 * unless the workflow is restartSafe: a workflow never splits across engines.
 *
 * One job at a time and no statement spans a Temporal call: park the job
 * (HANDED, counting the attempt), start it, then cancel it. A job whose
 * start fails stays parked, is reported through `failed` and re-driven by a
 * later pass (`redrive`: `start` must first check whether the earlier
 * attempt started it); the other jobs go on.
 * With `newStarts` false only parked jobs are re-driven (a workspace that
 * moved to Postgres again). Returns how many moved and how many failed.
 */
export async function handOverDelayedOrchestratorWorkflowStarts(
  db: Database,
  input: {
    workspaceId: string;
    workflows: OrchestratorWorkflowCatalogue;
    start: (job: OrchestratorDelayedWorkflowStart) => Promise<void>;
    failed?: (job: OrchestratorDelayedWorkflowStart, error: unknown) => void;
    newStarts?: boolean;
    minDelayMs?: number;
  },
): Promise<{ moved: number; failed: number }> {
  const minDelayMs = input.minDelayMs ?? 60_000;
  // A run that has started (a continuation, even of the first step: a
  // credential renewal's next check) is not handed over unless its workflow
  // may start over from its input; the move waits for it instead.
  const restartSafe = Object.entries(input.workflows)
    .filter(([, entry]) => entry.restartSafe)
    .map(([workflowType]) => sql`${workflowType}`);
  const notStarted =
    restartSafe.length > 0
      ? sql`(data->'continued' is null or data->>'workflowType' in (${sql.join(restartSafe, sql`, `)}))`
      : sql`data->'continued' is null`;
  const fresh =
    input.newStarts === false
      ? sql`false`
      : sql`(retry_count = 0 and ${notStarted} and start_after < 'infinity'
          and start_after > now() + ${minDelayMs} * interval '1 millisecond')`;
  const rows = await orchestratorJobRows<{ id: string; name: string; data: OrchestratorJobData }>(
    db,
    (table) => sql`select id::text as id, name, data from ${table}
      where ${orchestratorWorkspaceLiveJobs(input.workspaceId, ["created"])}
        and (${fresh} or (start_after = 'infinity' and output ? ${HANDED}))
      order by start_after limit 100`,
  );
  const result = { moved: 0, failed: 0 };
  for (const row of rows) {
    const entry = input.workflows[row.data.workflowType];
    if (entry?.firstStep !== row.data.step) continue;
    const job: OrchestratorDelayedWorkflowStart = {
      jobId: row.id,
      workflowType: row.data.workflowType,
      workflowId: row.data.workflowId,
      input: row.data.input,
      lane: entry.lane,
      delayMs: 0,
      ...(row.data.temporalStart?.taskQueue ? { taskQueue: row.data.temporalStart.taskQueue } : {}),
      ...(row.data.temporalStart ? { reusePolicy: row.data.temporalStart.reusePolicy } : {}),
      redrive: false,
    };
    const one = sql`name = ${row.name} and id = ${row.id}::uuid and state = 'created'`;
    try {
      // Park it (or find it parked) and count this start attempt; `output`
      // keeps the start it had and when it was parked, as epoch ms.
      const [parked] = await orchestratorJobRows<{
        delay_ms: number;
        attempts: number;
        handed_at_ms: number | null;
      }>(
        db,
        (table) => sql`update ${table} set start_after = 'infinity',
            output = case when start_after = 'infinity'
              then output || jsonb_build_object(${HANDOVER_ATTEMPTS},
                coalesce((output->>${HANDOVER_ATTEMPTS})::int, 1) + 1)
              else jsonb_build_object(${HANDED}, (extract(epoch from start_after) * 1000)::float8,
                ${HANDED_AT}, (extract(epoch from now()) * 1000)::float8, ${HANDOVER_ATTEMPTS}, 1) end
          where ${one} and (${fresh} or (start_after = 'infinity' and output ? ${HANDED}))
          returning ((output->>${HANDED})::float8 - extract(epoch from now()) * 1000)::float8
            as delay_ms, (output->>${HANDOVER_ATTEMPTS})::int as attempts,
            (output->>${HANDED_AT})::float8 as handed_at_ms`,
      );
      if (!parked) continue;
      job.delayMs = Math.max(0, Number(parked.delay_ms));
      job.redrive = Number(parked.attempts) > 1;
      if (parked.handed_at_ms !== null) job.handedAtMs = Number(parked.handed_at_ms);
      await input.start(job);
      await orchestratorJobRows(
        db,
        (table) => sql`update ${table} set state = 'cancelled', completed_on = now()
          where ${one} and start_after = 'infinity' returning id`,
      );
      result.moved += 1;
    } catch (error) {
      result.failed += 1;
      input.failed?.(job, error);
    }
  }
  return result;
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

/** A session of a workspace moving to Postgres whose loop may still run on Temporal. */
export type OrchestratorWorkspaceLoopCandidate = {
  sessionId: string;
  accountId: string;
  workflowId: string;
  /** Keyset position (exact timestamp text) for the next page. */
  createdAt: string;
  /** Already asked to hand over (its Temporal run has not closed yet). */
  handoverRequested: boolean;
  /**
   * Changes whenever the session or a Temporal run of it shows activity (the
   * session row's update time and the fence's last Temporal peek).
   */
  activity: string;
};

/**
 * One page, newest first, of the workspace's sessions whose loop may still
 * run on Temporal: not owned by Postgres, and either known to the fence
 * (a row), waiting on something (not idle, or an open input wait), or
 * active in the last day (a post-turn hold). A session's activity lives on
 * its event cursor row (1878); event appends do not touch the session row.
 * A loop this misses keeps running on Temporal and moves at its next wake
 * (the router).
 */
export async function listOrchestratorWorkspaceLoopCandidates(
  db: Database,
  input: {
    workspaceId: string;
    before?: { createdAt: string; sessionId: string };
    limit: number;
  },
): Promise<OrchestratorWorkspaceLoopCandidate[]> {
  const before = input.before
    ? sql`and (s.created_at, s.id) < (${input.before.createdAt}::timestamptz, ${input.before.sessionId}::uuid)`
    : sql``;
  const rows = await withWorkspaceRls(db, input.workspaceId, (scoped) =>
    rawRows<{
      session_id: string;
      account_id: string;
      workflow_id: string;
      created_at: string;
      handover_requested: boolean;
      activity: string;
    }>(
      scoped,
      sql`select s.id::text as session_id, s.account_id::text as account_id,
        coalesce(s.temporal_workflow_id, 'session-' || s.id::text) as workflow_id,
        s.created_at::text as created_at,
        o.handover_requested_at is not null as handover_requested,
        a.activity_at::text || '/' || coalesce(o.temporal_seen_at::text, '') as activity
      from sessions s
      cross join lateral (
        select coalesce((select c.activity_at from session_event_cursors c
          where c.workspace_id = s.workspace_id and c.session_id = s.id), s.updated_at) as activity_at
      ) a
      left join orchestrator_sessions o on o.session_id = s.id
      where s.workspace_id = ${input.workspaceId}::uuid ${before}
        and (o.backend is null or o.backend = 'temporal')
        and (o.session_id is not null or s.status not in ('idle', 'failed', 'cancelled')
          or s.input_wait_until is not null or a.activity_at > now() - interval '1 day')
      order by s.created_at desc, s.id desc
      limit ${input.limit}`,
    ),
  ).catch((error: unknown) => {
    if (error instanceof WorkspaceNotFoundError) return [];
    throw error;
  });
  return rows.map((row) => ({
    sessionId: row.session_id,
    accountId: row.account_id,
    workflowId: row.workflow_id,
    createdAt: row.created_at,
    handoverRequested: row.handover_requested === true,
    activity: row.activity,
  }));
}

/**
 * Run `work` only if no other process sweeps the task queue now (a
 * transaction-scoped advisory lock held while it runs on the pool); null
 * when another process holds it. The lock's transaction sits idle while
 * `work` runs, so the server ends it after ORCHESTRATOR_SWEEPER_IDLE_MS: a
 * process cut off mid-sweep cannot hold the lock beyond that (a sweep that
 * outlives it may overlap the next one, which is safe: every move it makes
 * is a compare-and-set).
 */
export const ORCHESTRATOR_SWEEPER_IDLE_MS = 2 * 60_000;

export async function asOrchestratorMigrationSweeper<T>(
  db: Database,
  taskQueue: string,
  work: () => Promise<T>,
): Promise<T | null> {
  let result: T | null = null;
  await db.transaction(async (tx) => {
    await tx.execute(
      sql.raw(`set local idle_in_transaction_session_timeout = ${ORCHESTRATOR_SWEEPER_IDLE_MS}`),
    );
    const [row] = await rawRows<{ elected: boolean }>(
      tx,
      sql`select pg_try_advisory_xact_lock(hashtext('opengeni_orchestrator_migration_sweep'),
        hashtext(${taskQueue})) as elected`,
    );
    if (row?.elected === true) result = await work();
  });
  return result;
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
