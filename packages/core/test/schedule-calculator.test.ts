import { describe, expect, test } from "bun:test";
import type { ScheduledTaskScheduleSpec } from "@opengeni/contracts";
import {
  compileScheduledTaskSpec,
  nextScheduleTimeAfterMs,
  nextScheduleTimeMs,
  scheduledActionWorkflowId,
  scheduleMatchingTimes,
} from "../src/orchestrator/schedule-calculator";

// Unit cases for the Temporal schedule calculator port (the oracle fixture
// test compares it with a real Temporal server; these pin the behaviour the
// Postgres orchestrator's tick depends on, case by case).

const at = (iso: string) => Date.parse(iso);
const iso = (ms: number) => new Date(ms).toISOString();
const times = (schedule: ScheduledTaskScheduleSpec, start: string, end: string) =>
  scheduleMatchingTimes(schedule, at(start), at(end)).map(iso);
const daily = (timeZone: string, hour: number, minute: number): ScheduledTaskScheduleSpec =>
  ({ type: "calendar", timeZone, hour, minute }) as ScheduledTaskScheduleSpec;

describe("calendar schedules across daylight saving time", () => {
  test("Europe/Oslo spring forward skips the missing 02:30", () => {
    expect(
      times(daily("Europe/Oslo", 2, 30), "2026-03-27T12:00:00Z", "2026-03-31T12:00:00Z"),
    ).toEqual(["2026-03-28T01:30:00.000Z", "2026-03-30T00:30:00.000Z", "2026-03-31T00:30:00.000Z"]);
  });

  test("Europe/Oslo fall back fires 02:30 once, on the second (CET) copy", () => {
    expect(
      times(daily("Europe/Oslo", 2, 30), "2026-10-23T12:00:00Z", "2026-10-26T12:00:00Z"),
    ).toEqual(["2026-10-24T00:30:00.000Z", "2026-10-25T01:30:00.000Z", "2026-10-26T01:30:00.000Z"]);
  });

  test("Europe/Oslo fall back fires 01:30 twice, as Temporal does", () => {
    expect(
      times(daily("Europe/Oslo", 1, 30), "2026-10-24T12:00:00Z", "2026-10-25T12:00:00Z"),
    ).toEqual(["2026-10-24T23:30:00.000Z", "2026-10-25T00:30:00.000Z"]);
  });

  test("America/New_York spring forward skips the missing 02:30", () => {
    expect(
      times(daily("America/New_York", 2, 30), "2026-03-07T00:00:00Z", "2026-03-09T12:00:00Z"),
    ).toEqual(["2026-03-07T07:30:00.000Z", "2026-03-09T06:30:00.000Z"]);
  });

  test("America/New_York fall back fires 01:30 twice and 02:30 once", () => {
    expect(
      times(daily("America/New_York", 1, 30), "2026-10-31T12:00:00Z", "2026-11-01T12:00:00Z"),
    ).toEqual(["2026-11-01T05:30:00.000Z", "2026-11-01T06:30:00.000Z"]);
    expect(
      times(daily("America/New_York", 2, 30), "2026-10-31T12:00:00Z", "2026-11-01T12:00:00Z"),
    ).toEqual(["2026-11-01T07:30:00.000Z"]);
  });
});

describe("calendar schedules", () => {
  test("days of week", () => {
    const schedule = {
      type: "calendar",
      timeZone: "UTC",
      hour: 9,
      minute: 0,
      daysOfWeek: ["MONDAY", "FRIDAY"],
    } as ScheduledTaskScheduleSpec;
    expect(times(schedule, "2026-12-07T00:00:00Z", "2026-12-14T23:00:00Z")).toEqual([
      "2026-12-07T09:00:00.000Z",
      "2026-12-11T09:00:00.000Z",
      "2026-12-14T09:00:00.000Z",
    ]);
  });

  test("month ends and a leap day", () => {
    expect(times(daily("UTC", 23, 30), "2028-02-27T00:00:00Z", "2028-03-01T23:59:00Z")).toEqual([
      "2028-02-27T23:30:00.000Z",
      "2028-02-28T23:30:00.000Z",
      "2028-02-29T23:30:00.000Z",
      "2028-03-01T23:30:00.000Z",
    ]);
    expect(
      times(daily("Europe/Oslo", 0, 15), "2026-01-30T12:00:00Z", "2026-02-01T12:00:00Z"),
    ).toEqual(["2026-01-30T23:15:00.000Z", "2026-01-31T23:15:00.000Z"]);
  });

  test("a match equal to the window start is excluded and the end is included", () => {
    expect(times(daily("UTC", 9, 0), "2026-12-07T09:00:00Z", "2026-12-08T09:00:00Z")).toEqual([
      "2026-12-08T09:00:00.000Z",
    ]);
  });

  test("a skipped calendar day still makes progress", () => {
    // Pacific/Apia skipped 2011-12-30; Temporal's GetNextTime answers its
    // own input there forever.
    const spec = compileScheduledTaskSpec(daily("Pacific/Apia", 0, 0))!;
    const first = nextScheduleTimeAfterMs(spec, at("2011-12-29T09:00:00Z"));
    expect(first).toBe(at("2011-12-29T10:00:00Z"));
    const second = nextScheduleTimeAfterMs(spec, first!);
    expect(second).not.toBeNull();
    expect(second!).toBeGreaterThan(first!);
    // Temporal itself never fires again here; the tick resumes at a later midnight.
    expect(second!).toBeLessThanOrEqual(at("2012-01-01T10:00:00Z"));
    expect(
      scheduleMatchingTimes(
        daily("Pacific/Apia", 0, 0),
        at("2011-12-29T00:00:00Z"),
        at("2012-01-02T00:00:00Z"),
      ).length,
    ).toBe(1_000);
  });
});

describe("interval schedules", () => {
  test("the phase comes from startAt in whole seconds", () => {
    const schedule = {
      type: "interval",
      everySeconds: 300,
      startAt: "2026-01-01T10:00:17.250Z",
    } as ScheduledTaskScheduleSpec;
    expect(times(schedule, "2026-01-01T10:00:00Z", "2026-01-01T10:12:00Z")).toEqual([
      "2026-01-01T10:00:17.000Z",
      "2026-01-01T10:05:17.000Z",
      "2026-01-01T10:10:17.000Z",
    ]);
  });

  test("startAt with milliseconds fires at the start of its second", () => {
    const schedule = {
      type: "interval",
      everySeconds: 60,
      startAt: "2026-01-01T10:00:00.750Z",
    } as ScheduledTaskScheduleSpec;
    expect(times(schedule, "2026-01-01T09:58:00Z", "2026-01-01T10:02:00Z")).toEqual([
      "2026-01-01T10:00:00.000Z",
      "2026-01-01T10:01:00.000Z",
      "2026-01-01T10:02:00.000Z",
    ]);
  });

  test("endAt is inclusive and stops the schedule", () => {
    const schedule = {
      type: "interval",
      everySeconds: 60,
      endAt: "2026-01-01T10:03:00.000Z",
    } as ScheduledTaskScheduleSpec;
    expect(times(schedule, "2026-01-01T10:00:00Z", "2026-01-01T10:10:00Z")).toEqual([
      "2026-01-01T10:01:00.000Z",
      "2026-01-01T10:02:00.000Z",
      "2026-01-01T10:03:00.000Z",
    ]);
    const spec = compileScheduledTaskSpec(schedule)!;
    expect(nextScheduleTimeMs(spec, at("2026-01-01T10:03:00Z"))).toBeNull();
  });
});

describe("run once and action ids", () => {
  test("once drops the milliseconds of runAt and fires one time", () => {
    const schedule = {
      type: "once",
      runAt: "2026-01-31T23:59:59.500Z",
    } as ScheduledTaskScheduleSpec;
    expect(times(schedule, "2026-01-01T00:00:00Z", "2027-01-01T00:00:00Z")).toEqual([
      "2026-01-31T23:59:59.000Z",
    ]);
  });

  test("manual schedules have no times", () => {
    expect(compileScheduledTaskSpec({ type: "manual" } as ScheduledTaskScheduleSpec)).toBeNull();
  });

  test("the action workflow id is Temporal's, truncated to seconds", () => {
    expect(scheduledActionWorkflowId("scheduled-task-x", at("2026-03-28T01:30:00.250Z"))).toBe(
      "scheduled-task-x-workflow-2026-03-28T01:30:00Z",
    );
  });
});
