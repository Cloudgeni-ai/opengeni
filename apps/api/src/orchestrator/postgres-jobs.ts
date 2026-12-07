import { WorkflowExecutionAlreadyStartedError, WorkflowNotFoundError } from "@temporalio/client";
import type { Settings } from "@opengeni/config";
import type { Database } from "@opengeni/db";
import {
  createOrchestratorPgBoss,
  createOrchestratorWorkflowFacade,
  OrchestratorJobs,
} from "@opengeni/db/orchestrator-jobs";
import {
  createApiNonSessionWorkflowStarts,
  type ApiNonSessionWorkflowStarts,
} from "./workflow-starts";

/**
 * The API's send-only pg-boss (docs/postgres-orchestrator.md §2.3): it starts
 * jobs on the API's own pool and never fetches, supervises or runs cron, so
 * it adds no polling and no connections. Loaded dynamically, only when the
 * Postgres engine is the primary.
 */
export async function openApiPostgresJobs(input: { settings: Settings; db: Database }): Promise<{
  jobs: OrchestratorJobs;
  starts: ApiNonSessionWorkflowStarts;
  check: () => Promise<void>;
  close: () => Promise<void>;
}> {
  const boss = createOrchestratorPgBoss({
    db: input.db,
    dbSchema: input.settings.dbSchema,
    role: "api",
  });
  await boss.start();
  const jobs = new OrchestratorJobs(boss, input.db, { dbSchema: input.settings.dbSchema });
  const workflow = createOrchestratorWorkflowFacade(jobs, {
    alreadyStarted: (workflowId, workflowType) =>
      new WorkflowExecutionAlreadyStartedError(
        "Workflow execution already started",
        workflowId,
        workflowType,
      ),
    notFound: (workflowId) =>
      new WorkflowNotFoundError(`Workflow ${workflowId} not found`, workflowId, undefined),
  });
  return {
    jobs,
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
