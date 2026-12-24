import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import createPostgresClient from "postgres";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { startSilentProxy, type SilentProxy } from "@opengeni/testing/silent-proxy";
import {
  createDb,
  createReadinessPool,
  type Database,
  type DbClient,
  type ReadinessPool,
} from "../src";

// A connection whose peer goes silent never settles its query, and a probe's
// timeout cannot settle it either. Real PostgreSQL, real sockets.

// Long enough for a first connection on a busy machine.
const PROBE_TIMEOUT_MS = 1_000;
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
  test("a driver whose cancel returns nothing does not crash the process", async () => {
    // Embedding hosts install `postgres` without our patch: its cancel returns null.
    const probeSql = createPostgresClient(shared.appUrl, { max: 1 });
    const prototype = Object.getPrototypeOf(probeSql`select 1`) as { cancel: () => unknown };
    const cancel = prototype.cancel;
    let cancelled = 0;
    prototype.cancel = function (this: unknown) {
      cancelled += 1;
      void Promise.resolve(cancel.call(this)).catch(() => undefined);
      return null;
    };
    try {
      await withPool(async ({ pool }) => {
        let slow = true;
        const check = pool.check((db) => async () => {
          await db.transaction(async (tx) => {
            await tx.execute(slow ? sql`select pg_sleep(20)` : sql`select 1`);
          });
        });
        expect(await probe(check)).toBe("timed out");
        slow = false;
        expect(await eventually(async () => (await probe(check)) === "ready")).toBe(true);
        expect(cancelled).toBe(1);
      });
    } finally {
      prototype.cancel = cancel;
      await probeSql.end();
    }
  }, 30_000);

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

  /** Readiness and a pool of `max` for requests, both through the proxy. */
  async function withShared(
    max: number,
    run: (input: {
      proxy: SilentProxy;
      pool: ReadinessPool;
      requests: DbClient;
      asked: () => number;
      advance: (ms: number) => void;
    }) => Promise<void>,
  ) {
    const proxy = await startSilentProxy(shared.appUrl);
    const requests = createDb(proxy.url, { max });
    let asked = 0;
    let skipped = 0;
    const pool = createReadinessPool(() => createDb(proxy.url, { max: 1 }), {
      probeTimeoutMs: PROBE_TIMEOUT_MS,
      askShared: () => {
        asked += 1;
        return requests.db.execute(sql`select 1`);
      },
      now: () => performance.now() + skipped,
    });
    try {
      await run({ proxy, pool, requests, asked: () => asked, advance: (ms) => (skipped += ms) });
    } finally {
      await pool.close();
      await requests.terminate!();
      await proxy.close();
    }
  }

  /** Holds `count` connections of the request pool in one slow query each. */
  async function occupy(requests: DbClient, count: number, seconds: number) {
    let started = 0;
    const work = Array.from({ length: count }, () =>
      requests.db.transaction(async (tx) => {
        await tx.execute(sql`select 1`);
        started += 1;
        await tx.execute(sql.raw(`select pg_sleep(${seconds})`));
      }),
    );
    for (const running of work) running.catch(() => undefined);
    expect(await eventually(() => started === count)).toBe(true);
    return work;
  }

  test("a pod whose request pool went silent too stays out", async () => {
    await withShared(2, async ({ proxy, pool, requests, asked, advance }) => {
      expect(await probe(pool.ping)).toBe("ready");
      expect(asked()).toBe(0);
      await occupy(requests, 2, 0.1);
      proxy.silence();
      expect(await probe(pool.ping)).toBe("timed out");
      for (let round = 0; round < 6; round += 1) {
        expect(await probe(pool.ping)).not.toBe("ready");
        advance(10_000);
      }
      expect(asked()).toBeLessThanOrEqual(3);
    });
  }, 30_000);

  test("a request pool with a working connection left brings the pod back", async () => {
    await withShared(3, async ({ proxy, pool, requests, asked, advance }) => {
      expect(await probe(pool.ping)).toBe("ready");
      // Two die idle and would each hold a question; the third opens later.
      await Promise.all(await occupy(requests, 2, 0.1));
      proxy.silence();
      expect(await probe(pool.ping)).toBe("timed out");
      let last = "";
      for (let round = 0; round < 4 && last !== "ready"; round += 1) {
        last = await probe(pool.ping);
        advance(10_000);
      }
      expect(last).toBe("ready");
      const before = asked();
      for (let round = 0; round < 3; round += 1) expect(await probe(pool.ping)).toBe("ready");
      expect(asked()).toBe(before);
    });
  }, 30_000);

  test("a busy pool holds readiness back only until a query ends", async () => {
    await withShared(2, async ({ proxy, pool, requests }) => {
      expect(await probe(pool.ping)).toBe("ready");
      proxy.silence();
      const work = await occupy(requests, 2, 4);
      expect(await probe(pool.ping)).toBe("timed out");
      expect(await probe(pool.ping)).not.toBe("ready");
      await Promise.all(work);
      expect(await probe(pool.ping)).toBe("ready");
    });
  }, 30_000);

  test("a busy pool does not hold readiness back once the silent connection answers", async () => {
    await withShared(2, async ({ proxy, pool, requests }) => {
      expect(await probe(pool.ping)).toBe("ready");
      proxy.silence();
      await occupy(requests, 2, 20);
      expect(await probe(pool.ping)).toBe("timed out");
      expect(await probe(pool.ping)).not.toBe("ready");
      expect(await probe(pool.ping)).not.toBe("ready");
      proxy.resume();
      expect(await probe(pool.ping)).toBe("ready");
      expect(await eventually(() => proxy.open() === 3)).toBe(true);
    });
  }, 30_000);

  test("a slow database does not put a busy pool in doubt", async () => {
    await withShared(2, async ({ pool, requests }) => {
      let slowOnce = true;
      const check = pool.check((db: Database) => async () => {
        const seconds = slowOnce ? 20 : 0;
        slowOnce = false;
        await db.transaction((tx) => tx.execute(sql.raw(`select pg_sleep(${seconds})`)));
      });
      await occupy(requests, 2, 5);
      expect(await probe(check)).toBe("timed out");
      expect(await probe(check)).toBe("ready");
    });
  }, 30_000);
});
