import type { OrchestratorEngines, Settings } from "@opengeni/config";
import { ORCHESTRATOR_WORKFLOWS } from "@opengeni/core";
import type { Database } from "@opengeni/db";
import { ORCHESTRATOR_JOB_QUEUES } from "@opengeni/orchestrator/jobs";
import type { AttributeValue, Attributes, Observability } from "@opengeni/observability";
import type { DocumentServices } from "@opengeni/documents";
import { nudgeScheduledTaskFire } from "@opengeni/orchestrator/schedules";
import { startInternalMaintenanceCadences, type WorkflowStarter } from "../../internal-maintenance";
import { createWorkerWorkflowStarts } from "../../workflow-starts";
import type { ScheduledTaskTickHandle } from "@opengeni/orchestrator/schedules";
import type { JobActivities } from "@opengeni/orchestrator/jobs";
import {
  startOrchestratorStuckWorkChecker,
  type OrchestratorStuckWorkChecker,
} from "@opengeni/orchestrator";
import { jobStepDefinition } from "./definitions";
import {
  openPostgresJobsRuntime,
  type PostgresJobsRuntime,
  type PostgresJobsRuntimeOptions,
} from "@opengeni/orchestrator/jobs";

/**
 * Deployment-wide maintenance that ran on Temporal Schedules (interval,
 * overlap SKIP, catch-up 1 minute). On the Postgres orchestrator they are
 * DBOS cron schedules on UTC wall time, which matches Temporal's
 * epoch-aligned intervals for these periods. Each tick starts the workflow
 * with the schedule id as its workflow id, so a tick while the previous run
 * is still going is skipped. The ids equal the Temporal Schedule ids in
 * apps/worker/src/index.ts.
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

export type PostgresWorkerJobs = {
  runtime: PostgresJobsRuntime;
  /** Whether new jobs go to the Postgres engine (it is the primary). */
  primary: boolean;
  /** The worker's non-session starts on the job engine; use them when `primary`. */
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
  /** This process in orchestrator_processes: the DBOS executor id. */
  process?: PostgresJobsRuntimeOptions["process"];
  runtime?: Partial<
    Pick<
      PostgresJobsRuntimeOptions,
      "concurrency" | "pollMs" | "shutdownGraceMs" | "onWorkflowDone" | "process" | "poolMax"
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
    workflows: ORCHESTRATOR_WORKFLOWS,
    definitions: jobStepDefinition,
    log,
    ...(input.process ? { process: input.process } : {}),
    ...input.runtime,
    onWorkflowDone: async (data, outcome) => {
      // A buffered (BUFFER_ONE) user schedule fire starts once this one ends.
      if (data.workflowType === "scheduledTaskFireWorkflow") {
        const fire = data.input as { accountId?: string; workspaceId?: string; taskId?: string };
        if (fire?.accountId && fire.workspaceId && fire.taskId) {
          const buffered = await nudgeScheduledTaskFire(input.db, {
            accountId: fire.accountId,
            workspaceId: fire.workspaceId,
            taskId: fire.taskId,
          });
          // The buffered fire is due now: tick at once rather than at the next interval.
          if (buffered) tick?.wake();
        }
      }
      await onWorkflowDone?.(data, outcome);
    },
  });
  const primary = input.engines.primary === "postgres";
  let tick: ScheduledTaskTickHandle | undefined;
  let stuck: OrchestratorStuckWorkChecker | undefined;
  return {
    runtime,
    primary,
    starts: createWorkerWorkflowStarts(input.settings, runtime.workflow as never),
    run: async (activities) => {
      await runtime.runLanes(activities);
      if (input.role !== "control" || tick) return;
      const { startScheduledTaskTick } = await import("@opengeni/orchestrator/schedules");
      tick = startScheduledTaskTick({
        db: input.db,
        jobs: runtime.jobs,
        logger: scheduleLogger(log),
      });
      // The stuck-work safety net for user schedules and job workflow runs
      // (docs/postgres-orchestrator.md §5): control workers of this engine only.
      stuck = startOrchestratorStuckWorkChecker({
        db: input.db,
        observability: log,
        schedules: { wakeTick: () => tick?.wake() },
        jobs: {
          queues: Object.values(ORCHESTRATOR_JOB_QUEUES),
          recover: () => runtime.recoverDeadExecutors(),
        },
      });
    },
    startInternalSchedules: async ({ observability, documentServices }) => {
      if (!primary) {
        await runtime.removeCrons(POSTGRES_INTERNAL_JOB_SCHEDULES.map((cron) => cron.scheduleId));
        return { close: async () => undefined };
      }
      await runtime.applyCrons(POSTGRES_INTERNAL_JOB_SCHEDULES);
      return await startInternalMaintenanceCadences({
        settings: input.settings,
        observability,
        db: input.db,
        ...(documentServices ? { documentServices } : {}),
        workflow: runtime.workflow as unknown as WorkflowStarter,
      });
    },
    close: async () => {
      await stuck?.close();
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
