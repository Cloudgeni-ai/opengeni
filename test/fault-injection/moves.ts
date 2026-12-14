import type postgres from "postgres";
import type { PlannedFault, WorkspaceMover } from "./faults";
import type { Timeline } from "./timeline";

/**
 * Per-workspace engine moves (docs/postgres-orchestrator.md §3.1), done the
 * way an operator does them: `scripts/operator/orchestrator-workspace-engine.ts
 * move <workspaceId> postgres|temporal` against the database. Each move goes
 * to the other engine than the workspace's listed one, so a workspace moves
 * in and out under load, sometimes before its previous move settled.
 */
export type WorkspaceEngineRow = {
  workspace_id: string;
  engine: string;
  state: string;
  requested_at: Date;
  /** Text: 'infinity' while a move to Postgres waits for every live process. */
  effective_at: string;
  settled_at: Date | null;
};

export class OperatorWorkspaceMover implements WorkspaceMover {
  moves = 0;
  failures = 0;
  /**
   * Moves the operator script refused by design: a process ran Postgres as
   * the global primary (a cutover flip) within its look-back window.
   */
  refused = 0;

  constructor(
    private readonly sql: postgres.Sql,
    private readonly timeline: Timeline,
    private readonly options: {
      repoRoot: string;
      /** The operator's database connection (the migration owner). */
      maintenanceUrl: string;
      /** Workspaces `workspace_move` may move; the scope index picks one. */
      movable: () => string[];
    },
  ) {}

  async listed(): Promise<WorkspaceEngineRow[]> {
    return await this.sql<WorkspaceEngineRow[]>`
      select workspace_id::text, engine, state, requested_at, effective_at::text, settled_at
      from orchestrator_workspace_engines order by workspace_id`;
  }

  async move(fault: PlannedFault): Promise<void> {
    const movable = this.options.movable();
    if (movable.length === 0) return;
    const index = fault.scope?.kind === "workspace" ? fault.scope.index : 0;
    const workspaceId = movable[index % movable.length]!;
    const [row] = await this.sql<Array<{ engine: string; state: string }>>`
      select engine, state from orchestrator_workspace_engines where workspace_id = ${workspaceId}::uuid`;
    await this.moveTo(
      workspaceId,
      row?.engine === "postgres" ? "temporal" : "postgres",
      fault.id,
      row,
    );
  }

  async moveTo(
    workspaceId: string,
    engine: "postgres" | "temporal",
    id?: number,
    before?: { engine: string; state: string },
  ): Promise<void> {
    const started = Date.now();
    const proc = Bun.spawn(
      [
        "bun",
        "--no-env-file",
        "scripts/operator/orchestrator-workspace-engine.ts",
        "move",
        workspaceId,
        engine,
      ],
      {
        cwd: this.options.repoRoot,
        env: {
          PATH: Bun.env.PATH ?? "",
          HOME: Bun.env.HOME ?? "",
          OPENGENI_MAINTENANCE_DATABASE_URL: this.options.maintenanceUrl,
        },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    // Refusals: a Postgres-primary deployment, or the previous move of the
    // workspace has not switched yet ("retry after").
    const refused =
      code !== 0 && /ignores per-workspace moves|retry after/.test(`${stdout}${stderr}`);
    if (code === 0) this.moves += 1;
    else if (refused) this.refused += 1;
    else this.failures += 1;
    this.timeline.record("fault.workspace_move.request", {
      id,
      workspace: workspaceId,
      from: before ? `${before.engine}/${before.state}` : "unlisted",
      to: engine,
      code,
      refused,
      ms: Date.now() - started,
      output: (code === 0 ? stdout : `${stdout}${stderr}`).trim().slice(0, 600),
    });
    if (code !== 0 && !refused)
      throw new Error(`workspace move exited ${code}: ${stderr.trim().slice(0, 300)}`);
  }
}
