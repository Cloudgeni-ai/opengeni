import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { WorkflowExecutionAlreadyStartedError, WorkflowNotFoundError } from "@temporalio/client";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { createDb, type DbClient } from "@opengeni/db";
import {
  createOrchestratorStartsInFlight,
  createOrchestratorWorkspaceRouting,
  listOrchestratorWorkspaceEngines,
  orchestratorStartFence,
  requestOrchestratorWorkspaceEngine,
  workspaceRoutedWorkflowStart,
  type OrchestratorProcess,
  type OrchestratorRoutedStarter,
} from "../src/testing";
import {
  createOrchestratorWorkflowFacade,
  OrchestratorJobs,
  orchestratorPgBossOptions,
  orchestratorScopedWorkflowFacade,
  PgBoss,
  type OrchestratorWorkflowCatalogue,
} from "../src/sql/jobs";

// Review finding (PR reviewer, PR #8574 round 5, r4906561859): two starts of
// one REJECT_DUPLICATE id across a workspace's switch both ran. The start
// routed by the old view waited on its Postgres lookup while the one routed
// by the new view found nothing on Temporal and started on Postgres; the old
// one then started on Temporal too.
//
// Round 6: the fence's transaction held the pool connection its Postgres
// lookup needed (r4906938585), and a start that passed the unlisted check
// before a move could still land after the switch (r4906561859).

const SCHEMA = "og_start_fence";
const POLICY = {
  startToCloseSeconds: 60,
  maximumAttempts: 3,
  initialIntervalSeconds: 1,
  maximumIntervalSeconds: 10,
};
const WORKFLOWS: OrchestratorWorkflowCatalogue = {
  rigVerificationWorkflow: { lane: "lifecycle", firstStep: "verify", policy: POLICY },
};

let shared: RestrictedRuntimeTestDatabase | null = null;
let client: DbClient | null = null;
/** The operator's connection: only it may start a move. */
let operator: DbClient | null = null;

beforeAll(async () => {
  shared = await acquireRestrictedRuntimeTestDatabase("start-fence", SCHEMA);
  if (!shared) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") throw new Error("PostgreSQL required");
    return;
  }
  client = createDb(shared.appUrl, { max: 4, searchPath: SCHEMA });
  operator = createDb(shared.adminUrl, { max: 1, searchPath: SCHEMA });
}, 300_000);

afterAll(async () => {
  await client?.close();
  await operator?.close();
  await shared?.release();
});

/**
 * A stub engine. While `hold()` is open its status answers are held back
 * (read first, delivered once released); while `holdStart()` is open its
 * starts wait before landing.
 */
function engine() {
  const runs: Record<string, string> = {};
  const started: string[] = [];
  let gate: Promise<void> | null = null;
  let startGate: Promise<void> | null = null;
  const starter: OrchestratorRoutedStarter = {
    start: async (_type, options) => {
      if (startGate) await startGate;
      if (runs[options.workflowId] === "RUNNING") {
        throw new WorkflowExecutionAlreadyStartedError("running", options.workflowId, _type);
      }
      started.push(options.workflowId);
      runs[options.workflowId] = "RUNNING";
      return {};
    },
    getHandle: (workflowId) => ({
      describe: async () => {
        const name = runs[workflowId];
        if (gate) await gate;
        if (!name) throw new WorkflowNotFoundError("not found", workflowId, undefined);
        return { status: { name } };
      },
    }),
  };
  const opener = (set: (gate: Promise<void> | null) => void) => {
    let open!: () => void;
    set(new Promise<void>((resolve) => (open = resolve)));
    return () => {
      set(null);
      open();
    };
  };
  return {
    starter,
    started,
    hold: () => opener((next) => (gate = next)),
    holdStart: () => opener((next) => (startGate = next)),
  };
}

/** A fence whose Postgres side is the stub (it takes no transaction). */
function stubFence(
  db: DbClient["db"],
  listed: (workspaceId: string) => boolean,
  postgres: OrchestratorRoutedStarter,
) {
  return orchestratorStartFence({
    db,
    listed,
    postgres: () => ({ workflow: postgres, afterCommit: () => undefined }),
  });
}

/** Fails with `what` instead of waiting past `ms`. */
async function within<T>(ms: number, what: string, work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${what} still waiting after ${ms} ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

describe("workspace-routed starts across a switch", () => {
  test("two starts of one id on both sides of a workspace's switch start it once", async () => {
    if (!client) return;
    const workspaceId = "33333333-3333-4333-8333-333333333333";
    const temporal = engine();
    const postgres = engine();
    let switched = false;
    let fenced = 0;
    const fence = stubFence(client.db, (id) => id === workspaceId, postgres.starter);
    const start = workspaceRoutedWorkflowStart({
      primaryFor: (id) => (id === workspaceId && switched ? "postgres" : "temporal"),
      temporal: temporal.starter,
      postgres: postgres.starter,
      fence: {
        listed: fence.listed,
        hold: async (workflowId, run) => {
          fenced += 1;
          return await fence.hold(workflowId, run);
        },
      },
    });
    const options = {
      workflowId: "rig-refresh:v1:2027-01-04",
      workflowIdReusePolicy: "REJECT_DUPLICATE",
      args: [{ workspaceId }],
    };
    // The start routed before the switch waits on its Postgres lookup...
    const releasePostgres = postgres.hold();
    const before = start("rigVerificationWorkflow", options).then(
      () => "started" as const,
      (error: unknown) => error,
    );
    await Bun.sleep(100);
    // ...while the workspace switches and a second start comes in.
    switched = true;
    const after = start("rigVerificationWorkflow", options).then(
      () => "started" as const,
      (error: unknown) => error,
    );
    await Bun.sleep(300);
    releasePostgres();
    const outcomes = await Promise.all([before, after]);
    expect([...temporal.started, ...postgres.started]).toEqual([options.workflowId]);
    expect(outcomes.filter((outcome) => outcome === "started")).toHaveLength(1);
    expect(outcomes.find((outcome) => outcome !== "started")).toBeInstanceOf(
      WorkflowExecutionAlreadyStartedError,
    );
    expect(fenced).toBe(2);

    // A workspace that is not listed cannot switch: its starts take no lock.
    await start("sessionTitleWorkflow", {
      workflowId: "title:other",
      args: [{ workspaceId: "44444444-4444-4444-8444-444444444444" }],
    });
    expect(fenced).toBe(2);
    expect(temporal.started).toContain("title:other");
  });

  test("fenced starts hold at most the fence's connections at a time and all finish", async () => {
    if (!client) return;
    const fence = orchestratorStartFence({
      db: client.db,
      listed: () => true,
      postgres: () => ({ workflow: engine().starter, afterCommit: () => undefined }),
      concurrency: 2,
    });
    let inFlight = 0;
    let most = 0;
    const done = await Promise.all(
      ["a", "b", "c", "d", "e"].map((id) =>
        fence.hold(`video:${id}`, async () => {
          inFlight += 1;
          most = Math.max(most, inFlight);
          await Bun.sleep(50);
          inFlight -= 1;
          return id;
        }),
      ),
    );
    expect(done).toEqual(["a", "b", "c", "d", "e"]);
    expect(most).toBe(2);
  });

  test("a fenced start on a pool of one connection looks up and starts on the job engine", async () => {
    if (!shared) return;
    // The API's smallest supported pool (OPENGENI_API_DATABASE_POOL_MAX=1).
    const one = createDb(shared.appUrl, { max: 1, searchPath: SCHEMA });
    const boss = new PgBoss(
      orchestratorPgBossOptions({ db: one.db, dbSchema: SCHEMA, role: "api" }),
    );
    await boss.start();
    try {
      const jobs = new OrchestratorJobs(boss, one.db, { dbSchema: SCHEMA, workflows: WORKFLOWS });
      const workspaceId = crypto.randomUUID();
      const temporal = engine();
      let onPostgres = false;
      const start = workspaceRoutedWorkflowStart({
        primaryFor: () => (onPostgres ? "postgres" : "temporal"),
        temporal: temporal.starter,
        postgres: createOrchestratorWorkflowFacade(jobs),
        fence: orchestratorStartFence({
          db: one.db,
          listed: (id) => id === workspaceId,
          postgres: (tx) => orchestratorScopedWorkflowFacade(jobs, tx),
        }),
      });
      const args = [{ workspaceId }];
      // Still on Temporal: the start looks the id up on the job engine first.
      await within(
        5_000,
        "the Temporal-routed start",
        start("rigVerificationWorkflow", {
          workflowId: "rig:on-temporal",
          workflowIdReusePolicy: "REJECT_DUPLICATE",
          args,
        }),
      );
      expect(temporal.started).toEqual(["rig:on-temporal"]);
      // On Postgres: the failed-only lookup and the start itself.
      onPostgres = true;
      await within(
        5_000,
        "the Postgres-routed start",
        start("rigVerificationWorkflow", {
          workflowId: "rig:on-postgres",
          workflowIdReusePolicy: "ALLOW_DUPLICATE_FAILED_ONLY",
          args,
        }),
      );
      expect(await jobs.latestRun("rig:on-postgres")).toBe("RUNNING");
      // And a start refused by the run on the other engine.
      await expect(
        within(
          5_000,
          "the refused start",
          start("rigVerificationWorkflow", { workflowId: "rig:on-temporal", args }),
        ),
      ).rejects.toBeInstanceOf(WorkflowExecutionAlreadyStartedError);
    } finally {
      await boss.stop({ graceful: false, close: false } as never).catch(() => undefined);
      await one.close();
    }
  }, 30_000);

  test("a move waits for an unfenced start that began before it, and the id starts on one engine", async () => {
    if (!client || !operator) return;
    const db = client.db;
    await shared!.admin.unsafe(
      `delete from ${SCHEMA}.orchestrator_workspace_engines; delete from ${SCHEMA}.orchestrator_processes`,
    );
    const workspaceId = crypto.randomUUID();
    const process: OrchestratorProcess = {
      processId: crypto.randomUUID(),
      role: "api",
      release: "test",
      drain: "auto",
    };
    const inFlight = createOrchestratorStartsInFlight();
    const routing = await createOrchestratorWorkspaceRouting({
      db,
      primary: "temporal",
      process,
      refreshMs: 60_000,
      startsInFlight: inFlight,
      startsWaitMs: 200,
    });
    try {
      const temporal = engine();
      const postgres = engine();
      const start = workspaceRoutedWorkflowStart({
        primaryFor: routing.primaryFor,
        temporal: temporal.starter,
        postgres: postgres.starter,
        fence: stubFence(db, routing.listed, postgres.starter),
        inFlight,
      });
      const options = {
        workflowId: "rig-refresh:v1:2027-01-05",
        workflowIdReusePolicy: "REJECT_DUPLICATE",
        args: [{ workspaceId }],
      };
      const effectiveAtMs = async () =>
        (await listOrchestratorWorkspaceEngines(db)).rows.find(
          (row) => row.workspaceId === workspaceId,
        )?.effectiveAtMs;

      // Not listed yet: no fence. Its Temporal start is slow to land.
      const releaseStart = temporal.holdStart();
      const before = start("rigVerificationWorkflow", options).then(
        () => "started" as const,
        (error: unknown) => error,
      );
      await Bun.sleep(50);
      await requestOrchestratorWorkspaceEngine(operator.db, { workspaceId, engine: "postgres" });
      // The process reads the move while that start is in flight: no acknowledgement.
      await routing.refresh();
      expect(await effectiveAtMs()).toBe(Infinity);

      // Once it lands, the next read acknowledges, and the switch follows.
      releaseStart();
      expect(await before).toBe("started");
      await routing.refresh();
      expect(await effectiveAtMs()).toBeLessThan(Infinity);
      await shared!.admin.unsafe(
        `update ${SCHEMA}.orchestrator_workspace_engines
          set effective_at = now() - interval '1 millisecond' where workspace_id = $1`,
        [workspaceId],
      );
      await routing.refresh();
      expect(routing.primaryFor(workspaceId)).toBe("postgres");
      const after = await start("rigVerificationWorkflow", options).then(
        () => "started" as const,
        (error: unknown) => error,
      );
      expect(after).toBeInstanceOf(WorkflowExecutionAlreadyStartedError);
      expect(temporal.started).toEqual([options.workflowId]);
      expect(postgres.started).toEqual([]);
    } finally {
      routing.close();
    }
  }, 30_000);
});
