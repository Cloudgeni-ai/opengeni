import { describe, expect, test } from "bun:test";
import { ScheduledTaskScheduleSpec } from "../src/scheduled-tasks/schedule";
import { scheduleSummary } from "../src/target-wording";
import { toolReviewChangeFacts, toolReviewChanges } from "../src/tool-review-changes";

const daily = { type: "calendar", hour: 9, minute: 0, timeZone: "UTC" };
const on = (daysOfWeek: unknown) => ({ ...daily, daysOfWeek });
const hourly = { type: "interval", everySeconds: 3600 };
const WEEK = ["MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY", "SATURDAY", "SUNDAY"];

/** The one row an update of a schedule shows. */
const change = (before: unknown, schedule: unknown) =>
  toolReviewChanges({ schedule }, { values: { schedule: before } });

describe("a schedule in words", () => {
  test.each([
    [on(["FRIDAY"]), "Fridays at 09:00 (UTC)"],
    [on(["SUNDAY", "FRIDAY", "MONDAY"]), "Mondays, Fridays and Sundays at 09:00 (UTC)"],
    [{ ...on(["MONDAY"]), daysOfMonth: "*" }, "Mondays at 09:00 (UTC)"],
    [{ ...on(["MONDAY"]), daysOfMonth: [] }, "Mondays at 09:00 (UTC)"],
    [{ ...daily, daysOfMonth: [{ start: 1, end: 31 }] }, "Every day at 09:00 (UTC)"],
    [{ ...hourly, dayOfMonth: null }, "Every hour"],
    // The API drops a field it doesn't know, so the words are what is saved.
    [{ ...daily, days_of_week: ["MONDAY"] }, "Every day at 09:00 (UTC)"],
    [on(["TUESDAY", "THURSDAY", "SUNDAY"]), "Tuesdays, Thursdays and Sundays at 09:00 (UTC)"],
    [on(WEEK), "Every day at 09:00 (UTC)"],
    [daily, "Every day at 09:00 (UTC)"],
    [{ type: "calendar", hour: 23, minute: 59 }, "Every day at 23:59 (UTC)"],
    [
      { ...daily, timeZone: "America/Argentina/Buenos_Aires" },
      "Every day at 09:00 (America/Argentina/Buenos_Aires)",
    ],
    [{ type: "manual" }, "Only when started"],
    [{ type: "once", runAt: "2027-01-05T08:30:00+01:00" }, "Once, 5 Jan 2027, 07:30 UTC"],
    [{ type: "once", runAt: "2027-01-05T09:00Z" }, "Once, 5 Jan 2027, 09:00 UTC"],
    [{ ...hourly, endAt: "2027-01-05T09:00+02:00" }, "Every hour until 5 Jan 2027, 07:00 UTC"],
    [{ type: "once", runAt: "2027-01-05T08:30:15Z" }, "Once, 5 Jan 2027, 08:30:15 UTC"],
    [{ type: "once", runAt: "2028-02-29T23:59:00Z" }, "Once, 29 Feb 2028, 23:59 UTC"],
    [{ type: "interval", everySeconds: 86_400 }, "Every day"],
    [{ type: "interval", everySeconds: 5400 }, "Every 90 minutes"],
    [{ type: "interval", everySeconds: 61 }, "Every 61 seconds"],
    [{ ...hourly, startAt: "2027-01-01T00:00:00Z" }, "Every hour from 1 Jan 2027, 00:00 UTC"],
    [
      { ...hourly, startAt: "2027-01-01T00:00:00Z", endAt: "2027-01-02T00:00:00.000Z" },
      "Every hour from 1 Jan 2027, 00:00 UTC until 2 Jan 2027, 00:00 UTC",
    ],
  ])("%j reads %s, and the API accepts it", (schedule, words) => {
    expect(ScheduledTaskScheduleSpec.safeParse(schedule).success).toBe(true);
    expect(scheduleSummary(schedule)).toBe(words);
  });

  test("a weekday is known in any case and with spaces around it, and counts once", () => {
    expect(scheduleSummary(on([" wednesday ", "Saturday"]))).toBe(
      "Wednesdays and Saturdays at 09:00 (UTC)",
    );
    expect(scheduleSummary(on(["SUNDAY", "sunday", "Sunday\n"]))).toBe("Sundays at 09:00 (UTC)");
    // Seven entries, six days: not every day.
    expect(scheduleSummary(on([...WEEK.slice(1), "tuesday"]))).toBe(
      "Tuesdays, Wednesdays, Thursdays, Fridays, Saturdays and Sundays at 09:00 (UTC)",
    );
    expect(scheduleSummary(on(WEEK.map((day) => day.toLowerCase())))).toBe(
      "Every day at 09:00 (UTC)",
    );
  });
});

describe("a schedule that can't be worded exactly", () => {
  test.each([
    ["no weekday", on(["funday"])],
    ["a weekday and something else", on(["MONDAY", "funday"])],
    ["every weekday and something else", on([...WEEK, "funday"])],
    ["a short name", on(["MON"])],
    ["a name an object has", on(["constructor"])],
    ["an empty list", on([])],
    ["null days", on(null)],
    ["a day outside a list", on("MONDAY")],
    ["days as an object", on({ 0: "MONDAY" })],
    ["a nested list", on([["MONDAY"]])],
    ["numbers", on([1])],
    ["an entry with no text form", on([{ toString: 1, valueOf: 1 }])],
    ["a long s", on(["\u017funday"])],
    ["a dotless i", on(["fr\u0131day"])],
    ["full-width letters", on(["\uff2d\uff2f\uff2e\uff24\uff21\uff39"])],
    ["a hidden character", on(["MON\u200bDAY"])],
    ["hour 24", { ...daily, hour: 24 }],
    ["minute -5", { ...daily, minute: -5 }],
    ["an hour as text", { ...daily, hour: "9" }],
    ["no hour", { type: "calendar", minute: 0 }],
    ["an empty time zone", { ...daily, timeZone: "" }],
    ["a null time zone", { ...daily, timeZone: null }],
    ["days of the month", { ...daily, daysOfMonth: [1] }],
    ["a day of the month", { ...daily, dayOfMonth: 1 }],
    ["an interval as text", { ...hourly, everySeconds: "3600" }],
    ["an interval in a list", { ...hourly, everySeconds: [3600] }],
    ["no interval", { ...hourly, everySeconds: 0 }],
    ["half a second", { ...hourly, everySeconds: 0.5 }],
    ["an unreadable end", { ...hourly, endAt: "next week" }],
    ["a start with no offset", { ...hourly, startAt: "2027-01-01T00:00:00" }],
    ["a null end", { ...hourly, endAt: null }],
    ["a run with no offset", { type: "once", runAt: "2027-01-01T00:00:00" }],
    ["a run on 30 February", { type: "once", runAt: "2027-02-30T09:00:00Z" }],
    ["a run on 29 February of a common year", { type: "once", runAt: "2027-02-29T09:00:00Z" }],
    ["a run in month 13", { type: "once", runAt: "2027-13-01T09:00:00Z" }],
    ["a run at 24:00", { type: "once", runAt: "2027-01-05T24:00:00Z" }],
    ["a run with a short offset", { type: "once", runAt: "2027-01-05T09:00:00+0100" }],
    [
      "a run with an empty time zone",
      { type: "once", runAt: "2027-01-05T09:00:00Z", timeZone: "" },
    ],
    ["a start on 31 April", { ...hourly, startAt: "2027-04-31T00:00:00Z" }],
    ["an end on 31 February", { ...hourly, endAt: "2027-02-31T00:00:00Z" }],
    ["both day-of-month fields", { ...daily, daysOfMonth: "*", dayOfMonth: 1 }],
    ["manual with an hour", { type: "manual", hour: 9 }],
    ["an unknown type", { type: "cron" }],
    ["nothing", null],
  ])("%s has no wording, and the API refuses it", (_, schedule) => {
    expect(ScheduledTaskScheduleSpec.safeParse(schedule).success).toBe(false);
    expect(scheduleSummary(schedule)).toBeUndefined();
  });

  test("a time zone can't add words of its own", () => {
    expect(scheduleSummary({ ...daily, timeZone: "UTC) and Fridays (UTC" })).toBeUndefined();
    expect(scheduleSummary({ ...daily, timeZone: "UTC\nEvery day" })).toBeUndefined();
  });
});

describe("an update of a schedule on its approval", () => {
  test("an unknown day shows as it was sent, never as every day or as no change", () => {
    const [row, ...rest] = change(on(["MONDAY"]), on(["MONDAY", "funday"]));
    expect(rest).toEqual([]);
    expect(row).toMatchObject({ key: "schedule", before: "Mondays at 09:00 (UTC)" });
    expect(row!.after!.split("\n")).toEqual([
      "Type: calendar",
      "Hour: 9",
      "Minute: 0",
      "Time zone: UTC",
      "Days of week: MONDAY, funday",
    ]);
  });

  test("an entry with no text form doesn't stop the approval", () => {
    expect(change(daily, on([{ toString: 1, valueOf: 1 }]))).toHaveLength(1);
  });

  test("the same days written differently are no change", () => {
    expect(change(on(["MONDAY"]), on([" monday"]))).toEqual([]);
    expect(change(on(["MONDAY", "FRIDAY"]), on(["FRIDAY", "MONDAY"]))).toEqual([]);
  });

  test("a date that doesn't exist is a change, not the day it would roll over to", () => {
    const once = (runAt: string) => ({ type: "once", runAt });
    const [row] = change(once("2027-03-02T09:00:00Z"), once("2027-02-30T09:00:00Z"));
    expect(row!.after).toContain("2027-02-30T09:00:00Z");
  });

  test("a new end alone is a change", () => {
    const until = (endAt: string) => ({ ...hourly, endAt });
    expect(
      toolReviewChangeFacts(change(until("2027-01-02T00:00:00Z"), until("2027-02-02T00:00:00Z"))),
    ).toEqual([
      {
        label: "Schedule",
        value: "Every hour until 2 Jan 2027, 00:00 UTC → Every hour until 2 Feb 2027, 00:00 UTC",
      },
    ]);
  });

  test("a very long day list stays bounded", () => {
    const [row] = change(daily, on(Array.from({ length: 200_000 }, () => "funday")));
    expect(row!.after!.length).toBeLessThanOrEqual(65_536);
  });
});
