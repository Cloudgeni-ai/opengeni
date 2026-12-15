import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { createDb, type DbClient } from "@opengeni/db";
import {
  ORCHESTRATOR_JOB_QUEUES,
  OrchestratorJobs,
  PgBoss,
  orchestratorJobsSchema,
  orchestratorPgBossOptions,
  type OrchestratorJobData,
  type OrchestratorJobLane,
  type OrchestratorWorkflowCatalogue,
} from "../src/sql/jobs";
import {
  handOverDelayedOrchestratorWorkflowStarts,
  orchestratorWorkspaceWork,
  type OrchestratorDelayedWorkflowStart,
} from "../src/testing";

// Review finding (functionality, PR #8574 round 4): a move back to Temporal
// handed over a running credential renewal as a never-started delayed start,
// because its next check repeats its first step in a fresh job. A run that
// has started stays on Postgres unless its workflow may start over.

const SCHEMA = "og_handover_cont";
const POLICY = {
  startToCloseSeconds: 60,
  maximumAttempts: 3,
  initialIntervalSeconds: 1,
  maximumIntervalSeconds: 10,
};
const WORKFLOWS: OrchestratorWorkflowCatalogue = {
  backgroundCommandCredentialsWorkflow: { lane: "lifecycle", firstStep: "renew", policy: POLICY },
  sessionTitleWorkflow: { lane: "turn", firstStep: "reconcile", policy: POLICY, restartSafe: true },
};

let shared: RestrictedRuntimeTestDatabase | null = null;
let client: DbClient | null = null;
let boss: PgBoss | null = null;
let jobs: OrchestratorJobs | null = null;

beforeAll(async () => {
  shared = await acquireRestrictedRuntimeTestDatabase("handover-cont", SCHEMA);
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

type Fetched = {
  id: string;
  retryCount: number;
  singletonKey?: string | null;
  data: OrchestratorJobData;
};

/** Run a workflow's first step and queue its repeat two minutes out, as a renewal's next check. */
async function startAndContinue(
  workflowType: string,
  workflowId: string,
  input: unknown,
  lane: OrchestratorJobLane,
) {
  await jobs!.startWorkflow({ workflowType, workflowId, input });
  const fetched = ((await boss!.fetch(ORCHESTRATOR_JOB_QUEUES[lane], {
    batchSize: 10,
    includeMetadata: true,
  })) ?? []) as unknown as Fetched[];
  const job = fetched.find((candidate) => candidate.data.workflowId === workflowId)!;
  expect(job).toBeDefined();
  const step = WORKFLOWS[workflowType]!.firstStep;
  expect(
    await jobs!.advance(job, lane, {
      kind: "next",
      step,
      policy: POLICY,
      state: { pass: 2 },
      startAfter: new Date(Date.now() + 2 * 60_000),
    }),
  ).toBe(true);
}

describe("a move back to Temporal and runs that have started", () => {
  test("a continued renewal stays on Postgres; a restart-safe reconcile loop is handed over", async () => {
    if (!client) return;
    await shared!.admin.unsafe(`delete from ${orchestratorJobsSchema(SCHEMA)}.job`);
    const workspaceId = crypto.randomUUID();
    const renewal = `background-command-credentials-${crypto.randomUUID()}`;
    const title = `session-title-${crypto.randomUUID()}`;
    await startAndContinue(
      "backgroundCommandCredentialsWorkflow",
      renewal,
      { target: { workspaceId, sessionId: crypto.randomUUID() } },
      "lifecycle",
    );
    await startAndContinue(
      "sessionTitleWorkflow",
      title,
      { workspaceId, operationId: crypto.randomUUID() },
      "turn",
    );

    const handed: OrchestratorDelayedWorkflowStart[] = [];
    const result = await handOverDelayedOrchestratorWorkflowStarts(client.db, {
      workspaceId,
      workflows: WORKFLOWS,
      start: async (job) => void handed.push(job),
    });
    expect(handed.map((job) => job.workflowId)).toEqual([title]);
    expect(result).toEqual({ moved: 1, failed: 0 });

    // The renewal waits on Postgres, unparked, with its state: the move waits
    // for it, and it is the only work the workspace has left there.
    const rows = await shared!.admin.unsafe<
      { state: string; parked: boolean; data: OrchestratorJobData }[]
    >(
      `select state::text as state, start_after = 'infinity' as parked, data
        from ${orchestratorJobsSchema(SCHEMA)}.job
        where data->>'workflowId' = $1 and state = 'created'`,
      [renewal],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.parked).toBe(false);
    expect(rows[0]!.data).toMatchObject({ step: "renew", state: { pass: 2 }, continued: true });
    expect(await orchestratorWorkspaceWork(client.db, workspaceId)).toMatchObject({ jobs: 1 });
  });
});
