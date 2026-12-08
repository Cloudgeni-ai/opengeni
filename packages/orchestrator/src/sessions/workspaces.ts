import type { Database } from "@opengeni/db";
import type { OrchestratorObservability } from "../metrics";
import { describeOrchestratorError, type OrchestratorBackend } from "../sql/sessions";
import {
  listOrchestratorWorkspaceEngines,
  type OrchestratorWorkspaceEngineRow,
} from "../sql/workspaces";

/**
 * Which engine new work of a workspace goes to (docs/postgres-orchestrator.md
 * §3.1). With the Temporal default, workspaces listed in
 * orchestrator_workspace_engines with engine 'postgres' (once effective) go
 * to Postgres; everything else, including work tied to no workspace, goes to
 * the deployment's primary.
 */
export type OrchestratorWorkspaceRouting = {
  primaryFor(workspaceId: string | null | undefined): OrchestratorBackend;
  /** Workspaces routed to Postgres now (empty unless the primary is Temporal). */
  postgresWorkspaces(): string[];
  /** The listed rows as last read, moves in progress included. */
  rows(): readonly OrchestratorWorkspaceEngineRow[];
  /** Re-read the table now (it is re-read every few seconds anyway). */
  refresh(): Promise<void>;
  close(): void;
};

/** Routing without per-workspace selection: everything to `primary`. */
export function fixedOrchestratorRouting(
  primary: OrchestratorBackend,
): OrchestratorWorkspaceRouting {
  return {
    primaryFor: () => primary,
    postgresWorkspaces: () => [],
    rows: () => [],
    refresh: async () => undefined,
    close: () => undefined,
  };
}

/** How often a process running the Postgres engine re-reads the workspace list. */
export const ORCHESTRATOR_WORKSPACE_REFRESH_MS = 5_000;

/**
 * The process's cached view of the workspace list, re-read every
 * `refreshMs`. A failed read keeps the last view. Processes can disagree for
 * a few seconds; routing stays safe because ownership only changes by
 * compare-and-set (§3), so a stale view at worst moves a session once more.
 * With a Postgres primary the list is not read: every workspace is on
 * Postgres.
 */
export async function createOrchestratorWorkspaceRouting(input: {
  db: Database;
  primary: OrchestratorBackend;
  refreshMs?: number;
  observability?: OrchestratorObservability;
}): Promise<OrchestratorWorkspaceRouting> {
  if (input.primary === "postgres") return fixedOrchestratorRouting("postgres");
  let rows: OrchestratorWorkspaceEngineRow[] = [];
  let byWorkspace = new Map<string, OrchestratorWorkspaceEngineRow>();
  // The database clock at the last read, and the local clock then.
  let dbNowMs = Date.now();
  let readAtMs = Date.now();
  let failing = false;
  let closed = false;
  const refresh = async () => {
    try {
      const listed = await listOrchestratorWorkspaceEngines(input.db);
      rows = listed.rows;
      byWorkspace = new Map(rows.map((row) => [row.workspaceId, row]));
      dbNowMs = listed.nowMs;
      readAtMs = Date.now();
      if (failing) {
        failing = false;
        input.observability?.info?.("Postgres orchestrator workspace list read again", {
          surface: "postgres_orchestrator",
        });
      }
    } catch (error) {
      if (!failing) {
        failing = true;
        input.observability?.warn?.(
          `Postgres orchestrator could not read the workspace list; routing keeps its last view: ${describeOrchestratorError(error)}`,
          { surface: "postgres_orchestrator" },
        );
      }
    }
  };
  await refresh();
  const timer = setInterval(() => {
    if (!closed) void refresh();
  }, input.refreshMs ?? ORCHESTRATOR_WORKSPACE_REFRESH_MS);
  timer.unref?.();
  const onPostgres = (row: OrchestratorWorkspaceEngineRow | undefined) =>
    row?.engine === "postgres" && row.effectiveAtMs <= dbNowMs + (Date.now() - readAtMs);
  return {
    primaryFor: (workspaceId) =>
      workspaceId && onPostgres(byWorkspace.get(workspaceId)) ? "postgres" : "temporal",
    postgresWorkspaces: () => rows.filter((row) => onPostgres(row)).map((row) => row.workspaceId),
    rows: () => rows,
    refresh,
    close: () => {
      closed = true;
      clearInterval(timer);
    },
  };
}
