import { describe, expect, test } from "bun:test";
import type { ScheduledTaskScheduleSpec } from "@opengeni/contracts";
import {
  appliedScheduleOf,
  drainScheduleBuffer,
  initialScheduleFireState,
  nextScheduleCheckMs,
  processScheduleDue,
  SCHEDULED_TASK_CATCHUP_WINDOW_MS,
  updatedScheduleFireState,
  type AppliedSchedule,
  type ScheduleOverlap,
} from "../src/orchestrator/schedule-state";

// The Temporal scheduler state machine (service/worker/scheduler workflow.go)
// as the Postgres orchestrator's tick runs it.

const at = (iso: string) => Date.parse(iso);
const minute = 60_000;
const everyMinute = { type: "interval", everySeconds: 60 } as ScheduledTaskScheduleSpec;
const applied = (
  overlap: ScheduleOverlap,
  extra: Partial<AppliedSchedule> = {},
): AppliedSchedule => ({
  schedule: everyMinute,
  overlapPolicy: overlap,
  paused: false,
  ...extra,
});
const T0 = at("2026-12-07T10:00:00Z");

describe("processScheduleDue", () => {
  test("starts each due time once, then nothing until the next time", () => {
    const schedule = applied("allow_all");
    const first = processScheduleDue({
      applied: schedule,
      state: initialScheduleFireState(schedule, T0),
      nowMs: T0 + 3 * minute,
      running: false,
    });
    expect(first.starts).toEqual([T0 + minute, T0 + 2 * minute, T0 + 3 * minute]);
    expect(first.state.processedThroughMs).toBe(T0 + 3 * minute);
    expect(first.nextNominalMs).toBe(T0 + 4 * minute);
    const again = processScheduleDue({
      applied: schedule,
      state: first.state,
      nowMs: T0 + 3 * minute + 30_000,
      running: false,
    });
    expect(again.starts).toEqual([]);
  });

  test("SKIP starts the first due time and skips the rest; a running fire skips all", () => {
    const schedule = applied("skip");
    const state = initialScheduleFireState(schedule, T0);
    const idle = processScheduleDue({
      applied: schedule,
      state,
      nowMs: T0 + 3 * minute,
      running: false,
    });
    expect(idle.starts).toEqual([T0 + minute]);
    expect(idle.skippedOverlap).toBe(2);
    expect(idle.state.bufferedFireAtMs).toBeNull();
    const busy = processScheduleDue({
      applied: schedule,
      state,
      nowMs: T0 + 3 * minute,
      running: true,
    });
    expect(busy.starts).toEqual([]);
    expect(busy.skippedOverlap).toBe(3);
  });

  test("BUFFER_ONE keeps the first overlapping time and starts it when the fire ends", () => {
    const schedule = applied("buffer_one");
    const busy = processScheduleDue({
      applied: schedule,
      state: initialScheduleFireState(schedule, T0),
      nowMs: T0 + 3 * minute,
      running: true,
    });
    expect(busy.starts).toEqual([]);
    expect(busy.state.bufferedFireAtMs).toBe(T0 + minute);
    expect(busy.skippedOverlap).toBe(2);
    expect(nextScheduleCheckMs(schedule, busy, T0 + 3 * minute, 15_000)).toBe(
      T0 + 3 * minute + 15_000,
    );
    const done = processScheduleDue({
      applied: schedule,
      state: busy.state,
      nowMs: T0 + 3 * minute + 5_000,
      running: false,
    });
    expect(done.starts).toEqual([T0 + minute]);
    expect(done.state.bufferedFireAtMs).toBeNull();
  });

  test("ALLOW_ALL starts every due time even while one runs", () => {
    const schedule = applied("allow_all");
    const result = processScheduleDue({
      applied: schedule,
      state: initialScheduleFireState(schedule, T0),
      nowMs: T0 + 2 * minute,
      running: true,
    });
    expect(result.starts).toEqual([T0 + minute, T0 + 2 * minute]);
    expect(drainScheduleBuffer([1, 2, 3], true, "allow_all")).toEqual({
      starts: [1, 2, 3],
      buffered: null,
      skipped: 0,
    });
  });

  test("after downtime, times older than the 24 h catch-up window are missed", () => {
    const schedule = applied("allow_all", {
      schedule: { type: "interval", everySeconds: 3_600 } as ScheduledTaskScheduleSpec,
    });
    const now = T0 + 30 * 3_600_000;
    const result = processScheduleDue({
      applied: schedule,
      state: initialScheduleFireState(schedule, T0),
      nowMs: now,
      running: false,
    });
    // 30 hourly times; the 5 more than 24 h old are missed, the one exactly
    // 24 h old still starts.
    expect(result.missedCatchupWindow).toBe(5);
    expect(result.starts).toHaveLength(25);
    expect(result.starts[0]).toBe(now - SCHEDULED_TASK_CATCHUP_WINDOW_MS);
  });

  test("the buffer holds at most 1000 times", () => {
    const schedule = applied("allow_all", {
      schedule: { type: "interval", everySeconds: 60 } as ScheduledTaskScheduleSpec,
    });
    const result = processScheduleDue({
      applied: schedule,
      state: initialScheduleFireState(schedule, T0),
      nowMs: T0 + 1_200 * minute,
      running: false,
    });
    expect(result.starts).toHaveLength(1_000);
    expect(result.bufferOverruns).toBe(200);
  });

  test("a capped pass stops at its last visited time and is due again at once", () => {
    const schedule = applied("allow_all");
    const now = T0 + 10 * minute;
    const first = processScheduleDue({
      applied: schedule,
      state: initialScheduleFireState(schedule, T0),
      nowMs: now,
      running: false,
      maxEntries: 4,
    });
    expect(first.truncated).toBe(true);
    expect(first.starts).toEqual([1, 2, 3, 4].map((n) => T0 + n * minute));
    expect(first.state.processedThroughMs).toBe(T0 + 4 * minute);
    expect(nextScheduleCheckMs(schedule, first, now, 15_000)).toBe(now);
    const rest = processScheduleDue({
      applied: schedule,
      state: first.state,
      nowMs: now,
      running: false,
      maxEntries: 100,
    });
    expect(rest.truncated).toBe(false);
    expect(rest.starts).toEqual([5, 6, 7, 8, 9, 10].map((n) => T0 + n * minute));
  });

  test("a paused schedule drops its due times and its buffered start", () => {
    const running = applied("buffer_one");
    const busy = processScheduleDue({
      applied: running,
      state: initialScheduleFireState(running, T0),
      nowMs: T0 + minute,
      running: true,
    });
    expect(busy.state.bufferedFireAtMs).toBe(T0 + minute);
    const paused = { ...running, paused: true };
    const result = processScheduleDue({
      applied: paused,
      state: busy.state,
      nowMs: T0 + 3 * minute,
      running: false,
    });
    // The buffered time would start and the next be buffered, the last
    // skipped; paused, the start and the buffered entry are dropped.
    expect(result.starts).toEqual([]);
    expect(result.dropped).toBe(2);
    expect(result.skippedOverlap).toBe(1);
    expect(result.state.bufferedFireAtMs).toBeNull();
    expect(result.state.processedThroughMs).toBe(T0 + 3 * minute);
    expect(nextScheduleCheckMs(paused, result, T0 + 3 * minute, 15_000)).toBeNull();
  });

  test("an update discards times before it and resets remaining actions", () => {
    const schedule = applied("allow_all");
    const created = initialScheduleFireState(schedule, T0);
    const updated = updatedScheduleFireState(created, schedule, T0 + 5 * minute + 1);
    expect(updated.specUpdatedAtMs).toBe(T0 + 5 * minute + 1);
    const result = processScheduleDue({
      applied: schedule,
      state: { ...updated, processedThroughMs: T0 },
      nowMs: T0 + 7 * minute,
      running: false,
    });
    expect(result.starts).toEqual([T0 + 6 * minute, T0 + 7 * minute]);
  });

  test("a run-once schedule fires once and then needs no more checks", () => {
    const once = applied("skip", {
      schedule: { type: "once", runAt: "2026-12-07T10:05:00.000Z" } as ScheduledTaskScheduleSpec,
    });
    const state = initialScheduleFireState(once, T0);
    expect(state.remainingActions).toBe(1);
    const fired = processScheduleDue({
      applied: once,
      state,
      nowMs: T0 + 6 * minute,
      running: false,
    });
    expect(fired.starts).toEqual([T0 + 5 * minute]);
    expect(fired.state.remainingActions).toBe(0);
    expect(nextScheduleCheckMs(once, fired, T0 + 6 * minute, 15_000)).toBeNull();
    // An edit after it fired does not fire it again (the time is before the update).
    const edited = updatedScheduleFireState(fired.state, once, T0 + 7 * minute);
    const after = processScheduleDue({
      applied: once,
      state: edited,
      nowMs: T0 + 8 * minute,
      running: false,
    });
    expect(after.starts).toEqual([]);
  });
});

describe("appliedScheduleOf", () => {
  test("maps Opengeni overlap policies to Temporal's and pause to the task status", () => {
    const task = (overlapPolicy: string, status = "active") =>
      appliedScheduleOf({ schedule: everyMinute, overlapPolicy, status } as never);
    expect(task("skip").overlapPolicy).toBe("skip");
    expect(task("buffer_one").overlapPolicy).toBe("buffer_one");
    expect(task("allow_concurrent").overlapPolicy).toBe("allow_all");
    expect(task("steer").overlapPolicy).toBe("allow_all");
    expect(task("skip", "paused").paused).toBe(true);
  });
});
