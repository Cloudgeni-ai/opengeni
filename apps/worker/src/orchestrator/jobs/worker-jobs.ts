import type { OrchestratorEngines, Settings } from "@opengeni/config";
import type { Database } from "@opengeni/db";
import {
  ORCHESTRATOR_JOB_QUEUES,
  ORCHESTRATOR_STEP_POLICIES,
  orchestratorStepJobOptions,
  orchestratorWorkflowEntry,
  type OrchestratorJobData,
  type PgBoss,
} from "@opengeni/db/orchestrator-jobs";
import type { Observability } from "@opengeni/observability";
import type { DocumentServices } from "@opengeni/documents";
import { startInternalMaintenanceCadences, type WorkflowStarter } from "../../internal-maintenance";
import { createWorkerWorkflowStarts } from "../../workflow-starts";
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
  /** Start taking jobs. */
  run(activities: JobActivities): void;
  /**
   * Control worker that owns the internal schedules: crons and the
   * work-checked cadences on the Postgres engine when it is the primary,
   * otherwise remove the crons so the engine only drains.
   */
  startInternalSchedules(input: {
    observability: Observability;
    documentServices?: DocumentServices;
  }): Promise<{ close: () => Promise<void> }>;
  close(): Promise<void>;
};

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
  const runtime = await openPostgresJobsRuntime({
    settings: input.settings,
    db: input.db,
    role: input.role,
    log: input.observability,
    ...input.runtime,
  });
  const primary = input.engines.primary === "postgres";
  return {
    runtime,
    primary,
    starts: createWorkerWorkflowStarts(input.settings, runtime.workflow as never),
    run: (activities) => runtime.runLanes(activities),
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
    close: async () => await runtime.close(),
  };
}

/** Policies are part of the cron rows; exported for tests. */
export const POSTGRES_INTERNAL_SCHEDULE_POLICIES = {
  fileUploadReaperWorkflow: ORCHESTRATOR_STEP_POLICIES.fileUploadSweep,
  sessionStorageMaintenanceWorkflow: ORCHESTRATOR_STEP_POLICIES.maintainSessionStorage,
};
