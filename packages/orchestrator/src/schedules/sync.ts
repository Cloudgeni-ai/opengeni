import type { ScheduledTask } from "@opengeni/contracts";
import type { OrchestratorEngines } from "@opengeni/config";
import { appliedScheduleOf } from "./state";
import { applyScheduledTaskSchedule, type ScheduledFireJobs } from "./fires";
import {
  getScheduledTaskWithClockIncludingDeleted,
  withWorkspaceRls,
  WorkspaceNotFoundError,
  type Database,
} from "@opengeni/db";
import {
  databaseClockMs,
  deleteScheduledTaskOrchestration,
  lockScheduledTaskOrchestration,
  saveScheduledTaskOrchestration,
  scheduledTaskIdForSchedule,
  type ScheduledTaskOrchestrationBackend,
} from "../sql/schedules";
import {
  forgetRemovedScheduledTask,
  lockScheduledTaskScheduleWriter,
  moveScheduledTaskSchedule,
  recordScheduleSpecCurrent,
  type ScheduledTaskHandoverContext,
} from "./handover";
import type { ScheduledTaskTemporalPort } from "./temporal-port";

/**
 * The API's scheduled-task schedule synchronizer when the Postgres
 * orchestrator runs (docs/postgres-orchestrator.md §2.4, §3). Same shape as
 * createTemporalScheduleSynchronizer (`sync`, `remove`), so the workflow
 * client's `syncScheduledTask` / `deleteScheduledTaskSchedule` and the
 * lifecycle and cleanup pumps behind them keep working unchanged.
 *
 * `sync` first moves the task to the primary backend when another one owns
 * it (each handover step commits on its own), then, under the task's
 * schedule writer lock, applies the task to its owner: the Temporal Schedule
 * upsert/remove the Temporal synchronizer does, or the Postgres row
 * (process due fires under the old schedule, apply the update, drain).
 * A Temporal-primary sync does not move a Postgres-owned task while a
 * Postgres-primary API has precedence (checked under the writer lock, see
 * postgresPrimaryHasPrecedence): the edit goes to the Postgres row.
 */
export type ScheduledTaskSynchronizer = {
  sync(
    task: Pick<ScheduledTask, "id" | "workspaceId" | "temporalScheduleId">,
    onFailure?: (tx: Database, error: unknown) => Promise<Error | null>,
  ): Promise<void>;
  /**
   * Remove a deleted task's schedule. With `task` (the cleanup claim's
   * workspace, and its task id when the claim has one) the Postgres
   * orchestrator also deletes the task's orchestration row once the task is
   * tombstoned or gone; a paused task, a finished run-once task or one past
   * its end has no next fire, so no tick would ever reach it.
   */
  remove(temporalScheduleId: string, task?: ScheduledTaskRemoval): Promise<void>;
};

export type ScheduledTaskRemoval = { workspaceId: string; taskId?: string | null };

/** A handover step is unfinished, so the schedule cannot be written right now. */
export class ScheduledTaskHandoverPendingError extends Error {
  constructor(readonly taskId: string) {
    super("The scheduled task's schedule is being moved between orchestrators; retry shortly");
    this.name = "ScheduledTaskHandoverPendingError";
  }
}

const WRITE_TIMEOUT_MS = 5_000;

export function createOrchestratedScheduleSynchronizer(input: {
  db: Database;
  jobs: ScheduledFireJobs;
  primary: ScheduledTaskOrchestrationBackend;
  /** The primary for one workspace (per-workspace selection, §3.1); defaults to `primary`. */
  primaryFor?: (workspaceId: string) => ScheduledTaskOrchestrationBackend;
  /** Null when this process runs no Temporal engine (Postgres-only). */
  temporal: ScheduledTaskTemporalPort | null;
  logger?: ScheduledTaskHandoverContext["logger"];
  /**
   * The error a failed write reports to the scheduler (for example "schedule
   * unavailable" for a pending handover or an unreachable Temporal).
   */
  schedulerError?: (error: unknown) => unknown;
}): ScheduledTaskSynchronizer {
  if (input.primary === "temporal" && !input.temporal) {
    throw new Error("A Temporal-primary schedule synchronizer needs the Temporal engine");
  }
  const context: ScheduledTaskHandoverContext = {
    db: input.db,
    jobs: input.jobs,
    temporal: input.temporal,
    ...(input.logger ? { logger: input.logger } : {}),
  };
  const temporal = input.temporal;
  const asSchedulerError = input.schedulerError ?? ((error: unknown) => error);

  return {
    async sync(task, onFailure) {
      let moveError: unknown = null;
      try {
        await moveScheduledTaskSchedule(
          context,
          task,
          input.primaryFor?.(task.workspaceId) ?? input.primary,
        );
      } catch (error) {
        moveError = error;
      }
      const result = await input.db.transaction(async (tx) => {
        await lockScheduledTaskScheduleWriter(tx, task.temporalScheduleId);
        try {
          if (moveError !== null) throw moveError;
          // A savepoint, so a failed apply leaves the compensation a clean transaction.
          await tx.transaction(async (savepoint) =>
            withWorkspaceRls(savepoint, task.workspaceId, (scoped) => apply(scoped, task)),
          );
          return { ok: true as const };
        } catch (error) {
          const failure = asSchedulerError(error);
          return { ok: false as const, error: onFailure ? await onFailure(tx, failure) : failure };
        }
      });
      // Throw after commit, as the Temporal synchronizer does.
      if (!result.ok && result.error !== null) throw result.error;
    },
    async remove(temporalScheduleId, task) {
      if (!temporal && !task) return;
      await input.db.transaction(async (tx) => {
        await lockScheduledTaskScheduleWriter(tx, temporalScheduleId);
        if (temporal) await temporal.remove(temporalScheduleId);
        if (!task) return;
        // A deleted workspace took its task's orchestration rows with it: done.
        await withWorkspaceRls(tx, task.workspaceId, async (scoped) => {
          const taskId =
            task.taskId ??
            (await scheduledTaskIdForSchedule(scoped, task.workspaceId, temporalScheduleId));
          if (taskId) await forgetRemovedScheduledTask(scoped, taskId, temporalScheduleId);
        }).catch((error: unknown) => {
          if (!(error instanceof WorkspaceNotFoundError)) throw error;
        });
      });
    },
  };

  async function apply(
    tx: Database,
    task: Pick<ScheduledTask, "id" | "workspaceId" | "temporalScheduleId">,
  ): Promise<void> {
    // The task and its clock revision in one snapshot, so the schedule
    // applied below carries the revision of that schedule, not of an edit
    // that commits in between.
    const current = await getScheduledTaskWithClockIncludingDeleted(tx, task.workspaceId, task.id);
    if (current && current.temporalScheduleId !== task.temporalScheduleId) {
      throw new Error("Scheduled task Temporal identity changed");
    }
    const clockRevision = current?.clockRevision ?? 0;
    const row = await lockScheduledTaskOrchestration(tx, task.id);
    if (
      row?.handover &&
      !(row.handover.direction === "to_postgres" && row.handover.phase === "deleting")
    ) {
      // Paused for a move, or re-created without its backfill yet.
      throw new ScheduledTaskHandoverPendingError(task.id);
    }
    const live =
      current && current.deletedAt === null && current.schedule.type !== "manual" ? current : null;
    if ((row?.backend ?? "temporal") === "temporal") {
      if (!temporal) {
        // Nothing to fire and no Temporal Schedule this process could reach.
        if (!live) {
          if (row) await deleteScheduledTaskOrchestration(tx, task.id);
          return;
        }
        throw new Error("The Temporal engine owns this schedule but does not run here");
      }
      // The Temporal schedule's fires carry the task's clock revision, so a
      // fire of a spec written before a later timing edit is fenced off.
      await temporal.withDeadline(Date.now() + WRITE_TIMEOUT_MS, async () => {
        if (!live) {
          await temporal.remove(task.temporalScheduleId);
          return;
        }
        const { deletedAt: _deletedAt, clockRevision: _clockRevision, ...latest } = live;
        await temporal.upsert(latest, clockRevision);
      });
      if (live) await recordScheduleSpecCurrent(tx, live, clockRevision);
      if (!live && row) await deleteScheduledTaskOrchestration(tx, task.id);
      return;
    }
    // Postgres owns it. A Temporal Schedule left over from a replica that
    // did not route yet would fire too (its runs share the producer key, so
    // a nominal time still yields one run); remove it.
    if (temporal) await temporal.remove(task.temporalScheduleId);
    if (!live) {
      if (row) await deleteScheduledTaskOrchestration(tx, task.id);
      return;
    }
    const { deletedAt: _deletedAt, clockRevision: _clockRevision, ...latest } = live;
    const applied = await applyScheduledTaskSchedule({
      tx,
      jobs: input.jobs,
      identity: {
        taskId: latest.id,
        accountId: latest.accountId,
        workspaceId: latest.workspaceId,
        temporalScheduleId: latest.temporalScheduleId,
      },
      row,
      applied: appliedScheduleOf(latest),
      clockRevision,
      nowMs: await databaseClockMs(tx),
    });
    // Removing the Temporal Schedule above finished a pending deletion step.
    await saveScheduledTaskOrchestration(tx, {
      ...applied.row,
      handover: temporal ? null : (row?.handover ?? null),
    });
    await recordScheduleSpecCurrent(tx, latest, clockRevision);
  }
}

/**
 * The synchronizer the API workflow client composes. With only the Temporal
 * engine it returns `temporalSynchronizer` itself, so a default install runs
 * exactly the pre-orchestrator code. `engines.postgres` must already include
 * the cutover marker (postgres || postgresDrainNeedsMarker && marker).
 */
export function createScheduledTaskSynchronizer<T extends ScheduledTaskSynchronizer>(input: {
  engines: Pick<OrchestratorEngines, "primary" | "temporal" | "postgres">;
  temporalSynchronizer: T;
  db: Database;
  /** Required when engines.postgres. */
  jobs?: ScheduledFireJobs;
  /** Required when engines.temporal and engines.postgres. */
  temporal?: ScheduledTaskTemporalPort | null;
  /** The primary for one workspace (§3.1); defaults to `engines.primary`. */
  primaryFor?: (workspaceId: string) => ScheduledTaskOrchestrationBackend;
  logger?: ScheduledTaskHandoverContext["logger"];
  schedulerError?: (error: unknown) => unknown;
}): T | ScheduledTaskSynchronizer {
  if (!input.engines.postgres) return input.temporalSynchronizer;
  if (!input.jobs)
    throw new Error("The Postgres orchestrator's schedule synchronizer needs its job queue");
  const temporal = input.engines.temporal ? (input.temporal ?? null) : null;
  if (input.engines.temporal && !temporal) {
    throw new Error("Transitional schedule synchronization needs the Temporal schedule port");
  }
  return createOrchestratedScheduleSynchronizer({
    db: input.db,
    jobs: input.jobs,
    primary: input.engines.primary,
    ...(input.primaryFor ? { primaryFor: input.primaryFor } : {}),
    temporal,
    ...(input.logger ? { logger: input.logger } : {}),
    ...(input.schedulerError ? { schedulerError: input.schedulerError } : {}),
  });
}
