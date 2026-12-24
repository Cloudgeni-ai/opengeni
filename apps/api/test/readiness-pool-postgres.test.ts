import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  createDb,
  createReadinessPool,
  dedicatedDatabasePoolFor,
  runtimeDatabaseReadyCheck,
  type DbClient,
} from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { startSilentProxy } from "@opengeni/testing/silent-proxy";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { sql } from "drizzle-orm";
import { createApp, passCachedReadinessCheck } from "../src/app";
import { READINESS_PROBE_TIMEOUT_MS } from "../src/http/readiness";
import {
  databaseCatalogSettings,
  withDatabaseModelCatalog,
} from "./fixtures/database-model-catalog";

// Incident inc-prod-api-readiness-20261222: a webhook burst held every
// connection of each API replica's shared pool, the readiness probe queued
// behind those requests on the same pool, timed out, and every replica left
// the load balancer at once although PostgreSQL itself was fine. Readiness
// now reads on its own one-connection pool (real PostgreSQL, real catalog
// read), so a saturated shared pool no longer looks like a dead database.

let shared: SharedTestDatabase;
let db: DbClient;
let readinessDb: DbClient;
beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("api-readiness-pool");
  if (!acquired) throw new Error("Readiness pool tests require real PostgreSQL");
  shared = acquired;
  db = createDb(shared.appUrl, { max: 2 });
  const dedicated = dedicatedDatabasePoolFor(db.db, 1);
  if (!dedicated) throw new Error("createDb handles offer a dedicated pool");
  readinessDb = dedicated;
}, 180_000);
afterAll(async () => {
  await readinessDb?.close();
  await db?.close();
  await shared?.release();
}, 180_000);

/** Hold every shared connection in an open transaction until the release. */
async function saturateSharedPool(connections: number) {
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  let held = 0;
  let allHeld!: () => void;
  const holding = new Promise<void>((resolve) => (allHeld = resolve));
  const holders = Array.from({ length: connections }, () =>
    db.db.transaction(async (tx) => {
      await tx.execute(sql`select 1`);
      held += 1;
      if (held === connections) allHeld();
      await released;
    }),
  );
  await holding;
  return async () => {
    release();
    await Promise.all(holders);
  };
}

function app() {
  return createApp({
    settings: testSettings(databaseCatalogSettings),
    db: db.db,
    readinessDb: readinessDb.db,
    bus: new MemoryEventBus(),
    workflowClient: {} as never,
    managedAuth: null,
  });
}

describe("readiness with a saturated shared pool", () => {
  test("traffic-readyz answers ready from its own pool while every shared connection is held", async () => {
    await withDatabaseModelCatalog(shared.admin, async () => {
      const api = app();
      const release = await saturateSharedPool(2);
      try {
        // A shared-pool request queues: the pool really is exhausted.
        const queued = await Promise.race([
          db.db.execute(sql`select 1`).then(() => "ran"),
          Bun.sleep(300).then(() => "queued"),
        ]);
        expect(queued).toBe("queued");

        const startedAt = performance.now();
        const response = await api.request("/traffic-readyz");
        const elapsedMs = performance.now() - startedAt;
        expect(await response.json()).toEqual({ ok: true, checks: { db: { ok: true } } });
        expect(response.status).toBe(200);
        expect(elapsedMs).toBeLessThan(1_500);

        // Every probe of a sustained burst stays ready, not just the first.
        for (let probe = 0; probe < 3; probe += 1) {
          expect((await api.request("/traffic-readyz")).status).toBe(200);
        }
      } finally {
        await release();
      }
    });
  }, 30_000);

  test("an app is built without reading its readiness dependencies; a probe reads them", async () => {
    // Hosts and tests build apps without a workflow client and hand some
    // dependencies over later: building the app must not read them.
    const deps: Record<string, unknown> = {
      settings: testSettings(databaseCatalogSettings),
      db: db.db,
      readinessDb: readinessDb.db,
      bus: new MemoryEventBus(),
      managedAuth: null,
    };
    const api = createApp(deps as Parameters<typeof createApp>[0]);
    deps.workflowClient = { check: async () => undefined };
    await withDatabaseModelCatalog(shared.admin, async () => {
      const response = await api.request("/readyz");
      expect(await response.json()).toMatchObject({
        checks: { db: { ok: true }, temporal: { ok: true } },
      });
    });
  }, 30_000);

  test("traffic-readyz still fails when the catalog it serves from is broken", async () => {
    // Readiness keeps judging this binary's own catalog; only a pass is kept.
    const api = app();
    const prior = await shared.admin`
      select 1 from deployment_model_catalog where singleton = true`;
    expect(prior).toHaveLength(0);
    const response = await api.request("/traffic-readyz");
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ ok: false, checks: { db: { ok: false } } });
  }, 30_000);
});

// A socket whose peer goes silent never settles its query, and every later probe
// shared that query: the replica stayed out of the load balancer for as long as
// the socket stayed open, although new connections worked.
test("a silent readiness connection costs one probe, not the replica", async () => {
  await withDatabaseModelCatalog(shared.admin, async () => {
    const proxy = await startSilentProxy(shared.appUrl);
    const readinessPool = createReadinessPool(() => createDb(proxy.url, { max: 1 }), {
      probeTimeoutMs: READINESS_PROBE_TIMEOUT_MS,
    });
    try {
      const api = createApp({
        settings: testSettings(databaseCatalogSettings),
        db: db.db,
        readinessPool,
        readinessChecks: {
          db: readinessPool.check((handle) =>
            runtimeDatabaseReadyCheck(handle, { rlsStrategy: "scoped" }),
          ),
        },
        bus: new MemoryEventBus(),
        workflowClient: {} as never,
        managedAuth: null,
      });
      const probe = async () => (await api.request("/traffic-readyz")).status;
      expect(await probe()).toBe(200);
      proxy.silence();
      // The kubelet and the Service probe at the same time.
      expect(await Promise.all([probe(), probe()])).toEqual([503, 503]);
      await Bun.sleep(20);
      expect(await Promise.all([probe(), probe()])).toEqual([200, 200]);
      expect((await api.request("/healthz")).status).toBe(200);
    } finally {
      await readinessPool.close();
      await proxy.close();
    }
  });
}, 30_000);

describe("passCachedReadinessCheck", () => {
  test("a pass stands for the TTL from when the check started, then runs again", async () => {
    let clock = 1_000;
    let runs = 0;
    const check = passCachedReadinessCheck(
      async () => {
        runs += 1;
      },
      60_000,
      () => clock,
    );
    await check();
    clock += 59_999;
    await check();
    expect(runs).toBe(1);
    clock += 1;
    await check();
    expect(runs).toBe(2);
  });

  test("a failure is never kept and the next probe runs the check again", async () => {
    let fail = true;
    let runs = 0;
    const check = passCachedReadinessCheck(
      async () => {
        runs += 1;
        if (fail) throw new Error("catalog unavailable");
      },
      60_000,
      () => 0,
    );
    await expect(check()).rejects.toThrow("catalog unavailable");
    await expect(check()).rejects.toThrow("catalog unavailable");
    fail = false;
    await check();
    await check();
    expect(runs).toBe(3);
  });

  test("concurrent probes share one run", async () => {
    let runs = 0;
    let finish!: () => void;
    const check = passCachedReadinessCheck(
      () => {
        runs += 1;
        return new Promise<void>((resolve) => (finish = resolve));
      },
      60_000,
      () => 0,
    );
    const probes = [check(), check(), check()];
    await Bun.sleep(0);
    finish();
    await Promise.all(probes);
    expect(runs).toBe(1);
  });

  test("a clock that moves backwards runs the check again", async () => {
    let clock = 10_000;
    let runs = 0;
    const check = passCachedReadinessCheck(
      async () => {
        runs += 1;
      },
      60_000,
      () => clock,
    );
    await check();
    clock = 5_000;
    await check();
    expect(runs).toBe(2);
  });
});
