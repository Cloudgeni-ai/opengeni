import type { OrchestratorEngines, Settings } from "@opengeni/config";
import { ORCHESTRATOR_WORKFLOWS } from "@opengeni/core";
import type { Database } from "@opengeni/db";
import type { EventBus } from "@opengeni/events";
import {
  ORCHESTRATOR_JOB_QUEUES,
  orchestratorScopedWorkflowFacade,
  orchestratorStepJobOptions,
  orchestratorWorkflowEntry,
  type OrchestratorJobData,
  type PgBoss,
} from "@opengeni/orchestrator/jobs";
import type { AttributeValue, Attributes, Observability } from "@opengeni/observability";
import type { DocumentServices } from "@opengeni/documents";
import { nudgeScheduledTaskFire } from "@opengeni/orchestrator/schedules";
import { startInternalMaintenanceCadences, type WorkflowStarter } from "../../internal-maintenance";
import { createWorkerWorkflowStarts } from "../../workflow-starts";
import type { ScheduledTaskTickHandle } from "@opengeni/orchestrator/schedules";
import type { JobActivities } from "@opengeni/orchestrator/jobs";
import {
  orchestratorStartFence,
  startOrchestratorStuckWorkChecker,
  workspaceRoutedWorkflowStart,
  type OrchestratorBackend,
  type OrchestratorRoutedStarter,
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
    const entry = orchestratorWorkflowEntry(ORCHESTRATOR_WORKFLOWS, schedule.workflowType);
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
    const entry = orchestratorWorkflowEntry(ORCHESTRATOR_WORKFLOWS, schedule.workflowType);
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
   * With a Temporal primary: the starts routed by workspace
   * (workspaceRoutedWorkflowStart), when the worker gave a Temporal client.
   */
  workspaceStarts?: ReturnType<typeof createWorkerWorkflowStarts>;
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
    bus?: EventBus | undefined;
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
  notifications?: PostgresJobsRuntimeOptions["notifications"] | undefined;
  /** With a Temporal primary: route starts by workspace between it and the job engine. */
  routing?: {
    temporalWorkflow: OrchestratorRoutedStarter;
    primaryFor(workspaceId: string | null): OrchestratorBackend;
    /** Whether the workspace is listed (its route can change): its starts take the start fence. */
    listed(workspaceId: string): boolean;
  };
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
    workflows: ORCHESTRATOR_WORKFLOWS,
    definitions: jobStepDefinition,
    log,
    ...(input.notifications ? { notifications: input.notifications } : {}),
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
    ...(!primary && input.routing
      ? {
          workspaceStarts: createWorkerWorkflowStarts(input.settings, {
            start: workspaceRoutedWorkflowStart({
              primaryFor: input.routing.primaryFor,
              temporal: input.routing.temporalWorkflow,
              postgres: runtime.workflow,
              fence: orchestratorStartFence({
                db: input.db,
                listed: input.routing.listed,
                postgres: (tx) => orchestratorScopedWorkflowFacade(runtime.jobs, tx),
              }),
            }),
          } as never),
        }
      : {}),
    run: async (activities) => {
      runtime.runLanes(activities);
      if (input.role !== "control" || tick) return;
      const { startScheduledTaskTick } = await import("@opengeni/orchestrator/schedules");
      tick = startScheduledTaskTick({
        db: input.db,
        jobs: runtime.jobs,
        logger: scheduleLogger(log),
      });
      // The stuck-work safety net for user schedules and pg-boss jobs
      // (docs/postgres-orchestrator.md §5): control workers of this engine only.
      stuck = startOrchestratorStuckWorkChecker({
        db: input.db,
        observability: log,
        schedules: { wakeTick: () => tick?.wake() },
        jobs: {
          queues: Object.values(ORCHESTRATOR_JOB_QUEUES),
          localQueues: runtime.laneQueues,
          supervise: (queue) => runtime.boss.supervise(queue),
          wakeLanes: () => runtime.wakeLanes(),
        },
      });
    },
    startInternalSchedules: async ({ observability, bus, documentServices }) => {
      if (!primary) {
        await unregisterPostgresInternalSchedules(runtime.boss);
        return { close: async () => undefined };
      }
      await registerPostgresInternalSchedules(runtime.boss);
      return await startInternalMaintenanceCadences({
        settings: input.settings,
        observability,
        db: input.db,
        bus,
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
