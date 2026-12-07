import type { ScheduledTask } from "@opengeni/contracts";
import {
  appliedScheduleOf,
  compileScheduledTaskSpec,
  nextScheduleTimeAfterMs,
  SCHEDULED_TASK_CATCHUP_WINDOW_MS,
} from "@opengeni/core";
import {
  advanceScheduledTaskFires,
  applyScheduledTaskSchedule,
  scheduledFireRunning,
  type ScheduledFireJobs,
} from "@opengeni/core/orchestrator-schedules";
import { getScheduledTaskIncludingDeleted, withWorkspaceRls, type Database } from "@opengeni/db";
import {
  databaseClockMs,
  deleteScheduledTaskOrchestration,
  listScheduledTaskHandoverCandidates,
  lockScheduledTaskOrchestration,
  saveScheduledTaskOrchestration,
  SCHEDULED_TASK_ORCHESTRATION_GRANT_CHECK_SQL,
  SCHEDULED_TASK_ORCHESTRATION_GRANT_MISSING,
  SCHEDULED_TASK_ORCHESTRATION_GRANT_RECHECK_MS,
  scheduledTaskOrchestrationGrantProbe,
  type ScheduledTaskOrchestrationGrantProbe,
  type ScheduledTaskOrchestration,
  type ScheduledTaskOrchestrationBackend,
} from "@opengeni/db/orchestrator-schedules";
import { sql } from "drizzle-orm";
import type { ScheduledTaskTemporalPort } from "./scheduled-task-temporal-port";

/**
 * Moving one scheduled task between the Temporal Schedule and the Postgres
 * orchestrator (docs/postgres-orchestrator.md §3, "Schedules"). Each step is
 * its own transaction under the task's schedule writer lock (the advisory
 * lock the Temporal schedule synchronizer takes), records where it got to in
 * `scheduled_task_orchestration.handover`, and is safe to repeat, so a
 * crashed or deferred handover resumes from the row.
 *
 * Temporal to Postgres:
 *   1. describe; while a non-ALLOW_ALL action runs, defer. Record the pause
 *      intent with N0, the first upcoming action time.
 *   2. pause the schedule (refreshing N0 from a describe just before).
 *   3. describe again; once paused with nothing running, W = max(N0 - 1 s,
 *      the latest action's nominal time). Every nominal time up to W was
 *      Temporal's to take; every time after W is Postgres's. A BUFFER_ONE
 *      start the pause dropped is restored as the buffered fire. Flip the
 *      owner to postgres with processed_through = W.
 *   4. delete the Temporal schedule.
 * Postgres to Temporal:
 *   1. process due fires up to T1 = now; while a fire runs (not ALLOW_ALL),
 *      defer. Flip the owner to temporal with fromMs = T1.
 *   2. create the Temporal schedule (it processes from its creation C on),
 *      backfill (T1, C], and drop the row.
 * A started handover finishes before one in the other direction begins.
 */

export const HANDOVER_PAUSE_NOTE = "Opengeni is moving this schedule to the Postgres orchestrator";

export type ScheduledTaskHandoverContext = {
  db: Database;
  jobs: ScheduledFireJobs;
  /** Null when this process runs no Temporal engine (Postgres-only). */
  temporal: ScheduledTaskTemporalPort | null;
  logger?: Pick<Console, "info" | "warn" | "error">;
};

export type ScheduledTaskHandoverTask = Pick<
  ScheduledTask,
  "id" | "workspaceId" | "temporalScheduleId"
>;

export type ScheduledTaskHandoverResult = {
  /** The recorded owner afterwards (a task without a row is Temporal's). */
  owner: ScheduledTaskOrchestrationBackend;
  /**
   * - `settled`: owned by the target, nothing pending (or nothing to own:
   *   deleted or manual task).
   * - `deferred`: a fire is running; nothing changed that blocks writes to
   *   the current owner. Retry later.
   * - `pending`: a step is unfinished (the Temporal schedule is paused for
   *   the move, or its re-creation is incomplete); retry later.
   */
  state: "settled" | "deferred" | "pending";
};

const LOCK_TIMEOUT = "5s";
const MAX_STEPS = 8;

type StepOutcome = { kind: "continue" } | { kind: "stop"; result: ScheduledTaskHandoverResult };

/** Lock the task's schedule writer key in `tx`, as the Temporal schedule synchronizer does. */
export async function lockScheduledTaskScheduleWriter(
  tx: Database,
  temporalScheduleId: string,
): Promise<void> {
  await tx.execute(sql`select set_config('lock_timeout', ${LOCK_TIMEOUT}, true)`);
  await tx.execute(sql`select pg_advisory_xact_lock(
    hashtextextended(${`scheduled-task-temporal:${temporalScheduleId}`}, 0)
  )`);
}

function liveTask(
  task: (ScheduledTask & { deletedAt: string | null }) | null,
): ScheduledTask | null {
  if (!task || task.deletedAt !== null || task.schedule.type === "manual") return null;
  const { deletedAt: _deletedAt, ...live } = task;
  return live;
}

/**
 * Move the task's schedule to `target`, as far as it can go now. Takes the
 * task's schedule writer lock per step, so call it without holding it.
 */
export async function moveScheduledTaskSchedule(
  context: ScheduledTaskHandoverContext,
  task: ScheduledTaskHandoverTask,
  target: ScheduledTaskOrchestrationBackend,
): Promise<ScheduledTaskHandoverResult> {
  if (target === "temporal" && !context.temporal) {
    throw new Error("Moving a schedule to Temporal needs the Temporal engine");
  }
  for (let step = 0; step < MAX_STEPS; step += 1) {
    const outcome = await context.db.transaction(async (tx) => {
      await lockScheduledTaskScheduleWriter(tx, task.temporalScheduleId);
      return await withWorkspaceRls(tx, task.workspaceId, async (scoped) =>
        handoverStep(context, scoped, task, target),
      );
    });
    if (outcome.kind === "stop") return outcome.result;
  }
  return { owner: target === "postgres" ? "temporal" : "postgres", state: "pending" };
}

async function handoverStep(
  context: ScheduledTaskHandoverContext,
  tx: Database,
  task: ScheduledTaskHandoverTask,
  target: ScheduledTaskOrchestrationBackend,
): Promise<StepOutcome> {
  const current = await getScheduledTaskIncludingDeleted(tx, task.workspaceId, task.id);
  if (current && current.temporalScheduleId !== task.temporalScheduleId) {
    throw new Error("Scheduled task Temporal identity changed");
  }
  const live = liveTask(current);
  const row = await lockScheduledTaskOrchestration(tx, task.id);
  const temporal = context.temporal;
  const nowMs = await databaseClockMs(tx);
  const stop = (
    owner: ScheduledTaskOrchestrationBackend,
    state: ScheduledTaskHandoverResult["state"],
  ) => ({ kind: "stop", result: { owner, state } }) as const;

  // Unfinished steps first, whatever the target.
  if (row?.handover?.direction === "to_postgres" && row.handover.phase === "deleting") {
    if (temporal) await temporal.remove(task.temporalScheduleId);
    else
      context.logger?.warn("A Temporal schedule moved to Postgres was left paused", {
        taskId: task.id,
      });
    await saveScheduledTaskOrchestration(tx, { ...row, handover: null });
    return { kind: "continue" };
  }
  if (row?.handover?.direction === "to_temporal") {
    if (!live) {
      if (temporal) await temporal.remove(task.temporalScheduleId);
      await deleteScheduledTaskOrchestration(tx, task.id);
      return stop("temporal", "settled");
    }
    if (!temporal) {
      // A rollback interrupted before Temporal was reached, and this process
      // has no Temporal engine: keep the schedule here from where it stopped.
      await saveScheduledTaskOrchestration(tx, {
        ...row,
        backend: "postgres",
        handover: null,
        nextFireAtMs: nowMs,
      });
      return { kind: "continue" };
    }
    await finishMoveToTemporal(temporal, live, row);
    await deleteScheduledTaskOrchestration(tx, task.id);
    return { kind: "continue" };
  }
  if (row?.handover?.direction === "to_postgres" && row.handover.phase === "pausing") {
    if (!live) {
      // Deleted or now manual mid-move: the Temporal schedule goes too.
      if (temporal) await temporal.remove(task.temporalScheduleId);
      await deleteScheduledTaskOrchestration(tx, task.id);
      return stop("temporal", "settled");
    }
    return await continueMoveToPostgres(context, tx, live, row, nowMs);
  }

  const owner = row?.backend ?? "temporal";
  if (!live) {
    // Nothing to own. The synchronizer removes a Postgres row of a deleted
    // task; a Temporal-owned one has no row.
    return stop(owner, "settled");
  }
  if (owner === target) return stop(owner, "settled");

  if (target === "postgres") {
    if (!temporal) {
      // Postgres-only: no Temporal Schedule to read; the task's schedule
      // starts here now.
      const applied = await applyScheduledTaskSchedule({
        tx,
        jobs: context.jobs,
        identity: identityOf(live),
        row: null,
        applied: appliedScheduleOf(live),
        nowMs,
      });
      await saveScheduledTaskOrchestration(tx, applied.row);
      return stop("postgres", "settled");
    }
    const description = await temporal.describe(task.temporalScheduleId);
    if (!description) {
      // No Temporal Schedule (never created, or already gone): start here now.
      const applied = await applyScheduledTaskSchedule({
        tx,
        jobs: context.jobs,
        identity: identityOf(live),
        row: null,
        applied: appliedScheduleOf(live),
        nowMs,
      });
      await saveScheduledTaskOrchestration(tx, applied.row);
      return stop("postgres", "settled");
    }
    const overlap = appliedScheduleOf(live).overlapPolicy;
    if (description.runningActions > 0 && overlap !== "allow_all")
      return stop("temporal", "deferred");
    await saveScheduledTaskOrchestration(
      tx,
      placeholderRow(live, nowMs, {
        direction: "to_postgres",
        phase: "pausing",
        atMs: nowMs,
        nextActionMs: description.nextActionMs,
      }),
    );
    return { kind: "continue" };
  }

  // Postgres to Temporal.
  if (!row) return stop("temporal", "settled");
  const advance = await advanceScheduledTaskFires({ tx, jobs: context.jobs, row, nowMs });
  if (await scheduledFireRunning(tx, context.jobs, advance.row)) {
    await saveScheduledTaskOrchestration(tx, advance.row);
    return stop("postgres", "deferred");
  }
  await saveScheduledTaskOrchestration(tx, {
    ...advance.row,
    backend: "temporal",
    nextFireAtMs: null,
    handover: { direction: "to_temporal", atMs: nowMs, fromMs: advance.row.processedThroughMs },
  });
  return { kind: "continue" };
}

function identityOf(task: ScheduledTask) {
  return {
    taskId: task.id,
    accountId: task.accountId,
    workspaceId: task.workspaceId,
    temporalScheduleId: task.temporalScheduleId,
  };
}

function placeholderRow(
  task: ScheduledTask,
  nowMs: number,
  handover: ScheduledTaskOrchestration["handover"],
): ScheduledTaskOrchestration {
  const applied = appliedScheduleOf(task);
  return {
    ...identityOf(task),
    backend: "temporal",
    appliedSchedule: applied.schedule,
    overlapPolicy: applied.overlapPolicy,
    paused: applied.paused,
    nextFireAtMs: null,
    processedThroughMs: nowMs,
    specUpdatedAtMs: nowMs,
    bufferedFireAtMs: null,
    runningFireKey: null,
    remainingActions: null,
    claimUntilMs: null,
    handover,
  };
}

async function continueMoveToPostgres(
  context: ScheduledTaskHandoverContext,
  tx: Database,
  task: ScheduledTask,
  row: ScheduledTaskOrchestration,
  nowMs: number,
): Promise<StepOutcome> {
  const intent = row.handover;
  if (intent?.direction !== "to_postgres" || intent.phase !== "pausing") {
    throw new Error("Not a schedule being paused for the Postgres orchestrator");
  }
  const applied = appliedScheduleOf(task);
  const temporal = context.temporal;
  const description = temporal ? await temporal.describe(task.temporalScheduleId) : null;
  if (!temporal || !description) {
    // The schedule is gone (or Temporal is no longer run here): every time
    // from the recorded first upcoming action on is the Postgres side's.
    const fromMs =
      intent.nextActionMs === null ? nowMs : Math.min(nowMs, intent.nextActionMs - 1_000);
    await saveScheduledTaskOrchestration(tx, {
      ...row,
      backend: "postgres",
      appliedSchedule: applied.schedule,
      overlapPolicy: applied.overlapPolicy,
      paused: applied.paused,
      processedThroughMs: fromMs,
      specUpdatedAtMs: fromMs,
      remainingActions: task.schedule.type === "once" ? 1 : null,
      nextFireAtMs: nowMs,
      handover: null,
    });
    return { kind: "stop", result: { owner: "postgres", state: "settled" } };
  }
  if (!description.paused) {
    // N0 from a describe before the pause bounds every time the paused
    // schedule may have dropped.
    await saveScheduledTaskOrchestration(tx, {
      ...row,
      handover: { ...intent, nextActionMs: description.nextActionMs },
    });
    await temporal.pause(task.temporalScheduleId, HANDOVER_PAUSE_NOTE);
    return { kind: "continue" };
  }
  if (description.runningActions > 0 && applied.overlapPolicy !== "allow_all") {
    // Stays paused; the running fire is short (it only dispatches the run).
    return { kind: "stop", result: { owner: "temporal", state: "pending" } };
  }
  const lastActionMs = description.lastActionScheduledMs;
  const watermarkMs =
    intent.nextActionMs === null
      ? Math.max(nowMs, lastActionMs ?? Number.NEGATIVE_INFINITY)
      : Math.max(intent.nextActionMs - 1_000, lastActionMs ?? Number.NEGATIVE_INFINITY);
  const specUpdatedAtMs = description.lastUpdatedAtMs ?? description.createdAtMs;
  const remainingActions = description.remainingActions;
  let bufferedFireAtMs: number | null = null;
  if (applied.overlapPolicy === "buffer_one" && !applied.paused && remainingActions !== 0) {
    // A BUFFER_ONE start waiting for the last action when the pause dropped it.
    const spec = compileScheduledTaskSpec(applied.schedule);
    const afterMs = Math.max(lastActionMs ?? Number.NEGATIVE_INFINITY, specUpdatedAtMs - 1);
    const candidate =
      spec && Number.isFinite(afterMs) ? nextScheduleTimeAfterMs(spec, afterMs) : null;
    if (
      candidate !== null &&
      candidate <= watermarkMs &&
      nowMs - candidate <= SCHEDULED_TASK_CATCHUP_WINDOW_MS
    ) {
      bufferedFireAtMs = candidate;
    }
  }
  await saveScheduledTaskOrchestration(tx, {
    ...row,
    backend: "postgres",
    appliedSchedule: applied.schedule,
    overlapPolicy: applied.overlapPolicy,
    paused: applied.paused,
    processedThroughMs: watermarkMs,
    specUpdatedAtMs,
    bufferedFireAtMs,
    runningFireKey: null,
    remainingActions,
    nextFireAtMs: nowMs,
    claimUntilMs: null,
    handover: { direction: "to_postgres", phase: "deleting", atMs: nowMs },
  });
  return { kind: "continue" };
}

/** Create the Temporal schedule and backfill what neither side processed. */
async function finishMoveToTemporal(
  temporal: ScheduledTaskTemporalPort,
  task: ScheduledTask,
  row: ScheduledTaskOrchestration,
): Promise<void> {
  if (row.handover?.direction !== "to_temporal")
    throw new Error("Not a schedule moving to Temporal");
  await temporal.upsert(task);
  const description = await temporal.describe(task.temporalScheduleId);
  if (!description) throw new Error("The Temporal schedule was not created");
  const applied = appliedScheduleOf(task);
  // The new schedule processes nominal times after its creation; the gap
  // (fromMs, createdAt] gets a backfill (Temporal includes both ends),
  // bounded like the catch-up window. A re-run after a crash backfills the
  // same times again; their fires share the producer key, so a time still
  // yields one run.
  const startMs = Math.max(
    row.handover.fromMs + 1,
    description.createdAtMs - SCHEDULED_TASK_CATCHUP_WINDOW_MS,
  );
  const endMs = description.createdAtMs;
  if (applied.paused || row.remainingActions === 0 || startMs > endMs) return;
  const spec = compileScheduledTaskSpec(applied.schedule);
  const first = spec ? nextScheduleTimeAfterMs(spec, startMs - 1) : null;
  if (first === null || first > endMs) return;
  await temporal.backfill(task.temporalScheduleId, {
    startMs,
    endMs,
    overlap: applied.overlapPolicy,
  });
}

export type ScheduledTaskHandoverSweepResult = {
  listed: number;
  settled: number;
  deferred: number;
  pending: number;
  failed: number;
};

/**
 * Move every task the other backend owns (and finish unfinished handovers)
 * to `primary`, a page at a time. Transitional and Postgres-only API
 * processes run it on an interval.
 */
export async function runScheduledTaskHandoverSweep(
  context: ScheduledTaskHandoverContext & {
    primary: ScheduledTaskOrchestrationBackend;
    pageSize?: number;
    maxPages?: number;
  },
): Promise<ScheduledTaskHandoverSweepResult> {
  const result: ScheduledTaskHandoverSweepResult = {
    listed: 0,
    settled: 0,
    deferred: 0,
    pending: 0,
    failed: 0,
  };
  let after: string | null = null;
  for (let page = 0; page < (context.maxPages ?? 20); page += 1) {
    const refs = await listScheduledTaskHandoverCandidates(context.db, {
      backend: context.primary,
      after,
      limit: context.pageSize ?? 100,
    });
    if (refs.length === 0) break;
    result.listed += refs.length;
    for (const ref of refs) {
      try {
        const task = await getScheduledTaskIncludingDeleted(
          context.db,
          ref.workspaceId,
          ref.taskId,
        );
        if (!task) continue;
        const moved = await moveScheduledTaskSchedule(context, task, context.primary);
        result[moved.state] += 1;
      } catch (error) {
        result.failed += 1;
        (context.logger ?? console).warn(
          "Moving a scheduled task's schedule failed; the sweep retries it",
          {
            taskId: ref.taskId,
            workspaceId: ref.workspaceId,
            error: error instanceof Error ? error.message : String(error),
          },
        );
      }
    }
    after = refs[refs.length - 1]!.taskId;
    if (refs.length < (context.pageSize ?? 100)) break;
  }
  return result;
}

export type ScheduledTaskHandoverSweepHandle = { close(): Promise<void> };

/**
 * Run the handover sweep every `intervalMs` until closed. While the routines
 * are withheld from this role (migration 1875 creates them withheld; the
 * grant migration of the following release grants them) it moves nothing,
 * so schedules stay where they fire, checks the grant again every
 * `grantRecheckMs`, and once granted starts without a restart.
 */
export function startScheduledTaskHandoverSweep(
  context: ScheduledTaskHandoverContext & {
    primary: ScheduledTaskOrchestrationBackend;
    intervalMs?: number;
    grantRecheckMs?: number;
    grants?: ScheduledTaskOrchestrationGrantProbe;
  },
): ScheduledTaskHandoverSweepHandle {
  const logger = context.logger ?? console;
  const intervalMs = context.intervalMs ?? 30_000;
  const grantRecheckMs = context.grantRecheckMs ?? SCHEDULED_TASK_ORCHESTRATION_GRANT_RECHECK_MS;
  const grants =
    context.grants ??
    scheduledTaskOrchestrationGrantProbe(context.db, { recheckMs: grantRecheckMs });
  const state = { closed: false };
  let granted = false;
  let reportedWithheld = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let wake: (() => void) | null = null;
  const loop = (async () => {
    while (!state.closed) {
      try {
        if (!granted) {
          granted = await grants.granted();
          if (!granted && !reportedWithheld) {
            reportedWithheld = true;
            // The synchronizer keeps schedules on Temporal when it runs and
            // refuses active ones without it; the worker's tick logs the
            // missing grant as an error. This only explains the idle sweep.
            logger.warn(
              `Scheduled task handover sweep is idle. ${SCHEDULED_TASK_ORCHESTRATION_GRANT_MISSING}.`,
              { check: SCHEDULED_TASK_ORCHESTRATION_GRANT_CHECK_SQL },
            );
          } else if (granted && reportedWithheld) {
            logger.info("Scheduled task handover sweep runs: the scheduled-task grant is present");
          }
        }
        if (granted) {
          const swept = await runScheduledTaskHandoverSweep(context);
          if (swept.failed > 0 || swept.pending > 0) {
            logger.warn("Scheduled task handover sweep left work for its next pass", swept);
          }
        }
      } catch (error) {
        logger.error("Scheduled task handover sweep failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
      if (state.closed) break;
      await new Promise<void>((resolve) => {
        wake = resolve;
        timer = setTimeout(resolve, granted ? intervalMs : Math.min(intervalMs, grantRecheckMs));
      });
      wake = null;
    }
  })();
  return {
    async close() {
      state.closed = true;
      if (timer) clearTimeout(timer);
      (wake as (() => void) | null)?.();
      await loop;
    },
  };
}
