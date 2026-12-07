import type { OrchestratorEngines, Settings } from "@opengeni/config";
import type { Database } from "@opengeni/db";
import {
  ORCHESTRATOR_JOB_QUEUES,
  orchestratorStepJobOptions,
  orchestratorWorkflowEntry,
  type OrchestratorJobData,
  type PgBoss,
} from "@opengeni/db/orchestrator-jobs";
import type { AttributeValue, Attributes, Observability } from "@opengeni/observability";
import type { DocumentServices } from "@opengeni/documents";
import { nudgeScheduledTaskFire } from "@opengeni/db/orchestrator-schedules";
import { startInternalMaintenanceCadences, type WorkflowStarter } from "../../internal-maintenance";
import { createWorkerWorkflowStarts } from "../../workflow-starts";
import type { ScheduledTaskTickHandle } from "../schedules";
import type { JobActivities } from "./definitions";
import {
  openPostgresJobsRuntime,
  type PostgresJobsRuntime,
  type PostgresJobsRuntimeOptions,
} from "./runtime";

/**
 * Deployment-wide maintenance that ran on Temporal Schedules (interval,
 * overlap SKIP, catch-up 1 minute). On the Postgres orchestrator they are
 * pg-boss cron schedules on UTC wall time, which matches Temporal's
 * epoch-aligned intervals for these periods. The job's singleton key is the
 * schedule id, so a tick while the previous run is still going is skipped.
 * The ids equal the Temporal Schedule ids in apps/worker/src/index.ts.
 */
export const POSTGRES_INTERNAL_JOB_SCHEDULES = [
  {
    scheduleId: "opengeni-file-upload-reaper",
    workflowType: "fileUploadReaperWorkflow",
    periodMs: 15 * 60 * 1_000,
    cron: "*/15 * * * *",
  },
  {
    scheduleId: "opengeni-session-storage-maintenance",
    workflowType: "sessionStorageMaintenanceWorkflow",
    periodMs: 5 * 60 * 1_000,
    cron: "*/5 * * * *",
  },
] as const;

/** Register the internal maintenance crons (idempotent: schedule() upserts by queue and key). */
export async function registerPostgresInternalSchedules(boss: PgBoss): Promise<void> {
  for (const schedule of POSTGRES_INTERNAL_JOB_SCHEDULES) {
    const entry = orchestratorWorkflowEntry(schedule.workflowType);
    const data: Omit<OrchestratorJobData, "runId"> = {
      workflowType: schedule.workflowType,
      workflowId: schedule.scheduleId,
      step: entry.firstStep,
      input: null,
      policy: entry.policy,
    };
    await boss.schedule(ORCHESTRATOR_JOB_QUEUES[entry.lane], schedule.cron, data, {
      key: schedule.scheduleId,
      tz: "UTC",
      singletonKey: schedule.scheduleId,
      ...orchestratorStepJobOptions(entry.policy, entry.extraAttempts ?? 0),
    } as never);
  }
}

/** Remove the internal crons (Temporal is the primary again); in-flight runs finish. */
export async function unregisterPostgresInternalSchedules(boss: PgBoss): Promise<void> {
  for (const schedule of POSTGRES_INTERNAL_JOB_SCHEDULES) {
    const entry = orchestratorWorkflowEntry(schedule.workflowType);
    await boss.unschedule(ORCHESTRATOR_JOB_QUEUES[entry.lane], schedule.scheduleId);
  }
}

export type PostgresWorkerJobs = {
  runtime: PostgresJobsRuntime;
  /** Whether new jobs go to the Postgres engine (it is the primary). */
  primary: boolean;
  /** The worker's non-session starts on pg-boss; use them when `primary`. */
  starts: ReturnType<typeof createWorkerWorkflowStarts>;
  /**
   * Start taking jobs; control workers also start the user schedule tick
   * (docs/postgres-orchestrator.md §2.4), which fires Postgres-owned tasks
   * whether the engine is the primary or draining.
   */
  run(activities: JobActivities): Promise<void>;
  /**
   * Control worker that owns the internal schedules: crons and the
   * work-checked cadences on the Postgres engine when it is the primary,
   * otherwise remove the crons so the engine only drains.
   */
  startInternalSchedules(input: {
    observability: Observability;
    documentServices?: DocumentServices;
  }): Promise<{ close: () => Promise<void> }>;
  /**
   * Features this process runs degraded: the user schedule tick while its
   * database grant is withheld (control workers only). Readiness reports
   * them without failing.
   */
  degraded(): string[];
  close(): Promise<void>;
};

/** The gauge that reads 1 while the control worker's user schedule tick cannot claim fires. */
export const SCHEDULED_TASK_TICK_UNAVAILABLE_GAUGE =
  "opengeni_orchestrator_scheduled_task_tick_unavailable";

/**
 * The worker process's entry to the job engine. Returns undefined when this
 * process does not run the Postgres engine, so a default (Temporal-only)
 * install loads nothing and opens nothing. Import this module dynamically.
 */
export async function openPostgresWorkerJobs(input: {
  settings: Settings;
  engines: OrchestratorEngines;
  db: Database;
  role: "control" | "turn";
  observability: Observability;
  runtime?: Partial<
    Pick<
      PostgresJobsRuntimeOptions,
      "concurrency" | "idlePollMs" | "shutdownGraceMs" | "onWorkflowDone" | "boss"
    >
  >;
}): Promise<PostgresWorkerJobs | undefined> {
  if (!input.engines.postgres && input.engines.primary !== "postgres") return undefined;
  const log = input.observability;
  const onWorkflowDone = input.runtime?.onWorkflowDone;
  const runtime = await openPostgresJobsRuntime({
    settings: input.settings,
    db: input.db,
    role: input.role,
    log,
    ...input.runtime,
    onWorkflowDone: async (data, outcome) => {
      // A buffered (BUFFER_ONE) user schedule fire starts once this one ends.
      if (data.workflowType === "scheduledTaskFireWorkflow") {
        const fire = data.input as { accountId?: string; workspaceId?: string; taskId?: string };
        if (fire?.accountId && fire.workspaceId && fire.taskId) {
          await nudgeScheduledTaskFire(input.db, {
            accountId: fire.accountId,
            workspaceId: fire.workspaceId,
            taskId: fire.taskId,
          });
        }
      }
      await onWorkflowDone?.(data, outcome);
    },
  });
  const primary = input.engines.primary === "postgres";
  let tick: ScheduledTaskTickHandle | undefined;
  return {
    runtime,
    primary,
    starts: createWorkerWorkflowStarts(input.settings, runtime.workflow as never),
    run: async (activities) => {
      runtime.runLanes(activities);
      if (input.role !== "control" || tick) return;
      const { startScheduledTaskTick } = await import("../schedules");
      tick = startScheduledTaskTick({
        db: input.db,
        jobs: runtime.jobs,
        logger: scheduleLogger(log),
        temporalKeepsSchedules: input.engines.temporal,
        onAvailability: (available) => {
          try {
            log.setGauge({
              name: SCHEDULED_TASK_TICK_UNAVAILABLE_GAUGE,
              help: "1 while the Postgres orchestrator's scheduled-task tick may not claim fires (the scheduled-task grant migration is missing).",
              value: available ? 0 : 1,
            });
          } catch {
            // Metrics are best effort.
          }
        },
      });
    },
    degraded: () =>
      tick && !tick.available()
        ? [
            input.engines.temporal
              ? "scheduled_tasks: the Postgres engine cannot fire schedules until the scheduled-task grant migration runs; they stay on Temporal"
              : "scheduled_tasks: schedules cannot fire until the scheduled-task grant migration runs (upgrade Opengeni to the release that contains it)",
          ]
        : [],
    startInternalSchedules: async ({ observability, documentServices }) => {
      if (!primary) {
        await unregisterPostgresInternalSchedules(runtime.boss);
        return { close: async () => undefined };
      }
      await registerPostgresInternalSchedules(runtime.boss);
      return await startInternalMaintenanceCadences({
        settings: input.settings,
        observability,
        db: input.db,
        ...(documentServices ? { documentServices } : {}),
        workflow: runtime.workflow as unknown as WorkflowStarter,
      });
    },
    close: async () => {
      await tick?.close();
      await runtime.close();
    },
  };
}

function scheduleLogger(log: Observability) {
  const line =
    (level: "info" | "warn" | "error") =>
    (message?: unknown, ...rest: unknown[]) => {
      const [only] = rest;
      const attributes: Attributes = {};
      if (rest.length === 1 && only !== null && typeof only === "object" && !Array.isArray(only)) {
        for (const [key, value] of Object.entries(only))
          attributes[key] =
            value === null || ["string", "number", "boolean"].includes(typeof value)
              ? (value as AttributeValue)
              : String(value);
      } else if (rest.length > 0) {
        attributes.detail = rest.map(String).join(" ");
      }
      log[level](String(message), attributes);
    };
  return { info: line("info"), warn: line("warn"), error: line("error") };
}
