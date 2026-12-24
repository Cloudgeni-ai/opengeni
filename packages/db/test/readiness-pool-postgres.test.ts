import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { startSilentProxy, type SilentProxy } from "@opengeni/testing/silent-proxy";
import { createDb, createReadinessPool, type Database, type ReadinessPool } from "../src";

// A connection whose peer goes silent never settles its query, and a probe's
// timeout cannot settle it either. Real PostgreSQL, real sockets.

const PROBE_TIMEOUT_MS = 300;
let shared: SharedTestDatabase;

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("readiness-pool");
  if (!acquired) throw new Error("Readiness pool tests require real PostgreSQL");
  shared = acquired;
}, 180_000);
afterAll(async () => {
  await shared?.release();
}, 180_000);

async function withPool(
  run: (input: {
    proxy: SilentProxy;
    pool: ReadinessPool;
    advance: (ms: number) => void;
  }) => Promise<void>,
) {
  const proxy = await startSilentProxy(shared.appUrl);
  let skipped = 0;
  const pool = createReadinessPool(() => createDb(proxy.url, { max: 1 }), {
    probeTimeoutMs: PROBE_TIMEOUT_MS,
    now: () => performance.now() + skipped,
  });
  try {
    await run({ proxy, pool, advance: (ms) => (skipped += ms) });
  } finally {
    await pool.close();
    await proxy.close();
  }
}

/** What a probe makes of a check: it waits this long and no longer. */
async function probe(check: () => Promise<void>): Promise<"ready" | "failed" | "timed out"> {
  return await Promise.race([
    check().then(
      () => "ready" as const,
      () => "failed" as const,
    ),
    Bun.sleep(PROBE_TIMEOUT_MS + 20).then(() => "timed out" as const),
  ]);
}

async function eventually(holds: () => boolean | Promise<boolean>) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (await holds()) return true;
    await Bun.sleep(50);
  }
  return false;
}

describe("readiness connection", () => {
  test("a silent peer fails one probe; the next is ready on a new connection", async () => {
    await withPool(async ({ proxy, pool }) => {
      expect(await probe(pool.ping)).toBe("ready");
      proxy.silence();
      expect(await probe(pool.ping)).toBe("timed out");
      expect(await probe(pool.ping)).toBe("ready");
      // The silent socket is gone although its peer never closed it.
      expect(await eventually(() => proxy.open() === 1)).toBe(true);
    });
  }, 30_000);

  test("a peer that never answers any connection gets few, and they are closed", async () => {
    await withPool(async ({ proxy, pool, advance }) => {
      proxy.silence(true);
      for (let round = 0; round < 6; round += 1) {
        expect(await probe(pool.ping)).toBe("timed out");
      }
      // The first connection and its replacement; the next is 30 s away.
      expect(proxy.accepted()).toBe(2);
      expect(await eventually(() => proxy.open() === 1)).toBe(true);
      advance(30_000);
      expect(await probe(pool.ping)).toBe("timed out");
      expect(proxy.accepted()).toBe(3);
      expect(await eventually(() => proxy.open() === 1)).toBe(true);
    });
  }, 30_000);

  test("a slow database runs one query at a time and none is left behind", async () => {
    await withPool(async ({ proxy, pool }) => {
      const tag = `readiness-slow-${crypto.randomUUID()}`;
      const slow = pool.check((db: Database) => async () => {
        await db.transaction(async (tx) => {
          await tx.execute(sql.raw(`select pg_sleep(20) /* ${tag} */`));
        });
      });
      const running = async () =>
        Number(
          (
            await shared.admin`
              select count(*) as count from pg_stat_activity
              where state = 'active' and pid <> pg_backend_pid()
                and query like ${`%${tag}%`}`
          )[0]!.count,
        );
      let most = 0;
      for (let round = 0; round < 8; round += 1) {
        expect(await probe(slow)).toBe("timed out");
        most = Math.max(most, await running());
      }
      // The replaced connection's statement was cancelled on the server too.
      expect(proxy.accepted()).toBeGreaterThan(1);
      expect(most).toBe(1);
      expect(await eventually(() => proxy.open() === 1)).toBe(true);
    });
  }, 30_000);

  test("an outage fails probes and ends with the database's return, without waiting", async () => {
    await withPool(async ({ proxy, pool }) => {
      expect(await probe(pool.ping)).toBe("ready");
      proxy.setDown(true);
      for (let round = 0; round < 4; round += 1) {
        expect(await probe(pool.ping)).not.toBe("ready");
      }
      proxy.setDown(false);
      expect(await eventually(async () => (await probe(pool.ping)) === "ready")).toBe(true);
      expect(proxy.open()).toBe(1);
    });
  }, 60_000);

  test("the replacement logs in with a password that changed meanwhile", async () => {
    const role = `readiness_rotation_${crypto.randomUUID().slice(0, 8)}`;
    const directory = await mkdtemp(join(tmpdir(), "opengeni-readiness-"));
    const files = {
      currentPasswordFile: join(directory, "password"),
      previousPasswordFile: join(directory, "previous-password"),
    };
    await shared.admin.unsafe(`create role ${role} login password 'first'`);
    await writeFile(files.currentPasswordFile, "first");
    const proxy = await startSilentProxy(shared.appUrl);
    const url = new URL(proxy.url);
    url.username = role;
    url.password = "first";
    const pool = createReadinessPool(
      () => createDb(url.href, { max: 1, passwordFiles: files, onCredentialEvent: () => {} }),
      { probeTimeoutMs: PROBE_TIMEOUT_MS },
    );
    try {
      expect(await probe(pool.ping)).toBe("ready");
      await shared.admin.unsafe(`alter role ${role} password 'second'`);
      await writeFile(files.previousPasswordFile, "first");
      await writeFile(files.currentPasswordFile, "second");
      proxy.silence();
      expect(await probe(pool.ping)).toBe("timed out");
      expect(await probe(pool.ping)).toBe("ready");
    } finally {
      await pool.close();
      await proxy.close();
      await rm(directory, { recursive: true, force: true });
      await shared.admin.unsafe(`drop role ${role}`);
    }
  }, 30_000);
});
