import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { resolveOrchestratorEngines } from "@opengeni/config";
import {
  createDb,
  createOrchestratorSessionRouter,
  orchestratorCutoverMarkerExists,
  readOrchestratorSession,
  recordOrchestratorCutoverMarker,
  type DbClient,
} from "@opengeni/db";
import { testSettings } from "@opengeni/testing/settings";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { waitFor } from "@opengeni/testing/process";
import {
  createOrchestratorWorkerRuntime,
  resolveOrchestratorEnginesForProcess,
} from "../src/orchestrator/runtime";
import { fixedTurnAdmission } from "../src/orchestrator/turn-runner";

// Engine resolution in mixed deployments (docs/postgres-orchestrator.md §3),
// adapted from the rollout review's proofs: a Temporal-primary process reads
// the cutover marker at startup and every 30 s, starts the Postgres engine in
// place when it appears, and never settles on Temporal only because a read
// failed.

const SCHEMA = "og_engine_resolution";
const temporalHost =
  process.env.OPENGENI_TEST_TEMPORAL_HOST ?? process.env.OPENGENI_TEST_TEMPORAL_ADDRESS;

let shared: RestrictedRuntimeTestDatabase | null = null;
let client: DbClient | null = null;

beforeAll(async () => {
  shared = await acquireRestrictedRuntimeTestDatabase("orchestrator-engine-resolution", SCHEMA);
  if (!shared) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") throw new Error("PostgreSQL required");
    return;
  }
  client = createDb(shared.appUrl, { max: 4, searchPath: SCHEMA });
}, 300_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 120_000);

const workerDefaults = (overrides: Parameters<typeof testSettings>[0] = {}) =>
  testSettings({
    dbSchema: SCHEMA,
    orchestrator: "temporal",
    orchestratorDrain: "auto",
    ...(temporalHost ? { temporalHost } : {}),
    ...overrides,
  });

describe("orchestrator engine resolution", () => {
  test("a missing marker table reads as no marker; any other read failure is thrown into the startup retry", async () => {
    if (!client || !shared) return;
    // Migration 1873 not applied (here: a schema without it): no marker.
    const missing = createDb(shared.appUrl, { max: 1, searchPath: "og_no_such_schema" });
    try {
      expect(await orchestratorCutoverMarkerExists(missing.db)).toBe(false);
    } finally {
      await missing.close();
    }
    // A transient failure must not start a Temporal-only, unfenced process.
    const broken = createDb(shared.appUrl, { max: 1, searchPath: SCHEMA });
    await broken.close();
    await expect(
      resolveOrchestratorEnginesForProcess(workerDefaults(), broken.db),
    ).rejects.toThrow();
  }, 60_000);

  test("Postgres primary on the API only: the marker it writes makes default workers start the engine in place", async () => {
    if (!client || !shared) return;
    const db = client.db;
    // A default turn worker that started before anything ran on Postgres:
    // dormant, Temporal only, healthy.
    const runtime = await createOrchestratorWorkerRuntime({
      role: "turn",
      settings: workerDefaults(),
      db,
      markerRecheckMs: 100,
    });
    expect(runtime).toBeDefined();
    expect(runtime!.worker.dormant).toBe(true);
    expect(runtime!.engines.postgres).toBe(false);
    await runtime!.check();
    const target = runtime!.worker.runTarget({
      activities: { runAgentTurn: async () => ({ status: "idle" }) },
      admission: fixedTurnAdmission(1),
    });
    const running = target.run();
    try {
      // The API with OPENGENI_ORCHESTRATOR=postgres routes a new session to
      // Postgres, after writing the marker (createOrchestratorApiWorkflowClient
      // does that before it routes anything).
      const apiEngines = resolveOrchestratorEngines({
        orchestrator: "postgres",
        orchestratorDrain: "auto",
        temporalHostConfigured: false,
      });
      await recordOrchestratorCutoverMarker(db);
      const sessionId = crypto.randomUUID();
      const router = createOrchestratorSessionRouter({ db, engines: apiEngines });
      expect(
        await router.deliver(
          {
            sessionId,
            accountId: crypto.randomUUID(),
            workspaceId: crypto.randomUUID(),
            workflowId: `session-${sessionId}`,
            taskQueue: "opengeni-runs-ts",
          },
          { kind: "queueChanged" },
        ),
      ).toBe("postgres");
      expect((await readOrchestratorSession(db, sessionId))?.backend).toBe("postgres");
      // A worker starting now resolves both engines at once.
      expect((await resolveOrchestratorEnginesForProcess(workerDefaults(), db)).postgres).toBe(
        true,
      );
      if (!temporalHost) return;
      // The already-running worker picks the marker up without a restart:
      // its turn runner starts inside the run target it already returned.
      await waitFor(() => runtime!.engines.postgres, { timeoutMs: 10_000 });
      expect(runtime!.engines.temporal).toBe(true);
      await waitFor(
        async () => {
          try {
            await runtime!.check();
            return true;
          } catch {
            return false;
          }
        },
        { timeoutMs: 10_000 },
      );
    } finally {
      target.shutdown();
      await running;
      await runtime!.close();
    }
  }, 60_000);

  test("DRAIN=false while Postgres owns open work reports an error and fails readiness", async () => {
    if (!client) return;
    const db = client.db;
    const errors: string[] = [];
    const sessionId = crypto.randomUUID();
    await createOrchestratorSessionRouter({
      db,
      engines: resolveOrchestratorEngines({
        orchestrator: "postgres",
        orchestratorDrain: "false",
        temporalHostConfigured: false,
      }),
    }).deliver(
      {
        sessionId,
        accountId: crypto.randomUUID(),
        workspaceId: crypto.randomUUID(),
        workflowId: `session-${sessionId}`,
        taskQueue: "opengeni-runs-ts",
      },
      { kind: "queueChanged" },
    );
    const runtime = await createOrchestratorWorkerRuntime({
      role: "control",
      settings: workerDefaults({ orchestratorDrain: "false" }),
      db,
      markerRecheckMs: 60_000,
      observability: {
        error: ((message: string) => void errors.push(message)) as never,
      },
    });
    try {
      expect(runtime!.engines.postgres).toBe(false);
      expect(errors.some((message) => message.includes("OPENGENI_ORCHESTRATOR_DRAIN=false"))).toBe(
        true,
      );
      await expect(runtime!.check()).rejects.toThrow("OPENGENI_ORCHESTRATOR_DRAIN=false");
    } finally {
      await runtime!.close();
    }
  }, 60_000);
});
