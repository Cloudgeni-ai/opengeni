import type { ScheduledTask } from "@opengeni/contracts";
import { appliedScheduleOf, SCHEDULED_TASK_CATCHUP_WINDOW_MS } from "./state";
import { compileScheduledTaskSpec, nextScheduleTimeAfterMs, repeatedLocalTime } from "./calculator";
import {
  advanceScheduledTaskFires,
  applyScheduledTaskSchedule,
  scheduledFireRunning,
  type ScheduledFireJobs,
} from "./fires";
import {
  getScheduledTaskIncludingDeleted,
  getScheduledTaskWithClockIncludingDeleted,
  markScheduledTaskTemporalSpecSynced,
  withWorkspaceRls,
  type Database,
} from "@opengeni/db";
import { orchestratorLogMessage } from "../metrics";
import {
  describeOrchestratorError,
  ORCHESTRATOR_POSTGRES_PRIMARY_WINDOW_MS,
  orchestratorPostgresPrimarySeen,
  recordOrchestratorPostgresPrimarySeen,
} from "../sql/sessions";
import {
  databaseClockMs,
  deleteScheduledTaskOrchestration,
  listScheduledTaskHandoverCandidates,
  listWorkspaceScheduledTasksNotOnPostgres,
  lockScheduledTaskOrchestration,
  readScheduledTaskOrchestration,
  saveScheduledTaskOrchestration,
  withScheduledTaskScope,
  type ScheduledTaskOrchestration,
  type ScheduledTaskOrchestrationBackend,
  type ScheduledTaskRef,
} from "../sql/schedules";
import { sql } from "drizzle-orm";
import type { ScheduledTaskTemporalPort } from "./temporal-port";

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
 *      or while the clocks of a calendar schedule's time zone show a local
 *      time for the second time (the night they go back), defer. Flip the
 *      owner to temporal with fromMs = T1.
 *   2. create the Temporal schedule (it processes from its creation C on),
 *      backfill (T1, C], and drop the row.
 * A started handover finishes before one in the other direction begins.
 */

const HANDOVER_PAUSE_NOTE = "Opengeni is moving this schedule to the Postgres orchestrator";

export type ScheduledTaskHandoverContext = {
  db: Database;
  jobs: ScheduledFireJobs;
  /** Null when this process runs no Temporal engine (Postgres-only). */
  temporal: ScheduledTaskTemporalPort | null;
  logger?: Pick<Console, "info" | "warn" | "error">;
  /** Defaults to POSTGRES_PRIMARY_PRECEDENCE_MS (tests shorten it). */
  postgresPrecedenceMs?: number;
  /** The clock a step reads; defaults to the database's (tests move it). */
  clockMs?: (db: Database) => Promise<number>;
};

/** Workspaces that run on Postgres while the deployment's primary is Temporal (§3.1). */
export type ScheduledTaskWorkspaceEngines = { postgresWorkspaces(): string[] };

/**
 * Where the next handover sweep pass resumes listing candidates: after
 * `afterTaskId`, or from the lowest task id when null. A pass that stops at
 * its page limit leaves it at the last task it listed, and one that reaches
 * the last candidate wraps it to the start, so candidates that keep failing
 * cannot hold back the tasks after them. In memory, per sweep.
 */
export type ScheduledTaskHandoverSweepCursor = { afterTaskId: string | null };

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
   * - `yielded`: a move to Temporal that did not start because a
   *   Postgres-primary API has precedence (postgresPrimaryHasPrecedence);
   *   Postgres keeps the schedule and writes go to it.
   */
  state: "settled" | "deferred" | "pending" | "yielded";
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
  task: (ScheduledTask & { deletedAt: string | null; clockRevision?: number }) | null,
): ScheduledTask | null {
  if (!task || task.deletedAt !== null || task.schedule.type === "manual") return null;
  const { deletedAt: _deletedAt, clockRevision: _clockRevision, ...live } = task;
  return live;
}

/**
 * Delete the orchestration row (and its claims row) of a task that is
 * tombstoned or gone, in `tx` under the task's schedule writer lock and its
 * workspace scope. A live task, or a row under another schedule id, is left
 * alone. True when a row was deleted.
 */
export async function forgetRemovedScheduledTask(
  tx: Database,
  taskId: string,
  temporalScheduleId: string,
): Promise<boolean> {
  const row = await lockScheduledTaskOrchestration(tx, taskId);
  if (!row || row.temporalScheduleId !== temporalScheduleId) return false;
  const current = await getScheduledTaskIncludingDeleted(tx, row.workspaceId, taskId);
  if (current && current.deletedAt === null) return false;
  await deleteScheduledTaskOrchestration(tx, taskId);
  return true;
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
  // The task and its clock revision in one snapshot: what is applied below
  // is stamped with the revision of the schedule it applies.
  const current = await getScheduledTaskWithClockIncludingDeleted(tx, task.workspaceId, task.id);
  if (current && current.temporalScheduleId !== task.temporalScheduleId) {
    throw new Error("Scheduled task Temporal identity changed");
  }
  const live = liveTask(current);
  const clockRevision = current?.clockRevision ?? 0;
  const row = await lockScheduledTaskOrchestration(tx, task.id);
  const temporal = context.temporal;
  const nowMs = await (context.clockMs ?? databaseClockMs)(tx);
  const stop = (
    owner: ScheduledTaskOrchestrationBackend,
    state: ScheduledTaskHandoverResult["state"],
  ) => ({ kind: "stop", result: { owner, state } }) as const;

  // Unfinished steps first, whatever the target.
  if (row?.handover?.direction === "to_postgres" && row.handover.phase === "deleting") {
    if (temporal) await temporal.remove(task.temporalScheduleId);
    else
      context.logger?.warn(
        orchestratorLogMessage("A Temporal schedule moved to Postgres was left paused", {
          taskId: task.id,
        }),
      );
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
      await recordScheduleSpecCurrent(tx, live, clockRevision);
      return { kind: "continue" };
    }
    await finishMoveToTemporal(temporal, live, row, clockRevision);
    await recordScheduleSpecCurrent(tx, live, clockRevision);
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
    return await continueMoveToPostgres(context, tx, live, clockRevision, row, nowMs);
  }

  const owner = row?.backend ?? "temporal";
  if (!live) {
    // Nothing to own (deleted, or now manual). Drop the row as the sync
    // does, so a task without a next fire (paused, finished run-once, past
    // its end) does not stay counted by either drain check.
    if (!row) return stop(owner, "settled");
    if (temporal) await temporal.remove(task.temporalScheduleId);
    await deleteScheduledTaskOrchestration(tx, task.id);
    return stop("temporal", "settled");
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
        clockRevision,
        nowMs,
      });
      await saveScheduledTaskOrchestration(tx, applied.row);
      await recordScheduleSpecCurrent(tx, live, clockRevision);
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
        clockRevision,
        nowMs,
      });
      await saveScheduledTaskOrchestration(tx, applied.row);
      await recordScheduleSpecCurrent(tx, live, clockRevision);
      return stop("postgres", "settled");
    }
    const overlap = appliedScheduleOf(live).overlapPolicy;
    if (description.runningActions > 0 && overlap !== "allow_all")
      return stop("temporal", "deferred");
    await saveScheduledTaskOrchestration(
      tx,
      placeholderRow(live, clockRevision, nowMs, {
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
  // Checked under the writer lock before the move starts (a started one
  // finishes above): while a Postgres-primary API runs, Postgres keeps the
  // schedule, whether a Temporal-primary sweep or schedule edit asks.
  if (await postgresPrimaryHasPrecedence(tx, context)) return stop("postgres", "yielded");
  const advance = await advanceScheduledTaskFires({ tx, jobs: context.jobs, row, nowMs });
  if (
    (await scheduledFireRunning(tx, context.jobs, advance.row)) ||
    (live.schedule.type === "calendar" && repeatedLocalTime(live.schedule.timeZone, nowMs))
  ) {
    // A Temporal Schedule created while the clocks repeat an hour can skip
    // that night's fire or fire it an hour late (its search starts at its
    // creation's local time), so the move waits for the hour to end.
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

/**
 * Record that the task's schedule now fires on the days the clocks skip its
 * local time (docs/scheduled-task-access.md, "Missed and repeated fires"):
 * the API wrote those fires into its Temporal spec, or the Postgres
 * calculator computes them itself. Without it each calendar fire of the task
 * would ask for a schedule reconciliation. Best effort, in its own savepoint:
 * a later fire asks again.
 */
export async function recordScheduleSpecCurrent(
  tx: Database,
  task: Pick<ScheduledTask, "id" | "workspaceId">,
  clockRevision: number,
): Promise<void> {
  const identity = { workspaceId: task.workspaceId, taskId: task.id };
  // Recorded for the clock revision read with the schedule just applied
  // (main's #8936): after a later edit the mark is not recorded, and that
  // edit's own write records it.
  await markScheduledTaskTemporalSpecSynced(tx, { ...identity, clockRevision }).catch(
    () => undefined,
  );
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
  clockRevision: number,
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
    appliedClockRevision: clockRevision,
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
  clockRevision: number,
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
      appliedClockRevision: clockRevision,
      processedThroughMs: fromMs,
      specUpdatedAtMs: fromMs,
      remainingActions: task.schedule.type === "once" ? 1 : null,
      nextFireAtMs: nowMs,
      handover: null,
    });
    await recordScheduleSpecCurrent(tx, task, clockRevision);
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
    appliedClockRevision: clockRevision,
    processedThroughMs: watermarkMs,
    specUpdatedAtMs,
    bufferedFireAtMs,
    runningFireKey: null,
    remainingActions,
    nextFireAtMs: nowMs,
    claimUntilMs: null,
    handover: { direction: "to_postgres", phase: "deleting", atMs: nowMs },
  });
  await recordScheduleSpecCurrent(tx, task, clockRevision);
  return { kind: "continue" };
}

/** Create the Temporal schedule and backfill what neither side processed. */
async function finishMoveToTemporal(
  temporal: ScheduledTaskTemporalPort,
  task: ScheduledTask,
  row: ScheduledTaskOrchestration,
  clockRevision: number,
): Promise<void> {
  if (row.handover?.direction !== "to_temporal")
    throw new Error("Not a schedule moving to Temporal");
  // The schedule's fires carry the task's current clock revision, as the
  // API's own Temporal schedule writes do.
  await temporal.upsert(task, clockRevision);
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
  /**
   * A Temporal-primary sweep that moved nothing because a Postgres-primary
   * sweep ran within POSTGRES_PRIMARY_PRECEDENCE_MS.
   */
  yieldedToPostgresPrimary?: boolean;
};

/**
 * How long after the last Postgres-primary sweep pass (every 30 s) a
 * Temporal-primary sweep still moves nothing. Two kinds of API can run at
 * once (OPENGENI_ORCHESTRATOR=postgres set on some APIs only, or a rolling
 * flip): without this the two sweeps move every schedule back and forth on
 * each pass. Postgres takes precedence; once no Postgres-primary API has run
 * a pass for this long (a rollback to Temporal), Temporal-primary sweeps move
 * the schedules back.
 */
const POSTGRES_PRIMARY_PRECEDENCE_MS = ORCHESTRATOR_POSTGRES_PRIMARY_WINDOW_MS;

/**
 * How often a running Postgres-primary handover sweep refreshes
 * `postgres_primary_seen_at`, on its own timer: a pass can take longer than
 * the precedence window, and must not look stopped while it runs.
 */
const POSTGRES_PRIMARY_HEARTBEAT_MS = 30_000;

/**
 * The shared precedence rule: a Postgres-primary sweep refreshed the cutover
 * marker within the precedence window, so nothing moves a schedule from
 * Postgres to Temporal (neither a Temporal-primary sweep nor a
 * Temporal-primary schedule edit).
 */
export async function postgresPrimaryHasPrecedence(
  db: Database,
  context: Pick<ScheduledTaskHandoverContext, "postgresPrecedenceMs">,
): Promise<boolean> {
  return await orchestratorPostgresPrimarySeen(
    db,
    context.postgresPrecedenceMs ?? POSTGRES_PRIMARY_PRECEDENCE_MS,
  );
}

/**
 * Move every task the other backend owns (and finish unfinished handovers)
 * to `primary`, a page at a time. Transitional and Postgres-only API
 * processes run it on an interval. Tasks with an orchestration row are listed
 * from its content-free claims row; a task Temporal owns without a row yet
 * is found from its Temporal Schedule (transitional mode, Postgres primary).
 * Either way the task itself is read inside its workspace scope.
 * A Temporal-primary sweep stops at the first move that yields to a
 * Postgres-primary API (each move checks precedence under its lock).
 *
 * With a Temporal primary and `workspaces` (§3.1), the schedules of
 * workspaces on Postgres are left there and their remaining Temporal-owned
 * tasks are moved to Postgres.
 */
export async function runScheduledTaskHandoverSweep(
  context: ScheduledTaskHandoverContext & {
    primary: ScheduledTaskOrchestrationBackend;
    workspaces?: ScheduledTaskWorkspaceEngines;
    pageSize?: number;
    maxPages?: number;
    /** Carried from pass to pass; without one, each pass lists from the start. */
    cursor?: ScheduledTaskHandoverSweepCursor;
  },
): Promise<ScheduledTaskHandoverSweepResult> {
  const result: ScheduledTaskHandoverSweepResult = {
    listed: 0,
    settled: 0,
    deferred: 0,
    pending: 0,
    failed: 0,
  };
  if (context.primary === "postgres") {
    await recordOrchestratorPostgresPrimarySeen(context.db);
  } else if (await postgresPrimaryHasPrecedence(context.db, context)) {
    return { ...result, yieldedToPostgresPrimary: true };
  }
  const logger = context.logger ?? console;
  const pageSize = context.pageSize ?? 100;
  const maxPages = context.maxPages ?? 20;
  const onPostgres =
    context.primary === "temporal" ? (context.workspaces?.postgresWorkspaces() ?? []) : [];
  const visited = new Set<string>();
  const move = async (
    ref: ScheduledTaskRef,
    temporalScheduleId: string | null,
    target: ScheduledTaskOrchestrationBackend = context.primary,
  ) => {
    visited.add(ref.taskId);
    try {
      const task = await getScheduledTaskIncludingDeleted(context.db, ref.workspaceId, ref.taskId);
      if (!task) {
        // A row whose task is gone (its foreign key normally deletes it).
        if (temporalScheduleId === null && (await forgetOrphanedScheduledTask(context, ref))) {
          result.settled += 1;
        }
        return;
      }
      // A Temporal Schedule names its task in its memo; skip one that does
      // not match the task (a stale or foreign schedule is not this task's).
      if (
        temporalScheduleId !== null &&
        (task.accountId !== ref.accountId || task.temporalScheduleId !== temporalScheduleId)
      ) {
        return;
      }
      const moved = await moveScheduledTaskSchedule(context, task, target);
      if (moved.state === "yielded") {
        result.yieldedToPostgresPrimary = true;
        return;
      }
      result[moved.state] += 1;
    } catch (error) {
      result.failed += 1;
      logger.warn(
        orchestratorLogMessage("Moving a scheduled task's schedule failed; the sweep retries it", {
          taskId: ref.taskId,
          workspaceId: ref.workspaceId,
          error: describeOrchestratorError(error),
        }),
      );
    }
  };

  const cursor = context.cursor ?? { afterTaskId: null };
  let after = cursor.afterTaskId;
  // A pass that resumed after the start wraps to it once it lists the last
  // candidate, and stops where it began.
  let wrapped = after === null;
  cursor.afterTaskId = null;
  for (let page = 0; page < maxPages; page += 1) {
    const refs = await listScheduledTaskHandoverCandidates(context.db, {
      backend: context.primary,
      after,
      limit: pageSize,
      excludeWorkspaceIds: onPostgres,
    });
    const fresh = refs.filter((ref) => !visited.has(ref.taskId));
    result.listed += fresh.length;
    for (const ref of fresh) {
      await move(ref, null);
      if (result.yieldedToPostgresPrimary) return result;
    }
    // Back where this pass began: the next one starts from the start.
    if (fresh.length < refs.length) break;
    if (refs.length === pageSize) {
      // More may follow: the next page, or the next pass, resumes from here.
      after = refs[refs.length - 1]!.taskId;
      cursor.afterTaskId = after;
      continue;
    }
    cursor.afterTaskId = null;
    if (wrapped) break;
    wrapped = true;
    after = null;
  }

  if (context.primary === "postgres" && context.temporal) {
    let schedules: Awaited<ReturnType<ScheduledTaskTemporalPort["listScheduledTaskSchedules"]>>;
    try {
      schedules = await context.temporal.listScheduledTaskSchedules(pageSize * maxPages);
    } catch (error) {
      result.failed += 1;
      logger.warn(
        orchestratorLogMessage(
          "Listing Temporal schedules for the handover failed; the sweep retries",
          { error: describeOrchestratorError(error) },
        ),
      );
      return result;
    }
    for (const schedule of schedules) {
      if (visited.has(schedule.taskId)) continue;
      result.listed += 1;
      await move(schedule, schedule.scheduleId);
    }
  }
  for (const workspaceId of onPostgres) {
    let afterTask: string | null = null;
    for (let page = 0; page < maxPages; page += 1) {
      const refs = await listWorkspaceScheduledTasksNotOnPostgres(context.db, {
        workspaceId,
        after: afterTask,
        limit: pageSize,
      });
      result.listed += refs.length;
      for (const ref of refs) await move(ref, null, "postgres");
      if (refs.length < pageSize) break;
      afterTask = refs[refs.length - 1]!.taskId;
    }
  }
  return result;
}

/** Delete the orchestration row of a task that no longer exists, under its writer lock. */
async function forgetOrphanedScheduledTask(
  context: ScheduledTaskHandoverContext,
  ref: ScheduledTaskRef,
): Promise<boolean> {
  const row = await withScheduledTaskScope(context.db, ref, (tx) =>
    readScheduledTaskOrchestration(tx, ref.taskId),
  );
  if (!row) return false;
  return await context.db.transaction(async (tx) => {
    await lockScheduledTaskScheduleWriter(tx, row.temporalScheduleId);
    const deleted = await withWorkspaceRls(tx, ref.workspaceId, (scoped) =>
      forgetRemovedScheduledTask(scoped, ref.taskId, row.temporalScheduleId),
    );
    if (deleted && context.temporal) await context.temporal.remove(row.temporalScheduleId);
    return deleted;
  });
}

export type ScheduledTaskHandoverSweepHandle = { close(): Promise<void> };

/**
 * Run the handover sweep every `intervalMs` until closed. A Postgres-primary
 * sweep also refreshes its precedence every `primaryHeartbeatMs`, however
 * long a pass takes.
 */
export function startScheduledTaskHandoverSweep(
  context: ScheduledTaskHandoverContext & {
    primary: ScheduledTaskOrchestrationBackend;
    workspaces?: ScheduledTaskWorkspaceEngines;
    pageSize?: number;
    maxPages?: number;
    intervalMs?: number;
    primaryHeartbeatMs?: number;
  },
): ScheduledTaskHandoverSweepHandle {
  const logger = context.logger ?? console;
  const intervalMs = context.intervalMs ?? 30_000;
  const cursor: ScheduledTaskHandoverSweepCursor = { afterTaskId: null };
  const state = { closed: false };
  let yielding = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let wake: (() => void) | null = null;
  let beating = false;
  const heartbeat =
    context.primary === "postgres"
      ? setInterval(() => {
          if (beating || state.closed) return;
          beating = true;
          recordOrchestratorPostgresPrimarySeen(context.db)
            .catch((error: unknown) => {
              logger.warn(
                orchestratorLogMessage(
                  "Refreshing the Postgres-primary schedule handover precedence failed",
                  { error: describeOrchestratorError(error) },
                ),
              );
            })
            .finally(() => {
              beating = false;
            });
        }, context.primaryHeartbeatMs ?? POSTGRES_PRIMARY_HEARTBEAT_MS)
      : null;
  const loop = (async () => {
    while (!state.closed) {
      try {
        const swept = await runScheduledTaskHandoverSweep({ ...context, cursor });
        const yielded = swept.yieldedToPostgresPrimary === true;
        if (yielded !== yielding) {
          yielding = yielded;
          logger.info(
            yielded
              ? "A Postgres-primary API runs the schedule handover: this Temporal-primary API moves no schedules while it does"
              : "No Postgres-primary API runs the schedule handover any more: this Temporal-primary API moves schedules back to Temporal",
          );
        }
        if (swept.failed > 0 || swept.pending > 0) {
          logger.warn(
            orchestratorLogMessage("Scheduled task handover sweep left work for its next pass", {
              listed: swept.listed,
              settled: swept.settled,
              deferred: swept.deferred,
              pending: swept.pending,
              failed: swept.failed,
            }),
          );
        }
      } catch (error) {
        logger.error(
          orchestratorLogMessage("Scheduled task handover sweep failed", {
            error: describeOrchestratorError(error),
          }),
        );
      }
      if (state.closed) break;
      await new Promise<void>((resolve) => {
        wake = resolve;
        timer = setTimeout(resolve, intervalMs);
      });
      wake = null;
    }
  })();
  return {
    async close() {
      state.closed = true;
      if (heartbeat) clearInterval(heartbeat);
      if (timer) clearTimeout(timer);
      (wake as (() => void) | null)?.();
      await loop;
    },
  };
}
