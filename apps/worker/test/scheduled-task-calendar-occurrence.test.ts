/**
 * Every fire a real Temporal server makes for a calendar schedule, plus the
 * API's spring-forward fires, claims as one occurrence per local day
 * (docs/scheduled-task-access.md, "Missed and repeated fires"). The times are
 * the recorded oracle (packages/orchestrator/test/fixtures/
 * temporal-schedule-oracle.json, Temporal server 1.28.4, identical on 1.31
 * and 1.32).
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import {
  scheduledTaskCalendarOccurrence,
  scheduledTaskLocalMinute,
  scheduledTaskSpringForwardFires,
} from "@opengeni/core";

type CalendarSpec = {
  type: "calendar";
  timeZone: string;
  hour: number;
  minute: number;
  daysOfWeek?: string[] | null;
};

type OracleCase = {
  id: string;
  spec: { type: string } & Partial<CalendarSpec>;
  window: { start: string; end: string };
  matchingTimes: string[];
  hitResultCap?: boolean;
};

const fixture = JSON.parse(
  readFileSync(
    new URL(
      "../../../packages/orchestrator/test/fixtures/temporal-schedule-oracle.json",
      import.meta.url,
    ),
    "utf8",
  ),
) as { cases: OracleCase[] };

const MONTHS = [
  "JANUARY",
  "FEBRUARY",
  "MARCH",
  "APRIL",
  "MAY",
  "JUNE",
  "JULY",
  "AUGUST",
  "SEPTEMBER",
  "OCTOBER",
  "NOVEMBER",
  "DECEMBER",
];
const pad = (value: number) => String(value).padStart(2, "0");

const calendarCases = fixture.cases.filter(
  (c): c is OracleCase & { spec: CalendarSpec } => c.spec.type === "calendar" && !c.hitResultCap,
);

describe("calendar fire occurrences against real Temporal fire times", () => {
  test("the fixture has the clock-change nights that fire twice", () => {
    const ids = calendarCases.map((c) => c.id);
    expect(ids).toContain("calendar-europe-oslo-0130-fall-back-2027-10-31");
    expect(ids).toContain("calendar-australia-lord-howe-0215-dst-start-2027-10-03");
    expect(ids).toContain("calendar-america-new-york-0130-fall-back-2027-11-07");
  });

  for (const c of calendarCases) {
    test(`${c.id}: one occurrence per local day, at the schedule's time`, () => {
      const schedule = { ...c.spec, daysOfWeek: c.spec.daysOfWeek ?? undefined };
      // The API adds the spring-forward fires to the Temporal spec.
      const springForward = scheduledTaskSpringForwardFires(
        schedule,
        new Date(Date.parse(c.window.start) - 86_400_000),
        new Date(Date.parse(c.window.end) + 86_400_000),
      ).map(
        (fire) =>
          `${fire.year}-${pad(MONTHS.indexOf(fire.month) + 1)}-${pad(fire.dayOfMonth)}T${pad(fire.hour)}:${pad(fire.minute)}`,
      );
      const scheduled = `T${pad(schedule.hour)}:${pad(schedule.minute)}`;
      const byDay = new Map<string, Set<string>>();
      for (const time of new Set(c.matchingTimes)) {
        const occurrence = scheduledTaskCalendarOccurrence(schedule, new Date(time));
        const day = occurrence.slice(0, 10);
        byDay.set(day, (byDay.get(day) ?? new Set()).add(occurrence));
        // An occurrence is the schedule's time, or where it runs on a day the
        // clocks skip it.
        expect({
          time,
          occurrence,
          ok: occurrence.endsWith(scheduled) || springForward.includes(occurrence),
        }).toEqual({
          time,
          occurrence,
          ok: true,
        });
      }
      for (const [day, occurrences] of byDay) {
        expect({ day, occurrences: [...occurrences] }).toEqual({
          day,
          occurrences: [[...occurrences][0]!],
        });
      }
    });
  }

  test("an on-time fire is its own local minute; extra fires belong to the run before", () => {
    const oslo = { timeZone: "Europe/Oslo", hour: 1, minute: 30 };
    // 01:30 CEST, then Temporal's extra fire at 02:30 CEST the same night.
    expect(scheduledTaskCalendarOccurrence(oslo, new Date("2027-10-30T23:30:00Z"))).toBe(
      "2027-10-31T01:30",
    );
    expect(scheduledTaskCalendarOccurrence(oslo, new Date("2027-10-31T00:30:00Z"))).toBe(
      "2027-10-31T01:30",
    );
    expect(scheduledTaskLocalMinute(new Date("2027-10-31T00:30:00Z"), oslo.timeZone)).toBe(
      "2027-10-31T02:30",
    );
    // 02:00 fires only at its second copy (CET) that night: still that day's run.
    expect(
      scheduledTaskCalendarOccurrence(
        { timeZone: "Europe/Oslo", hour: 2, minute: 0 },
        new Date("2027-10-31T01:00:00Z"),
      ),
    ).toBe("2027-10-31T02:00");
    // Lord Howe skips 02:00-02:30: the spec's 02:30 and Temporal's 02:45 are one run.
    const lordHowe = { timeZone: "Australia/Lord_Howe", hour: 2, minute: 15 };
    expect(scheduledTaskCalendarOccurrence(lordHowe, new Date("2027-10-02T15:30:00Z"))).toBe(
      "2027-10-03T02:30",
    );
    expect(scheduledTaskCalendarOccurrence(lordHowe, new Date("2027-10-02T15:45:00Z"))).toBe(
      "2027-10-03T02:30",
    );
  });

  test("a fire at another time away from a clock change is its own local minute", () => {
    // Daily 09:00 moved to 15:00: Tuesday's queued 09:00 fire is not 15:00's run.
    const edited = { timeZone: "Europe/Oslo", hour: 15, minute: 0 };
    expect(scheduledTaskCalendarOccurrence(edited, new Date("2027-06-15T07:00:00Z"))).toBe(
      "2027-06-15T09:00",
    );
    // Also on a clock-change night, beyond how far the clocks moved: Oslo
    // 01:30 moved to 04:00 on 31 October 2027.
    expect(
      scheduledTaskCalendarOccurrence(
        { timeZone: "Europe/Oslo", hour: 4, minute: 0 },
        new Date("2027-10-30T23:30:00Z"),
      ),
    ).toBe("2027-10-31T01:30");
  });

  test("near a clock change, only Temporal's extra fires take another occurrence", () => {
    // 31 October 2027 in Oslo, hours after the clocks went back: 09:01
    // moved to 09:02, and the queued 09:01 fire is not 09:02's run.
    expect(
      scheduledTaskCalendarOccurrence(
        { timeZone: "Europe/Oslo", hour: 9, minute: 2 },
        new Date("2027-10-31T08:01:00Z"),
      ),
    ).toBe("2027-10-31T09:01");
    // In the repeated hour too: 01:30 moved to 02:00, a fire at 02:30
    // summer time is 01:30's extra fire, not 02:00's run.
    expect(
      scheduledTaskCalendarOccurrence(
        { timeZone: "Europe/Oslo", hour: 2, minute: 0 },
        new Date("2027-10-31T00:30:00Z"),
      ),
    ).toBe("2027-10-31T02:30");
    // On the night the clocks go forward, 02:15 moved to 02:30 on Lord Howe:
    // the fire at 02:45 is 02:15's, not 02:30's.
    expect(
      scheduledTaskCalendarOccurrence(
        { timeZone: "Australia/Lord_Howe", hour: 2, minute: 30 },
        new Date("2027-10-02T15:45:00Z"),
      ),
    ).toBe("2027-10-03T02:45");
    // Temporal's extra fire when its search starts inside the repeated hour:
    // Oslo 02:30 at 03:30 winter time is still 02:30's run.
    expect(
      scheduledTaskCalendarOccurrence(
        { timeZone: "Europe/Oslo", hour: 2, minute: 30 },
        new Date("2027-10-31T02:30:00Z"),
      ),
    ).toBe("2027-10-31T02:30");
  });
});
