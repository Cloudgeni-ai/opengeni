import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { ScheduledTask } from "@opengeni/contracts";
import { scheduledActionWorkflowId, scheduleMatchingTimes } from "@opengeni/core";
import {
  bootstrapWorkspace,
  createDb,
  createScheduledTask,
  deleteScheduledTask,
  updateScheduledTask,
  type DbClient,
} from "@opengeni/db";
import {
  ORCHESTRATOR_JOB_QUEUES,
  OrchestratorJobs,
  orchestratorJobsSchema,
  orchestratorPgBossOptions,
  PgBoss,
} from "@opengeni/db/orchestrator-jobs";
import {
  claimDueScheduledTaskFires,
  databaseClockMs,
  readScheduledTaskOrchestration,
  SCHEDULED_TASK_ORCHESTRATION_ROUTINES,
  scheduledTaskOrchestrationGrantProbe,
  scheduledTaskOrchestrationRoutinesGranted,
  withScheduledTaskScope,
} from "@opengeni/db/orchestrator-schedules";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { ScheduledTaskOrchestrationUnavailableError } from "../src/orchestrator/scheduled-task-errors";
import {
  createScheduledTaskSynchronizer,
  type ScheduledTaskSynchronizer,
} from "../src/orchestrator/scheduled-task-sync";
import type { ScheduledTaskTemporalPort } from "../src/orchestrator/scheduled-task-temporal-port";

// The API's schedule synchronizer with the Postgres orchestrator as the only
// engine, on PostgreSQL with real pg-boss jobs (docs/postgres-orchestrator.md §2.4).
// The first block runs as after the grant migration that follows 1875; the
// second with the routines withheld, as on the release that ships 1875.

const SCHEMA = "og_sync";
const QUEUE = ORCHESTRATOR_JOB_QUEUES.control;
const MINUTE = 60_000;

let shared: RestrictedRuntimeTestDatabase | null = null;
let client: DbClient | null = null;
let boss: PgBoss | null = null;
let jobs: OrchestratorJobs | null = null;
let sync: ScheduledTaskSynchronizer | null = null;
let scope: { accountId: string; workspaceId: string; subjectId: string };

beforeAll(async () => {
  shared = await acquireRestrictedRuntimeTestDatabase("scheduled-task-sync", SCHEMA);
  if (!shared) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") throw new Error("PostgreSQL required");
    return;
  }
  client = createDb(shared.appUrl, { max: 6, searchPath: SCHEMA });
  // Granted, as the follow-up grant migration does; the withheld block revokes it.
  await grantRoutines();
  // The API's send-only options, with the two values the base commit sets
  // outside pg-boss 12's limits corrected as W2's later revision does.
  const { warningQueueSize: _warningQueueSize, ...options } = orchestratorPgBossOptions({
    db: client.db,
    dbSchema: SCHEMA,
    role: "api",
  }) as ConstructorParameters<typeof PgBoss>[0] & { warningQueueSize?: number };
  boss = new PgBoss({ ...options, cronMonitorIntervalSeconds: 30 });
  await boss.start();
  jobs = new OrchestratorJobs(boss, client.db, { dbSchema: SCHEMA });
  sync = createScheduledTaskSynchronizer({
    engines: { primary: "postgres", temporal: false, postgres: true },
    temporalSynchronizer: unusedTemporal,
    db: client.db,
    jobs,
  });
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: crypto.randomUUID(),
    accountName: "Postgres schedule sync",
    workspaceExternalSource: "test",
    workspaceExternalId: crypto.randomUUID(),
    workspaceName: "Postgres schedule sync",
    subjectId: crypto.randomUUID(),
  });
  scope = access.workspaceGrants[0]!;
}, 300_000);

afterAll(async () => {
  await boss?.stop({ graceful: false, close: false } as never).catch(() => undefined);
  await client?.close();
  await shared?.release();
}, 120_000);

const unusedTemporal: ScheduledTaskSynchronizer = {
  sync: async () => {
    throw new Error("The Temporal synchronizer must not run with only the Postgres engine");
  },
  remove: async () => {
    throw new Error("The Temporal synchronizer must not run with only the Postgres engine");
  },
};

async function task(
  schedule: ScheduledTask["schedule"] = { type: "interval", everySeconds: 60 },
  overlapPolicy: ScheduledTask["overlapPolicy"] = "allow_concurrent",
): Promise<ScheduledTask> {
  return await createScheduledTask(client!.db, {
    ...scope,
    name: "Synchronized review",
    status: "active",
    schedule,
    temporalScheduleId: `scheduled-task-${crypto.randomUUID()}`,
    runMode: "new_session_per_run",
    overlapPolicy,
    agentConfig: { prompt: "Review activity", resources: [], tools: [], metadata: {} },
    metadata: {},
    createdBy: { kind: "subject", subjectId: scope.subjectId },
  });
}

async function row(of: ScheduledTask) {
  return await withScheduledTaskScope(client!.db, of, (tx) =>
    readScheduledTaskOrchestration(tx, of.id),
  );
}

async function fired(of: ScheduledTask): Promise<string[]> {
  const rows = await shared!.admin.unsafe<{ key: string }[]>(
    `select singleton_key as key from ${orchestratorJobsSchema(SCHEMA)}.job
     where name = $1 and singleton_key like $2 order by singleton_key`,
    [QUEUE, `${of.temporalScheduleId}-workflow-%`],
  );
  return rows.map((entry) => entry.key);
}

/** As if the row last processed `ms` before now (the API was idle that long). */
async function rewind(of: ScheduledTask, ms: number) {
  await shared!.admin`
    update scheduled_task_orchestration
    set processed_through = processed_through - ${ms} * interval '1 millisecond',
        spec_updated_at = spec_updated_at - ${ms} * interval '1 millisecond'
    where task_id = ${of.id}::uuid`;
}

async function grantRoutines() {
  await shared!.admin.unsafe(
    `GRANT EXECUTE ON FUNCTION ${SCHEDULED_TASK_ORCHESTRATION_ROUTINES.join(", ")} TO opengeni_app`,
  );
}

async function revokeRoutines() {
  await shared!.admin.unsafe(
    `REVOKE EXECUTE ON FUNCTION ${SCHEDULED_TASK_ORCHESTRATION_ROUTINES.join(", ")} FROM opengeni_app`,
  );
}

/** A Temporal schedule port that records its calls; schedules it holds are `present`. */
function recordingTemporalPort() {
  const calls: string[] = [];
  const present = new Set<string>();
  const port: ScheduledTaskTemporalPort = {
    withDeadline: async (_deadline, work) => await work(),
    upsert: async (subject) => {
      calls.push(`upsert:${subject.id}`);
      present.add(subject.temporalScheduleId);
    },
    remove: async (scheduleId) => {
      calls.push(`remove:${scheduleId}`);
      present.delete(scheduleId);
    },
    describe: async (scheduleId) =>
      present.has(scheduleId)
        ? {
            paused: false,
            note: null,
            remainingActions: null,
            runningActions: 0,
            lastActionScheduledMs: null,
            nextActionMs: null,
            createdAtMs: Date.now(),
            lastUpdatedAtMs: null,
          }
        : null,
    pause: async (scheduleId) => void calls.push(`pause:${scheduleId}`),
    backfill: async (scheduleId) => void calls.push(`backfill:${scheduleId}`),
  };
  return { port, calls, present };
}

describe("Postgres schedule synchronizer", () => {
  test("with only the Temporal engine the factory returns the Temporal synchronizer itself", () => {
    const temporal = { sync: async () => undefined, remove: async () => undefined };
    expect(
      createScheduledTaskSynchronizer({
        engines: { primary: "temporal", temporal: true, postgres: false },
        temporalSynchronizer: temporal,
        db: null as never,
      }),
    ).toBe(temporal);
  });

  test("create applies the task's schedule as of now and fires nothing already past", async () => {
    if (!client) return;
    const created = await task();
    const before = await databaseClockMs(client.db);
    await sync!.sync(created);
    const applied = await row(created);
    expect(applied).toMatchObject({
      backend: "postgres",
      temporalScheduleId: created.temporalScheduleId,
      appliedSchedule: created.schedule,
      overlapPolicy: "allow_all",
      paused: false,
      bufferedFireAtMs: null,
      remainingActions: null,
      handover: null,
    });
    expect(applied!.processedThroughMs).toBeGreaterThanOrEqual(before);
    expect(applied!.specUpdatedAtMs).toBe(applied!.processedThroughMs);
    expect(applied!.nextFireAtMs).toBe(
      Math.floor(applied!.processedThroughMs / MINUTE) * MINUTE + MINUTE,
    );
    expect(await fired(created)).toEqual([]);
  });

  test("an update first fires what is due under the old schedule, then applies the new one", async () => {
    if (!client) return;
    const subject = await task();
    await sync!.sync(subject);
    await rewind(subject, 3 * MINUTE);
    const rewound = await row(subject);
    await updateScheduledTask(client.db, scope.workspaceId, subject.id, {
      schedule: { type: "calendar", timeZone: "Europe/Oslo", hour: 9, minute: 30 },
    });
    await sync!.sync(subject);
    const updated = await row(subject);
    const due = scheduleMatchingTimes(
      subject.schedule,
      rewound!.processedThroughMs,
      updated!.specUpdatedAtMs,
    );
    expect(due.length).toBeGreaterThanOrEqual(3);
    expect(await fired(subject)).toEqual(
      due.map((time) => scheduledActionWorkflowId(subject.temporalScheduleId, time)).sort(),
    );
    expect(updated!.appliedSchedule).toEqual({
      type: "calendar",
      timeZone: "Europe/Oslo",
      hour: 9,
      minute: 30,
    });
    expect(updated!.specUpdatedAtMs).toBeGreaterThan(rewound!.specUpdatedAtMs);
    const next = scheduleMatchingTimes(
      updated!.appliedSchedule,
      updated!.processedThroughMs,
      Number.MAX_SAFE_INTEGER,
      1,
    )[0];
    expect(updated!.nextFireAtMs).toBe(next!);
  });

  test("pause stops firing and drops the times it covered; resume fires only later times", async () => {
    if (!client) return;
    const subject = await task();
    await sync!.sync(subject);
    await updateScheduledTask(client.db, scope.workspaceId, subject.id, { status: "paused" });
    await sync!.sync(subject);
    const paused = await row(subject);
    expect(paused!.paused).toBe(true);
    expect(paused!.nextFireAtMs).toBeNull();
    await rewind(subject, 5 * MINUTE);
    await updateScheduledTask(client.db, scope.workspaceId, subject.id, { status: "active" });
    await sync!.sync(subject);
    const resumed = await row(subject);
    expect(resumed!.paused).toBe(false);
    expect(await fired(subject)).toEqual([]);
    expect(resumed!.nextFireAtMs).toBeGreaterThan(resumed!.processedThroughMs);
  });

  test("a run-once task keeps one remaining action until it fires", async () => {
    if (!client) return;
    const runAt = new Date((await databaseClockMs(client.db)) + 10 * MINUTE).toISOString();
    const subject = await task({ type: "once", runAt }, "skip");
    await sync!.sync(subject);
    const applied = await row(subject);
    expect(applied!.remainingActions).toBe(1);
    expect(applied!.overlapPolicy).toBe("skip");
    expect(applied!.nextFireAtMs).toBe(Math.floor(Date.parse(runAt) / 1_000) * 1_000);
  });

  test("delete and a switch to manual remove the row; remove() needs nothing else", async () => {
    if (!client) return;
    const deleted = await task();
    const manual = await task();
    await sync!.sync(deleted);
    await sync!.sync(manual);
    await deleteScheduledTask(client.db, scope.workspaceId, deleted.id);
    await sync!.sync(deleted);
    await sync!.remove(deleted.temporalScheduleId);
    expect(await row(deleted)).toBeNull();
    await updateScheduledTask(client.db, scope.workspaceId, manual.id, {
      schedule: { type: "manual" },
    });
    await sync!.sync(manual);
    expect(await row(manual)).toBeNull();
  });

  test("a failed sync reaches onFailure under the lock and throws its receipt after commit", async () => {
    if (!client) return;
    const subject = await task();
    const settled: unknown[] = [];
    // A replica holding an obsolete identity: the sync refuses it.
    await sync!.sync(
      { ...subject, temporalScheduleId: `${subject.temporalScheduleId}-old` },
      async (_tx, error) => {
        settled.push(error);
        return null;
      },
    );
    expect(String(settled[0])).toContain("Temporal identity changed");
    await expect(
      sync!.sync(
        { ...subject, temporalScheduleId: `${subject.temporalScheduleId}-old` },
        async () => new Error("receipt"),
      ),
    ).rejects.toThrow("receipt");
    expect(await row(subject)).toBeNull();
  });

  // Review proof (pgorch/review-security), on the granted path: a schedule the
  // synchronizer makes Postgres-owned must be one the tick can claim.
  test("a schedule the synchronizer makes Postgres-owned is one the tick can claim", async () => {
    if (!client) return;
    const created = await task();
    await sync!.sync(created);
    const applied = await row(created);
    expect(applied?.backend).toBe("postgres");
    const claimable = await claimDueScheduledTaskFires(client.db, {
      limit: 1,
      leaseSeconds: 5,
    }).then(
      () => true,
      (error: unknown) => String(error),
    );
    expect({
      granted: await scheduledTaskOrchestrationRoutinesGranted(client.db),
      claimable,
    }).toEqual({ granted: true, claimable: true });
  });
});

// The release that ships migration 1875 withholds the tick's routines on
// every database. The synchronizer must never hand a schedule to an engine
// that cannot fire it: it keeps (or moves back) schedules on Temporal when
// Temporal runs, refuses active schedules without Temporal, and picks the
// grant up without a restart.
describe("Postgres schedule synchronizer while the scheduled-task grant is withheld", () => {
  test("the review proof holds: nothing the synchronizer makes Postgres-owned is unclaimable", async () => {
    if (!client) return;
    await revokeRoutines();
    try {
      const grants = scheduledTaskOrchestrationGrantProbe(client.db, { recheckMs: 0 });
      const { port } = recordingTemporalPort();
      for (const engines of [
        { primary: "postgres", temporal: false, postgres: true },
        { primary: "postgres", temporal: true, postgres: true },
      ] as const) {
        const withheld = createScheduledTaskSynchronizer({
          engines,
          temporalSynchronizer: unusedTemporal,
          db: client.db,
          jobs: jobs!,
          temporal: engines.temporal ? port : null,
          grants,
        });
        const created = await task();
        await withheld.sync(created).catch(() => undefined);
        const applied = await row(created);
        expect(applied?.backend === "postgres" ? "postgres-owned" : "not postgres-owned").toBe(
          "not postgres-owned",
        );
      }
    } finally {
      await grantRoutines();
    }
  });

  test("with Temporal running, a schedule stays on Temporal and a Postgres-owned one moves back", async () => {
    if (!client) return;
    // Postgres-owned while granted (as on a database a later release had granted).
    const owned = await task();
    await sync!.sync(owned);
    expect((await row(owned))?.backend).toBe("postgres");
    await revokeRoutines();
    try {
      const { port, calls, present } = recordingTemporalPort();
      const transitional = createScheduledTaskSynchronizer({
        engines: { primary: "postgres", temporal: true, postgres: true },
        temporalSynchronizer: unusedTemporal,
        db: client.db,
        jobs: jobs!,
        temporal: port,
        grants: scheduledTaskOrchestrationGrantProbe(client.db, { recheckMs: 0 }),
      });
      const fresh = await task();
      await transitional.sync(fresh);
      expect(await row(fresh)).toBeNull();
      expect(calls).toContain(`upsert:${fresh.id}`);
      expect(present.has(fresh.temporalScheduleId)).toBe(true);

      await transitional.sync(owned);
      expect(await row(owned)).toBeNull();
      expect(present.has(owned.temporalScheduleId)).toBe(true);
      expect(await fired(fresh)).toEqual([]);
    } finally {
      await grantRoutines();
    }
  });

  test("without Temporal an active schedule is refused and the task is restored; paused ones save", async () => {
    if (!client) return;
    await revokeRoutines();
    try {
      const postgresOnly = createScheduledTaskSynchronizer({
        engines: { primary: "postgres", temporal: false, postgres: true },
        temporalSynchronizer: unusedTemporal,
        db: client.db,
        jobs: jobs!,
        temporal: null,
        grants: scheduledTaskOrchestrationGrantProbe(client.db, { recheckMs: 0 }),
      });
      const active = await task();
      const failures: unknown[] = [];
      await expect(
        postgresOnly.sync(active, async (_tx, error) => {
          failures.push(error);
          return error as Error;
        }),
      ).rejects.toBeInstanceOf(ScheduledTaskOrchestrationUnavailableError);
      expect(failures[0]).toBeInstanceOf(ScheduledTaskOrchestrationUnavailableError);
      expect(String(failures[0])).toContain("grant migration");
      expect(await row(active)).toBeNull();

      const paused = await task();
      await updateScheduledTask(client.db, scope.workspaceId, paused.id, { status: "paused" });
      await postgresOnly.sync(paused);
      expect(await row(paused)).toBeNull();
      const manual = await task({ type: "manual" });
      await postgresOnly.sync(manual);
      expect(await row(manual)).toBeNull();
    } finally {
      await grantRoutines();
    }
  });

  test("the grant migration takes effect without a restart", async () => {
    if (!client) return;
    await revokeRoutines();
    let checks = 0;
    let clock = 0;
    const grants = scheduledTaskOrchestrationGrantProbe(client.db, {
      recheckMs: 60_000,
      now: () => clock,
    });
    const counted = {
      granted: async () => {
        checks += 1;
        return await grants.granted();
      },
    };
    const postgresOnly = createScheduledTaskSynchronizer({
      engines: { primary: "postgres", temporal: false, postgres: true },
      temporalSynchronizer: unusedTemporal,
      db: client.db,
      jobs: jobs!,
      temporal: null,
      grants: counted,
    });
    const subject = await task();
    await expect(postgresOnly.sync(subject)).rejects.toBeInstanceOf(
      ScheduledTaskOrchestrationUnavailableError,
    );
    await grantRoutines();
    // Within the recheck interval the cached answer stands.
    await expect(postgresOnly.sync(subject)).rejects.toBeInstanceOf(
      ScheduledTaskOrchestrationUnavailableError,
    );
    clock += 60_000;
    await postgresOnly.sync(subject);
    expect((await row(subject))?.backend).toBe("postgres");
    expect(checks).toBe(3);
  });
});
