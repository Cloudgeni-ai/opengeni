import {
  resolveOrchestratorEngines,
  type OrchestratorEngines,
  type Settings,
} from "@opengeni/config";
import type { ScheduledTask } from "@opengeni/contracts";
import type { Database } from "@opengeni/db";
import type { OrchestratorJobs } from "@opengeni/db/orchestrator-jobs";
import type { ScheduleClient } from "@temporalio/client";
import type { SessionWorkflowClient } from "../app";
import type { ScheduledTaskSynchronizer } from "./scheduled-task-sync";
import type { ApiNonSessionWorkflowStarts } from "./workflow-starts";

/** The Temporal client's schedule writers, for the Postgres orchestrator's schedule handover. */
export type TemporalScheduleWriters = {
  /** Today's Temporal Schedule synchronizer. */
  synchronizer: ScheduledTaskSynchronizer;
  schedule: Pick<ScheduleClient, "getHandle">;
  withDeadline<T>(deadline: number, work: () => Promise<T>): Promise<T>;
  upsert(task: ScheduledTask): Promise<void>;
  remove(temporalScheduleId: string): Promise<void>;
};

/** What the API composes from its workflow engines (createTemporalWorkflowClient's shape). */
export type ApiWorkflowClient = Omit<ApiNonSessionWorkflowStarts, "client"> & {
  client: SessionWorkflowClient;
  /** Set by the Temporal client; the Postgres orchestrator's schedule handover uses it. */
  temporalSchedules?: TemporalScheduleWriters;
  close: () => Promise<void>;
};

type Logger = Pick<Console, "info" | "warn" | "error">;

/**
 * The API's workflow client for the configured engines
 * (docs/postgres-orchestrator.md §1, §2.3, §2.4, §3).
 *
 * - Temporal only (the default): exactly `createTemporal()`; nothing of the
 *   Postgres orchestrator is imported or opened.
 * - Postgres primary: new non-session work starts as pg-boss jobs through a
 *   send-only pg-boss on the API's own pool; the Temporal engine, when it is
 *   still configured, keeps serving what it owns (drain).
 * - Temporal primary with the Postgres engine draining (rollback): starts
 *   stay on Temporal.
 * - Whenever the Postgres engine is active, user schedules go through the
 *   orchestrated synchronizer (it moves each task to the primary) and a
 *   handover sweep moves the tasks no sync touches.
 *
 * Session methods (signals, wakes) come from `sessionClient` when the session
 * coordinator supplies them, otherwise from the Temporal client.
 */
export async function createOrchestratorWorkflowClient(input: {
  settings: Settings;
  db: Database;
  createTemporal: () => Promise<ApiWorkflowClient>;
  engines?: OrchestratorEngines;
  /** The session coordinator's session methods (Postgres engine), if any. */
  sessionClient?: (jobs: OrchestratorJobs) => Partial<SessionWorkflowClient>;
  logger?: Logger;
  /** Handover sweep cadence; 0 runs no sweep (tests). */
  handoverSweepIntervalMs?: number;
}): Promise<ApiWorkflowClient> {
  const engines = input.engines ?? resolveOrchestratorEngines(input.settings);
  if (engines.primary === "temporal" && !engines.postgres) return await input.createTemporal();
  const base = engines.temporal ? await input.createTemporal() : undefined;
  const closers: Array<() => Promise<void>> = [];
  const close = async () => {
    await Promise.allSettled(closers.splice(0).map((closeOne) => closeOne()));
  };
  if (base) closers.push(() => base.close());
  try {
    const primary = engines.primary === "postgres";
    if (!primary && !base)
      throw new Error("The Temporal engine is the primary but no Temporal host is configured");
    if (primary && !base && !input.sessionClient)
      throw new Error(
        "A Postgres-only API needs the session coordinator's client; set OPENGENI_TEMPORAL_HOST to drain Temporal or wire sessionClient",
      );
    const { openApiPostgresJobs } = await import("./postgres-jobs");
    const postgres = await openApiPostgresJobs({ settings: input.settings, db: input.db });
    closers.unshift(() => postgres.close());
    const schedules = await openOrchestratedSchedules({
      engines,
      db: input.db,
      jobs: postgres.jobs,
      temporal: base?.temporalSchedules,
      ...(input.logger ? { logger: input.logger } : {}),
      ...(input.handoverSweepIntervalMs !== undefined
        ? { sweepIntervalMs: input.handoverSweepIntervalMs }
        : {}),
    });
    closers.unshift(() => schedules.close());
    const sessionMethods = input.sessionClient?.(postgres.jobs) ?? {};
    const client = {
      ...base?.client,
      ...sessionMethods,
      ...(primary ? postgres.starts.client : {}),
      syncScheduledTask: async ({ task, onFailure }) =>
        await schedules.synchronizer.sync(task, onFailure),
      deleteScheduledTaskSchedule: async ({ temporalScheduleId }) =>
        await schedules.synchronizer.remove(temporalScheduleId),
      check: async () => {
        await Promise.all([base?.client.check?.(), postgres.check()]);
      },
    } as SessionWorkflowClient;
    const starts = primary ? postgres.starts : base!;
    return {
      client,
      documentIndexer: starts.documentIndexer,
      startScheduledTaskEventRun: starts.startScheduledTaskEventRun,
      startOrgAgentPublishMove: starts.startOrgAgentPublishMove,
      ...(base?.temporalSchedules ? { temporalSchedules: base.temporalSchedules } : {}),
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

/** The orchestrated schedule synchronizer and the handover sweep, loaded only with the Postgres engine. */
async function openOrchestratedSchedules(input: {
  engines: OrchestratorEngines;
  db: Database;
  jobs: OrchestratorJobs;
  temporal: TemporalScheduleWriters | undefined;
  logger?: Logger;
  sweepIntervalMs?: number;
}): Promise<{ synchronizer: ScheduledTaskSynchronizer; close: () => Promise<void> }> {
  const [{ createScheduledTaskSynchronizer }, { createTemporalSchedulePort }, handover] =
    await Promise.all([
      import("./scheduled-task-sync"),
      import("./scheduled-task-temporal-port"),
      import("./scheduled-task-handover"),
    ]);
  const port =
    input.engines.temporal && input.temporal ? createTemporalSchedulePort(input.temporal) : null;
  const synchronizer = createScheduledTaskSynchronizer({
    engines: input.engines,
    temporalSynchronizer: input.temporal?.synchronizer ?? unavailableTemporalSynchronizer,
    db: input.db,
    jobs: input.jobs,
    temporal: port,
    ...(input.logger ? { logger: input.logger } : {}),
  });
  const sweep =
    input.sweepIntervalMs === 0
      ? undefined
      : handover.startScheduledTaskHandoverSweep({
          db: input.db,
          jobs: input.jobs,
          temporal: port,
          primary: input.engines.primary,
          ...(input.logger ? { logger: input.logger } : {}),
          ...(input.sweepIntervalMs !== undefined ? { intervalMs: input.sweepIntervalMs } : {}),
        });
  return { synchronizer, close: async () => await sweep?.close() };
}

const unavailableTemporalSynchronizer: ScheduledTaskSynchronizer = {
  sync: async () => {
    throw new Error("No Temporal engine is configured for this schedule");
  },
  remove: async () => undefined,
};
