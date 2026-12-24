import { expect, test } from "bun:test";
import { createDb, createReadinessPool } from "@opengeni/db";
import { createObservability } from "@opengeni/observability";
import { acquireSharedTestDatabase } from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import { startSilentProxy } from "@opengeni/testing/silent-proxy";
import { sql } from "drizzle-orm";
import {
  createWorkerHttpHandler,
  dbReadyCheck,
  WORKER_READINESS_PROBE_TIMEOUT_MS,
} from "../src/http";

// A socket whose peer goes silent never settles its query, and every later
// probe shared that query, so the worker stayed unready for as long as the
// socket stayed open although new connections worked.
test("a silent readiness connection costs a worker one probe", async () => {
  const shared = await acquireSharedTestDatabase("worker-readiness-pool");
  if (!shared) throw new Error("Worker readiness tests require real PostgreSQL");
  const proxy = await startSilentProxy(shared.appUrl);
  const pool = createReadinessPool(() => createDb(proxy.url, { max: 1 }), {
    probeTimeoutMs: WORKER_READINESS_PROBE_TIMEOUT_MS,
  });
  try {
    const settings = testSettings();
    const fetch = createWorkerHttpHandler({
      settings,
      observability: createObservability(settings, { component: "worker-test" }),
      checks: {
        db: pool.check((db) =>
          dbReadyCheck(db, { rlsStrategy: "scoped" }, async () => {
            await db.transaction(async (tx) => await tx.execute(sql`select 1`));
          }),
        ),
        nats: () => undefined,
        temporal: () => undefined,
      },
    });
    const probe = async (path = "/readyz") =>
      (await fetch(new Request(`http://localhost${path}`))).status;
    expect(await probe()).toBe(200);
    proxy.silence();
    expect(await Promise.all([probe(), probe()])).toEqual([503, 503]);
    await Bun.sleep(20);
    expect(await Promise.all([probe(), probe()])).toEqual([200, 200]);
    expect(await probe("/healthz")).toBe(200);
  } finally {
    await pool.close();
    await proxy.close();
    await shared.release();
  }
}, 180_000);
