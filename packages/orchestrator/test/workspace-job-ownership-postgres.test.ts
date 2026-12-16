import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { createDb, type DbClient } from "@opengeni/db";
import { rawRows } from "@opengeni/db/raw-rows";
import { sql } from "drizzle-orm";
import {
  OrchestratorJobs,
  PgBoss,
  orchestratorJobsSchema,
  orchestratorPgBossOptions,
  type OrchestratorWorkflowCatalogue,
} from "../src/sql/jobs";
import {
  orchestratorJobWorkspaceIdSql,
  orchestratorStartWorkspaceId,
  orchestratorWorkspaceWork,
} from "../src/testing";

// A job belongs to the workspace its start input names: `workspaceId`, or
// `target.workspaceId` (a background-command credential renewal). A move of
// that workspace back to Temporal waits for it, so the Postgres engine never
// stops under a renewal still running there.

const SCHEMA = "og_ws_job_owner";
const WORKFLOWS: OrchestratorWorkflowCatalogue = {
  backgroundCommandCredentialsWorkflow: {
    lane: "lifecycle",
    firstStep: "renew",
    policy: {
      startToCloseSeconds: 300,
      maximumAttempts: 3,
      initialIntervalSeconds: 5,
      maximumIntervalSeconds: 60,
    },
  },
};

let shared: RestrictedRuntimeTestDatabase | null = null;
let client: DbClient | null = null;
let boss: PgBoss | null = null;
let jobs: OrchestratorJobs | null = null;

beforeAll(async () => {
  shared = await acquireRestrictedRuntimeTestDatabase("ws-job-owner", SCHEMA);
  if (!shared) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") throw new Error("PostgreSQL required");
    return;
  }
  client = createDb(shared.appUrl, { max: 4, searchPath: SCHEMA });
  boss = new PgBoss(orchestratorPgBossOptions({ db: client.db, dbSchema: SCHEMA, role: "api" }));
  await boss.start();
  jobs = new OrchestratorJobs(boss, client.db, { dbSchema: SCHEMA, workflows: WORKFLOWS });
}, 300_000);

afterAll(async () => {
  await boss?.stop({ graceful: false, close: false } as never).catch(() => undefined);
  await client?.close();
  await shared?.release();
}, 120_000);

describe("a job's workspace", () => {
  test("the job queue and the start router read a start input's workspace by one rule", async () => {
    if (!client) return;
    const inputs: unknown[] = [
      { workspaceId: "ws-a" },
      { target: { workspaceId: "ws-b" } },
      { workspaceId: "ws-a", target: { workspaceId: "ws-b" } },
      { workspaceId: null, target: { workspaceId: "ws-b" } },
      { target: { sessionId: "s1" } },
      { target: "ws-c" },
      { sessionId: "s1" },
      {},
    ];
    for (const input of inputs) {
      const [row] = await rawRows<{ workspace_id: string | null }>(
        client.db,
        sql`select ${orchestratorJobWorkspaceIdSql(
          sql`jsonb_build_object('input', ${JSON.stringify(input)}::jsonb)`,
        )} as workspace_id`,
      );
      expect({ input, workspaceId: row?.workspace_id ?? null }).toEqual({
        input,
        workspaceId: orchestratorStartWorkspaceId(input),
      });
    }
  });

  test("a background-command credential renewal counts as its target workspace's work", async () => {
    if (!client) return;
    await shared!.admin.unsafe(`delete from ${orchestratorJobsSchema(SCHEMA)}.job`);
    const workspaceId = crypto.randomUUID();
    const sessionId = crypto.randomUUID();
    await jobs!.startWorkflow({
      workflowType: "backgroundCommandCredentialsWorkflow",
      workflowId: `background-command-credentials:${sessionId}:${crypto.randomUUID()}`,
      input: {
        target: { workspaceId, sessionId },
        renewAt: new Date().toISOString(),
        usableUntil: null,
        clouds: ["gcp"],
      },
      startAfter: new Date(Date.now() + 3_600_000),
    });
    const work = await orchestratorWorkspaceWork(client.db, workspaceId);
    expect({ jobs: work.jobs, delayedJobs: work.delayedJobs }).toEqual({
      jobs: 1,
      delayedJobs: 1,
    });
    expect((await orchestratorWorkspaceWork(client.db, crypto.randomUUID())).jobs).toBe(0);
  });
});
