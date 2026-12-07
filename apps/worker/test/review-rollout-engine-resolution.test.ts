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
import { resolveOrchestratorEnginesForProcess } from "../src/orchestrator/runtime";

// Review proofs (rollout): which engines a process runs is decided once, at
// startup, from its own settings and one read of the cutover marker.

const SCHEMA = "og_rr_engines";

let shared: RestrictedRuntimeTestDatabase | null = null;
let client: DbClient | null = null;

beforeAll(async () => {
  shared = await acquireRestrictedRuntimeTestDatabase("review-engine-resolution", SCHEMA);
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

const workerDefaults = testSettings({ orchestrator: "temporal", orchestratorDrain: "auto" });

describe("review: engine resolution in mixed deployments", () => {
  test("OPENGENI_ORCHESTRATOR=postgres on the API only: its wakes create Postgres loops no worker ever runs", async () => {
    if (!client) return;
    const db = client.db;
    // The API with the new setting (no Temporal host: Postgres only; with a
    // Temporal host it is transitional and still routes new sessions here).
    const apiEngines = resolveOrchestratorEngines({
      orchestrator: "postgres",
      orchestratorDrain: "auto",
      temporalHostConfigured: false,
    });
    const sessionId = crypto.randomUUID();
    const target = {
      sessionId,
      accountId: crypto.randomUUID(),
      workspaceId: crypto.randomUUID(),
      workflowId: `session-${sessionId}`,
      taskQueue: "opengeni-runs-ts",
    };
    const router = createOrchestratorSessionRouter({ db, engines: apiEngines });
    expect(await router.deliver(target, { kind: "queueChanged" })).toBe("postgres");
    const row = await readOrchestratorSession(db, sessionId);
    expect(row?.backend).toBe("postgres");
    expect(row?.nextWakeAtMs).not.toBeNull();

    // Only control workers record the marker, so the API never does, and the
    // workers (still on the default setting) resolve Temporal only: no
    // coordinator, no pg-boss lanes, no schedule tick anywhere.
    expect(await orchestratorCutoverMarkerExists(db)).toBe(false);
    const workerEngines = await resolveOrchestratorEnginesForProcess(workerDefaults, db);
    expect(workerEngines.postgres).toBe(false);
  }, 60_000);

  test("a failed marker read silently starts a Temporal-only (unfenced, non-draining) process", async () => {
    if (!client || !shared) return;
    await recordOrchestratorCutoverMarker(client.db);
    expect(await orchestratorCutoverMarkerExists(client.db)).toBe(true);
    // With the marker present, a default process drains Postgres and fences Temporal.
    expect((await resolveOrchestratorEnginesForProcess(workerDefaults, client.db)).postgres).toBe(
      true,
    );
    // The same process during a transient database error at startup.
    const broken = createDb(shared.appUrl, { max: 1, searchPath: SCHEMA });
    await broken.close();
    const warnings: string[] = [];
    const engines = await resolveOrchestratorEnginesForProcess(workerDefaults, broken.db, {
      warn: (message) => {
        warnings.push(message);
      },
    });
    // Not retried, not fatal: Temporal only for the life of the process,
    // although Postgres owns work on this database.
    expect(engines.postgres).toBe(false);
    expect(warnings).toEqual(["Postgres orchestrator cutover marker could not be read"]);
  }, 60_000);
});
