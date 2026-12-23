import type { Settings } from "@opengeni/config";
import { retryDatabaseConnectionLoss, type Database } from "@opengeni/db";
import { orchestratorLogMessage } from "../metrics";
import {
  describeOrchestratorError,
  ORCHESTRATOR_JOB_CHANNEL,
  orchestratorJobPutBackSince,
} from "../sql/sessions";
import type { OrchestratorNotificationSource } from "../wake/notifications";
import {
  createOrchestratorPgBoss,
  createOrchestratorWorkflowFacade,
  ORCHESTRATOR_JOB_QUEUES,
  OrchestratorJobs,
  orchestratorWorkflowEntry,
  type OrchestratorWorkflowCatalogue,
  type OrchestratorJobData,
  type OrchestratorJobLane,
  type OrchestratorJobsRole,
  type OrchestratorStepPolicy,
  type OrchestratorWorkflowFacade,
  type OrchestratorWorkflowOutcome,
  type PgBoss,
} from "../sql/jobs";
import {
  createOrchestratorActivityExecution,
  runInOrchestratorActivityContext,
  type OrchestratorCancelReason,
} from "../activity-context";
import {
  cancelledJobError,
  failed,
  jobStepErrorFacts,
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
 * (docs/postgres-orchestrator.md §2.3). Control workers run the control,
 * lifecycle and browser lanes and supervise pg-boss (expiry, heartbeats,
 * retention, cron); turn workers run the turn lane, where the Temporal
 * workflows ran their turn-queue activities.
 *
 * Each lane is a fetch loop bounded by its concurrency. Every job runs one
 * step inside a real activity Context: a local start-to-close timer and
 * heartbeat watchdog cancel the activity with TIMED_OUT as Temporal would,
 * and pg-boss's own expiry and heartbeat checks (slightly later) recover a
 * job whose worker died. Settling is fenced to the fetched attempt.
 */

/** A Temporal control worker's activity slots (the worker's CONTROL_WORKER_MAX_CONCURRENT_ACTIVITIES). */
const CONTROL_LANE_CONCURRENCY = 32;

const DEFAULT_JOB_LANE_CONCURRENCY: Record<OrchestratorJobLane, number> = {
  control: CONTROL_LANE_CONCURRENCY,
  lifecycle: CONTROL_LANE_CONCURRENCY,
  browser: CONTROL_LANE_CONCURRENCY,
  turn: 4,
};

function jobLanesForRole(role: "control" | "turn"): OrchestratorJobLane[] {
  return role === "control" ? ["control", "lifecycle", "browser"] : ["turn"];
}

export type PostgresJobsRuntimeOptions = {
  settings: Pick<Settings, "dbSchema">;
  db: Database;
  role: "control" | "turn";
  /** Every workflow type's lane, first step and policy (the application's catalogue). */
  workflows: OrchestratorWorkflowCatalogue;
  /** The job workflows: the step definition for a job (its workflow type and step). */
  definitions: (data: OrchestratorJobData) => JobStepDefinition | undefined;
  log: JobLogger;
  lanes?: OrchestratorJobLane[];
  concurrency?: Partial<Record<OrchestratorJobLane, number>>;
  /** Called after a workflow's last step settled (for example to recheck a schedule's buffered fire). */
  onWorkflowDone?: (
    data: OrchestratorJobData,
    outcome: OrchestratorWorkflowOutcome,
  ) => Promise<void> | void;
  /** Idle poll interval; a local start or a busy lane polls sooner. */
  idlePollMs?: number;
  /**
   * The first idle poll after work, doubling up to idlePollMs (default 1 s,
   * or idlePollMs if shorter). Tests that need a lane only a wake can reach
   * set it to idlePollMs instead of waiting for the backoff to grow.
   */
  idlePollStartMs?: number;
  /**
   * How long a job this worker has no step for waits before it is offered
   * again (default 60 s). It keeps its attempts, so a worker of a newer
   * release takes it during a rolling deploy.
   */
  unknownStepRetryMs?: number;
  /**
   * How long after its first put-back a job no worker has a step for is
   * failed instead (default 24 h, longer than any rollout). The stuck-work
   * checker reports it as `job_unknown_step` well before that.
   */
  unknownStepGiveUpMs?: number;
  /** The process's LISTEN connection: a job hint for one of this process's queues wakes its lane. */
  notifications?: OrchestratorNotificationSource;
  /** Time in-flight steps get to finish on close before they are cancelled with WORKER_SHUTDOWN. */
  shutdownGraceMs?: number;
  nowMs?: () => number;
  /** Tests: an already constructed (not started) pg-boss. */
  boss?: PgBoss;
};

export type PostgresJobsRuntime = {
  jobs: OrchestratorJobs;
  /** Temporal-shaped `client.workflow` for the existing start sites. */
  workflow: OrchestratorWorkflowFacade;
  boss: PgBoss;
  /**
   * Start taking jobs with these activities. Separate from opening so the
   * activities' own start dependencies can use `workflow`.
   */
  runLanes(activities: JobActivities): void;
  /** Wake this process's lanes now instead of at their next poll (the stuck-work checker). */
  wakeLanes(): void;
  /** The queues this process's lanes take. */
  laneQueues: readonly string[];
  /** Stop taking new jobs; in-flight steps finish. */
  drain(): void;
  close(): Promise<void>;
};

type FetchedJob = {
  id: string;
  name: string;
  data: OrchestratorJobData;
  retryCount: number;
  singletonKey?: string | null;
  output?: unknown;
};

const MIN_TOUCH_INTERVAL_MS = 1_000;
/** Delayed jobs whose start time this process wakes its lane for; later ones wait for polling. */
const MAX_DELAYED_WAKES = 1_000;
/** Wake a little after a delayed job's start time, so the database sees it as due. */
const DELAYED_WAKE_SLACK_MS = 20;

/** Open pg-boss (send-capable at once); jobs are taken after runLanes(). */
export async function openPostgresJobsRuntime(
  options: PostgresJobsRuntimeOptions,
): Promise<PostgresJobsRuntime> {
  const role: OrchestratorJobsRole = options.role;
  const boss =
    options.boss ??
    createOrchestratorPgBoss({ db: options.db, dbSchema: options.settings.dbSchema, role });
  boss.on("error", (error: unknown) =>
    options.log.warn(
      orchestratorLogMessage("Postgres orchestrator job queue error", {
        error: describeOrchestratorError(error),
      }),
    ),
  );
  await boss.start();
  const lanes = options.lanes ?? jobLanesForRole(options.role);
  const nudges = new Map<OrchestratorJobLane, () => void>();
  const delayedWakes = new Set<ReturnType<typeof setTimeout>>();
  // A job this process committed wakes its own lane at once (or at its start
  // time) instead of waiting for the idle poll. A job for a lane this process
  // does not run sends a hint instead (OrchestratorJobs), which the lane's
  // processes hear below.
  const wakeLane = (lane: OrchestratorJobLane, startAfter?: Date) => {
    if (draining || !lanes.includes(lane)) return false;
    const nudge = nudges.get(lane);
    if (!nudge) return false;
    const delayMs = startAfter ? startAfter.getTime() - Date.now() : 0;
    if (delayMs <= 0) {
      nudge();
      return true;
    }
    if (delayedWakes.size >= MAX_DELAYED_WAKES) return true;
    const timer = setTimeout(() => {
      delayedWakes.delete(timer);
      nudges.get(lane)?.();
    }, delayMs + DELAYED_WAKE_SLACK_MS);
    (timer as { unref?: () => void }).unref?.();
    delayedWakes.add(timer);
    return true;
  };
  const unsubscribe = options.notifications?.subscribe((event) => {
    if (event.type !== "notification" || event.channel !== ORCHESTRATOR_JOB_CHANNEL) return;
    const lane = lanes.find((candidate) => ORCHESTRATOR_JOB_QUEUES[candidate] === event.taskQueue);
    if (lane && !draining) nudges.get(lane)?.();
  });
  const clearDelayedWakes = () => {
    for (const timer of delayedWakes) clearTimeout(timer);
    delayedWakes.clear();
  };
  const jobs = new OrchestratorJobs(boss, options.db, {
    dbSchema: options.settings.dbSchema,
    workflows: options.workflows,
    onStarted: wakeLane,
  });
  const nowMs = options.nowMs ?? Date.now;
  const idlePollMs = options.idlePollMs ?? 2_000;
  const idlePollStartMs = Math.min(options.idlePollStartMs ?? 1_000, idlePollMs);
  const unknownStepRetryMs = options.unknownStepRetryMs ?? 60_000;
  const unknownStepGiveUpMs = options.unknownStepGiveUpMs ?? 24 * 60 * 60_000;
  const inFlight = new Map<
    string,
    { promise: Promise<void>; cancel: (reason: OrchestratorCancelReason) => void }
  >();
  let draining = false;
  let activities: JobActivities = {};
  let loops: Promise<void>[] = [];
  const wakeAll = () => {
    for (const wake of nudges.values()) wake();
  };

  const runLane = async (lane: OrchestratorJobLane) => {
    const queue = ORCHESTRATOR_JOB_QUEUES[lane];
    const capacity = Math.max(1, options.concurrency?.[lane] ?? DEFAULT_JOB_LANE_CONCURRENCY[lane]);
    let running = 0;
    let wake: (() => void) | undefined;
    let nudged = false;
    nudges.set(lane, () => {
      nudged = true;
      wake?.();
    });
    const pause = (ms: number) =>
      new Promise<void>((resolve) => {
        if (nudged || draining) {
          nudged = false;
          resolve();
          return;
        }
        const timer = setTimeout(() => {
          wake = undefined;
          resolve();
        }, ms);
        wake = () => {
          clearTimeout(timer);
          wake = undefined;
          nudged = false;
          resolve();
        };
      });
    let idleMs = idlePollStartMs;
    const stopped = () => draining;
    while (!stopped()) {
      const free = capacity - running;
      if (free <= 0) {
        await pause(idlePollMs);
        continue;
      }
      let fetched: FetchedJob[] = [];
      try {
        fetched = ((await boss.fetch(queue, { batchSize: free, includeMetadata: true })) ??
          []) as unknown as FetchedJob[];
      } catch (error) {
        options.log.warn(
          orchestratorLogMessage("Postgres orchestrator job fetch failed", {
            queue,
            error: describeOrchestratorError(error),
          }),
        );
        await pause(idlePollMs);
        continue;
      }
      for (const job of fetched) {
        running += 1;
        const execution = executeJob(job, lane);
        inFlight.set(job.id, execution);
        void execution.promise.finally(() => {
          running -= 1;
          inFlight.delete(job.id);
          wake?.();
        });
      }
      if (fetched.length > 0) {
        idleMs = idlePollStartMs;
        if (fetched.length < free) await pause(idleMs);
      } else {
        await pause(idleMs);
        idleMs = Math.min(idlePollMs, idleMs * 2);
      }
    }
  };

  const executeJob = (job: FetchedJob, lane: OrchestratorJobLane) => {
    const queue = ORCHESTRATOR_JOB_QUEUES[lane];
    const data: OrchestratorJobData = { ...job.data, runId: job.data.runId ?? `pg:${job.id}` };
    const definition = options.definitions(data);
    const policy: OrchestratorStepPolicy | undefined = data.policy;
    let cancel: (reason: OrchestratorCancelReason) => void = () => undefined;
    const promise = (async () => {
      if (!definition) {
        // All job types share the lane queues, so during a rolling deploy an
        // older worker can fetch a step only newer workers have: put it back
        // for them instead of failing the workflow. A job still unknown long
        // after any rollout would have ended belongs to no running release:
        // fail it with a clear error.
        const putBackSince = orchestratorJobPutBackSince(job.output);
        if (putBackSince && nowMs() - putBackSince.getTime() >= unknownStepGiveUpMs) {
          const error =
            `No running worker has step ${data.step} of workflow type ${data.workflowType}; ` +
            `put back since ${putBackSince.toISOString()}`;
          options.log.warn(
            orchestratorLogMessage("Postgres orchestrator job has no step definition; failed", {
              workflowType: data.workflowType,
              workflowId: data.workflowId,
              step: data.step,
              putBackSince: putBackSince.toISOString(),
            }),
          );
          await settle(job, lane, data, failed(error));
          return;
        }
        options.log.warn(
          orchestratorLogMessage(
            "Postgres orchestrator job has no step definition here; put back",
            {
              workflowType: data.workflowType,
              workflowId: data.workflowId,
              step: data.step,
              retryInMs: unknownStepRetryMs,
            },
          ),
        );
        try {
          await jobs.postpone(job, lane, new Date(nowMs() + unknownStepRetryMs));
        } catch (error) {
          // Left active, the job expires and is offered again.
          options.log.warn(
            orchestratorLogMessage("Postgres orchestrator job could not be put back", {
              workflowId: data.workflowId,
              error: describeOrchestratorError(error),
            }),
          );
        }
        return;
      }
      const effective =
        policy ?? orchestratorWorkflowEntry(options.workflows, data.workflowType).policy;
      const attempt = job.retryCount + 1;
      const context: JobStepContext = {
        data,
        input: data.input,
        state: data.state,
        attempt,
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
      const limited = effective.maximumAttempts > 0;
      if (limited && attempt > effective.maximumAttempts) {
        // Only steps with failure handling get an extra attempt: the policy's
        // last attempt was lost (worker died or timed out) before it could
        // report, so run the handling Temporal would have run.
        await handleFinalFailure(
          job,
          lane,
          data,
          definition,
          context,
          lostAttemptFailure(job.output),
        );
        return;
      }
      let lastHeartbeat = nowMs();
      let lastTouch = 0;
      let touching = false;
      let heartbeatLost = false;
      const execution = createOrchestratorActivityExecution(
        {
          activityId: `${data.step}-${job.id}`,
          activityType: definition.activityType,
          taskQueue: queue,
          workflowId: data.workflowId,
          workflowRunId: data.runId,
          workflowType: data.workflowType,
          attempt,
          startToCloseTimeoutMs: effective.startToCloseSeconds * 1_000,
          ...(effective.heartbeatSeconds !== undefined
            ? { heartbeatTimeoutMs: effective.heartbeatSeconds * 1_000 }
            : {}),
        },
        {
          heartbeat: () => {
            lastHeartbeat = nowMs();
            touch();
          },
        },
      );
      cancel = execution.cancel;
      function touch() {
        const interval = Math.max(
          MIN_TOUCH_INTERVAL_MS,
          ((effective.heartbeatSeconds ?? 30) * 1_000) / 3,
        );
        if (touching || nowMs() - lastTouch < interval) return;
        touching = true;
        lastTouch = nowMs();
        void boss
          .touch(queue, { id: job.id, retryCount: job.retryCount } as never)
          .catch(() => undefined)
          .finally(() => {
            touching = false;
          });
      }
      const timers: ReturnType<typeof setTimeout>[] = [];
      timers.push(
        setTimeout(() => execution.cancel("TIMED_OUT"), effective.startToCloseSeconds * 1_000),
      );
      if (effective.heartbeatSeconds !== undefined) {
        const heartbeatMs = effective.heartbeatSeconds * 1_000;
        const watchdog = setInterval(
          () => {
            if (nowMs() - lastHeartbeat > heartbeatMs) {
              heartbeatLost = true;
              execution.cancel("TIMED_OUT");
            }
          },
          Math.max(250, Math.min(5_000, heartbeatMs / 4)),
        );
        timers.push(watchdog);
      }
      let outcome: JobStepOutcome;
      try {
        outcome = await runInOrchestratorActivityContext(execution, () => definition.run(context));
      } catch (error) {
        const reason = execution.cancelReason();
        const final =
          nonRetryableJobError(error) || (limited && attempt >= effective.maximumAttempts);
        if (!final) {
          await retryLater(job, lane, data, error, reason);
          return;
        }
        const exhaustedBy: JobStepFailure["exhaustedBy"] = nonRetryableJobError(error)
          ? "non_retryable"
          : heartbeatLost
            ? "worker_stopped"
            : reason === "TIMED_OUT"
              ? "timeout"
              : "attempts";
        await handleFinalFailure(
          job,
          lane,
          data,
          definition,
          context,
          jobStepFailure(error, exhaustedBy),
        );
        return;
      } finally {
        for (const timer of timers) clearTimeout(timer);
      }
      await settle(job, lane, data, outcome);
    })().catch((error: unknown) => {
      // Settling failed (database unavailable): pg-boss's expiry retries the step.
      options.log.warn(
        orchestratorLogMessage("Postgres orchestrator could not settle a job; it will be retried", {
          workflowType: data.workflowType,
          workflowId: data.workflowId,
          step: data.step,
          error: describeOrchestratorError(error),
        }),
      );
    });
    return { promise, cancel: (reason: OrchestratorCancelReason) => cancel(reason) };
  };

  const handleFinalFailure = async (
    job: FetchedJob,
    lane: OrchestratorJobLane,
    data: OrchestratorJobData,
    definition: JobStepDefinition,
    context: JobStepContext,
    failure: JobStepFailure,
  ) => {
    if (!definition.onFailure) {
      options.log.warn(
        orchestratorLogMessage("Postgres orchestrator workflow failed", {
          workflowType: data.workflowType,
          workflowId: data.workflowId,
          step: data.step,
          exhaustedBy: failure.exhaustedBy,
          error: jobStepErrorFacts(failure.error),
        }),
      );
      await settle(job, lane, data, failed(failure.message));
      return;
    }
    await settle(job, lane, data, await definition.onFailure(context, failure));
  };

  const retryLater = async (
    job: FetchedJob,
    lane: OrchestratorJobLane,
    data: OrchestratorJobData,
    error: unknown,
    reason: OrchestratorCancelReason | undefined,
  ) => {
    const message = error instanceof Error ? error.message : String(error);
    await retryDatabaseConnectionLoss(
      async () =>
        await boss.fail(
          ORCHESTRATOR_JOB_QUEUES[lane],
          { id: job.id, retryCount: job.retryCount } as never,
          {
            message,
            ...(error instanceof Error ? { name: error.name } : {}),
            ...(cancelledJobError(error) && reason ? { cancelled: reason } : {}),
          },
        ),
    );
    options.log.info(
      orchestratorLogMessage("Postgres orchestrator step failed; pg-boss retries it", {
        workflowType: data.workflowType,
        workflowId: data.workflowId,
        step: data.step,
        attempt: job.retryCount + 1,
        error: jobStepErrorFacts(error),
      }),
    );
  };

  /**
   * Settling is fenced to the fetched attempt, so repeating it after a lost
   * connection changes nothing when the lost reply was to a commit. Without the
   * repeat, a finished step waits for its job to expire and then runs again.
   */
  const settle = async (
    job: FetchedJob,
    lane: OrchestratorJobLane,
    data: OrchestratorJobData,
    outcome: JobStepOutcome,
  ) => {
    const fenced = {
      id: job.id,
      retryCount: job.retryCount,
      singletonKey: job.singletonKey ?? null,
      data,
    };
    if (outcome.kind === "next") {
      const next = {
        kind: "next" as const,
        step: outcome.step,
        policy: outcome.policy,
        ...(outcome.input !== undefined ? { input: outcome.input } : {}),
        ...(outcome.state !== undefined ? { state: outcome.state } : {}),
        ...(outcome.extraAttempts ? { extraAttempts: outcome.extraAttempts } : {}),
        ...(outcome.delayMs ? { startAfter: new Date(nowMs() + outcome.delayMs) } : {}),
      };
      await retryDatabaseConnectionLoss(async () => await jobs.advance(fenced, lane, next));
      return;
    }
    const result: OrchestratorWorkflowOutcome = {
      workflowStatus: outcome.status,
      ...(outcome.result !== undefined ? { result: outcome.result } : {}),
      ...(outcome.error !== undefined ? { error: outcome.error } : {}),
    };
    let tries = 0;
    const advanced = await retryDatabaseConnectionLoss(async () => {
      tries += 1;
      return await jobs.advance(fenced, lane, { kind: "done", outcome: result });
    });
    // A repeat finds nothing to settle when the first try committed.
    if ((advanced || tries > 1) && options.onWorkflowDone) {
      try {
        await options.onWorkflowDone(data, result);
      } catch (error) {
        options.log.warn(
          orchestratorLogMessage("Postgres orchestrator workflow completion hook failed", {
            workflowType: data.workflowType,
            workflowId: data.workflowId,
            error: describeOrchestratorError(error),
          }),
        );
      }
    }
  };

  let closed: Promise<void> | undefined;
  return {
    jobs,
    workflow: createOrchestratorWorkflowFacade(jobs),
    boss,
    runLanes: (registered) => {
      if (loops.length > 0 || draining) return;
      activities = registered;
      loops = lanes.map((lane) => runLane(lane));
      options.log.info(
        orchestratorLogMessage("Started Postgres orchestrator job lanes", {
          role: options.role,
          lanes: lanes.join(","),
        }),
      );
    },
    wakeLanes: () => {
      if (!draining) wakeAll();
    },
    laneQueues: lanes.map((lane) => ORCHESTRATOR_JOB_QUEUES[lane]),
    drain: () => {
      draining = true;
      unsubscribe?.();
      clearDelayedWakes();
      wakeAll();
    },
    close: () => {
      closed ??= (async () => {
        draining = true;
        unsubscribe?.();
        clearDelayedWakes();
        wakeAll();
        await Promise.allSettled(loops);
        const pending = [...inFlight.values()];
        const grace = options.shutdownGraceMs ?? 30_000;
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          Promise.allSettled(pending.map((execution) => execution.promise)),
          new Promise<void>((resolve) => {
            timer = setTimeout(() => {
              for (const execution of pending) execution.cancel("WORKER_SHUTDOWN");
              resolve();
            }, grace);
          }),
        ]);
        if (timer) clearTimeout(timer);
        await Promise.race([
          Promise.allSettled(pending.map((execution) => execution.promise)),
          new Promise((resolve) => setTimeout(resolve, 5_000)),
        ]);
        await boss
          .stop({ graceful: false, close: false, wait: true } as never)
          .catch(() => undefined);
      })();
      return closed;
    },
  };
}

/** pg-boss's supervisor wrote why the previous attempt ended without a report. */
function lostAttemptFailure(output: unknown): JobStepFailure {
  const message = JSON.stringify(output ?? "");
  const exhaustedBy = message.includes("heartbeat") ? "worker_stopped" : "timeout";
  return jobStepFailure(
    new Error(exhaustedBy === "worker_stopped" ? "heartbeat timeout" : "attempt timed out"),
    exhaustedBy,
  );
}
