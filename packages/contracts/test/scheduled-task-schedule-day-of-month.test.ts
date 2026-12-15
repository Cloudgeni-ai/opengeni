import { describe, expect, test } from "bun:test";
import { z } from "zod/v4";
import {
  AppSyncCreateRequest,
  AppSyncDefinition,
  AppSyncUpdateRequest,
  CreateScheduledTaskRequest,
  CreateSessionScheduledTaskRequest,
  ScheduledTaskScheduleSpec,
  UpdateScheduledTaskRequest,
} from "../src/index";

// No schedule runs on a day of the month yet. A day-of-month field used to be
// dropped silently, so a "monthly" schedule ran every day; it is refused now,
// at every request that carries a schedule.

const calendar = { type: "calendar", timeZone: "Europe/Oslo", hour: 9, minute: 0 } as const;
const agentConfig = { prompt: "Send the monthly report", resources: [], tools: [], metadata: {} };

function issuesOf(result: { success: boolean; error?: z.ZodError }) {
  expect(result.success).toBe(false);
  return result.error!.issues.map(({ path, message }) => ({ path, message }));
}

/** Each issue, or for a failed union the issues of every one of its alternatives. */
function everyAlternative(result: { success: boolean; error?: z.ZodError }) {
  expect(result.success).toBe(false);
  return result.error!.issues.flatMap((issue) =>
    issue.code === "invalid_union"
      ? issue.errors.map((branch) => branch.map(({ path, message }) => ({ path, message })))
      : [[{ path: issue.path, message: issue.message }]],
  );
}

describe("schedule day of month", () => {
  test("a day of the month is refused with a plain message, whatever the schedule type", () => {
    for (const schedule of [
      { ...calendar, daysOfMonth: [1] },
      { ...calendar, daysOfWeek: ["MONDAY"], daysOfMonth: [1, 15] },
      { ...calendar, dayOfMonth: 15 },
      { type: "interval", everySeconds: 86_400, daysOfMonth: [1] },
      { type: "once", runAt: "2027-01-01T09:00:00Z", daysOfMonth: [1] },
    ]) {
      const field = "dayOfMonth" in schedule ? "dayOfMonth" : "daysOfMonth";
      expect(issuesOf(ScheduledTaskScheduleSpec.safeParse(schedule))).toEqual([
        {
          path: [field],
          message: `Schedules can't run on days of the month yet, so ${field} can't be saved. Use daysOfWeek for a weekly schedule, or an interval.`,
        },
      ]);
    }
  });

  test("no day restriction (absent, null or empty) keeps the schedule as before", () => {
    for (const extra of [{}, { daysOfMonth: [] }, { daysOfMonth: null }, { dayOfMonth: null }]) {
      expect(ScheduledTaskScheduleSpec.parse({ ...calendar, ...extra })).toEqual(calendar);
    }
    expect(
      ScheduledTaskScheduleSpec.parse({ type: "calendar", hour: 7, minute: 30, daysOfMonth: [] }),
    ).toEqual({ type: "calendar", timeZone: "UTC", hour: 7, minute: 30 });
    // Other unknown keys are still ignored, as they always were.
    expect(ScheduledTaskScheduleSpec.parse({ ...calendar, note: "kept as before" })).toEqual(
      calendar,
    );
  });

  test("every request that carries a schedule refuses it at schedule.daysOfMonth", () => {
    const schedule = { ...calendar, daysOfMonth: [1] };
    const requests: Array<[string, z.ZodType, unknown]> = [
      ["create (agent)", CreateScheduledTaskRequest, { name: "Report", schedule, agentConfig }],
      [
        "create (existing chat)",
        CreateScheduledTaskRequest,
        { name: "Report", schedule, prompt: "Report", targetSessionId: crypto.randomUUID() },
      ],
      [
        "create session schedule",
        CreateSessionScheduledTaskRequest,
        { name: "Report", schedule, prompt: "Report", targetSessionId: crypto.randomUUID() },
      ],
      ["update", UpdateScheduledTaskRequest, { schedule }],
      ["app sync update", AppSyncUpdateRequest, { schedule }],
    ];
    for (const [name, schema, body] of requests) {
      // A create matches one of several request kinds: every kind refuses it.
      for (const issues of everyAlternative(schema.safeParse(body))) {
        expect(
          issues.some(
            (issue) =>
              issue.path.join(".") === "schedule.daysOfMonth" &&
              issue.message.startsWith("Schedules can't run on days of the month yet"),
          ),
          `${name}: ${JSON.stringify(issues)}`,
        ).toBe(true);
      }
    }
    for (const schema of [AppSyncDefinition, AppSyncCreateRequest]) {
      const shape = (schema as unknown as z.ZodObject).shape;
      const issues = issuesOf(shape.schedule!.safeParse(schedule));
      expect(issues[0]?.path).toEqual(["daysOfMonth"]);
    }
  });

  test("the published JSON Schema is unchanged: no day-of-month field is offered", () => {
    const shapes = ScheduledTaskScheduleSpec.out;
    for (const io of ["input", "output"] as const) {
      const published: unknown = z.toJSONSchema(ScheduledTaskScheduleSpec, { io });
      expect(published).toEqual(z.toJSONSchema(shapes, { io }) as unknown);
      expect(JSON.stringify(published)).not.toContain("ofMonth");
    }
    expect(shapes.options.map((option) => option.shape.type.value)).toEqual([
      "manual",
      "once",
      "interval",
      "calendar",
    ]);
  });
});
