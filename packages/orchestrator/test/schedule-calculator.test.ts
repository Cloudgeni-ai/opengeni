import { describe, expect, test } from "bun:test";
import type { ScheduledTaskScheduleSpec } from "@opengeni/contracts";
import {
  compileScheduledTaskSpec,
  nextScheduleTimeAfterMs,
  nextScheduleTimeMs,
  repeatedLocalTime,
  scheduledActionWorkflowId,
  scheduleMatchingTimes,
} from "../src/testing";

// Unit cases for the Temporal schedule calculator port (the oracle fixture
// test compares it with a real Temporal server; these pin the behaviour the
// Postgres orchestrator's tick depends on, case by case). Calendar schedules
// fire across clock changes as docs/scheduled-task-access.md ("Missed and
// repeated fires") says: a skipped local time at the first instant after the
// skip, a repeated one at both copies (the fire claim merges the second).

const at = (iso: string) => Date.parse(iso);
const iso = (ms: number) => new Date(ms).toISOString();
const times = (schedule: ScheduledTaskScheduleSpec, start: string, end: string) =>
  scheduleMatchingTimes(schedule, at(start), at(end)).map(iso);
const daily = (timeZone: string, hour: number, minute: number): ScheduledTaskScheduleSpec =>
  ({ type: "calendar", timeZone, hour, minute }) as ScheduledTaskScheduleSpec;

describe("calendar schedules across daylight saving time", () => {
  test("Europe/Oslo spring forward fires the missing 02:30 at 03:00", () => {
    expect(
      times(daily("Europe/Oslo", 2, 30), "2026-03-27T12:00:00Z", "2026-03-31T12:00:00Z"),
    ).toEqual([
      "2026-03-28T01:30:00.000Z",
      "2026-03-29T01:00:00.000Z",
      "2026-03-30T00:30:00.000Z",
      "2026-03-31T00:30:00.000Z",
    ]);
  });

  test("a skipped local time fires only on the days the schedule runs", () => {
    const weekdays = (daysOfWeek: string[]) =>
      ({
        type: "calendar",
        timeZone: "Europe/Oslo",
        hour: 2,
        minute: 30,
        daysOfWeek,
      }) as ScheduledTaskScheduleSpec;
    // 2027-03-28 is a Sunday.
    expect(times(weekdays(["SUNDAY"]), "2027-03-20T00:00:00Z", "2027-04-05T00:00:00Z")).toEqual([
      "2027-03-21T01:30:00.000Z",
      "2027-03-28T01:00:00.000Z",
      "2027-04-04T00:30:00.000Z",
    ]);
    expect(times(weekdays(["SATURDAY"]), "2027-03-26T00:00:00Z", "2027-03-30T00:00:00Z")).toEqual([
      "2027-03-27T01:30:00.000Z",
    ]);
  });

  test("Lord Howe's half-hour skip fires 02:15 at 02:30, not 02:45", () => {
    expect(
      times(daily("Australia/Lord_Howe", 2, 15), "2026-10-03T12:00:00Z", "2026-10-04T12:00:00Z"),
    ).toEqual(["2026-10-03T15:30:00.000Z"]);
  });

  test("Europe/Oslo fall back fires 02:30 once, on the second (CET) copy", () => {
    expect(
      times(daily("Europe/Oslo", 2, 30), "2026-10-23T12:00:00Z", "2026-10-26T12:00:00Z"),
    ).toEqual(["2026-10-24T00:30:00.000Z", "2026-10-25T01:30:00.000Z", "2026-10-26T01:30:00.000Z"]);
  });

  test("Europe/Oslo fall back fires 01:30 once (Temporal also fires it at 02:30 summer time)", () => {
    expect(
      times(daily("Europe/Oslo", 1, 30), "2026-10-24T12:00:00Z", "2026-10-25T12:00:00Z"),
    ).toEqual(["2026-10-24T23:30:00.000Z"]);
  });

  test("America/New_York spring forward fires the missing 02:30 at 03:00", () => {
    expect(
      times(daily("America/New_York", 2, 30), "2026-03-07T00:00:00Z", "2026-03-09T12:00:00Z"),
    ).toEqual(["2026-03-07T07:30:00.000Z", "2026-03-08T07:00:00.000Z", "2026-03-09T06:30:00.000Z"]);
  });

  test("America/New_York fall back fires 01:30 twice and 02:30 once", () => {
    expect(
      times(daily("America/New_York", 1, 30), "2026-10-31T12:00:00Z", "2026-11-01T12:00:00Z"),
    ).toEqual(["2026-11-01T05:30:00.000Z", "2026-11-01T06:30:00.000Z"]);
    expect(
      times(daily("America/New_York", 2, 30), "2026-10-31T12:00:00Z", "2026-11-01T12:00:00Z"),
    ).toEqual(["2026-11-01T07:30:00.000Z"]);
  });

  test("the clocks show a local time twice only during the repeated hour", () => {
    const repeated = (timeZone: string, when: string) => repeatedLocalTime(timeZone, at(when));
    // Oslo repeats 02:00-03:00 on 31 October 2027 (00:00-02:00 UTC).
    expect(repeated("Europe/Oslo", "2027-10-30T23:59:59Z")).toBe(false);
    expect(repeated("Europe/Oslo", "2027-10-31T00:00:00Z")).toBe(true);
    expect(repeated("Europe/Oslo", "2027-10-31T01:30:00Z")).toBe(true);
    expect(repeated("Europe/Oslo", "2027-10-31T02:00:00Z")).toBe(false);
    expect(repeated("Europe/Oslo", "2027-03-28T01:30:00Z")).toBe(false);
    expect(repeated("America/New_York", "2027-11-07T06:59:00Z")).toBe(true);
    expect(repeated("UTC", "2027-10-31T01:00:00Z")).toBe(false);
  });

  test("the next fire does not depend on where the search starts", () => {
    // Temporal's search from inside a repeated hour can answer a later local
    // time (Oslo's 02:30 at 03:30); the tick and a handover start anywhere.
    for (const [schedule, fromIso, toIso] of [
      [daily("Europe/Oslo", 2, 30), "2027-10-30T12:00:00Z", "2027-11-01T12:00:00Z"],
      [daily("Europe/Oslo", 1, 30), "2027-10-30T12:00:00Z", "2027-11-01T12:00:00Z"],
      [daily("America/New_York", 1, 30), "2027-11-06T12:00:00Z", "2027-11-08T12:00:00Z"],
      [daily("Europe/Oslo", 2, 30), "2027-03-27T12:00:00Z", "2027-03-29T12:00:00Z"],
      [daily("Australia/Lord_Howe", 1, 45), "2027-04-03T00:00:00Z", "2027-04-05T00:00:00Z"],
    ] as const) {
      const spec = compileScheduledTaskSpec(schedule)!;
      const sequence = scheduleMatchingTimes(
        schedule,
        at(fromIso) - 86_400_000,
        at(toIso) + 2 * 86_400_000,
      );
      for (let cursor = at(fromIso); cursor < at(toIso); cursor += 7 * 60_000 + 13_000) {
        const expected = sequence.find((time) => time > cursor) ?? null;
        expect({ cursor: iso(cursor), next: nextScheduleTimeMs(spec, cursor) }).toEqual({
          cursor: iso(cursor),
          next: expected,
        });
      }
    }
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

  test("a skipped calendar day fires when the clocks moved and goes on", () => {
    // Pacific/Apia skipped 2011-12-30 (Temporal's GetNextTime answers its
    // own input there forever); its midnight fires at 31 December 00:00.
    const spec = compileScheduledTaskSpec(daily("Pacific/Apia", 0, 0))!;
    const first = nextScheduleTimeAfterMs(spec, at("2011-12-29T09:00:00Z"));
    expect(first).toBe(at("2011-12-29T10:00:00Z"));
    expect(nextScheduleTimeAfterMs(spec, first!)).toBe(at("2011-12-30T10:00:00Z"));
    expect(nextScheduleTimeMs(spec, at("2011-12-30T10:00:00Z"))).toBe(at("2011-12-31T10:00:00Z"));
    expect(
      scheduleMatchingTimes(
        daily("Pacific/Apia", 0, 0),
        at("2011-12-29T00:00:00Z"),
        at("2012-01-02T00:00:00Z"),
      ).map(iso),
    ).toEqual([
      "2011-12-29T10:00:00.000Z",
      "2011-12-30T10:00:00.000Z",
      "2011-12-31T10:00:00.000Z",
      "2012-01-01T10:00:00.000Z",
    ]);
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
