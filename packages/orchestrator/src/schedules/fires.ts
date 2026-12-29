import type { Database } from "@opengeni/db";
import type { OrchestratorJobs } from "../sql/jobs";
import type { ScheduledTaskOrchestration } from "../sql/schedules";
import { requireComputableSchedule, scheduledActionWorkflowId } from "./calculator";
import {
  initialScheduleFireState,
  nextScheduleCheckMs,
  processScheduleDue,
  updatedScheduleFireState,
  type AppliedSchedule,
  type ScheduleFireState,
  type ScheduleProcessResult,
} from "./state";

/**
 * Firing a Postgres-owned user schedule (docs/postgres-orchestrator.md §2.4).
 * The worker tick and the API synchronizer both advance a task's
 * `scheduled_task_orchestration` row through these functions, inside the
 * transaction that holds the row's lock, so a fire job is enqueued exactly
 * when the row records its nominal time as processed.
 *
 * Every fire is the workflow `scheduledTaskFireWorkflow` with the id Temporal
 * gives a Schedule's action (`<temporal schedule id>-workflow-<RFC 3339
 * nominal time>`), started with REJECT_DUPLICATE. The fire workflow uses
 * that id as the run's producer key, so a nominal time fired by both
 * backends records one run. A fire carries the clock revision its schedule
 * was applied with (`appliedClockRevision`, omitted while it is zero), like
 * a Temporal Schedule's action does, so once a timing edit or pause commits,
 * a fire of the replaced schedule creates no run, whether it was queued
 * before the edit or ticked before the synchronizer applied it
 * (docs/scheduled-task-access.md).
 *
 * This module only imports types from the job queue; the caller passes the
 * OrchestratorJobs instance it constructed.
 */

export const SCHEDULED_TASK_FIRE_WORKFLOW_TYPE = "scheduledTaskFireWorkflow";
/** How soon a buffered fire is checked again when no fire end nudges it. */
const SCHEDULED_FIRE_BUFFER_RECHECK_MS = 15_000;

/** The two job-queue operations firing needs. */
export type ScheduledFireJobs = Pick<OrchestratorJobs, "startWorkflow" | "latestRun">;

export type ScheduledFireAdvance = {
  /** The row to save: state, running fire and next check advanced. */
  row: ScheduledTaskOrchestration;
  /** Workflow ids enqueued by this pass. */
  started: string[];
  /** Workflow ids this pass found already started (a retained job with the same id). */
  alreadyStarted: string[];
  result: ScheduleProcessResult;
};

function appliedScheduleOfRow(row: ScheduledTaskOrchestration): AppliedSchedule {
  return { schedule: row.appliedSchedule, overlapPolicy: row.overlapPolicy, paused: row.paused };
}

function scheduleFireStateOfRow(row: ScheduledTaskOrchestration): ScheduleFireState {
  return {
    processedThroughMs: row.processedThroughMs,
    specUpdatedAtMs: row.specUpdatedAtMs,
    bufferedFireAtMs: row.bufferedFireAtMs,
    remainingActions: row.remainingActions,
  };
}

/** Whether the task's last started fire still runs (never asked for ALLOW_ALL, which does not watch). */
export async function scheduledFireRunning(
  tx: Database,
  jobs: ScheduledFireJobs,
  row: ScheduledTaskOrchestration,
): Promise<boolean> {
  if (row.overlapPolicy === "allow_all" || row.runningFireKey === null) return false;
  return (await jobs.latestRun(row.runningFireKey, tx)) === "RUNNING";
}

/**
 * One scheduler pass over the row's applied schedule at `nowMs`: enqueue the
 * fires that start now (in `tx`), and return the row with its new state,
 * running fire and next check. The caller saves the row in the same
 * transaction.
 */
export async function advanceScheduledTaskFires(input: {
  tx: Database;
  jobs: ScheduledFireJobs;
  row: ScheduledTaskOrchestration;
  nowMs: number;
  /** Visit at most this many due times (the tick's per-task cap); the rest stays due. */
  maxEntries?: number;
  bufferRecheckMs?: number;
}): Promise<ScheduledFireAdvance> {
  const { tx, jobs, row, nowMs } = input;
  const applied = appliedScheduleOfRow(row);
  const result = processScheduleDue({
    applied,
    state: scheduleFireStateOfRow(row),
    nowMs,
    running: await scheduledFireRunning(tx, jobs, row),
    ...(input.maxEntries === undefined ? {} : { maxEntries: input.maxEntries }),
  });
  const started: string[] = [];
  const alreadyStarted: string[] = [];
  let runningFireKey = row.overlapPolicy === "allow_all" ? null : row.runningFireKey;
  const clockRevision = row.appliedClockRevision;
  for (const nominalMs of result.starts) {
    const workflowId = scheduledActionWorkflowId(row.temporalScheduleId, nominalMs);
    const outcome = await jobs.startWorkflow(
      {
        workflowType: SCHEDULED_TASK_FIRE_WORKFLOW_TYPE,
        workflowId,
        input: {
          accountId: row.accountId,
          workspaceId: row.workspaceId,
          taskId: row.taskId,
          triggerType: "scheduled",
          ...(clockRevision === 0 ? {} : { clockRevision }),
        },
        idReusePolicy: "REJECT_DUPLICATE",
      },
      tx,
    );
    (outcome === "started" ? started : alreadyStarted).push(workflowId);
    if (row.overlapPolicy !== "allow_all") runningFireKey = workflowId;
  }
  const nextFireAtMs = nextScheduleCheckMs(
    applied,
    result,
    nowMs,
    input.bufferRecheckMs ?? SCHEDULED_FIRE_BUFFER_RECHECK_MS,
  );
  return {
    row: {
      ...row,
      processedThroughMs: result.state.processedThroughMs,
      specUpdatedAtMs: result.state.specUpdatedAtMs,
      bufferedFireAtMs: result.state.bufferedFireAtMs,
      remainingActions: result.state.remainingActions,
      runningFireKey,
      nextFireAtMs,
      claimUntilMs: null,
    },
    started,
    alreadyStarted,
    result,
  };
}

/** The identity of a task's row, from the task itself. */
export type ScheduledTaskOrchestrationIdentity = Pick<
  ScheduledTaskOrchestration,
  "taskId" | "accountId" | "workspaceId" | "temporalScheduleId"
>;

/**
 * Apply a task's schedule to its Postgres-owned row at `nowMs`, as a Temporal
 * Schedule update (or create) does: process what is due under the schedule
 * applied so far, replace the schedule and its state (update time = now),
 * then drain the buffer under the new schedule. Without a row the schedule
 * is created at `nowMs`. `clockRevision` is the task's clock revision read
 * in the same snapshot as `applied`; fires due under the old schedule keep
 * the revision it was applied with. A new revision (a timing edit, pause or
 * resume) also drops the occurrence buffered behind a running fire: it is
 * the old schedule's, and started later it would carry the new revision and
 * run as the new schedule's (for a one-shot, using up its one start). A sync
 * at the same revision keeps it. Returns the row to save and every fire it
 * enqueued.
 */
export async function applyScheduledTaskSchedule(input: {
  tx: Database;
  jobs: ScheduledFireJobs;
  identity: ScheduledTaskOrchestrationIdentity;
  row: ScheduledTaskOrchestration | null;
  applied: AppliedSchedule;
  clockRevision: number;
  nowMs: number;
}): Promise<{ row: ScheduledTaskOrchestration; started: string[]; alreadyStarted: string[] }> {
  const { tx, jobs, applied, nowMs } = input;
  // Before any write: a schedule that can't be computed fails as itself.
  requireComputableSchedule(applied.schedule, nowMs);
  const started: string[] = [];
  const alreadyStarted: string[] = [];
  let state: ScheduleFireState;
  let base: ScheduledTaskOrchestration;
  if (input.row) {
    const before = await advanceScheduledTaskFires({ tx, jobs, row: input.row, nowMs });
    started.push(...before.started);
    alreadyStarted.push(...before.alreadyStarted);
    base = before.row;
    state = updatedScheduleFireState(scheduleFireStateOfRow(base), applied, nowMs);
    if (input.clockRevision !== base.appliedClockRevision) {
      state = { ...state, bufferedFireAtMs: null };
    }
  } else {
    state = initialScheduleFireState(applied, nowMs);
    base = {
      ...input.identity,
      backend: "postgres",
      appliedSchedule: applied.schedule,
      overlapPolicy: applied.overlapPolicy,
      paused: applied.paused,
      appliedClockRevision: input.clockRevision,
      nextFireAtMs: null,
      processedThroughMs: nowMs,
      specUpdatedAtMs: nowMs,
      bufferedFireAtMs: null,
      runningFireKey: null,
      remainingActions: null,
      claimUntilMs: null,
      handover: null,
    };
  }
  const after = await advanceScheduledTaskFires({
    tx,
    jobs,
    nowMs,
    row: {
      ...base,
      ...input.identity,
      backend: "postgres",
      appliedSchedule: applied.schedule,
      overlapPolicy: applied.overlapPolicy,
      paused: applied.paused,
      appliedClockRevision: input.clockRevision,
      processedThroughMs: state.processedThroughMs,
      specUpdatedAtMs: state.specUpdatedAtMs,
      bufferedFireAtMs: state.bufferedFireAtMs,
      remainingActions: state.remainingActions,
      // Fires started under ALLOW_ALL are not tracked, so a change to SKIP or
      // BUFFER_ONE starts from "nothing running".
      runningFireKey: base.overlapPolicy === "allow_all" ? null : base.runningFireKey,
    },
  });
  started.push(...after.started);
  alreadyStarted.push(...after.alreadyStarted);
  return { row: after.row, started, alreadyStarted };
}
