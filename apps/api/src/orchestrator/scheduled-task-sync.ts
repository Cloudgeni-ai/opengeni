import type { ScheduledTask } from "@opengeni/contracts";
import type { OrchestratorEngines } from "@opengeni/config";
import { appliedScheduleOf, ScheduledTaskScheduleUnavailableError } from "@opengeni/core";
import {
  applyScheduledTaskSchedule,
  type ScheduledFireJobs,
} from "@opengeni/core/orchestrator-schedules";
import { getScheduledTaskIncludingDeleted, withWorkspaceRls, type Database } from "@opengeni/db";
import {
  databaseClockMs,
  deleteScheduledTaskOrchestration,
  lockScheduledTaskOrchestration,
  saveScheduledTaskOrchestration,
  scheduledTaskOrchestrationGrantProbe,
  type ScheduledTaskOrchestrationGrantProbe,
  type ScheduledTaskOrchestrationBackend,
} from "@opengeni/db/orchestrator-schedules";
import { isTemporalUnavailableError } from "../temporal-schedule-sync";
import { ScheduledTaskOrchestrationUnavailableError } from "./scheduled-task-errors";
import {
  lockScheduledTaskScheduleWriter,
  moveScheduledTaskSchedule,
  type ScheduledTaskHandoverContext,
} from "./scheduled-task-handover";
import type { ScheduledTaskTemporalPort } from "./scheduled-task-temporal-port";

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
 *
 * A schedule only goes to an engine that can fire it. While the tick's claim
 * routine is withheld from this role (migration 1875; the grant migration
 * follows in the next release), schedules stay on, or go back to, Temporal
 * when it runs. Without Temporal an active schedule is refused with
 * ScheduledTaskOrchestrationUnavailableError; paused, manual and deleted
 * tasks still save. The grant is checked again periodically, so the grant
 * migration takes effect without a restart.
 */
export type ScheduledTaskSynchronizer = {
  sync(
    task: Pick<ScheduledTask, "id" | "workspaceId" | "temporalScheduleId">,
    onFailure?: (tx: Database, error: unknown) => Promise<Error | null>,
  ): Promise<void>;
  remove(temporalScheduleId: string): Promise<void>;
};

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
  /** Null when this process runs no Temporal engine (Postgres-only). */
  temporal: ScheduledTaskTemporalPort | null;
  logger?: ScheduledTaskHandoverContext["logger"];
  /** Whether the tick may claim fires; defaults to a periodically rechecked probe. */
  grants?: ScheduledTaskOrchestrationGrantProbe;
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
  const grants = input.grants ?? scheduledTaskOrchestrationGrantProbe(input.db);
  const asSchedulerError = (error: unknown) =>
    error instanceof ScheduledTaskHandoverPendingError || isTemporalUnavailableError(error)
      ? new ScheduledTaskScheduleUnavailableError(error)
      : error;

  return {
    async sync(task, onFailure) {
      let moveError: unknown = null;
      // Postgres takes a schedule only when its tick can fire it. A failed
      // check reaches onFailure like any other sync failure. With Temporal
      // the primary (rollback) every schedule goes to Temporal anyway.
      let granted = input.primary === "temporal";
      if (!granted) {
        try {
          granted = await grants.granted();
        } catch (error) {
          moveError = error;
        }
      }
      const target: ScheduledTaskOrchestrationBackend =
        input.primary === "postgres" && !granted && temporal ? "temporal" : input.primary;
      if (moveError === null && (granted || target === "temporal")) {
        try {
          await moveScheduledTaskSchedule(context, task, target);
        } catch (error) {
          moveError = error;
        }
      }
      const result = await input.db.transaction(async (tx) => {
        await lockScheduledTaskScheduleWriter(tx, task.temporalScheduleId);
        try {
          if (moveError !== null) throw moveError;
          // A savepoint, so a failed apply leaves the compensation a clean transaction.
          await tx.transaction(async (savepoint) =>
            withWorkspaceRls(savepoint, task.workspaceId, (scoped) => apply(scoped, task, granted)),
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
    async remove(temporalScheduleId) {
      // The Postgres row of a deleted task goes with its sync or with the
      // tick (and with the task row itself); only a Temporal Schedule needs
      // removing by id.
      if (!temporal) return;
      await input.db.transaction(async (tx) => {
        await lockScheduledTaskScheduleWriter(tx, temporalScheduleId);
        await temporal.remove(temporalScheduleId);
      });
    },
  };

  async function apply(
    tx: Database,
    task: Pick<ScheduledTask, "id" | "workspaceId" | "temporalScheduleId">,
    granted: boolean,
  ): Promise<void> {
    const current = await getScheduledTaskIncludingDeleted(tx, task.workspaceId, task.id);
    if (current && current.temporalScheduleId !== task.temporalScheduleId) {
      throw new Error("Scheduled task Temporal identity changed");
    }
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
        if (!live) {
          if (row) await deleteScheduledTaskOrchestration(tx, task.id);
          return;
        }
        if (!granted) {
          // Postgres-only and the tick may not claim yet. A paused task
          // fires nothing; the handover sweep moves it once granted.
          if (live.status === "paused") return;
          throw new ScheduledTaskOrchestrationUnavailableError(task.id);
        }
        throw new Error("The Temporal engine owns this schedule but does not run here");
      }
      await temporal.withDeadline(Date.now() + WRITE_TIMEOUT_MS, async () => {
        if (!live) {
          await temporal.remove(task.temporalScheduleId);
          return;
        }
        const { deletedAt: _deletedAt, ...latest } = live;
        await temporal.upsert(latest);
      });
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
    if (!granted && !temporal && live.status !== "paused") {
      // Postgres-only and the tick may not claim yet: nothing would fire it.
      throw new ScheduledTaskOrchestrationUnavailableError(task.id);
    }
    const { deletedAt: _deletedAt, ...latest } = live;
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
      nowMs: await databaseClockMs(tx),
    });
    // Removing the Temporal Schedule above finished a pending deletion step.
    await saveScheduledTaskOrchestration(tx, {
      ...applied.row,
      handover: temporal ? null : (row?.handover ?? null),
    });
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
  logger?: ScheduledTaskHandoverContext["logger"];
  /** Whether the tick may claim fires; defaults to a periodically rechecked probe. */
  grants?: ScheduledTaskOrchestrationGrantProbe;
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
    temporal,
    ...(input.logger ? { logger: input.logger } : {}),
    ...(input.grants ? { grants: input.grants } : {}),
  });
}
