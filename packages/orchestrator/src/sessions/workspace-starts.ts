import { WorkflowExecutionAlreadyStartedError, WorkflowNotFoundError } from "@temporalio/client";
import type { OrchestratorBackend } from "../sql/sessions";

/** The `client.workflow` part a routed start uses: Temporal's, or the job engine's facade. */
export type OrchestratorRoutedStarter = {
  start(workflowType: string, options: { workflowId: string; args?: unknown[] }): Promise<unknown>;
  getHandle(workflowId: string): { describe(): Promise<{ status: { name: string } }> };
};

/**
 * The workspace a non-session workflow belongs to, from its start input: its
 * `workspaceId`, or its `target.workspaceId` (a background-command credential
 * renewal). The job queue counts a workspace's jobs by the same rule
 * (orchestratorWorkspaceLiveJobs). Null for work tied to no workspace.
 */
export function orchestratorStartWorkspaceId(input: unknown): string | null {
  if (!input || typeof input !== "object") return null;
  const { workspaceId, target } = input as { workspaceId?: unknown; target?: unknown };
  if (typeof workspaceId === "string") return workspaceId;
  const nested =
    target && typeof target === "object"
      ? (target as { workspaceId?: unknown }).workspaceId
      : undefined;
  return typeof nested === "string" ? nested : null;
}

/**
 * Starts a non-session workflow on the engine its workspace runs on (the
 * first argument's workspace, orchestratorStartWorkspaceId; work tied to no
 * workspace goes to the primary), with a Temporal primary and workspaces listed to run on Postgres
 * (docs/postgres-orchestrator.md §3.1). One workflow id runs on one engine at
 * a time, as within one engine: a start first looks the id up on the other
 * engine and, while a run is open there, is refused as a duplicate
 * (WorkflowExecutionAlreadyStartedError, which the start sites already treat
 * as "already running"). A run that outlives a move (a recording deletion
 * that the recovery sweep starts again, for one) so never gets a second run
 * next to it on the engine the workspace moved to.
 */
export function workspaceRoutedWorkflowStart(input: {
  primaryFor(workspaceId: string | null): OrchestratorBackend;
  temporal: OrchestratorRoutedStarter;
  postgres: OrchestratorRoutedStarter;
}): OrchestratorRoutedStarter["start"] {
  return async (workflowType, options) => {
    const workspaceId = orchestratorStartWorkspaceId(options.args?.[0]);
    const onPostgres = input.primaryFor(workspaceId) === "postgres";
    const [engine, other] = onPostgres
      ? [input.postgres, input.temporal]
      : [input.temporal, input.postgres];
    if (await running(other, options.workflowId)) {
      throw new WorkflowExecutionAlreadyStartedError(
        `Workflow execution already started on the ${onPostgres ? "Temporal" : "Postgres"} engine`,
        options.workflowId,
        workflowType,
      );
    }
    return await engine.start(workflowType, options);
  };
}

async function running(engine: OrchestratorRoutedStarter, workflowId: string): Promise<boolean> {
  try {
    return (await engine.getHandle(workflowId).describe()).status.name === "RUNNING";
  } catch (error) {
    if (error instanceof WorkflowNotFoundError) return false;
    throw error;
  }
}
