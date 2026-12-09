import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { WorkflowNotFoundError } from "@temporalio/client";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { bootstrapWorkspace, createDb, type DbClient } from "@opengeni/db";
import {
  OrchestratorJobs,
  PgBoss,
  orchestratorJobsSchema,
  orchestratorPgBossOptions,
  type OrchestratorWorkflowCatalogue,
} from "../src/sql/jobs";
import {
  listOrchestratorWorkspaceEngines,
  orchestratorPostgresOwnedWork,
  requestOrchestratorWorkspaceEngine,
  reachOrchestratorWorkspaceMoveSwitch,
} from "../src/testing";
import { createOrchestratorWorkspaceRouting } from "../src/sessions/workspaces";
import { startOrchestratorMigrationSweep } from "../src/sessions/cutover";

// Review proof (functionality, PR #8574 round 3): a delayed job parked for
// Temporal (start_after 'infinity') whose start has not succeeded yet when
// the workspace moves to Postgres again. The move to Postgres settles without
// looking at parked jobs; once settled the sweep skips the workspace, so the
// job is never re-driven nor unparked: it never runs, and it counts as
// Postgres-owned work forever (engine stop and marker clear refuse).

const SCHEMA = "og_rv_parked";
const WORKFLOWS: OrchestratorWorkflowCatalogue = {
  transientObjectDeletionWorkflow: {
    lane: "control",
    firstStep: "delete",
    policy: {
      startToCloseSeconds: 120,
      maximumAttempts: 50,
      initialIntervalSeconds: 30,
      maximumIntervalSeconds: 3600,
    },
  },
};

let shared: RestrictedRuntimeTestDatabase | null = null;
let client: DbClient | null = null;
let operator: DbClient | null = null;
let boss: PgBoss | null = null;
let jobs: OrchestratorJobs | null = null;

beforeAll(async () => {
  shared = await acquireRestrictedRuntimeTestDatabase("rv-func-parked", SCHEMA);
  if (!shared) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") throw new Error("PostgreSQL required");
    return;
  }
  client = createDb(shared.appUrl, { max: 6, searchPath: SCHEMA });
  operator = createDb(shared.adminUrl, { max: 2, searchPath: SCHEMA });
  boss = new PgBoss(orchestratorPgBossOptions({ db: client.db, dbSchema: SCHEMA, role: "api" }));
  await boss.start();
  jobs = new OrchestratorJobs(boss, client.db, { dbSchema: SCHEMA, workflows: WORKFLOWS });
}, 300_000);

afterAll(async () => {
  await boss?.stop({ graceful: false, close: false } as never).catch(() => undefined);
  await client?.close();
  await operator?.close();
  await shared?.release();
}, 120_000);

describe("review: parked delayed job when the workspace moves to Postgres again", () => {
  test("the move to Postgres does not settle and strand a job still parked for Temporal", async () => {
    if (!client) return;
    const db = client.db;
    await shared!.admin.unsafe(
      `delete from ${SCHEMA}.orchestrator_workspace_engines;
       delete from ${SCHEMA}.orchestrator_processes;
       delete from ${orchestratorJobsSchema(SCHEMA)}.job`,
    );
    const access = await bootstrapWorkspace(db, {
      accountExternalSource: "test",
      accountExternalId: crypto.randomUUID(),
      accountName: "rv parked",
      workspaceExternalSource: "test",
      workspaceExternalId: crypto.randomUUID(),
      workspaceName: "rv parked",
      subjectId: crypto.randomUUID(),
    });
    const { workspaceId } = access.workspaceGrants[0]!;
    const workflowId = `transient-object-deletion-${workspaceId}-${crypto.randomUUID()}`;
    await requestOrchestratorWorkspaceEngine(operator!.db, { workspaceId, engine: "postgres" });
    await jobs!.startWorkflow({
      workflowType: "transientObjectDeletionWorkflow",
      workflowId,
      input: { workspaceId, objectKeys: ["recording.webm"] },
      startAfter: new Date(Date.now() + 6 * 3_600_000),
    });
    const jobRow = async () =>
      (
        await shared!.admin.unsafe<{ state: string; parked: boolean }[]>(
          `select state, start_after = 'infinity' as parked
            from ${orchestratorJobsSchema(SCHEMA)}.job where data->>'workflowId' = $1`,
          [workflowId],
        )
      )[0];

    // Temporal is unreachable while the workspace moves back to Temporal.
    let temporalUp = false;
    const started: string[] = [];
    const temporal = {
      workflow: {
        start: async (_type: string, options: { workflowId: string }) => {
          if (!temporalUp) throw new Error("Temporal unreachable");
          started.push(options.workflowId);
          return { workflowId: options.workflowId };
        },
        getHandle: (id: string) => ({
          describe: async () => {
            throw new WorkflowNotFoundError(`Workflow ${id} not found`, id, undefined);
          },
        }),
      },
    } as never;
    await requestOrchestratorWorkspaceEngine(operator!.db, { workspaceId, engine: "temporal" });
    const routing = await createOrchestratorWorkspaceRouting({
      db,
      primary: "temporal",
      refreshMs: 100,
    });
    const sweep = startOrchestratorMigrationSweep({
      db,
      primary: "temporal",
      temporal,
      port: {} as never,
      taskQueue: "rv-func-parked",
      everyMs: 3_600_000,
      workspaces: routing,
      delayedStarts: { workflows: WORKFLOWS, taskQueue: () => "rv-func-parked" },
    });
    const state = async () =>
      (await listOrchestratorWorkspaceEngines(db)).rows.find(
        (row) => row.workspaceId === workspaceId,
      );
    try {
      const first = await sweep.runOnce();
      expect(first.failures?.join("\n")).toContain("Temporal unreachable");
      expect(await jobRow()).toEqual({ state: "created", parked: true });
      expect((await state())?.state).toBe("moving");

      // The operator moves the workspace to Postgres again; Temporal is still down.
      await requestOrchestratorWorkspaceEngine(operator!.db, { workspaceId, engine: "postgres" });
      await routing.refresh();
      await reachOrchestratorWorkspaceMoveSwitch(db, workspaceId);
      await routing.refresh();
      expect(routing.primaryFor(workspaceId)).toBe("postgres");
      // Past the settle threshold (two routing refreshes after it took effect).
      await Bun.sleep(11_000);
      await routing.refresh();
      await sweep.runOnce(); // the session pass (no sessions) completes
      await sweep.runOnce();

      // Temporal is back. Expected: the parked job is still handled (re-driven or
      // unparked) before or after the move settles.
      temporalUp = true;
      await routing.refresh();
      await sweep.runOnce();
      await sweep.runOnce();
      const job = await jobRow();
      const settled = (await state())?.state;
      const owned = await orchestratorPostgresOwnedWork(db);
      expect({ settled, job, started: started.length, ownedJobs: owned.jobs }).toEqual({
        settled: "settled",
        job: { state: "cancelled", parked: true },
        started: 1,
        ownedJobs: 0,
      });
    } finally {
      await sweep.close();
      routing.close();
    }
  }, 90_000);
});
