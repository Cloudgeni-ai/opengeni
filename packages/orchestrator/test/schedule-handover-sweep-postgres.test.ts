import { afterAll, beforeAll, expect, test } from "bun:test";
import type { ScheduledTask } from "@opengeni/contracts";
import { bootstrapWorkspace, createDb, createScheduledTask, type DbClient } from "@opengeni/db";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { startScheduledTaskHandoverSweep } from "../src/schedules/index";
import type { ScheduledTaskTemporalPort } from "../src/schedules/temporal-port";
import { createOrchestratedScheduleSynchronizer, type ScheduledFireJobs } from "../src/testing";

// The schedule handover sweep (docs/postgres-orchestrator.md) on PostgreSQL:
// each pass lists a bounded number of candidate pages, and candidates that
// keep failing must not hold back the tasks listed after them.

let shared: RestrictedRuntimeTestDatabase | null = null;
let client: DbClient | null = null;

beforeAll(async () => {
  shared = await acquireRestrictedRuntimeTestDatabase("schedule-handover-sweep", "og_handover");
  if (!shared) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") throw new Error("PostgreSQL required");
    return;
  }
  client = createDb(shared.appUrl, { max: 6, searchPath: shared.schema });
}, 300_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 120_000);

/** Job queue stand-in: the daily schedules below have nothing due. */
const jobs = {
  async startWorkflow() {
    return "started";
  },
  async latestRun() {
    return null;
  },
} as unknown as ScheduledFireJobs;

const quiet = { info: () => undefined, warn: () => undefined, error: () => undefined };

/** An in-memory Temporal Schedule port whose upsert fails for `failing` tasks. */
function temporalPort(failing: Set<string>) {
  const schedules = new Map<string, { createdAtMs: number; paused: boolean }>();
  const upserts: string[] = [];
  const port: ScheduledTaskTemporalPort = {
    withDeadline: async (_deadline, work) => await work(),
    upsert: async (latest) => {
      if (failing.has(latest.id)) throw new Error("synthetic Temporal outage for this task");
      upserts.push(latest.id);
      schedules.set(latest.temporalScheduleId, {
        createdAtMs: schedules.get(latest.temporalScheduleId)?.createdAtMs ?? Date.now(),
        paused: latest.status === "paused",
      });
    },
    remove: async (temporalScheduleId) => {
      schedules.delete(temporalScheduleId);
    },
    describe: async (temporalScheduleId) => {
      const schedule = schedules.get(temporalScheduleId);
      if (!schedule) return null;
      return {
        paused: schedule.paused,
        note: null,
        remainingActions: null,
        runningActions: 0,
        lastActionScheduledMs: null,
        nextActionMs: null,
        createdAtMs: schedule.createdAtMs,
        lastUpdatedAtMs: null,
      };
    },
    pause: async () => undefined,
    backfill: async () => undefined,
    listScheduledTaskSchedules: async () => [],
  };
  return { port, upserts };
}

test("a movable task behind a full page of failing candidates is reached on a later pass", async () => {
  if (!client) return;
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: crypto.randomUUID(),
    accountName: "Schedule handover sweep",
    workspaceExternalSource: "test",
    workspaceExternalId: crypto.randomUUID(),
    workspaceName: "Schedule handover sweep",
    subjectId: crypto.randomUUID(),
  });
  const scope = access.workspaceGrants[0]!;
  const postgres = createOrchestratedScheduleSynchronizer({
    db: client.db,
    jobs,
    primary: "postgres",
    temporal: null,
    logger: quiet,
  });
  const tasks: ScheduledTask[] = [];
  for (let index = 0; index < 3; index += 1) {
    const created = await createScheduledTask(client.db, {
      ...scope,
      name: `Handover review ${index}`,
      status: "active",
      schedule: { type: "calendar", timeZone: "Europe/Oslo", hour: 9, minute: 0 },
      temporalScheduleId: `scheduled-task-${crypto.randomUUID()}`,
      runMode: "new_session_per_run",
      overlapPolicy: "buffer_one",
      agentConfig: { prompt: "Review activity", resources: [], tools: [], metadata: {} },
      metadata: {},
      createdBy: { kind: "subject", subjectId: scope.subjectId },
    });
    // Postgres owns it: a Temporal-primary sweep moves it to Temporal.
    await postgres.sync(created);
    tasks.push(created);
  }
  // Listed in task id order: the first page (two tasks) keeps failing, and
  // the movable task comes after it.
  tasks.sort((left, right) => (left.id < right.id ? -1 : 1));
  const movable = tasks[2]!;
  const temporal = temporalPort(new Set([tasks[0]!.id, tasks[1]!.id]));

  let passes = 0;
  let reached!: () => void;
  const moved = new Promise<void>((resolve) => (reached = resolve));
  const handle = startScheduledTaskHandoverSweep({
    db: client.db,
    jobs,
    temporal: temporal.port,
    primary: "temporal",
    pageSize: 2,
    maxPages: 1,
    intervalMs: 10,
    logger: {
      ...quiet,
      // Each pass with failed moves reports that it left work for the next.
      warn: (message: unknown) => {
        if (!String(message).includes("left work for its next pass")) return;
        passes += 1;
        if (temporal.upserts.includes(movable.id) || passes >= 10) reached();
      },
    },
  });
  try {
    await moved;
  } finally {
    await handle.close();
  }
  expect({ passes: passes >= 1, upserts: temporal.upserts }).toEqual({
    passes: true,
    upserts: [movable.id],
  });
}, 120_000);
