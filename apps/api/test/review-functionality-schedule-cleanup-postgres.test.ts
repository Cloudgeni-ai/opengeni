import { ORCHESTRATOR_WORKFLOWS } from "@opengeni/core";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { ScheduledTask } from "@opengeni/contracts";
import {
  bootstrapWorkspace,
  createDb,
  createScheduledTask,
  deleteWorkspaceIfQuiescent,
  type DbClient,
} from "@opengeni/db";
import {
  openOrchestratorJobStarts,
  type OrchestratorJobStarts,
  type OrchestratorJobs,
} from "@opengeni/orchestrator/jobs";
import {
  createScheduledTaskSynchronizer,
  type ScheduledTaskSynchronizer,
  type ScheduledTaskTemporalPort,
} from "@opengeni/orchestrator/schedules";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import {
  processTemporalScheduleCleanupClaims,
  scheduleCleanupDeleteInput,
  scheduledTaskRemovalOf,
} from "../src/temporal-schedule-cleanup";

// Review proof (PR #8574): once the Postgres engine runs (any workspace listed,
// or a Postgres primary), deleting a workspace that has scheduled tasks leaves
// its schedule cleanup claims failing forever, because the orchestrated
// synchronizer's remove() enters the deleted workspace's RLS scope.

const SCHEMA = "og_rv_func_cleanup";

let shared: RestrictedRuntimeTestDatabase | null = null;
let client: DbClient | null = null;
let starts: OrchestratorJobStarts | null = null;
let jobs: OrchestratorJobs | null = null;

beforeAll(async () => {
  shared = await acquireRestrictedRuntimeTestDatabase("rv-func-schedule-cleanup", SCHEMA);
  if (!shared) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") throw new Error("PostgreSQL required");
    return;
  }
  client = createDb(shared.appUrl, { max: 6, searchPath: SCHEMA });
  starts = await openOrchestratorJobStarts({
    settings: { databaseUrl: shared.appUrl, dbSchema: SCHEMA },
    db: client.db,
    workflows: ORCHESTRATOR_WORKFLOWS,
  });
  jobs = starts.jobs;
}, 300_000);

afterAll(async () => {
  await starts?.close();
  await client?.close();
  await shared?.release();
}, 120_000);

const unusedTemporal: ScheduledTaskSynchronizer = {
  sync: async () => {
    throw new Error("unused");
  },
  remove: async () => {
    throw new Error("unused");
  },
};

function fakeTemporalPort() {
  const removed: string[] = [];
  const port: ScheduledTaskTemporalPort = {
    withDeadline: async (_deadline, work) => await work(),
    upsert: async () => undefined,
    remove: async (temporalScheduleId) => {
      removed.push(temporalScheduleId);
    },
    describe: async () => null,
    pause: async () => undefined,
    backfill: async () => undefined,
    listScheduledTaskSchedules: async () => [],
  };
  return { port, removed };
}

/** An account with two workspaces (the only workspace cannot be deleted) and a task in the second. */
async function workspaceWithTask(): Promise<{
  accountId: string;
  workspaceId: string;
  task: ScheduledTask;
}> {
  const accountExternalId = crypto.randomUUID();
  const subjectId = crypto.randomUUID();
  const base = {
    accountExternalSource: "test",
    accountExternalId,
    accountName: "rv-func cleanup",
    workspaceExternalSource: "test",
    workspaceName: "rv-func cleanup",
    subjectId,
  };
  await bootstrapWorkspace(client!.db, { ...base, workspaceExternalId: crypto.randomUUID() });
  const second = await bootstrapWorkspace(client!.db, {
    ...base,
    workspaceExternalId: crypto.randomUUID(),
  });
  const scope = second.workspaceGrants[0]!;
  const task = await createScheduledTask(client!.db, {
    ...scope,
    name: "Nightly review",
    status: "active",
    schedule: { type: "interval", everySeconds: 3600 },
    temporalScheduleId: `scheduled-task-${crypto.randomUUID()}`,
    runMode: "new_session_per_run",
    overlapPolicy: "skip",
    agentConfig: { prompt: "Review", resources: [], tools: [], metadata: {} },
    metadata: {},
    createdBy: { kind: "subject", subjectId: scope.subjectId },
  });
  return { accountId: scope.accountId, workspaceId: scope.workspaceId, task };
}

async function deleteWorkspaceLikeTheApi(sync: ScheduledTaskSynchronizer) {
  const { accountId, workspaceId, task } = await workspaceWithTask();
  const deleted = await deleteWorkspaceIfQuiescent(client!.db, { accountId, workspaceId });
  expect(deleted.status).toBe("deleted");
  if (deleted.status !== "deleted") throw new Error("not deleted");
  expect(deleted.temporalScheduleCleanups.map((claim) => claim.temporalScheduleId)).toEqual([
    task.temporalScheduleId,
  ]);
  const errors: string[] = [];
  // apps/api/src/workspace-deletion.ts: the same deleteSchedule the API wires.
  const result = await processTemporalScheduleCleanupClaims(
    {
      db: client!.db,
      deleteSchedule: async (temporalScheduleId, claim) => {
        const input = scheduleCleanupDeleteInput(temporalScheduleId, claim);
        try {
          await sync.remove(input.temporalScheduleId, scheduledTaskRemovalOf(input));
        } catch (error) {
          errors.push(error instanceof Error ? `${error.name}: ${error.message}` : String(error));
          throw error;
        }
      },
    },
    deleted.temporalScheduleCleanups,
  );
  const [outbox] = await shared!.admin<{ n: number }[]>`
    select count(*)::int as n from temporal_schedule_cleanup_outbox
    where temporal_schedule_id = ${task.temporalScheduleId}`;
  return { result, errors, outboxRows: outbox!.n, scheduleId: task.temporalScheduleId };
}

describe("workspace deletion schedule cleanup with the Postgres engine running", () => {
  test("per-workspace mode (Temporal primary, any workspace listed): the cleanup claim settles", async () => {
    if (!client) return;
    const temporal = fakeTemporalPort();
    const sync = createScheduledTaskSynchronizer({
      engines: { primary: "temporal", temporal: true, postgres: true },
      temporalSynchronizer: unusedTemporal,
      db: client.db,
      jobs: jobs!,
      temporal: temporal.port,
    });
    const outcome = await deleteWorkspaceLikeTheApi(sync);
    // The Temporal Schedule itself was removed...
    expect(temporal.removed).toContain(outcome.scheduleId);
    // ...but expected: the claim settles and its outbox row is gone.
    expect(outcome.errors).toEqual([]);
    expect(outcome.result).toMatchObject({ claimed: 1, deleted: 1, failed: 0 });
    expect(outcome.outboxRows).toBe(0);
  }, 60_000);

  test("Postgres primary: the cleanup claim settles", async () => {
    if (!client) return;
    const sync = createScheduledTaskSynchronizer({
      engines: { primary: "postgres", temporal: false, postgres: true },
      temporalSynchronizer: unusedTemporal,
      db: client.db,
      jobs: jobs!,
    });
    const outcome = await deleteWorkspaceLikeTheApi(sync);
    expect(outcome.errors).toEqual([]);
    expect(outcome.result).toMatchObject({ claimed: 1, deleted: 1, failed: 0 });
    expect(outcome.outboxRows).toBe(0);
  }, 60_000);

  test("control: with only Temporal (empty list) the Temporal synchronizer settles it", async () => {
    if (!client) return;
    const removed: string[] = [];
    const temporalOnly: ScheduledTaskSynchronizer = {
      sync: async () => undefined,
      remove: async (temporalScheduleId) => {
        removed.push(temporalScheduleId);
      },
    };
    const sync = createScheduledTaskSynchronizer({
      engines: { primary: "temporal", temporal: true, postgres: false },
      temporalSynchronizer: temporalOnly,
      db: client.db,
    });
    const outcome = await deleteWorkspaceLikeTheApi(sync);
    expect(removed).toContain(outcome.scheduleId);
    expect(outcome.result).toMatchObject({ claimed: 1, deleted: 1, failed: 0 });
    expect(outcome.outboxRows).toBe(0);
  }, 60_000);
});
