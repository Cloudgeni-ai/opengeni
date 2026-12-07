import type { ScheduledTask, ScheduledTaskScheduleSpec } from "@opengeni/contracts";
import {
  compileScheduledTaskSpec,
  nextScheduleTimeMs,
  type CompiledScheduleSpec,
} from "./schedule-calculator";

/**
 * The Temporal scheduler workflow's bookkeeping, ported for the Postgres
 * orchestrator's `next_fire_at` tick (docs/postgres-orchestrator.md §2.4).
 *
 * Temporal's scheduler (service/worker/scheduler/workflow.go, v1) keeps a
 * LastProcessedTime watermark, the time of the last update, a buffer of
 * starts and the remaining-actions counter. Each pass:
 *
 * 1. visits every nominal time t in (LastProcessedTime, now] (processTimeRange):
 *    t before the last update is discarded, t older than now - catchupWindow is
 *    missed, every other t is appended to the buffer;
 * 2. sets LastProcessedTime = now;
 * 3. drains the buffer (ProcessBuffer): when nothing runs, the first entry
 *    starts; while one runs, SKIP drops entries, BUFFER_ONE keeps the first
 *    overlapping entry and drops the rest, ALLOW_ALL starts every entry;
 * 4. drops a start while paused, and while remaining actions are exhausted
 *    (counting one down per start otherwise).
 *
 * This module is that state machine over plain values; the caller stores the
 * state and starts the returned nominal times.
 */

export type ScheduledTaskOverlap = ScheduledTask["overlapPolicy"];

/** Temporal's `catchupWindow: "24h"` (temporalScheduleOptions). */
export const SCHEDULED_TASK_CATCHUP_WINDOW_MS = 24 * 60 * 60 * 1_000;
/** Temporal's default scheduler buffer limit (`MaxBufferSize`). */
export const SCHEDULE_MAX_BUFFER_SIZE = 1_000;

/** The copy of the schedule the orchestrator applied, like a Temporal Schedule's spec, policy and state. */
export type AppliedSchedule = {
  schedule: ScheduledTaskScheduleSpec;
  overlapPolicy: ScheduledTaskOverlap;
  paused: boolean;
};

export type ScheduleFireState = {
  /** Temporal LastProcessedTime. */
  processedThroughMs: number;
  /** Temporal Info.UpdateTime: nominal times before it are discarded. */
  specUpdatedAtMs: number;
  /** The BUFFER_ONE entry waiting for the running fire to finish. */
  bufferedFireAtMs: number | null;
  /** Null is unlimited (Temporal `limitedActions: false`). */
  remainingActions: number | null;
};

export type ScheduleProcessResult = {
  state: ScheduleFireState;
  /** Nominal times to start now, in start order. */
  starts: number[];
  skippedOverlap: number;
  missedCatchupWindow: number;
  /** Starts dropped because the schedule is paused or out of remaining actions. */
  dropped: number;
  bufferOverruns: number;
  /** The next nominal time strictly after `now`, or null when there is none. */
  nextNominalMs: number | null;
};

/** The state of a schedule created (or recreated) at `nowMs`. */
export function initialScheduleFireState(applied: AppliedSchedule, nowMs: number): ScheduleFireState {
  return {
    processedThroughMs: nowMs,
    specUpdatedAtMs: nowMs,
    bufferedFireAtMs: null,
    remainingActions: applied.schedule.type === "once" ? 1 : null,
  };
}

/**
 * An update of a schedule at `nowMs` (Temporal's update: UpdateTime = now, the
 * state, including remaining actions, is replaced; the buffer is kept). Run
 * `processScheduleDue` with the old schedule first, so a time already due is
 * handled as the running Temporal scheduler would have handled it.
 */
export function updatedScheduleFireState(
  state: ScheduleFireState,
  applied: AppliedSchedule,
  nowMs: number,
): ScheduleFireState {
  return {
    processedThroughMs: Math.max(state.processedThroughMs, nowMs),
    specUpdatedAtMs: nowMs,
    bufferedFireAtMs: state.bufferedFireAtMs,
    remainingActions: applied.schedule.type === "once" ? 1 : null,
  };
}

/**
 * One scheduler pass at `nowMs`. `running` says whether the last started fire
 * (not tracked for ALLOW_ALL) is still running.
 */
export function processScheduleDue(input: {
  applied: AppliedSchedule;
  state: ScheduleFireState;
  nowMs: number;
  running: boolean;
  catchupWindowMs?: number;
  compiled?: CompiledScheduleSpec | null;
}): ScheduleProcessResult {
  const { applied, state, nowMs } = input;
  const catchupWindowMs = input.catchupWindowMs ?? SCHEDULED_TASK_CATCHUP_WINDOW_MS;
  const spec = input.compiled === undefined ? compileScheduledTaskSpec(applied.schedule) : input.compiled;
  const buffer: number[] = state.bufferedFireAtMs === null ? [] : [state.bufferedFireAtMs];
  let missedCatchupWindow = 0;
  let bufferOverruns = 0;
  let processedThroughMs = state.processedThroughMs;
  if (spec && nowMs > processedThroughMs) {
    let cursor = processedThroughMs;
    for (;;) {
      const next = nextScheduleTimeMs(spec, cursor);
      if (next === null || next > nowMs) break;
      cursor = next;
      if (state.specUpdatedAtMs > next) continue;
      if (nowMs - next > catchupWindowMs) {
        missedCatchupWindow += 1;
        continue;
      }
      if (buffer.length >= SCHEDULE_MAX_BUFFER_SIZE) {
        bufferOverruns += 1;
        continue;
      }
      buffer.push(next);
    }
    processedThroughMs = nowMs;
  }

  const drained = drainScheduleBuffer(buffer, input.running, applied.overlapPolicy);
  const starts: number[] = [];
  let dropped = 0;
  let remainingActions = state.remainingActions;
  for (const nominal of drained.starts) {
    if (applied.paused) {
      dropped += 1;
      continue;
    }
    if (remainingActions !== null) {
      if (remainingActions <= 0) {
        dropped += 1;
        continue;
      }
      remainingActions -= 1;
    }
    starts.push(nominal);
  }
  return {
    state: {
      processedThroughMs,
      specUpdatedAtMs: state.specUpdatedAtMs,
      bufferedFireAtMs: drained.buffered,
      remainingActions,
    },
    starts,
    skippedOverlap: drained.skipped,
    missedCatchupWindow,
    dropped,
    bufferOverruns,
    nextNominalMs: spec ? nextScheduleTimeMs(spec, Math.max(nowMs, processedThroughMs)) : null,
  };
}

/**
 * Temporal's `ProcessBuffer` for the three policies Opengeni uses. Returns the
 * entries to start (the non-overlapping one first), the entry left buffered
 * and how many were skipped.
 */
export function drainScheduleBuffer(
  buffer: readonly number[],
  running: boolean,
  overlap: ScheduledTaskOverlap,
): { starts: number[]; buffered: number | null; skipped: number } {
  const starts: number[] = [];
  let buffered: number | null = null;
  let skipped = 0;
  let isRunning = running;
  for (const nominal of buffer) {
    if (!isRunning) {
      starts.push(nominal);
      // ALLOW_ALL does not watch its runs, so nothing counts as running.
      if (overlap !== "allow_all") isRunning = true;
      continue;
    }
    if (overlap === "allow_all") {
      starts.push(nominal);
    } else if (overlap === "buffer_one" && buffered === null) {
      buffered = nominal;
    } else {
      skipped += 1;
    }
  }
  return { starts, buffered, skipped };
}

/** Temporal pauses a schedule exactly when the task is paused (temporalScheduleOptions). */
export function appliedScheduleOf(
  task: Pick<ScheduledTask, "schedule" | "overlapPolicy" | "status">,
): AppliedSchedule {
  return {
    schedule: task.schedule,
    overlapPolicy: task.overlapPolicy,
    paused: task.status === "paused",
  };
}
