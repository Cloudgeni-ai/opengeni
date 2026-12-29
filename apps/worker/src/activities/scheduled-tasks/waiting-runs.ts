import { acceptInPlaceOfWaitingScheduledRun, replaceWaitingScheduledRuns } from "@opengeni/core";
import {
  type Database,
  listReplaceableWaitingScheduledRuns,
  type NewerScheduledOccurrence,
  type ReplaceableWaitingScheduledRun,
} from "@opengeni/db";
import type { ControlActivityServices } from "../types";

// A schedule's new occurrence replaces its older runs that still wait for model
// or sandbox capacity. All of it is best effort: when it fails, those runs keep
// waiting and the new occurrence goes on as usual. Must run outside any
// transaction, since a replacement takes the workspace control lock.

type Services = Pick<
  ControlActivityServices,
  "db" | "bus" | "observability" | "wakeSessionWorkflow"
>;

const commandDeps = ({ db, bus, wakeSessionWorkflow }: Services) => ({
  db,
  bus,
  workflowClient: {
    // Committed wakes are drained from their durable outbox.
    requestSessionWorkflowWakeDispatch: async () => undefined,
    wakeSessionWorkflow: async (
      wake: Parameters<NonNullable<Services["wakeSessionWorkflow"]>>[0],
    ) => {
      if (wakeSessionWorkflow) await wakeSessionWorkflow(wake);
    },
  },
  schedulePromptPostCommit: (task: () => Promise<void>) => {
    void task().catch(() => undefined);
  },
});

const warnKeepsWaiting =
  ({ observability }: Pick<Services, "observability">, newer: NewerScheduledOccurrence) =>
  (runId: string | null, error: unknown) =>
    observability.warn("Replacing a schedule's waiting run failed; it keeps waiting", {
      workspaceId: newer.workspaceId,
      taskId: newer.taskId,
      newerRunId: newer.newerRunId,
      runId,
      error: error instanceof Error ? error.message : String(error),
    });

/** Replace every older waiting run, once the new occurrence has its place. */
export async function replaceSchedulesWaitingRuns(
  services: Services,
  newer: NewerScheduledOccurrence,
): Promise<void> {
  const warn = warnKeepsWaiting(services, newer);
  try {
    await replaceWaitingScheduledRuns(commandDeps(services), newer, warn);
  } catch (error) {
    warn(null, error);
  }
}

/** The older runs that only wait for capacity, newest first. */
export async function schedulesWaitingRuns(
  services: Services,
  newer: NewerScheduledOccurrence,
): Promise<ReplaceableWaitingScheduledRun[]> {
  try {
    return await listReplaceableWaitingScheduledRuns(services.db, newer);
  } catch (error) {
    warnKeepsWaiting(services, newer)(null, error);
    return [];
  }
}

/**
 * Replace `waiting` and accept the new occurrence in one transaction. Null: the
 * older run was not replaced, and nothing `accept` did was kept.
 */
export async function acceptInPlaceOfWaitingRun<T>(
  services: Services,
  waiting: ReplaceableWaitingScheduledRun,
  accept: (tx: Database) => Promise<T | null>,
): Promise<T | null> {
  return await acceptInPlaceOfWaitingScheduledRun(
    commandDeps(services),
    waiting,
    accept,
    warnKeepsWaiting(services, waiting),
  );
}
