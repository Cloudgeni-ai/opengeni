import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { createDb, type Database, type DbClient } from "@opengeni/db";
import {
  createOrchestratorWorkspaceRouting,
  forgetSettledOrchestratorWorkspaces,
  listOrchestratorWorkspaceEngines,
  listPostgresOwnedOrchestratorSessions,
  orchestratorEngineActivation,
  orchestratorWorkspaceWork,
  requestOrchestratorWorkspaceEngine,
  settleOrchestratorWorkspaceEngine,
  signalOrchestratorSession,
} from "../src/testing";

// Per-workspace engine selection (migration 1898, docs/postgres-orchestrator.md
// §3.1) on PostgreSQL with the production posture: FORCE RLS and the
// restricted runtime role, nothing granted beyond the migrations.

let shared: RestrictedRuntimeTestDatabase | null = null;
let client: DbClient | null = null;
/** The operator's connection: only it may start a move (the runtime role cannot insert). */
let operator: DbClient | null = null;

beforeAll(async () => {
  shared = await acquireRestrictedRuntimeTestDatabase(
    "orchestrator-workspace-engines",
    "og_ws_engines",
  );
  if (!shared) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") throw new Error("PostgreSQL required");
    return;
  }
  client = createDb(shared.appUrl, { max: 4, searchPath: shared.schema });
  operator = createDb(shared.adminUrl, { max: 2, searchPath: shared.schema });
}, 300_000);

afterAll(async () => {
  await client?.close();
  await operator?.close();
  await shared?.release();
}, 120_000);

const clear = async () =>
  await shared!.admin.unsafe(`delete from ${shared!.schema}.orchestrator_workspace_engines`);

describe("orchestrator workspace engines", () => {
  test("a move to Postgres takes effect after the activation delay; a move back at once; repeats change nothing", async () => {
    if (!client) return;
    await clear();
    const db = client.db;
    const workspaceId = crypto.randomUUID();
    expect(await orchestratorEngineActivation(db)).toMatchObject({ workspaces: false });
    const first = await requestOrchestratorWorkspaceEngine(operator!.db, {
      workspaceId,
      engine: "postgres",
      activationMs: 60_000,
    });
    expect(first).toMatchObject({ engine: "postgres", state: "moving", settledAtMs: null });
    expect(first.effectiveAtMs - first.requestedAtMs).toBeCloseTo(60_000, -1);
    expect(await orchestratorEngineActivation(db)).toMatchObject({ workspaces: true });
    // The same target again is a no-op (it does not restart the delay).
    const again = await requestOrchestratorWorkspaceEngine(operator!.db, { workspaceId, engine: "postgres" });
    expect(again).toEqual(first);

    const routing = await createOrchestratorWorkspaceRouting({
      db,
      primary: "temporal",
      refreshMs: 50,
    });
    try {
      // Listed, but not effective yet: still Temporal.
      expect(routing.primaryFor(workspaceId)).toBe("temporal");
      expect(routing.postgresWorkspaces()).toEqual([]);
      expect(routing.rows()).toHaveLength(1);
      await shared!.admin.unsafe(
        `update ${shared!.schema}.orchestrator_workspace_engines set effective_at = now() - interval '1 second'`,
      );
      await routing.refresh();
      expect(routing.primaryFor(workspaceId)).toBe("postgres");
      expect(routing.primaryFor(crypto.randomUUID())).toBe("temporal");
      expect(routing.primaryFor(null)).toBe("temporal");
      expect(routing.postgresWorkspaces()).toEqual([workspaceId]);

      // Settling is a compare-and-set on the request time.
      expect(
        await settleOrchestratorWorkspaceEngine(db, {
          workspaceId,
          engine: "postgres",
          requestedAtMs: first.requestedAtMs + 5,
        }),
      ).toBe(false);
      expect(await settleOrchestratorWorkspaceEngine(db, { ...first })).toBe(true);
      expect(await settleOrchestratorWorkspaceEngine(db, { ...first })).toBe(false);

      // Back to Temporal: effective at once, a new move.
      const back = await requestOrchestratorWorkspaceEngine(operator!.db, {
        workspaceId,
        engine: "temporal",
      });
      expect(back).toMatchObject({ engine: "temporal", state: "moving", settledAtMs: null });
      expect(back.effectiveAtMs).toBeCloseTo(back.requestedAtMs, -1);
      await routing.refresh();
      expect(routing.primaryFor(workspaceId)).toBe("temporal");
      // Forgotten only once settled and past the grace period.
      expect(await forgetSettledOrchestratorWorkspaces(db, 0)).toBe(0);
      expect(await settleOrchestratorWorkspaceEngine(db, back)).toBe(true);
      expect(await forgetSettledOrchestratorWorkspaces(db, 60_000)).toBe(0);
      expect(await forgetSettledOrchestratorWorkspaces(db, 0)).toBe(1);
      expect((await listOrchestratorWorkspaceEngines(db)).rows).toEqual([]);
      expect(await orchestratorEngineActivation(db)).toMatchObject({ workspaces: false });
    } finally {
      routing.close();
    }
  });

  test("routing keeps its last view when the list cannot be read, and a Postgres primary reads nothing", async () => {
    if (!client) return;
    await clear();
    const workspaceId = crypto.randomUUID();
    await requestOrchestratorWorkspaceEngine(operator!.db, {
      workspaceId,
      engine: "postgres",
      activationMs: 0,
    });
    let failing = false;
    const flaky = new Proxy(client.db, {
      get(target, property, receiver) {
        if (failing && property === "execute") {
          return async () => {
            throw new Error("connection lost");
          };
        }
        return Reflect.get(target, property, receiver);
      },
    }) as Database;
    const warnings: string[] = [];
    const routing = await createOrchestratorWorkspaceRouting({
      db: flaky,
      primary: "temporal",
      refreshMs: 60_000,
      observability: { warn: (message: string) => void warnings.push(message) },
    });
    try {
      expect(routing.primaryFor(workspaceId)).toBe("postgres");
      failing = true;
      await routing.refresh();
      await routing.refresh();
      expect(routing.primaryFor(workspaceId)).toBe("postgres");
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("connection lost");
    } finally {
      routing.close();
    }
    const fixed = await createOrchestratorWorkspaceRouting({ db: flaky, primary: "postgres" });
    expect(fixed.primaryFor(crypto.randomUUID())).toBe("postgres");
    expect(fixed.rows()).toEqual([]);
    fixed.close();
    await clear();
  });

  test("the rollback listing leaves workspaces on Postgres, and work is counted per workspace", async () => {
    if (!client) return;
    await clear();
    const db = client.db;
    const taskQueue = `ws-engines-${crypto.randomUUID()}`;
    const onPostgres = crypto.randomUUID();
    const other = crypto.randomUUID();
    for (const workspaceId of [onPostgres, other]) {
      const sessionId = crypto.randomUUID();
      await signalOrchestratorSession(db, {
        sessionId,
        accountId: crypto.randomUUID(),
        workspaceId,
        workflowId: `session-${sessionId}`,
        taskQueue,
        kind: "queueChanged",
        start: true,
      });
    }
    const listed = await listPostgresOwnedOrchestratorSessions(db, {
      taskQueue,
      limit: 10,
      excludeWorkspaceIds: [onPostgres],
    });
    expect(listed.map((row) => row.workspaceId)).toEqual([other]);
    expect((await listPostgresOwnedOrchestratorSessions(db, { taskQueue, limit: 10 })).length).toBe(
      2,
    );
    expect(await orchestratorWorkspaceWork(db, onPostgres)).toEqual({
      postgresSessions: 1,
      temporalHandovers: 0,
      dispatches: 0,
      postgresSchedules: 0,
      temporalSchedules: 0,
      jobs: 0,
    });
    expect((await orchestratorWorkspaceWork(db, other)).postgresSessions).toBe(1);
    expect((await orchestratorWorkspaceWork(db, crypto.randomUUID())).postgresSessions).toBe(0);
  });
});
