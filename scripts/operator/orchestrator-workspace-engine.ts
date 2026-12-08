/**
 * Move a workspace between the Temporal engine and the Postgres orchestrator
 * while the deployment's default stays Temporal
 * (docs/postgres-orchestrator.md §3.1). Explicit operator tool; never
 * imported by the API or workers.
 *
 *   OPENGENI_MAINTENANCE_DATABASE_URL=... bun scripts/operator/orchestrator-workspace-engine.ts move <workspaceId> postgres|temporal
 *   OPENGENI_MAINTENANCE_DATABASE_URL=... bun scripts/operator/orchestrator-workspace-engine.ts status [workspaceId]
 *
 * Preconditions: every API and worker runs this release with
 * OPENGENI_ORCHESTRATOR_DRAIN=auto (the default). With DRAIN=false no
 * process starts the Postgres engine for listed workspaces.
 */
import { createDb, type Database } from "@opengeni/db";
import {
  listOrchestratorWorkspaceEngines,
  orchestratorWorkspaceWork,
  type OrchestratorWorkspaceEngineRow,
} from "@opengeni/orchestrator";
import { requestOrchestratorWorkspaceEngine } from "@opengeni/orchestrator/operator";

const USAGE =
  "usage: orchestrator-workspace-engine.ts move <workspaceId> postgres|temporal | status [workspaceId]";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function runWorkspaceEngineCommand(
  db: Database,
  argv: readonly string[],
  print: (line: string) => void = console.log,
): Promise<void> {
  const [command, workspaceId, engine] = argv;
  if (workspaceId !== undefined && !UUID.test(workspaceId)) throw new Error(USAGE);
  if (command === "move") {
    if (!workspaceId || (engine !== "postgres" && engine !== "temporal")) throw new Error(USAGE);
    const row = await requestOrchestratorWorkspaceEngine(db, { workspaceId, engine });
    print(
      engine === "postgres"
        ? `Workspace ${workspaceId} moves to Postgres; new work routes there from ${new Date(row.effectiveAtMs).toISOString()} (every process starts its Postgres engine first). Running Temporal sessions and schedules hand over as they go idle.`
        : `Workspace ${workspaceId} moves back to Temporal now. Postgres-owned sessions and schedules hand over as they go idle.`,
    );
    await printStatus(db, [row], print);
    return;
  }
  if (command === "status") {
    const { rows } = await listOrchestratorWorkspaceEngines(db);
    const selected = workspaceId ? rows.filter((row) => row.workspaceId === workspaceId) : rows;
    if (selected.length === 0) {
      print(
        workspaceId
          ? `Workspace ${workspaceId} is not listed: it runs on the deployment's primary engine.`
          : "No workspace is listed: every workspace runs on the deployment's primary engine.",
      );
      return;
    }
    await printStatus(db, selected, print);
    return;
  }
  throw new Error(USAGE);
}

async function printStatus(
  db: Database,
  rows: readonly OrchestratorWorkspaceEngineRow[],
  print: (line: string) => void,
): Promise<void> {
  for (const row of rows) {
    const work = await orchestratorWorkspaceWork(db, row.workspaceId);
    const settled =
      row.settledAtMs === null ? "" : ` settled ${new Date(row.settledAtMs).toISOString()}`;
    print(
      `${row.workspaceId} engine=${row.engine} state=${row.state} effective=${new Date(row.effectiveAtMs).toISOString()}${settled}`,
    );
    print(
      `  on Postgres: ${work.postgresSessions} sessions, ${work.dispatches} unprocessed turns, ${work.postgresSchedules} schedules, ${work.jobs} unfinished jobs; still to hand over from Temporal: ${work.temporalHandovers} sessions, ${work.temporalSchedules} schedules`,
    );
  }
}

if (import.meta.main) {
  const url = process.env.OPENGENI_MAINTENANCE_DATABASE_URL;
  if (!url)
    throw new Error("Set OPENGENI_MAINTENANCE_DATABASE_URL to the operator database connection");
  const client = createDb(url, { max: 1 });
  try {
    await runWorkspaceEngineCommand(client.db, process.argv.slice(2));
  } finally {
    await client.close();
  }
}
