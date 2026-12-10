/**
 * Move a workspace between the Temporal engine and the Postgres orchestrator
 * while the deployment's default stays Temporal
 * (docs/postgres-orchestrator.md §3.1). Explicit operator tool; never
 * imported by the API or workers.
 *
 *   OPENGENI_MAINTENANCE_DATABASE_URL=... bun scripts/operator/orchestrator-workspace-engine.ts move <workspaceId> postgres|temporal
 *   OPENGENI_MAINTENANCE_DATABASE_URL=... bun scripts/operator/orchestrator-workspace-engine.ts status [workspaceId]
 *   OPENGENI_MAINTENANCE_DATABASE_URL=... bun scripts/operator/orchestrator-workspace-engine.ts marker clear
 *
 * `marker clear` removes the cutover marker after a rollback to Temporal
 * (docs/postgres-orchestrator.md §3), so DRAIN=auto processes stop the
 * Postgres engine again; it refuses while Postgres is primary anywhere or
 * still owns work.
 *
 * Preconditions: every API and worker runs this release with
 * OPENGENI_ORCHESTRATOR_DRAIN=auto (the default). Processes of this release
 * register in orchestrator_processes; a move to Postgres waits until every
 * live one runs its Postgres engine and read the move, and the script refuses
 * it while one runs with DRAIN=false. Older releases do not register and are
 * not waited for: roll out this release everywhere before the first move
 * (docs/postgres-orchestrator.md §3.1).
 */
import { dbSearchPath } from "@opengeni/config";
import {
  createDb,
  nestedPostgresSqlState,
  rlsContextForWorkspace,
  WorkspaceNotFoundError,
  type Database,
} from "@opengeni/db";
import {
  describeOrchestratorError,
  ORCHESTRATOR_ACTIVATION_RECHECK_MS,
  listLiveOrchestratorProcesses,
  orchestratorDatabaseNowMs,
  listOrchestratorWorkspaceEngines,
  orchestratorOwnedWorkText,
  orchestratorProcessAcknowledged,
  orchestratorWorkspaceWork,
  type OrchestratorProcessRow,
  type OrchestratorWorkspaceEngineRow,
} from "@opengeni/orchestrator";
import {
  clearOrchestratorCutoverMarker,
  ORCHESTRATOR_POSTGRES_PRIMARY_WINDOW_MS,
  orchestratorPostgresPrimaryLastSeen,
  OrchestratorWorkspaceMoveSwitchPending,
  requestOrchestratorWorkspaceEngine,
} from "@opengeni/orchestrator/operator";

const USAGE = `usage: orchestrator-workspace-engine.ts <command>
  move <workspaceId> postgres|temporal   move a workspace between engines
  status [workspaceId]                    listed workspaces, their state and remaining work
  marker clear                            remove the cutover marker after a rollback to Temporal`;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Wrong arguments: the usage, or one line naming the bad argument; exit 2. */
export class UsageError extends Error {
  constructor(message = USAGE) {
    super(message);
  }
}

/** A refusal or a missing precondition, already worded for the operator: exit 1. */
class OperatorError extends Error {}

export async function runWorkspaceEngineCommand(
  db: Database,
  argv: readonly string[],
  print: (line: string) => void = console.log,
): Promise<void> {
  const [command, argument, engine] = argv;
  const workspaceId = argument?.toLowerCase();
  if (command === "marker") {
    if (argument !== "clear" || argv.length !== 2) throw new UsageError();
    await clearMarker(db, print);
    return;
  }
  if (workspaceId !== undefined && !UUID.test(workspaceId)) {
    throw new UsageError(`\`${argument}\` is not a workspace id`);
  }
  if (command === "move") {
    if (!workspaceId || (engine !== "postgres" && engine !== "temporal") || argv.length !== 3) {
      throw new UsageError();
    }
    await move(db, workspaceId, engine, print);
    return;
  }
  if (command === "status" && argv.length <= 2) {
    const { rows, marker } = await listOrchestratorWorkspaceEngines(db);
    const primary = await postgresPrimary(db);
    print(
      `primary: ${!primary ? "temporal" : primary.live ? "postgres" : `postgres (a Postgres-primary process was seen ${iso(primary.seenAtMs)}; temporal from ${iso(primary.untilMs)} if none runs)`} · cutover marker: ${marker ? "present" : "absent"}`,
    );
    const selected = workspaceId ? rows.filter((row) => row.workspaceId === workspaceId) : rows;
    if (selected.length === 0) {
      print(
        workspaceId
          ? `Workspace ${workspaceId} is not listed: it runs on the deployment's primary engine.`
          : "No workspace is listed: every workspace runs on the deployment's primary engine.",
      );
      // Without the marker or a listed workspace no process runs the engine:
      // a line per process would only repeat that.
      printProcesses(await listLiveOrchestratorProcesses(db), print, marker || rows.length > 0);
      return;
    }
    await printStatus(db, selected, print);
    return;
  }
  throw new UsageError();
}

async function move(
  db: Database,
  workspaceId: string,
  engine: "postgres" | "temporal",
  print: (line: string) => void,
): Promise<void> {
  try {
    await rlsContextForWorkspace(db, workspaceId);
  } catch (error) {
    if (!(error instanceof WorkspaceNotFoundError)) throw error;
    throw new OperatorError(
      `Workspace ${workspaceId} not found in this database. Check the id and the database URL.`,
    );
  }
  const primary = await postgresPrimary(db);
  if (primary) {
    throw new OperatorError(
      primary.live
        ? `This deployment runs Postgres as its primary engine, so it ignores per-workspace moves. To go back to Temporal, follow "Rollback" in docs/postgres-orchestrator.md §3.`
        : `Refusing the move: a process with OPENGENI_ORCHESTRATOR=postgres was seen ${iso(primary.seenAtMs)}, and per-workspace moves are ignored until none has run for 2 minutes. Once OPENGENI_ORCHESTRATOR=temporal runs everywhere, retry after ${iso(primary.untilMs)}.`,
    );
  }
  const listed = (await listOrchestratorWorkspaceEngines(db)).rows.find(
    (row) => row.workspaceId === workspaceId,
  );
  if (engine === "temporal" && !listed) {
    print(`Workspace ${workspaceId} is not listed: it already runs on Temporal.`);
    return;
  }
  if (engine === "postgres") {
    const live = await listLiveOrchestratorProcesses(db);
    if (live.length === 0) {
      throw new OperatorError(
        `Refusing to move workspace ${workspaceId} to Postgres: no API or worker process of this release is registered. Roll out this release with OPENGENI_ORCHESTRATOR_DRAIN=auto first (docs/postgres-orchestrator.md §3.1).`,
      );
    }
    const neverStarts = live.filter(
      (process) => process.drain === "false" && !process.engineRunning,
    );
    if (neverStarts.length > 0) {
      throw new OperatorError(
        `Refusing to move workspace ${workspaceId} to Postgres: ${count(neverStarts.length, "live process", "live processes")} ${neverStarts.length === 1 ? "runs" : "run"} with OPENGENI_ORCHESTRATOR_DRAIN=false and would never start the Postgres engine, so the move could not take effect (${neverStarts.map((process) => `${process.role} ${process.processId}`).join(", ")}). Set OPENGENI_ORCHESTRATOR_DRAIN=auto on these processes first.`,
      );
    }
  }
  const row = await requestOrchestratorWorkspaceEngine(db, { workspaceId, engine }).catch(
    (error: unknown) => {
      throw error instanceof OrchestratorWorkspaceMoveSwitchPending
        ? new OperatorError(error.message)
        : error;
    },
  );
  print(
    engine === "postgres"
      ? `Workspace ${workspaceId} moves to Postgres. New work routes there once every live API and worker process runs its Postgres engine and has read the move ("status" lists the ones still missing). Running Temporal sessions and schedules hand over as they go idle.`
      : `Workspace ${workspaceId} moves back to Temporal at ${new Date(row.effectiveAtMs).toISOString()} (every process switches then). Postgres-owned sessions and schedules hand over as they go idle.`,
  );
  await printStatus(db, [row], print);
}

async function clearMarker(db: Database, print: (line: string) => void): Promise<void> {
  const result = await clearOrchestratorCutoverMarker(db);
  if (result.cleared) {
    print(
      "Cutover marker cleared. Processes with OPENGENI_ORCHESTRATOR_DRAIN=auto stop the Postgres engine at their next check (within 30 s) unless workspaces are listed; processes with DRAIN=true keep it and write the marker again, so roll them out with DRAIN=auto.",
    );
    return;
  }
  if (result.reason === "absent") {
    print("There is no cutover marker: nothing to clear.");
    return;
  }
  throw new OperatorError(
    result.reason === "postgres_primary"
      ? `Refusing to clear the cutover marker: a process with OPENGENI_ORCHESTRATOR=postgres was seen ${iso(result.postgresPrimarySeenAtMs)}. Once OPENGENI_ORCHESTRATOR=temporal runs everywhere, retry after ${iso(result.retryAfterMs)} ("Rollback" in docs/postgres-orchestrator.md §3).`
      : `Refusing to clear the cutover marker: Postgres still owns ${orchestratorOwnedWorkText(result.owned)}. Wait until the Postgres-owned drain check reads 0 (docs/postgres-orchestrator.md §3).${
          (await listOrchestratorWorkspaceEngines(db)).rows.some((row) => row.engine === "postgres")
            ? " Workspaces listed on Postgres count too: move them back to Temporal first (§3.1)."
            : ""
        }`,
  );
}

const iso = (ms: number) => new Date(ms).toISOString();

/**
 * A Postgres-primary process seen within the window: when, when the window
 * ends, and whether one is live (registered, acknowledging every move: it
 * deregisters when it stops) rather than a rollback still inside the window.
 */
async function postgresPrimary(
  db: Database,
): Promise<{ seenAtMs: number; untilMs: number; live: boolean } | null> {
  const { seenAtMs, nowMs } = await orchestratorPostgresPrimaryLastSeen(db);
  if (seenAtMs === null) return null;
  const untilMs = seenAtMs + ORCHESTRATOR_POSTGRES_PRIMARY_WINDOW_MS;
  if (untilMs <= nowMs) return null;
  const live = (await listLiveOrchestratorProcesses(db)).some((process) =>
    process.movesSeen.includes("*"),
  );
  return { seenAtMs, untilMs, live };
}

const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

async function printStatus(
  db: Database,
  rows: readonly OrchestratorWorkspaceEngineRow[],
  print: (line: string) => void,
): Promise<void> {
  const processes = await listLiveOrchestratorProcesses(db);
  const nowMs = await orchestratorDatabaseNowMs(db);
  // Processes already listed as holding a move back, so the summary skips them.
  const listed = new Set<string>();
  for (const row of rows) {
    const work = await orchestratorWorkspaceWork(db, row.workspaceId);
    const waiting = !Number.isFinite(row.effectiveAtMs);
    const settled =
      row.settledAtMs === null ? "" : ` settled ${new Date(row.settledAtMs).toISOString()}`;
    print(
      `${row.workspaceId} engine=${row.engine} state=${row.state} effective=${waiting ? "waiting" : new Date(row.effectiveAtMs).toISOString()}${settled}`,
    );
    if (waiting) {
      const laggards = processes.filter(
        (process) => !orchestratorProcessAcknowledged(process, row.moveKey),
      );
      if (processes.length === 0) {
        print(
          "  no API or worker process of this release is registered: roll out this release with OPENGENI_ORCHESTRATOR_DRAIN=auto (docs/postgres-orchestrator.md §3.1)",
        );
      } else if (laggards.length === 0) {
        print(
          "  every live process has read the move; the next routing refresh (within 5 s) makes it effective 10 s later",
        );
      } else {
        print(
          `  waiting for ${laggards.length} of ${count(processes.length, "live process", "live processes")} to run the Postgres engine and read the move:`,
        );
        for (const process of laggards) {
          listed.add(process.processId);
          print(`    ${processLine(process)}${laggingReason(process, row, nowMs)}`);
        }
      }
    }
    const moving = row.state === "moving" && !waiting;
    const handed =
      work.handedJobs === 0
        ? ""
        : ` (${work.handedJobs} being handed to Temporal: a failed start is retried each sweep and logged)`;
    if (row.engine === "postgres") {
      const jobs =
        work.handedJobs === 0
          ? ""
          : `, ${count(work.handedJobs, "job")} being handed over (a failed start is retried each sweep and logged)`;
      print(
        `  left on Temporal: ${count(work.temporalHandovers, "session")} handing over, ${count(work.temporalSchedules, "schedule")}${jobs}${moving ? " (settles after a migration sweep pass that starts 10 s after the move took effect and finds none)" : ""}`,
      );
    } else {
      // Delayed later steps of a running job workflow stay on Postgres until they run.
      const until =
        work.firstDelayedJobAtMs === null
          ? ""
          : `${new Date(work.firstDelayedJobAtMs).toISOString().slice(0, 16)}Z`;
      const delayed =
        work.delayedJobs === 0
          ? ""
          : work.delayedJobs === 1
            ? ` (1 delayed until ${until}; the move settles after it runs)`
            : ` (${work.delayedJobs} delayed, the first until ${until}; the move settles after they run)`;
      const note =
        moving && !delayed && !handed
          ? " (settles once all are 0: a running turn or job finishes first, a busy session hands over when idle)"
          : "";
      print(
        `  left on Postgres: ${count(work.postgresSessions, "session")}, ${count(work.dispatches, "turn")}, ${count(work.postgresSchedules, "schedule")}, ${count(work.jobs, "job")}${delayed}${handed}${note}`,
      );
    }
  }
  printProcesses(processes, print, true, listed);
}

const processLine = (process: OrchestratorProcessRow) =>
  `${process.role} ${process.processId} release=${process.release} drain=${process.drain} engine=${process.engineRunning ? "running" : "not running"}`;

/**
 * A process without the engine is expected for this long after a move: its
 * next check (one interval away) starts the engine, and the engine's first
 * list read then records it as running.
 */
const ENGINE_START_GRACE_MS = 2 * ORCHESTRATOR_ACTIVATION_RECHECK_MS;

/** Why a process has not acknowledged the move yet; blamed only after the grace. */
function laggingReason(
  process: OrchestratorProcessRow,
  row: OrchestratorWorkspaceEngineRow,
  nowMs: number,
) {
  if (!process.engineRunning)
    return process.drain === "false"
      ? " (OPENGENI_ORCHESTRATOR_DRAIN=false never starts the engine: set it to auto)"
      : nowMs - row.requestedAtMs < ENGINE_START_GRACE_MS
        ? ` (starts the engine at its next check, within ${ENGINE_START_GRACE_MS / 1000} s of the move)`
        : ' (engine not started: check its "Postgres orchestrator could not start" warnings)';
  if (process.listReadAtMs === null) return " list never read";
  const before = Math.round((row.requestedAtMs - process.listReadAtMs) / 1000);
  return before >= 0
    ? ` list read ${before} s before the move`
    : " list read before the move was visible";
}

/**
 * The live processes by role, then, when the engine should run (`engineExpected`:
 * the marker exists or a workspace is listed), each one without it not listed already.
 */
function printProcesses(
  processes: readonly OrchestratorProcessRow[],
  print: (line: string) => void,
  engineExpected: boolean,
  listed: ReadonlySet<string> = new Set(),
): void {
  if (processes.length === 0) {
    print("processes (seen in the last 90 s): none registered");
    return;
  }
  const roles = (["api", "control", "turn"] as const).flatMap((role) => {
    const of = processes.filter((process) => process.role === role);
    if (of.length === 0) return [];
    const running = of.filter((process) => process.engineRunning).length;
    const drainOff = of.filter((process) => process.drain === "false").length;
    return [
      `${role} ${of.length} (engine running ${running}${drainOff ? `, drain=false ${drainOff}` : ""})`,
    ];
  });
  const releases = [...new Set(processes.map((process) => process.release))].sort();
  print(
    `processes (seen in the last 90 s): ${roles.join(", ")}; ${releases.length === 1 ? "release" : "releases"} ${releases.join(", ")}`,
  );
  if (!engineExpected) return;
  for (const process of processes) {
    if (!process.engineRunning && !listed.has(process.processId))
      print(`  ${processLine(process)}`);
  }
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  if (argv[0] === "--help" || argv[0] === "-h" || argv[0] === "help") {
    console.log(USAGE);
    process.exit(0);
  }
  const url = process.env.OPENGENI_MAINTENANCE_DATABASE_URL;
  if (!url) {
    console.error("Set OPENGENI_MAINTENANCE_DATABASE_URL to the operator database connection.");
    process.exit(2);
  }
  const searchPath = dbSearchPath({ dbSchema: process.env.OPENGENI_DB_SCHEMA ?? "" });
  const client = createDb(url, { max: 1, ...(searchPath ? { searchPath } : {}) });
  try {
    await runWorkspaceEngineCommand(client.db, argv);
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(error.message);
      process.exitCode = 2;
    } else {
      const missing = /relation "([^"]+)" does not exist/.exec(
        describeOrchestratorError(error),
      )?.[1];
      console.error(
        error instanceof OperatorError
          ? error.message
          : nestedPostgresSqlState(error) === "42P01"
            ? `${missing ?? "An orchestrator table"} is missing: run this release's migrations (1898 and 1899) first.`
            : describeOrchestratorError(error),
      );
      process.exitCode = 1;
    }
  } finally {
    await client.close();
  }
}
