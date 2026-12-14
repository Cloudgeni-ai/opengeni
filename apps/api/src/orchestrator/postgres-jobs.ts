import { ORCHESTRATOR_WORKFLOWS } from "@opengeni/core";
import type { Settings } from "@opengeni/config";
import type { Database } from "@opengeni/db";
import {
  createOrchestratorPgBoss,
  createOrchestratorWorkflowFacade,
  OrchestratorJobs,
  orchestratorScopedWorkflowFacade,
} from "@opengeni/orchestrator/jobs";
import {
  createApiNonSessionWorkflowStarts,
  type ApiNonSessionWorkflowStarts,
  type ApiWorkflowStarter,
} from "./workflow-starts";
import { describeOrchestratorError, orchestratorLogMessage } from "@opengeni/orchestrator";

/**
 * The API's send-only pg-boss (docs/postgres-orchestrator.md §2.3): it starts
 * jobs on the API's own pool and never fetches, supervises or runs cron, so
 * it adds no polling and no connections. Loaded dynamically, only when the
 * Postgres engine is the primary.
 */
export async function openApiPostgresJobs(input: {
  settings: Settings;
  db: Database;
  logger?: Pick<Console, "warn">;
}): Promise<{
  jobs: OrchestratorJobs;
  starts: ApiNonSessionWorkflowStarts;
  /** The Temporal-shaped job starter the starts use (per-workspace routing, §3.1). */
  workflow: ApiWorkflowStarter;
  /** The job starter inside a start fence's transaction (orchestratorStartFence). */
  scopedWorkflow(tx: Database): { workflow: ApiWorkflowStarter; afterCommit(): void };
  check: () => Promise<void>;
  close: () => Promise<void>;
}> {
  const boss = createOrchestratorPgBoss({
    db: input.db,
    dbSchema: input.settings.dbSchema,
    role: "api",
  });
  logApiPgBossErrors(boss, input.logger);
  await boss.start();
  const jobs = new OrchestratorJobs(boss, input.db, {
    dbSchema: input.settings.dbSchema,
    workflows: ORCHESTRATOR_WORKFLOWS,
  });
  const workflow = createOrchestratorWorkflowFacade(jobs);
  return {
    jobs,
    workflow: workflow as never,
    scopedWorkflow: (tx) => orchestratorScopedWorkflowFacade(jobs, tx) as never,
    starts: createApiNonSessionWorkflowStarts({
      settings: input.settings,
      db: input.db,
      workflow: workflow as never,
    }),
    check: async () => await jobs.check(),
    close: async () => {
      await boss.stop({ graceful: false, close: false } as never).catch(() => undefined);
    },
  };
}

/**
 * pg-boss reports its background failures (for one, the queue cache refresh
 * on a lost connection) as `error` events. An EventEmitter with no `error`
 * listener throws instead, which surfaced as an unhandled rejection that
 * exited the API whenever PostgreSQL was briefly unreachable. pg-boss retries
 * on its next tick, so the error is only logged.
 */
export function logApiPgBossErrors(
  boss: { on(event: "error", listener: (error: unknown) => void): unknown },
  logger?: Pick<Console, "warn">,
): void {
  boss.on("error", (error: unknown) => {
    logger?.warn(
      orchestratorLogMessage("Postgres orchestrator job queue error", {
        error: describeOrchestratorError(error),
      }),
    );
  });
}
