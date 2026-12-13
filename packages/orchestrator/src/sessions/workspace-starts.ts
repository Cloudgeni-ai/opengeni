import { WorkflowExecutionAlreadyStartedError, WorkflowNotFoundError } from "@temporalio/client";
import type { OrchestratorBackend } from "../sql/sessions";

/** The `client.workflow` part a routed start uses: Temporal's, or the job engine's facade. */
export type OrchestratorRoutedStarter = {
  start(
    workflowType: string,
    options: { workflowId: string; args?: unknown[]; workflowIdReusePolicy?: string },
  ): Promise<unknown>;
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
 * a time, and its id reuse policy holds across engines as within one: a
 * start first looks the id up on the other engine and is refused as a
 * duplicate (WorkflowExecutionAlreadyStartedError, which the start sites
 * already treat as "already running") when the policy would refuse that run
 * on one engine: an open run always, a completed one under
 * ALLOW_DUPLICATE_FAILED_ONLY, any run still on record under
 * REJECT_DUPLICATE. A run that outlives a move (a recording deletion that the
 * recovery sweep starts again, for one) so never gets a second run next to it
 * on the engine the workspace moved to, and a once-a-day start (a rig image
 * refresh) does not run again after a move on the same day.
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
    const status = await statusOn(other, options.workflowId);
    if (status !== null && refusedBy(options.workflowIdReusePolicy, status)) {
      throw new WorkflowExecutionAlreadyStartedError(
        `Workflow execution already started on the ${onPostgres ? "Temporal" : "Postgres"} engine (${status})`,
        options.workflowId,
        workflowType,
      );
    }
    return await engine.start(workflowType, options);
  };
}

/** Whether a start with this id reuse policy is refused next to a run in `status`. */
function refusedBy(policy: string | undefined, status: string): boolean {
  if (status === "RUNNING") return true;
  const name = policy?.replace(/^WORKFLOW_ID_REUSE_POLICY_/, "");
  if (name === "REJECT_DUPLICATE") return true;
  if (name === "ALLOW_DUPLICATE_FAILED_ONLY") return status === "COMPLETED";
  return false;
}

async function statusOn(
  engine: OrchestratorRoutedStarter,
  workflowId: string,
): Promise<string | null> {
  try {
    return (await engine.getHandle(workflowId).describe()).status.name;
  } catch (error) {
    if (error instanceof WorkflowNotFoundError) return null;
    throw error;
  }
}
