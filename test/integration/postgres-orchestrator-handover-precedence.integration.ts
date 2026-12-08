import { ORCHESTRATOR_WORKFLOWS } from "@opengeni/core";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { ScheduledTask } from "@opengeni/contracts";
import { bootstrapWorkspace, createDb, createScheduledTask, type DbClient } from "@opengeni/db";
import { OrchestratorJobs, PgBoss } from "@opengeni/orchestrator/jobs";
import { orchestratorPgBossOptions } from "@opengeni/orchestrator/testing";
import {
  readScheduledTaskOrchestration,
  withScheduledTaskScope,
} from "@opengeni/orchestrator/testing";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { startTestServices, type TestServices } from "@opengeni/testing/compose";
import { Client, Connection, ScheduleNotFoundError } from "@temporalio/client";
import { temporalOverlapPolicy, temporalScheduleSpec } from "../../apps/api/src/index";
import { runScheduledTaskHandoverSweep } from "@opengeni/orchestrator/testing";
import {
  createTemporalSchedulePort,
  type ScheduledTaskTemporalPort,
} from "@opengeni/orchestrator/schedules";

// The schedule handover with two kinds of API on one database
// (docs/postgres-orchestrator.md §3): OPENGENI_ORCHESTRATOR=postgres set on
// some APIs only, or a rolling flip. The Postgres-primary API's sweep moves
// schedules to Postgres; a default API of the same release that saw the
// cutover marker runs its sweep with primary=temporal. Adopted from the
// round-3 rollout review proof (pgorch/review-rollout e915cadc4b), which showed
// the two sweeps moving every schedule back and forth on each pass: a
// Temporal-primary sweep now moves nothing while a Postgres-primary sweep ran
// recently, and moves the schedules back once none has (a rollback).

const SCHEMA = "og_handover_precedence";
const TASK_QUEUE = `handover-precedence-${crypto.randomUUID()}`;

let shared: RestrictedRuntimeTestDatabase | null = null;
let services: TestServices | null = null;
let client: DbClient | null = null;
let boss: PgBoss | null = null;
let jobs: OrchestratorJobs | null = null;
let connection: Connection | null = null;
let temporal: Client | null = null;
let port: ScheduledTaskTemporalPort | null = null;
let scope: { accountId: string; workspaceId: string; subjectId: string };

beforeAll(async () => {
  // A running Temporal, or the suite's own (the CI shards start their own:
  // scripts/ci/run-test-shard.ts passes no OPENGENI_* settings through).
  const externalTemporalHost = process.env.OPENGENI_TEST_TEMPORAL_HOST?.trim();
  services = externalTemporalHost ? null : await startTestServices({ temporal: true });
  const temporalHost = externalTemporalHost || services!.temporalHost;
  shared = await acquireRestrictedRuntimeTestDatabase("orchestrator-handover-precedence", SCHEMA);
  if (!shared) throw new Error("these tests need a real PostgreSQL database");
  client = createDb(shared.appUrl, { max: 6, searchPath: SCHEMA });
  boss = new PgBoss(orchestratorPgBossOptions({ db: client.db, dbSchema: SCHEMA, role: "api" }));
  await boss.start();
  jobs = new OrchestratorJobs(boss, client.db, {
    dbSchema: SCHEMA,
    workflows: ORCHESTRATOR_WORKFLOWS,
  });
  connection = await Connection.connect({ address: temporalHost });
  temporal = new Client({ connection, namespace: "default" });
  port = createTemporalSchedulePort({
    schedule: temporal.schedule,
    withDeadline: (deadline, work) => temporal!.withDeadline(deadline, work),
    upsert: upsertSchedule,
    remove: async (temporalScheduleId) => {
      try {
        await temporal!.schedule.getHandle(temporalScheduleId).delete();
      } catch (error) {
        if (!(error instanceof ScheduleNotFoundError)) throw error;
      }
    },
  });
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: crypto.randomUUID(),
    accountName: "Handover precedence",
    workspaceExternalSource: "test",
    workspaceExternalId: crypto.randomUUID(),
    workspaceName: "Handover precedence",
    subjectId: crypto.randomUUID(),
  });
  scope = access.workspaceGrants[0]!;
}, 300_000);

afterAll(async () => {
  await boss?.stop({ graceful: false, close: false } as never).catch(() => undefined);
  await connection?.close();
  await client?.close();
  await shared?.release();
  await services?.down();
}, 120_000);

async function upsertSchedule(subject: ScheduledTask): Promise<void> {
  const spec = temporalScheduleSpec(subject.schedule);
  const action = {
    type: "startWorkflow" as const,
    workflowType: "scheduledTaskFireWorkflow",
    taskQueue: TASK_QUEUE,
    args: [
      {
        accountId: subject.accountId,
        workspaceId: subject.workspaceId,
        taskId: subject.id,
        triggerType: "scheduled",
      },
    ],
  };
  const policies = {
    overlap: temporalOverlapPolicy(subject.overlapPolicy),
    catchupWindow: "24h" as const,
    pauseOnFailure: false,
  };
  try {
    await temporal!.schedule
      .getHandle(subject.temporalScheduleId)
      .update(() => ({ spec, action, policies, state: {} }));
  } catch (error) {
    if (!(error instanceof ScheduleNotFoundError)) throw error;
    await temporal!.schedule.create({
      scheduleId: subject.temporalScheduleId,
      spec,
      action,
      policies,
      memo: {
        accountId: subject.accountId,
        workspaceId: subject.workspaceId,
        scheduledTaskId: subject.id,
        name: subject.name,
      },
    });
  }
}

async function owner(subject: ScheduledTask): Promise<"postgres" | "temporal" | "split"> {
  const row = await withScheduledTaskScope(client!.db, subject, (tx) =>
    readScheduledTaskOrchestration(tx, subject.id),
  );
  const onTemporal = (await port!.describe(subject.temporalScheduleId)) !== null;
  if (row?.backend === "postgres" && !onTemporal) return "postgres";
  if (!row && onTemporal) return "temporal";
  return "split";
}

describe("schedule handover with Postgres- and Temporal-primary APIs", () => {
  test("a Temporal-primary sweep defers to a running Postgres-primary sweep, and moves schedules back once it stops", async () => {
    const subject = await createScheduledTask(client!.db, {
      ...scope,
      name: "Handover precedence",
      status: "active",
      schedule: { type: "interval", everySeconds: 300 },
      temporalScheduleId: `scheduled-task-${crypto.randomUUID()}`,
      runMode: "new_session_per_run",
      overlapPolicy: "allow_concurrent",
      agentConfig: { prompt: "Handover activity", resources: [], tools: [], metadata: {} },
      metadata: {},
      createdBy: { kind: "subject", subjectId: scope.subjectId },
    });
    // Created on Temporal (as a default API does before the marker).
    await upsertSchedule(subject);
    const context = { db: client!.db, jobs: jobs!, temporal: port! };
    const owners: string[] = [];
    for (let pass = 0; pass < 3; pass += 1) {
      // The OPENGENI_ORCHESTRATOR=postgres API's sweep. Temporal lists
      // schedules from eventually consistent visibility, so retry until moved.
      for (let attempt = 0; attempt < 60 && (await owner(subject)) !== "postgres"; attempt += 1) {
        await runScheduledTaskHandoverSweep({ ...context, primary: "postgres" });
        await Bun.sleep(500);
      }
      owners.push(await owner(subject));
      // A default API of the same release after its in-place activation.
      const swept = await runScheduledTaskHandoverSweep({ ...context, primary: "temporal" });
      expect(swept).toMatchObject({ yieldedToPostgresPrimary: true, listed: 0 });
      owners.push(await owner(subject));
    }
    // The owner stays put while both kinds of API run.
    expect(owners).toEqual([
      "postgres",
      "postgres",
      "postgres",
      "postgres",
      "postgres",
      "postgres",
    ]);

    // A rollback: no Postgres-primary API has swept for longer than the
    // precedence window, so the Temporal-primary sweep moves the schedule back.
    await shared!.admin.unsafe(
      `update ${SCHEMA}.orchestrator_cutover_marker set postgres_primary_seen_at = now() - interval '1 hour'`,
    );
    const back = await runScheduledTaskHandoverSweep({ ...context, primary: "temporal" });
    expect(back.yieldedToPostgresPrimary).toBeUndefined();
    expect(back.failed).toBe(0);
    expect(await owner(subject)).toBe("temporal");
    await port!.remove(subject.temporalScheduleId);
  }, 120_000);
});
