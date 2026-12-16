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
  OrchestratorStartDeadlineError,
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
//
// Round 7: a read held by a start in flight registered no moves, withdrawing
// the process's earlier acknowledgement, so a move needed every process
// unheld at the same read. And an engine started in place acknowledged a
// move before the process routed its starts (PR reviewer, review
// 6323760714): a plain Temporal start begun after that read did not see it.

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

  test("a read held by a start in flight keeps the process's earlier acknowledgement", async () => {
    if (!client || !operator) return;
    const db = client.db;
    await shared!.admin.unsafe(
      `delete from ${SCHEMA}.orchestrator_workspace_engines; delete from ${SCHEMA}.orchestrator_processes`,
    );
    const workspaceId = crypto.randomUUID();
    const routingFor = (startsInFlight: ReturnType<typeof createOrchestratorStartsInFlight>) =>
      createOrchestratorWorkspaceRouting({
        db,
        primary: "temporal",
        process: {
          processId: crypto.randomUUID(),
          role: "api",
          release: "test",
          drain: "auto",
        },
        refreshMs: 60_000,
        startsInFlight,
        startsWaitMs: 200,
      });
    const inFlightA = createOrchestratorStartsInFlight();
    const a = await routingFor(inFlightA);
    const b = await routingFor(createOrchestratorStartsInFlight());
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    try {
      const effectiveAtMs = async () =>
        (await listOrchestratorWorkspaceEngines(db)).rows.find(
          (row) => row.workspaceId === workspaceId,
        )?.effectiveAtMs;
      await requestOrchestratorWorkspaceEngine(operator.db, { workspaceId, engine: "postgres" });
      // A acknowledges; B has not read yet, so the move still waits.
      await a.refresh();
      expect(await effectiveAtMs()).toBe(Infinity);
      // A later read of A finds an unrelated start in flight past the wait.
      const held = inFlightA.track(() => gate);
      await a.refresh();
      // B acknowledges: with A's acknowledgement kept, the move takes effect.
      await b.refresh();
      expect(await effectiveAtMs()).toBeLessThan(Infinity);
      release();
      await held;
    } finally {
      release();
      a.close();
      b.close();
    }
  }, 30_000);

  test("routing started in place acknowledges a move only once published, after the plain starts in flight", async () => {
    if (!client || !operator) return;
    const db = client.db;
    await shared!.admin.unsafe(
      `delete from ${SCHEMA}.orchestrator_workspace_engines; delete from ${SCHEMA}.orchestrator_processes`,
    );
    const workspaceId = crypto.randomUUID();
    const inFlight = createOrchestratorStartsInFlight();
    await requestOrchestratorWorkspaceEngine(operator.db, { workspaceId, engine: "postgres" });
    const routing = await createOrchestratorWorkspaceRouting({
      db,
      primary: "temporal",
      process: {
        processId: crypto.randomUUID(),
        role: "api",
        release: "test",
        drain: "auto",
      },
      refreshMs: 60_000,
      startsInFlight: inFlight,
      startsWaitMs: 200,
      awaitPublish: true,
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    try {
      const effectiveAtMs = async () =>
        (await listOrchestratorWorkspaceEngines(db)).rows.find(
          (row) => row.workspaceId === workspaceId,
        )?.effectiveAtMs;
      // Started, not yet serving: a plain Temporal start begins after its read.
      const plain = inFlight.track(() => gate);
      await routing.refresh();
      expect(await effectiveAtMs()).toBe(Infinity);
      // Published: its read waits for that start, still going.
      await routing.publish!();
      expect(await effectiveAtMs()).toBe(Infinity);
      release();
      await plain;
      await routing.refresh();
      expect(await effectiveAtMs()).toBeLessThan(Infinity);
    } finally {
      release();
      routing.close();
    }
  }, 30_000);

  // P3 follow-up of PR #8574: a start in flight whose Temporal request hung
  // held the process's acknowledgement of every new move until it ended,
  // which a Temporal request without a deadline may never do.
  test("a hung start holds a move's acknowledgement only until its deadline", async () => {
    if (!client || !operator) return;
    const db = client.db;
    await shared!.admin.unsafe(
      `delete from ${SCHEMA}.orchestrator_workspace_engines; delete from ${SCHEMA}.orchestrator_processes`,
    );
    const workspaceId = crypto.randomUUID();
    const inFlight = createOrchestratorStartsInFlight(400);
    const routing = await createOrchestratorWorkspaceRouting({
      db,
      primary: "temporal",
      process: { processId: crypto.randomUUID(), role: "api", release: "test", drain: "auto" },
      refreshMs: 60_000,
      startsInFlight: inFlight,
      startsWaitMs: 50,
    });
    try {
      const effectiveAtMs = async () =>
        (await listOrchestratorWorkspaceEngines(db)).rows.find(
          (row) => row.workspaceId === workspaceId,
        )?.effectiveAtMs;
      // A start whose call never returns.
      void inFlight.track(() => new Promise<never>(() => undefined));
      await requestOrchestratorWorkspaceEngine(operator.db, { workspaceId, engine: "postgres" });
      await routing.refresh();
      expect(await effectiveAtMs()).toBe(Infinity);
      // Past its deadline it can no longer land: the move is acknowledged.
      await Bun.sleep(450);
      await routing.refresh();
      expect(await effectiveAtMs()).toBeLessThan(Infinity);
      expect(inFlight.count()).toBe(1);
    } finally {
      routing.close();
    }
  }, 30_000);

  test("a start's Temporal requests carry its deadline, and a start not sent by then is refused", async () => {
    if (!client) return;
    const db = client.db;
    const listed = crypto.randomUUID();
    // Temporal's client: a request that never answers fails at its deadline.
    const deadlines: number[] = [];
    let sent = 0;
    const temporal: OrchestratorRoutedStarter = {
      start: async () => {
        sent += 1;
        return await new Promise<never>(() => undefined);
      },
      getHandle: (workflowId) => ({
        describe: async () => {
          throw new WorkflowNotFoundError("not found", workflowId, undefined);
        },
      }),
      withDeadline: async (deadline, fn) => {
        deadlines.push(deadline);
        return await Promise.race([
          fn(),
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error("DEADLINE_EXCEEDED")), deadline - Date.now()),
          ),
        ]);
      },
    };
    const postgres = engine();
    const start = workspaceRoutedWorkflowStart({
      primaryFor: () => "temporal",
      temporal,
      postgres: postgres.starter,
      fence: stubFence(db, (workspaceId) => workspaceId === listed, postgres.starter),
      inFlight: createOrchestratorStartsInFlight(300),
      startDeadlineMs: 300,
    });
    const options = (workspaceId: string) => ({
      workflowId: `deadline-${crypto.randomUUID()}`,
      args: [{ workspaceId }],
    });
    // Unfenced (tracked) and fenced: cut off at the deadline, which for a
    // fenced start is well before its lock could be cut.
    for (const workspaceId of [crypto.randomUUID(), listed]) {
      const enteredAtMs = Date.now();
      const error = await within(
        5_000,
        "the hung start",
        start("rigVerificationWorkflow", options(workspaceId)).catch((caught: unknown) => caught),
      );
      expect((error as Error).message).toBe("DEADLINE_EXCEEDED");
      expect(deadlines.at(-1)!).toBeGreaterThanOrEqual(enteredAtMs + 300);
      expect(deadlines.at(-1)!).toBeLessThan(enteredAtMs + 1_000);
    }
    expect(sent).toBe(2);
    // The other engine's lookup outlasts the deadline: the start is never sent.
    const release = postgres.hold();
    const late = start("rigVerificationWorkflow", options(crypto.randomUUID()));
    await Bun.sleep(350);
    release();
    expect(await late.catch((caught: unknown) => caught)).toBeInstanceOf(
      OrchestratorStartDeadlineError,
    );
    expect(sent).toBe(2);
  }, 30_000);
});
