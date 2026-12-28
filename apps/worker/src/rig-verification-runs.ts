import { WorkflowNotFoundError } from "@temporalio/client";
import type { InspectRigVerificationRun } from "./activities/types";

const DESCRIBE_TIMEOUT_MS = 10_000;

/** Statuses after which a Temporal run can no longer report a result. */
const ENDED = new Set(["COMPLETED", "FAILED", "CANCELLED", "TERMINATED", "TIMED_OUT"]);

type RunStatusClient = {
  getHandle(workflowId: string): { describe(): Promise<{ status: { name: string } }> };
  withDeadline<R>(deadline: number, call: () => Promise<R>): Promise<R>;
};

/**
 * Asks every engine a verification run may be on. A run counts as ended only
 * when each of them says so; an engine that cannot answer throws, and the
 * change is left for the next pass.
 */
export function createRigVerificationRunInspector(input: {
  temporal: RunStatusClient | null;
  /** The Postgres engine's latest run, or null when it has none. */
  postgresRun: (workflowId: string) => Promise<string | null>;
}): InspectRigVerificationRun {
  const { temporal, postgresRun } = input;
  return async (workflowId) => {
    const postgres = await postgresRun(workflowId);
    if (postgres !== null && !ENDED.has(postgres)) return "running";
    if (temporal && !(await temporalRunEnded(temporal, workflowId))) return "running";
    return "ended";
  };
}

async function temporalRunEnded(client: RunStatusClient, workflowId: string): Promise<boolean> {
  try {
    const { status } = await client.withDeadline(Date.now() + DESCRIBE_TIMEOUT_MS, () =>
      client.getHandle(workflowId).describe(),
    );
    return ENDED.has(status.name);
  } catch (error) {
    if (error instanceof WorkflowNotFoundError) return true;
    throw error;
  }
}
