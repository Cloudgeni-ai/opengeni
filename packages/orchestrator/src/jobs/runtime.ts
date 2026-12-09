import { DBOS, type DBOSClient } from "@dbos-inc/dbos-sdk";
import type { Settings } from "@opengeni/config";
import { sql } from "drizzle-orm";
import { rawRows, type Database } from "@opengeni/db";
import {
  createOrchestratorDbosClient,
  createOrchestratorDbosPool,
  createOrchestratorWorkflowFacade,
  ORCHESTRATOR_DBOS_APP_VERSION,
  ORCHESTRATOR_DBOS_APPLICATION,
  ORCHESTRATOR_JOB_QUEUES,
  ORCHESTRATOR_DBOS_SERIALIZER,
  ORCHESTRATOR_JOB_WORKFLOW,
  orchestratorDbosLogger,
  orchestratorDbosSchema,
  OrchestratorJobs,
  orchestratorRetryDelayMs,
  orchestratorWorkflowEntry,
  type OrchestratorWorkflowCatalogue,
  type OrchestratorJobData,
  type OrchestratorJobLane,
  type OrchestratorStepPolicy,
  type OrchestratorWorkflowFacade,
  type OrchestratorWorkflowOutcome,
} from "../sql/jobs";
import {
  deadOrchestratorExecutors,
  ORCHESTRATOR_PROCESS_LIVE_MS,
  orchestratorProcess,
  touchOrchestratorProcess,
  type OrchestratorProcess,
} from "../sql/workspaces";
import {
  createOrchestratorActivityExecution,
  runInOrchestratorActivityContext,
  type OrchestratorCancelReason,
} from "../activity-context";
import {
  failed,
  jobStepFailure,
  nonRetryableJobError,
  type JobActivities,
  type JobLogger,
  type JobStepContext,
  type JobStepDefinition,
  type JobStepFailure,
  type JobStepOutcome,
} from "./steps";

/**
 * The job half of the Postgres orchestrator for one worker process
 * (docs/postgres-orchestrator.md §2.3), on DBOS Transact. Control workers
 * dequeue the control, lifecycle and browser queues; turn workers the turn
 * queue, where the Temporal workflows ran their turn-queue activities.
 *
 * A run is the DBOS workflow `opengeniJob`: a loop over checkpointed steps,
 * each one attempt of one activity inside a real activity Context, with a
 * local start-to-close timer and heartbeat watchdog that cancel it with
 * TIMED_OUT as Temporal would. DBOS journals every attempt's outcome, so a
 * run recovered on another worker replays the finished attempts and re-runs
 * the one in flight. DBOS does not notice dead executors; this runtime does
 * (below, "Dead executors").
 */

/** A Temporal control worker's activity slots (the worker's CONTROL_WORKER_MAX_CONCURRENT_ACTIVITIES). */
const CONTROL_LANE_CONCURRENCY = 32;

const DEFAULT_JOB_LANE_CONCURRENCY: Record<OrchestratorJobLane, number> = {
  control: CONTROL_LANE_CONCURRENCY,
  lifecycle: CONTROL_LANE_CONCURRENCY,
  browser: CONTROL_LANE_CONCURRENCY,
  turn: 4,
};

/**
 * DBOS queue poll interval per lane (DBOS has no wake-up; each poll is about
 * five statements per process). The lifecycle and browser lanes carry only
 * periodic maintenance sweeps, so they poll less often.
 */
const DEFAULT_QUEUE_POLL_MS: Record<OrchestratorJobLane, number> = {
  control: 1_000,
  lifecycle: 5_000,
  browser: 5_000,
  turn: 1_000,
};
/** A retry backoff up to this long waits in the run; a longer one continues in a delayed run. */
const IN_RUN_RETRY_MAX_MS = 30_000;
/** A timed-out attempt gets this long to stop on its cancellation before the run moves on without it. */
const TIMED_OUT_SETTLE_MS = 1_000;
/** DBOS dead-letters a run recovered this many times (a step that keeps killing its worker). */
const MAX_RECOVERY_ATTEMPTS = 100;
/** The liveness beat (orchestrator_processes.seen_at) of a DBOS executor. */
const EXECUTOR_BEAT_MS = 10_000;
/**
 * An executor whose beat has not been confirmed for this long stops its job
 * runs and DBOS (self-fence) before any peer can count it dead
 * (ORCHESTRATOR_PROCESS_LIVE_MS, 90 s, measured on the database clock).
 */
const EXECUTOR_FENCE_MS = 60_000;
/** How often a control worker looks for dead executors. */
const RECOVERY_CHECK_MS = 10_000;
/** Finished runs are deleted after this long (pg-boss's deletion did the same). */
const RETENTION_MS = 7 * 24 * 3_600_000;
const RETENTION_CHECK_MS = 10 * 60_000;

function jobLanesForRole(role: "control" | "turn"): OrchestratorJobLane[] {
  return role === "control" ? ["control", "lifecycle", "browser"] : ["turn"];
}

export type PostgresJobsRuntimeOptions = {
  settings: Pick<
    Settings,
    "databaseUrl" | "dbSchema" | "databasePasswordFile" | "databasePreviousPasswordFile"
  >;
  db: Database;
  role: "control" | "turn";
  /** Every workflow type's lane, first step and policy (the application's catalogue). */
  workflows: OrchestratorWorkflowCatalogue;
  /** The job workflows: the step definition for a run (its workflow type and step). */
  definitions: (data: OrchestratorJobData) => JobStepDefinition | undefined;
  log: JobLogger;
  lanes?: OrchestratorJobLane[];
  concurrency?: Partial<Record<OrchestratorJobLane, number>>;
  /** Called after a workflow's last step (for example to recheck a schedule's buffered fire). */
  onWorkflowDone?: (
    data: OrchestratorJobData,
    outcome: OrchestratorWorkflowOutcome,
  ) => Promise<void> | void;
  /** DBOS queue poll interval (ms) of this runtime's queues. */
  pollMs?: number;
  /** Time in-flight steps get to finish on close before they are cancelled with WORKER_SHUTDOWN. */
  shutdownGraceMs?: number;
  nowMs?: () => number;
  /** This process in orchestrator_processes; its id is the DBOS executor id. */
  process?: OrchestratorProcess;
  /** DBOS's pool size in this process. */
  poolMax?: number;
  /**
   * Executor liveness (tests): a peer whose beat is older than `liveMs` is
   * dead; this process beats every `beatMs` and fences itself after
   * `fenceMs` without a confirmed beat (fenceMs < liveMs).
   */
  liveness?: { liveMs?: number; beatMs?: number; fenceMs?: number; recoverEveryMs?: number };
};

export type PostgresJobsRuntime = {
  jobs: OrchestratorJobs;
  /** Temporal-shaped `client.workflow` for the existing start sites. */
  workflow: OrchestratorWorkflowFacade;
  client: DBOSClient;
  /** The DBOS executor id (orchestrator_processes.process_id). */
  executorId: string;
  /**
   * Launch DBOS and start taking jobs with these activities. Separate from
   * opening so the activities' own start dependencies can use `workflow`.
   */
  runLanes(activities: JobActivities): Promise<void>;
  /** Recover the runs of dead executors now (control workers; also on a timer). */
  recoverDeadExecutors(): Promise<string[]>;
  /** DBOS cron schedules on the control queue that start a job each tick (overlap: skip). */
  applyCrons(
    crons: readonly { scheduleId: string; workflowType: string; cron: string }[],
  ): Promise<void>;
  removeCrons(scheduleIds: readonly string[]): Promise<void>;
  /** The queues this process's lanes take. */
  laneQueues: readonly string[];
  /** Stop taking new jobs; in-flight steps finish. */
  drain(): void;
  close(): Promise<void>;
};

/** One attempt's journaled result (a DBOS step output). */
type AttemptResult =
  | {
      kind: "next";
      step: string;
      policy: OrchestratorStepPolicy;
      input?: unknown;
      state?: unknown;
      delayMs?: number;
      extraAttempts?: number;
      recoveries: number;
    }
  | { kind: "retry"; attempt: number; delayMs: number; recoveries: number }
  | { kind: "done"; outcome: OrchestratorWorkflowOutcome; recoveries: number };

class JobWorkflowFailedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JobWorkflowFailedError";
  }
}

/** The runtime DBOS's registered workflows run against (DBOS is one per process). */
let active: { run: (data: OrchestratorJobData) => Promise<OrchestratorWorkflowOutcome> } | null =
  null;
let activeStarts: OrchestratorJobs | null = null;

async function opengeniJob(data: OrchestratorJobData): Promise<OrchestratorWorkflowOutcome> {
  if (!active) throw new Error("The Postgres orchestrator job runtime is not running");
  return await active.run(data);
}

async function opengeniCron(
  _scheduledAt: unknown,
  context: { scheduleId: string; workflowType: string },
): Promise<void> {
  // Overlap SKIP: a run still waiting or running makes the start "already started".
  await DBOS.runStep(
    async () =>
      await activeStarts!.startWorkflow({
        workflowType: context.workflowType,
        workflowId: context.scheduleId,
        input: null,
      }),
    { name: "start" },
  );
}

const never = new Promise<never>(() => undefined);

/** Open the starts (send-capable at once); DBOS launches and takes jobs in runLanes(). */
export async function openPostgresJobsRuntime(
  options: PostgresJobsRuntimeOptions,
): Promise<PostgresJobsRuntime> {
  if (DBOS.isInitialized() || active) {
    throw new Error(
      "DBOS is already launched in this process. The Postgres orchestrator runs its jobs on DBOS, which allows one launch per process: run embedders' own DBOS applications in another process.",
    );
  }
  const settings = { ...options.settings, dbSchema: options.settings.dbSchema };
  const schema = orchestratorDbosSchema(settings.dbSchema);
  const pool = createOrchestratorDbosPool(settings, options.poolMax ?? 4);
  const client = await createOrchestratorDbosClient({ settings, log: options.log, pool });
  const jobs = new OrchestratorJobs(client, options.db, {
    dbSchema: settings.dbSchema,
    workflows: options.workflows,
  });
  const process =
    options.process ??
    orchestratorProcess({ deploymentRevision: "dev", orchestratorDrain: "auto" }, options.role);
  const executorId = process.processId;
  const lanes = options.lanes ?? jobLanesForRole(options.role);
  const laneQueues = lanes.map((lane) => ORCHESTRATOR_JOB_QUEUES[lane]);
  const nowMs = options.nowMs ?? Date.now;
  const inFlight = new Map<number, (reason: OrchestratorCancelReason) => void>();
  let nextExecution = 0;
  let activities: JobActivities = {};
  let launched = false;
  // Stopping: no new attempt starts; runs park (stay PENDING) for recovery.
  let stopping = false;
  let fenced = false;
  let closed = false;
  const timers: ReturnType<typeof setInterval>[] = [];
  const lostBase = 1;
  const liveMs = options.liveness?.liveMs ?? ORCHESTRATOR_PROCESS_LIVE_MS;
  const beatMs = options.liveness?.beatMs ?? EXECUTOR_BEAT_MS;
  const fenceMs = options.liveness?.fenceMs ?? EXECUTOR_FENCE_MS;

  const workflowStatus = sql.raw(`"${schema.replaceAll('"', '""')}".workflow_status`);
  /** How often DBOS has (re)claimed the run: 1 on its first dequeue, +1 per recovery. */
  const recoveryAttempts = async (dbosId: string) => {
    const [row] = await rawRows<{ n: number }>(
      options.db,
      sql`select recovery_attempts::float8 as n from ${workflowStatus} where workflow_uuid = ${dbosId}`,
    );
    return Number(row?.n ?? lostBase);
  };

  const lanesOf = (data: OrchestratorJobData) =>
    orchestratorWorkflowEntry(options.workflows, data.workflowType).lane;

  /** One attempt of `data.step`, never throwing: its outcome is the journaled result. */
  const attemptStep = async (
    dbosId: string,
    data: OrchestratorJobData,
    attempt: number,
    recoveredBefore: number,
  ): Promise<AttemptResult> => {
    const definition = options.definitions(data);
    const effective =
      data.policy ?? orchestratorWorkflowEntry(options.workflows, data.workflowType).policy;
    const limited = effective.maximumAttempts > 0;
    // An attempt lost with its worker (the run was recovered since the last
    // checkpoint) counts as a failed attempt, as Temporal counts a timed-out one.
    const recoveries = Math.max(recoveredBefore, await recoveryAttempts(dbosId));
    const lost = recoveries - recoveredBefore;
    const current = attempt + lost;
    const settle = (outcome: JobStepOutcome): AttemptResult =>
      outcome.kind === "next"
        ? {
            kind: "next",
            step: outcome.step,
            policy: outcome.policy,
            ...(outcome.input !== undefined ? { input: outcome.input } : {}),
            ...(outcome.state !== undefined ? { state: outcome.state } : {}),
            ...(outcome.delayMs ? { delayMs: outcome.delayMs } : {}),
            ...(outcome.extraAttempts ? { extraAttempts: outcome.extraAttempts } : {}),
            recoveries,
          }
        : {
            kind: "done",
            outcome: {
              workflowStatus: outcome.status,
              ...(outcome.result !== undefined ? { result: outcome.result } : {}),
              ...(outcome.error !== undefined ? { error: outcome.error } : {}),
            },
            recoveries,
          };
    if (!definition) {
      options.log.warn("Postgres orchestrator job has no step definition", {
        workflowType: data.workflowType,
        step: data.step,
      });
      return settle(failed(`No step ${data.step} for workflow type ${data.workflowType}`));
    }
    const context: JobStepContext = {
      data,
      input: data.input,
      state: data.state,
      attempt: current,
      activity: (name) => {
        const fn = activities[name];
        if (typeof fn !== "function")
          throw new Error(`Activity ${name} is not registered on this worker`);
        return fn as (...args: unknown[]) => Promise<never>;
      },
      jobs,
      log: options.log,
      nowMs,
    };
    const finalFailure = async (failure: JobStepFailure) => {
      if (!definition.onFailure) {
        options.log.warn("Postgres orchestrator workflow failed", {
          workflowType: data.workflowType,
          workflowId: data.workflowId,
          step: data.step,
          exhaustedBy: failure.exhaustedBy,
          error: failure.message,
        });
        return settle(failed(failure.message));
      }
      return settle(await definition.onFailure(context, failure));
    };
    if (limited && current > effective.maximumAttempts) {
      // Only steps with failure handling get an extra attempt: the policy's
      // last attempt was lost with its worker, so run the handling Temporal
      // would have run.
      return await finalFailure(
        jobStepFailure(new Error("the worker stopped mid-attempt"), "worker_stopped"),
      );
    }
    let lastHeartbeat = nowMs();
    let heartbeatLost = false;
    const execution = createOrchestratorActivityExecution(
      {
        activityId: `${data.step}-${dbosId}`,
        activityType: definition.activityType,
        taskQueue: ORCHESTRATOR_JOB_QUEUES[lanesOf(data)],
        workflowId: data.workflowId,
        workflowRunId: data.runId,
        workflowType: data.workflowType,
        attempt: current,
        startToCloseTimeoutMs: effective.startToCloseSeconds * 1_000,
        ...(effective.heartbeatSeconds !== undefined
          ? { heartbeatTimeoutMs: effective.heartbeatSeconds * 1_000 }
          : {}),
      },
      {
        heartbeat: () => {
          lastHeartbeat = nowMs();
        },
      },
    );
    const id = nextExecution++;
    inFlight.set(id, execution.cancel);
    // A timed-out attempt is over for the run even when its body ignores the
    // cancellation, as in Temporal: the retry does not wait for it.
    let abandon!: (error: Error) => void;
    const abandoned = new Promise<never>((_, reject) => {
      abandon = reject;
    });
    const timeOut = (why: string) => {
      execution.cancel("TIMED_OUT");
      const timer = setTimeout(
        () => abandon(new Error(`activity ${why}; its attempt did not stop when cancelled`)),
        TIMED_OUT_SETTLE_MS,
      );
      stepTimers.push(timer);
    };
    const stepTimers: ReturnType<typeof setTimeout>[] = [
      setTimeout(() => timeOut("start-to-close timed out"), effective.startToCloseSeconds * 1_000),
    ];
    if (effective.heartbeatSeconds !== undefined) {
      const heartbeatMs = effective.heartbeatSeconds * 1_000;
      stepTimers.push(
        setInterval(
          () => {
            if (!heartbeatLost && nowMs() - lastHeartbeat > heartbeatMs) {
              heartbeatLost = true;
              timeOut("heartbeat timed out");
            }
          },
          Math.max(250, Math.min(5_000, heartbeatMs / 4)),
        ),
      );
    }
    try {
      const body = runInOrchestratorActivityContext(execution, () => definition.run(context));
      // An abandoned body may still settle later; nothing reads it then.
      body.catch(() => undefined);
      return settle(await Promise.race([body, abandoned]));
    } catch (error) {
      const reason = execution.cancelReason();
      const final =
        nonRetryableJobError(error) || (limited && current >= effective.maximumAttempts);
      if (!final) {
        options.log.info("Postgres orchestrator step failed; it is retried", {
          workflowType: data.workflowType,
          workflowId: data.workflowId,
          step: data.step,
          attempt: current,
          ...(reason ? { cancelled: reason } : {}),
          error: error instanceof Error ? error.message : String(error),
        });
        return {
          kind: "retry",
          attempt: current + 1,
          delayMs: orchestratorRetryDelayMs(effective, current),
          recoveries,
        };
      }
      const exhaustedBy: JobStepFailure["exhaustedBy"] = nonRetryableJobError(error)
        ? "non_retryable"
        : heartbeatLost
          ? "worker_stopped"
          : reason === "TIMED_OUT"
            ? "timeout"
            : "attempts";
      return await finalFailure(jobStepFailure(error, exhaustedBy));
    } finally {
      for (const timer of stepTimers) clearTimeout(timer);
      inFlight.delete(id);
    }
  };

  /**
   * The body of every run. Deterministic over its journal: each loop turn is
   * one checkpointed attempt, and what follows depends only on its result.
   */
  const runWorkflow = async (start: OrchestratorJobData): Promise<OrchestratorWorkflowOutcome> => {
    const dbosId = DBOS.workflowID!;
    const lane = lanesOf(start);
    let data = start;
    let attempt = start.attempt ?? 1;
    let recoveries = lostBase;
    for (;;) {
      if (stopping) return await never;
      let executed = false;
      const from = data;
      const fromAttempt = attempt;
      const fromRecoveries = recoveries;
      const result = await DBOS.runStep(
        async () => {
          executed = true;
          return await attemptStep(dbosId, from, fromAttempt, fromRecoveries);
        },
        { name: data.step },
      );
      recoveries = result.recoveries;
      // A run must not start new work while this process stops: it stays
      // PENDING and a live executor recovers it.
      if (stopping && executed) return await never;
      const continueAfter = async (next: OrchestratorJobData, delayMs: number) => {
        await DBOS.runStep(
          async () => await jobs.continueWorkflow({ lane, dbosId, data: next, delayMs }),
          { name: "continue" },
        );
        return { workflowStatus: "continued" } as const;
      };
      if (result.kind === "next") {
        const next: OrchestratorJobData = {
          workflowType: data.workflowType,
          workflowId: data.workflowId,
          runId: data.runId,
          step: result.step,
          input: result.input === undefined ? data.input : result.input,
          ...(result.state !== undefined ? { state: result.state } : {}),
          policy: result.policy,
          ...(result.extraAttempts ? { extraAttempts: result.extraAttempts } : {}),
          ...(data.chain ? { chain: data.chain } : {}),
        };
        if (result.delayMs && result.delayMs > 0) return await continueAfter(next, result.delayMs);
        data = next;
        attempt = 1;
        continue;
      }
      if (result.kind === "retry") {
        if (result.delayMs > IN_RUN_RETRY_MAX_MS) {
          return await continueAfter({ ...data, attempt: result.attempt }, result.delayMs);
        }
        // Replayed from the journal: the backoff already passed.
        if (executed) await new Promise((resolve) => setTimeout(resolve, result.delayMs));
        attempt = result.attempt;
        continue;
      }
      if (options.onWorkflowDone) {
        const done = options.onWorkflowDone;
        const finished = data;
        await DBOS.runStep(
          async () => {
            try {
              await done(finished, result.outcome);
            } catch (error) {
              options.log.warn("Postgres orchestrator workflow completion hook failed", {
                workflowType: finished.workflowType,
                workflowId: finished.workflowId,
                error: error instanceof Error ? error.message : String(error),
              });
            }
          },
          { name: "done" },
        );
      }
      if (result.outcome.workflowStatus === "failed") {
        throw new JobWorkflowFailedError(result.outcome.error ?? "failed");
      }
      return result.outcome;
    }
  };

  const cancelInFlight = (reason: OrchestratorCancelReason) => {
    for (const cancel of inFlight.values()) cancel(reason);
  };

  let cronWorkflow: typeof opengeniCron = opengeniCron;
  const launch = async () => {
    active = { run: runWorkflow };
    activeStarts = jobs;
    DBOS.registerWorkflow(opengeniJob, {
      name: ORCHESTRATOR_JOB_WORKFLOW,
      maxRecoveryAttempts: MAX_RECOVERY_ATTEMPTS,
    });
    cronWorkflow = DBOS.registerWorkflow(opengeniCron, { name: "opengeniCron" });
    DBOS.setConfig({
      name: ORCHESTRATOR_DBOS_APPLICATION,
      systemDatabaseUrl: settings.databaseUrl,
      systemDatabasePool: pool as never,
      systemDatabaseSchemaName: schema,
      applicationVersion: ORCHESTRATOR_DBOS_APP_VERSION,
      executorID: executorId,
      listenQueues: [...laneQueues],
      runAdminServer: false,
      useListenNotify: false,
      runMigrations: false,
      enableOTLP: false,
      logger: orchestratorDbosLogger(options.log),
      serializer: ORCHESTRATOR_DBOS_SERIALIZER,
    } as never);
    await DBOS.launch();
    launched = true;
  };

  // ---- Dead executors and the self-fence ----
  // DBOS recovers only its own executor id at launch and never notices a dead
  // peer. Every DBOS process beats its orchestrator_processes row; a control
  // worker recovers the runs of executors whose row is missing or older than
  // ORCHESTRATOR_PROCESS_LIVE_MS (DBOS.recoverWorkflows re-enqueues them).
  // The guard against recovering a live executor: an executor that cannot
  // confirm its beat for EXECUTOR_FENCE_MS (shorter than the liveness window,
  // timed from before the write, on a monotonic clock) cancels its attempts
  // and shuts DBOS down before any peer can see it as dead, and relaunches
  // under the same id once a beat succeeds again; and a control worker only
  // recovers peers after its own beats have succeeded for the whole liveness
  // window, so a partition on its side does not make everyone else look dead.
  // DBOS's ownership token fences a stale executor's checkpoints; an
  // attempt's side effects can still run twice, as with a pg-boss expiry.
  let beatConfirmedAt = performance.now();
  let healthySince = performance.now();
  let beating = false;
  let shutdown: Promise<void> = Promise.resolve();
  const fence = (why: string) => {
    if (fenced || !launched || closed) return;
    fenced = true;
    stopping = true;
    launched = false;
    options.log.warn("Postgres orchestrator job runtime fenced itself: liveness beat failing", {
      executorId,
      why,
    });
    cancelInFlight("WORKER_SHUTDOWN");
    shutdown = DBOS.shutdown({ deregister: true }).catch(() => undefined);
  };
  const beat = async () => {
    if (beating || closed) return;
    beating = true;
    const sentAt = performance.now();
    try {
      await touchOrchestratorProcess(options.db, process);
      beatConfirmedAt = sentAt;
      if (fenced && !closed) {
        await shutdown;
        fenced = false;
        stopping = false;
        options.log.info("Postgres orchestrator job runtime relaunches after its fence", {
          executorId,
        });
        try {
          await launch();
        } catch (error) {
          // Retried at the next confirmed beat.
          fenced = true;
          stopping = true;
          shutdown = DBOS.shutdown({ deregister: true }).catch(() => undefined);
          throw error;
        }
      }
    } catch (error) {
      healthySince = performance.now();
      options.log.warn("Postgres orchestrator job runtime liveness beat failed", {
        executorId,
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      beating = false;
    }
  };
  // Independent of the beat itself, which may hang on a cut connection.
  const watchdog = async () => {
    if (performance.now() - beatConfirmedAt > fenceMs) {
      healthySince = performance.now();
      fence(`no confirmed beat for ${Math.round(performance.now() - beatConfirmedAt)} ms`);
    }
  };

  const recoverDeadExecutors = async () => {
    if (!launched || fenced) return [];
    if (performance.now() - healthySince < liveMs) return [];
    const dead = (
      await deadOrchestratorExecutors(options.db, {
        dbosSchema: schema,
        queues: Object.values(ORCHESTRATOR_JOB_QUEUES),
        liveMs,
      })
    ).filter((id) => id !== executorId);
    if (dead.length === 0) return [];
    const recovered = await DBOS.recoverWorkflows(dead);
    options.log.warn("Postgres orchestrator recovered the job runs of dead executors", {
      executors: dead.join(","),
      runs: recovered.length,
    });
    return dead;
  };

  const deleteExpiredRuns = async () => {
    if (!launched || fenced) return;
    for (let round = 0; round < 20; round += 1) {
      const finished = await DBOS.listWorkflows({
        status: ["SUCCESS", "ERROR", "CANCELLED", "MAX_RECOVERY_ATTEMPTS_EXCEEDED"],
        endTime: new Date(Date.now() - RETENTION_MS).toISOString(),
        limit: 500,
        loadInput: false,
        loadOutput: false,
      } as never);
      if (finished.length === 0) return;
      await DBOS.deleteWorkflows(finished.map((run) => run.workflowID));
      if (finished.length < 500) return;
    }
  };

  const every = (ms: number, fn: () => Promise<unknown>, what: string) => {
    const timer = setInterval(() => {
      void fn().catch((error: unknown) =>
        options.log.warn(`Postgres orchestrator ${what} failed`, {
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    }, ms);
    (timer as { unref?: () => void }).unref?.();
    timers.push(timer);
  };

  let closing: Promise<void> | undefined;
  return {
    jobs,
    workflow: createOrchestratorWorkflowFacade(jobs),
    client,
    executorId,
    laneQueues,
    runLanes: async (registered) => {
      if (launched || closed || stopping) return;
      activities = registered;
      for (const lane of lanes) {
        await client.registerQueue(ORCHESTRATOR_JOB_QUEUES[lane], {
          workerConcurrency: Math.max(
            1,
            options.concurrency?.[lane] ?? DEFAULT_JOB_LANE_CONCURRENCY[lane],
          ),
          minPollingIntervalMs: options.pollMs ?? DEFAULT_QUEUE_POLL_MS[lane],
          onConflict: "always_update",
        } as never);
      }
      // Registered (and so live) before DBOS can own a run.
      await touchOrchestratorProcess(options.db, process);
      beatConfirmedAt = performance.now();
      healthySince = performance.now();
      await launch();
      every(beatMs, beat, "liveness beat");
      every(1_000, watchdog, "liveness watchdog");
      if (options.role === "control") {
        every(
          options.liveness?.recoverEveryMs ?? RECOVERY_CHECK_MS,
          recoverDeadExecutors,
          "dead executor recovery",
        );
        every(RETENTION_CHECK_MS, deleteExpiredRuns, "job retention");
      }
      options.log.info("Started Postgres orchestrator job lanes", {
        role: options.role,
        lanes: lanes.join(","),
        executorId,
      });
    },
    recoverDeadExecutors,
    applyCrons: async (crons) => {
      if (!launched) return;
      await DBOS.applySchedules(
        crons.map((cron) => ({
          scheduleName: cron.scheduleId,
          workflowFn: cronWorkflow,
          schedule: cron.cron,
          context: { scheduleId: cron.scheduleId, workflowType: cron.workflowType },
          cronTimezone: "UTC",
          queueName: ORCHESTRATOR_JOB_QUEUES.control,
        })),
      );
    },
    removeCrons: async (scheduleIds) => {
      for (const scheduleId of scheduleIds) {
        if (launched) await DBOS.deleteSchedule(scheduleId).catch(() => undefined);
      }
    },
    drain: () => {
      if (!launched || stopping) return;
      void DBOS.deactivateEventReceivers().catch(() => undefined);
    },
    close: () => {
      closing ??= (async () => {
        closed = true;
        for (const timer of timers) clearInterval(timer);
        if (launched) {
          await DBOS.deactivateEventReceivers().catch(() => undefined);
          // In-flight attempts finish and checkpoint; no run starts another.
          stopping = true;
          const grace = options.shutdownGraceMs ?? 30_000;
          const deadline = performance.now() + grace;
          while (inFlight.size > 0 && performance.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          cancelInFlight("WORKER_SHUTDOWN");
          const settleBy = performance.now() + 5_000;
          while (inFlight.size > 0 && performance.now() < settleBy) {
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          // Hand the parked runs to the other executors now (they replay
          // the checkpointed attempts) rather than after the liveness window.
          await DBOS.recoverWorkflows([executorId]).catch((error: unknown) =>
            options.log.warn("Postgres orchestrator could not hand over its job runs on close", {
              error: error instanceof Error ? error.message : String(error),
            }),
          );
          launched = false;
          await DBOS.shutdown({ deregister: true }).catch(() => undefined);
        }
        stopping = true;
        active = null;
        activeStarts = null;
        await client.destroy().catch(() => undefined);
        await pool.end().catch(() => undefined);
      })();
      return closing;
    },
  };
}
