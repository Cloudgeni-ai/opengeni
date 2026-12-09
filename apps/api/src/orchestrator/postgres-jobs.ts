import { ORCHESTRATOR_WORKFLOWS } from "@opengeni/core";
import type { Settings } from "@opengeni/config";
import type { Database } from "@opengeni/db";
import {
  createOrchestratorWorkflowFacade,
  openOrchestratorJobStarts,
  type OrchestratorJobs,
} from "@opengeni/orchestrator/jobs";
import {
  createApiNonSessionWorkflowStarts,
  type ApiNonSessionWorkflowStarts,
  type ApiWorkflowStarter,
} from "./workflow-starts";

/**
 * The API's job starts (docs/postgres-orchestrator.md §2.3): a DBOS client
 * that never launches, so it polls nothing. Loaded dynamically, only when
 * the Postgres engine runs.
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
  check: () => Promise<void>;
  close: () => Promise<void>;
}> {
  const opened = await openOrchestratorJobStarts({
    settings: input.settings,
    db: input.db,
    workflows: ORCHESTRATOR_WORKFLOWS,
    ...(input.logger
      ? { log: { info: () => undefined, warn: (message: string) => input.logger!.warn(message) } }
      : {}),
  });
  const jobs = opened.jobs;
  const workflow = createOrchestratorWorkflowFacade(jobs);
  return {
    jobs,
    workflow: workflow as never,
    starts: createApiNonSessionWorkflowStarts({
      settings: input.settings,
      db: input.db,
      workflow: workflow as never,
    }),
    check: async () => await jobs.check(),
    close: opened.close,
  };
}
