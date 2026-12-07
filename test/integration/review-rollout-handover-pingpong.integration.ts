import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { ScheduledTask } from "@opengeni/contracts";
import { bootstrapWorkspace, createDb, createScheduledTask, type DbClient } from "@opengeni/db";
import {
  OrchestratorJobs,
  orchestratorPgBossOptions,
  PgBoss,
} from "@opengeni/db/orchestrator-jobs";
import {
  readScheduledTaskOrchestration,
  withScheduledTaskScope,
} from "@opengeni/db/orchestrator-schedules";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { Client, Connection, ScheduleNotFoundError } from "@temporalio/client";
import { temporalOverlapPolicy, temporalScheduleSpec } from "../../apps/api/src/index";
import { runScheduledTaskHandoverSweep } from "../../apps/api/src/orchestrator/scheduled-task-handover";
import {
  createTemporalSchedulePort,
  type ScheduledTaskTemporalPort,
} from "../../apps/api/src/orchestrator/scheduled-task-temporal-port";

// Rollout review, round 3 (PR #8574 at ba57505): the API-only
// OPENGENI_ORCHESTRATOR=postgres case the docs (§3) say Opengeni recovers from.
// The Postgres-primary API runs the schedule handover sweep with
// primary=postgres. Every default (Temporal-primary, DRAIN=auto) API of the
// same release that sees the marker starts its orchestrated client in place
// (workflow-client.ts createDormantApiWorkflowClient -> engines
// {primary: temporal, postgres: true}), which also starts the handover sweep
// with primary=temporal. The two sweeps move every user schedule back and
// forth, each 30 s pass, for as long as both kinds of API run.
//
// Reproduced live on PostgreSQL 17 + Temporal 1.28 (r3_c): one default fleet
// plus one API with OPENGENI_ORCHESTRATOR=postgres; one 5-minute schedule
// alternated "row backend=postgres, no Temporal Schedule" and "no row,
// Temporal Schedule" every ~30 s from 21:55 to 21:58 UTC.
//
// This test runs the two sweeps in alternation, as the two APIs do, and
// asserts the ping-pong. It passes at ba57505 (proving the defect).

const SCHEMA = "og_review_pingpong";
const TASK_QUEUE = `review-pingpong-${crypto.randomUUID()}`;

let shared: RestrictedRuntimeTestDatabase | null = null;
let client: DbClient | null = null;
let boss: PgBoss | null = null;
let jobs: OrchestratorJobs | null = null;
let connection: Connection | null = null;
let temporal: Client | null = null;
let port: ScheduledTaskTemporalPort | null = null;
let scope: { accountId: string; workspaceId: string; subjectId: string };

beforeAll(async () => {
  const temporalHost = process.env.OPENGENI_TEST_TEMPORAL_HOST?.trim();
  if (!temporalHost) throw new Error("set OPENGENI_TEST_TEMPORAL_HOST to a running Temporal");
  shared = await acquireRestrictedRuntimeTestDatabase("review-handover-pingpong", SCHEMA);
  if (!shared) throw new Error("these tests need a real PostgreSQL database");
  client = createDb(shared.appUrl, { max: 6, searchPath: SCHEMA });
  boss = new PgBoss(orchestratorPgBossOptions({ db: client.db, dbSchema: SCHEMA, role: "api" }));
  await boss.start();
  jobs = new OrchestratorJobs(boss, client.db, { dbSchema: SCHEMA });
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
    accountName: "Handover ping-pong",
    workspaceExternalSource: "test",
    workspaceExternalId: crypto.randomUUID(),
    workspaceName: "Handover ping-pong",
    subjectId: crypto.randomUUID(),
  });
  scope = access.workspaceGrants[0]!;
}, 300_000);

afterAll(async () => {
  await boss?.stop({ graceful: false, close: false } as never).catch(() => undefined);
  await connection?.close();
  await client?.close();
  await shared?.release();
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
    catchupWindow: "24h",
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

describe("review: API-only Postgres primary next to default APIs of the same release", () => {
  test("the two APIs' handover sweeps move a schedule back and forth on every pass", async () => {
    const subject = await createScheduledTask(client!.db, {
      ...scope,
      name: "Ping-pong review",
      status: "active",
      schedule: { type: "interval", everySeconds: 300 },
      temporalScheduleId: `scheduled-task-${crypto.randomUUID()}`,
      runMode: "new_session_per_run",
      overlapPolicy: "allow_concurrent",
      agentConfig: { prompt: "Review activity", resources: [], tools: [], metadata: {} },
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
      await runScheduledTaskHandoverSweep({ ...context, primary: "temporal" });
      owners.push(await owner(subject));
    }
    // The defect: ownership flips on every pass instead of settling.
    expect(owners).toEqual([
      "postgres",
      "temporal",
      "postgres",
      "temporal",
      "postgres",
      "temporal",
    ]);
    await port!.remove(subject.temporalScheduleId);
  }, 120_000);
});
