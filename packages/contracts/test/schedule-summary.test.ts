import { expect, test } from "bun:test";
import { scheduleSummary } from "../src/target-wording";
import { toolReviewChangeFacts, toolReviewChanges } from "../src/tool-review-changes";

test("calendar schedule summary keeps a weekday written in lowercase", () => {
  const schedule = {
    type: "calendar" as const,
    hour: 9,
    minute: 0,
    timeZone: "UTC",
    daysOfWeek: ["monday" as const],
  };
  expect(scheduleSummary(schedule)).toBe("Mondays at 09:00 (UTC)");
  expect(
    scheduleSummary({
      type: "calendar",
      hour: 8,
      minute: 0,
      timeZone: "Europe/Oslo",
      daysOfWeek: ["MONDAY"],
    }),
  ).toBe("Mondays at 08:00 (Europe/Oslo)");
  expect(scheduleSummary({ type: "calendar", hour: 7, minute: 5, timeZone: "UTC" })).toBe(
    "Every day at 07:05 (UTC)",
  );
});

test("the same weekday written twice still counts as one day", () => {
  const days = ["MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY", "SATURDAY", "monday"];
  expect(
    scheduleSummary({
      type: "calendar",
      hour: 9,
      minute: 0,
      timeZone: "UTC",
      daysOfWeek: days,
    }),
  ).toBe("Mondays, Tuesdays, Wednesdays, Thursdays, Fridays and Saturdays at 09:00 (UTC)");
  expect(
    scheduleSummary({
      type: "calendar",
      hour: 8,
      minute: 30,
      timeZone: "UTC",
      daysOfWeek: ["MONDAY", "monday"],
    }),
  ).toBe("Mondays at 08:30 (UTC)");
});

test("approval copy matches the weekday the update asks for", () => {
  const before = {
    values: {
      schedule: {
        type: "calendar",
        hour: 8,
        minute: 0,
        timeZone: "UTC",
        daysOfWeek: ["MONDAY"],
      },
    },
  };
  const body = {
    schedule: {
      type: "calendar",
      hour: 9,
      minute: 0,
      timeZone: "UTC",
      daysOfWeek: ["monday"],
    },
  };
  const changes = toolReviewChanges(body, before);
  expect(toolReviewChangeFacts(changes)).toEqual([
    { label: "Schedule", value: "Mondays at 08:00 (UTC) → Mondays at 09:00 (UTC)" },
  ]);
});
