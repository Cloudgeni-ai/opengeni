import { WorkflowExecutionAlreadyStartedError, WorkflowNotFoundError } from "@temporalio/client";
import { sql } from "drizzle-orm";
import type { Database } from "@opengeni/db";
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
 * Serializes the routed starts of one workflow id while its workspace's
 * route can change (the workspace is listed in orchestrator_workspace_engines,
 * any engine or state). Without it, a start routed by the old view can be
 * waiting on its other-engine lookup while a start routed by the new view
 * looks up the old engine, finds nothing and starts: both engines would then
 * accept the same id.
 */
export type OrchestratorStartFence = {
  /** Whether the workspace is listed, so its route can change. */
  listed(workspaceId: string): boolean;
  /** Runs `start` holding the workflow id's start lock. */
  hold<T>(workflowId: string, start: () => Promise<T>): Promise<T>;
};

/** A start waiting longer than this on another start of its id fails (and is retried by its caller). */
export const ORCHESTRATOR_START_LOCK_TIMEOUT_MS = 10_000;
/** A start holding the lock this long without a statement is cut off, releasing the lock. */
export const ORCHESTRATOR_START_LOCK_IDLE_MS = 60_000;
/** Fenced starts in flight per process: each holds one pool connection and needs another for the engines. */
export const ORCHESTRATOR_START_FENCE_CONCURRENCY = 4;

/**
 * The start fence on the database: a transaction-level advisory lock on the
 * workflow id, held across the route decision, the other-engine lookup and
 * the start. The engines run on their own connections, so a Postgres start
 * commits before the lock is released and the next start's lookup sees it.
 * Starts of unlisted workspaces take no lock and use no connection here; a
 * move takes no lock either, so a hung start never holds a move.
 */
export function orchestratorStartFence(input: {
  db: Database;
  listed(workspaceId: string): boolean;
  concurrency?: number;
}): OrchestratorStartFence {
  const limit = input.concurrency ?? ORCHESTRATOR_START_FENCE_CONCURRENCY;
  let running = 0;
  const waiting: Array<() => void> = [];
  // A finished start hands its slot straight to the next waiting one.
  const slot = async () => {
    if (running < limit) {
      running += 1;
      return;
    }
    await new Promise<void>((resolve) => waiting.push(resolve));
  };
  const release = () => {
    const next = waiting.shift();
    if (next) next();
    else running -= 1;
  };
  return {
    listed: input.listed,
    hold: async (workflowId, start) => {
      await slot();
      try {
        return await input.db.transaction(async (tx) => {
          await tx.execute(
            sql`select pg_catalog.set_config('lock_timeout', ${`${ORCHESTRATOR_START_LOCK_TIMEOUT_MS}ms`}, true),
              pg_catalog.set_config('idle_in_transaction_session_timeout', ${`${ORCHESTRATOR_START_LOCK_IDLE_MS}ms`}, true)`,
          );
          await tx.execute(
            sql`select pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`opengeni-start:${workflowId}`}, 0))`,
          );
          return await start();
        });
      } finally {
        release();
      }
    },
  };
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
 *
 * With `fence`, starts of a listed workspace's workflow id run one at a time
 * and pick their engine under the lock, so a start never straddles the
 * switch: whichever comes second finds the first one's run.
 */
export function workspaceRoutedWorkflowStart(input: {
  primaryFor(workspaceId: string | null): OrchestratorBackend;
  temporal: OrchestratorRoutedStarter;
  postgres: OrchestratorRoutedStarter;
  fence?: OrchestratorStartFence;
}): OrchestratorRoutedStarter["start"] {
  return async (workflowType, options) => {
    const workspaceId = orchestratorStartWorkspaceId(options.args?.[0]);
    const routed = async () => {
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
    const fence = input.fence;
    return workspaceId !== null && fence?.listed(workspaceId)
      ? await fence.hold(options.workflowId, routed)
      : await routed();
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
