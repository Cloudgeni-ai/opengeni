import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { createDb, type DbClient } from "@opengeni/db";
import {
  clearOrchestratorCutoverMarker,
  createOrchestratorWorkspaceRouting,
  orchestratorPostgresOwnedTotal,
  orchestratorPostgresOwnedWork,
  readOrchestratorSession,
  requestOrchestratorWorkspaceEngine,
  signalOrchestratorSession,
  reachOrchestratorWorkspaceMoveSwitch,
} from "../src/testing";
import { createOrchestratorSessionRouter } from "../src/sessions/routing";

// Regression (functionality review, PR #8574): `marker clear` after a full
// cutover used to leave closed backend='postgres' rows behind (the
// Temporal-primary rollback sweep flips them 50 per pass and the drain check
// does not count closed rows). With the engine stopped, Temporal runs those
// sessions unfenced, and a later move of the workspace to Postgres routed
// straight to Postgres without the Temporal not-found check every other flip
// requires. Marker clear now flips them to Temporal in its transaction.

let shared: RestrictedRuntimeTestDatabase | null = null;
let client: DbClient | null = null;
let operator: DbClient | null = null;

beforeAll(async () => {
  shared = await acquireRestrictedRuntimeTestDatabase("rv-func-marker", "og_rv_marker");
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

describe("review: marker clear with closed Postgres rows", () => {
  test("a stale closed Postgres row is not delivered to Postgres without checking Temporal after a later move", async () => {
    if (!client) return;
    const s = shared!.schema;
    await shared!.admin.unsafe(
      `delete from ${s}.orchestrator_workspace_engines;
       delete from ${s}.orchestrator_processes;
       delete from ${s}.orchestrator_cutover_marker;
       insert into ${s}.orchestrator_cutover_marker (singleton, postgres_primary_seen_at)
         values (true, now() - interval '1 hour')`,
    );
    const db = client.db;
    const workspaceId = crypto.randomUUID();
    const sessionId = crypto.randomUUID();
    const taskQueue = "rv-func-marker";
    const target = {
      sessionId,
      accountId: crypto.randomUUID(),
      workspaceId,
      workflowId: `session-${sessionId}`,
      taskQueue,
    };
    // The session ran on Postgres during the cutover; its loop has closed.
    await signalOrchestratorSession(db, { ...target, kind: "queueChanged", start: true });
    await shared!.admin.unsafe(
      `update ${s}.orchestrator_sessions set next_wake_at = null, lease_owner = null,
         lease_expires_at = null where session_id = '${sessionId}'`,
    );
    expect((await readOrchestratorSession(db, sessionId))?.backend).toBe("postgres");

    // The drain check is 0, so marker clear succeeds and the closed row flips to Temporal.
    expect(orchestratorPostgresOwnedTotal(await orchestratorPostgresOwnedWork(db))).toBe(0);
    expect(await clearOrchestratorCutoverMarker(operator!.db)).toEqual({ cleared: true });
    expect((await readOrchestratorSession(db, sessionId))?.backend).toBe("temporal");

    // With no marker and no listed workspace the engine is stopped: Temporal
    // runs the session (signal-with-start, no fence). Later the workspace moves.
    await requestOrchestratorWorkspaceEngine(operator!.db, { workspaceId, engine: "postgres" });
    const routing = await createOrchestratorWorkspaceRouting({
      db,
      primary: "temporal",
      process: { processId: crypto.randomUUID(), role: "api", release: "test", drain: "auto" },
      refreshMs: 60_000,
    });
    try {
      await reachOrchestratorWorkspaceMoveSwitch(db, workspaceId);
      await routing.refresh();
      expect(routing.primaryFor(workspaceId)).toBe("postgres");
      let temporalSignals = 0;
      const router = createOrchestratorSessionRouter({
        db,
        engines: { primary: "temporal", temporal: true, postgres: true },
        primaryFor: (id) => routing.primaryFor(id),
        temporal: {
          // The Temporal run started while the engine was stopped is still open.
          signal: async () => {
            temporalSignals += 1;
            return "delivered";
          },
          signalWithStart: async () => undefined,
        },
      });
      const routed = await router.deliver(target, { kind: "queueChanged" });
      // The open Temporal run gets the signal (as for a Temporal-owned row),
      // then a sessionControl signal asking it to hand over to Postgres.
      expect({ routed, temporalSignals }).toEqual({ routed: "temporal", temporalSignals: 2 });
      expect((await readOrchestratorSession(db, sessionId))?.handoverRequested).toBe(true);
    } finally {
      routing.close();
    }
  }, 60_000);
});
