import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  bootstrapWorkspace,
  createDb,
  createScheduledTask,
  scheduledTaskStartDelayCapMs,
  type DbClient,
} from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import { createScheduledTaskActivities } from "../src/activities/scheduled-tasks/activities";
import type { ControlActivityServices } from "../src/activities/types";

let shared: SharedTestDatabase | null = null;
let db: DbClient | null = null;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("scheduled-task-start-pacing-activity");
  if (!shared) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") {
      throw new Error("PostgreSQL is required for the scheduled start pacing activity test");
    }
    return;
  }
  db = createDb(shared.appUrl, { max: 4 });
}, 180_000);

afterAll(async () => {
  await db?.close();
  await shared?.release();
}, 180_000);

describe("scheduled task start pacing activity", () => {
  test("an interval schedule is never held back for half its period; daily ones wait their slot", async () => {
    if (!shared || !db) return;
    const subjectId = crypto.randomUUID();
    const access = await bootstrapWorkspace(db.db, {
      accountExternalSource: "test",
      accountExternalId: crypto.randomUUID(),
      accountName: "Start pacing",
      workspaceExternalSource: "test",
      workspaceExternalId: crypto.randomUUID(),
      workspaceName: "Start pacing",
      subjectId,
    });
    const { accountId, workspaceId } = access.workspaceGrants[0]!;
    const create = async (schedule: Record<string, unknown>) =>
      await createScheduledTask(db!.db, {
        accountId,
        workspaceId,
        name: "Paced",
        status: "active",
        schedule: schedule as never,
        runMode: "new_session_per_run",
        overlapPolicy: "skip",
        agentConfig: { prompt: "Paced", resources: [], tools: [], metadata: {} },
        metadata: {},
        temporalScheduleId: `schedule-${crypto.randomUUID()}`,
        createdBy: { kind: "subject", subjectId },
      } as never);
    // Every four seconds: a start may wait at most just under two seconds.
    const frequent = await create({ type: "interval", everySeconds: 4 });
    const daily = await create({ type: "calendar", hour: 8, minute: 0, timeZone: "UTC" });
    const settings = testSettings({
      databaseUrl: shared.appUrl,
      scheduledTaskStartSpacingMs: 2_000,
      scheduledTaskStartMaxDelayMs: 60_000,
    });
    const activities = createScheduledTaskActivities(
      async () => ({ db: db!.db, settings }) as unknown as ControlActivityServices,
    );
    const reserve = async (taskId: string) =>
      (await activities.reserveScheduledTaskStartSlot({ accountId, workspaceId, taskId })).delayMs;

    const frequentDelays = await Promise.all(Array.from({ length: 4 }, () => reserve(frequent.id)));
    expect(Math.min(...frequentDelays)).toBe(0);
    for (const delay of frequentDelays) expect(delay).toBeLessThan(2_000);

    // The daily schedule takes its organization's next slot, past the four
    // reserved above, uncapped by any period.
    expect(await reserve(daily.id)).toBeGreaterThan(6_000);

    expect(scheduledTaskStartDelayCapMs({ type: "interval", everySeconds: 300 })).toBe(149_999);
    expect(scheduledTaskStartDelayCapMs({ type: "calendar", hour: 8, minute: 0 })).toBe(
      Number.POSITIVE_INFINITY,
    );
    expect(scheduledTaskStartDelayCapMs(null)).toBe(Number.POSITIVE_INFINITY);
  }, 120_000);
});
