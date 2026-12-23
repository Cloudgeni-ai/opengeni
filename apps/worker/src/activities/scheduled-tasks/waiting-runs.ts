import { replaceWaitingScheduledRuns } from "@opengeni/core";
import type { ControlActivityServices } from "../types";

/**
 * Let a schedule's new occurrence replace its older runs that still wait for
 * model or sandbox capacity. Best effort: when it fails, those runs keep
 * waiting and the new occurrence goes on as usual. Must run outside any
 * transaction, since it takes the workspace control lock.
 */
export async function replaceSchedulesWaitingRuns(
  services: Pick<ControlActivityServices, "db" | "bus" | "observability" | "wakeSessionWorkflow">,
  input: { workspaceId: string; taskId: string; newerRunId: string },
): Promise<void> {
  const { db, bus, observability, wakeSessionWorkflow } = services;
  const warn = (runId: string | null, error: unknown) =>
    observability.warn("Replacing a schedule's waiting run failed; it keeps waiting", {
      ...input,
      runId,
      error: error instanceof Error ? error.message : String(error),
    });
  try {
    await replaceWaitingScheduledRuns(
      {
        db,
        bus,
        workflowClient: {
          // Committed wakes are drained from their durable outbox.
          requestSessionWorkflowWakeDispatch: async () => undefined,
          wakeSessionWorkflow: async (wake) => {
            if (wakeSessionWorkflow) await wakeSessionWorkflow(wake);
          },
        },
        schedulePromptPostCommit: (task) => {
          void task().catch(() => undefined);
        },
      },
      input,
      warn,
    );
  } catch (error) {
    warn(null, error);
  }
}
