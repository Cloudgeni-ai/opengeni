import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { sql } from "drizzle-orm";

import {
  createDb,
  prewarmDatabaseConnections,
  rawRows,
  warmDatabaseConnectionIntervalMs,
  type Database,
  type DatabasePoolObservation,
} from "../src/database";

// Pool diagnostics and warm connections against a real server with
// second-scale timers. A new backend plans every statement against a cold
// catalog cache, so a pool whose work arrives less often than its idle timeout
// pays that on every burst unless it keeps connections open.

let shared: SharedTestDatabase;

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("pool-observer");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
}, 180_000);

afterAll(async () => {
  await shared?.release();
}, 60_000);

async function backendPid(db: Database): Promise<number> {
  const [row] = await rawRows<{ pid: number }>(db, sql`select pg_backend_pid() as pid`);
  return row!.pid;
}

async function inTransaction(db: Database, holdMs = 0): Promise<number> {
  return await db.transaction(async (tx) => {
    if (holdMs) await Bun.sleep(holdMs);
    return await backendPid(tx as unknown as Database);
  });
}

/** The pool's own counts: idle connections, and those opening or in use. */
function poolStats(db: Database): { idle: number; active: number } {
  return (
    db as unknown as { $client: { poolStats(): { idle: number; active: number } } }
  ).$client.poolStats();
}

/**
 * Wait until exactly `count` connections are open and idle: logged in, done
 * with their startup type query and first ping, and no ping tick in flight. A
 * connection still opening or answering a ping is busy, and the pool opens a
 * new connection for work that arrives then rather than wait for it. Callers
 * start their transactions right after this resolves, without awaiting
 * anything else, so no tick can start in between.
 */
async function settledAt(db: Database, count: number): Promise<void> {
  const settled = () => {
    const stats = poolStats(db);
    return stats.active === 0 && stats.idle === count;
  };
  const deadline = Date.now() + 10_000;
  while (!settled() && Date.now() < deadline) await Bun.sleep(10);
  expect(poolStats(db)).toEqual({ idle: count, active: 0 });
}

function recorder() {
  const observations: DatabasePoolObservation[] = [];
  return {
    observations,
    observer: (observation: DatabasePoolObservation) => {
      observations.push(observation);
    },
    opened: () => observations.filter((o) => o.kind === "connection_opened").length,
    admissions: () => observations.filter((o) => o.kind === "transaction_admission"),
    waiting: () =>
      observations.reduce(
        (sum, o) =>
          sum +
          (o.kind === "transaction_waiting" ? 1 : o.kind === "transaction_admission" ? -1 : 0),
        0,
      ),
  };
}

describe("pool observer", () => {
  test("reports each physical connection once and every transaction admission", async () => {
    const seen = recorder();
    const pool = createDb(shared.appUrl, {
      max: 3,
      idleTimeoutSeconds: 0,
      maxLifetimeSeconds: 0,
      poolObserver: seen.observer,
    });
    try {
      // Two overlapping transactions need two connections.
      const pids = await Promise.all([inTransaction(pool.db, 50), inTransaction(pool.db, 50)]);
      expect(new Set(pids).size).toBe(2);
      expect(seen.opened()).toBe(2);
      // Reused connections open nothing.
      await inTransaction(pool.db);
      await inTransaction(pool.db);
      expect(seen.opened()).toBe(2);
      const admissions = seen.admissions();
      expect(admissions).toHaveLength(4);
      for (const admission of admissions) {
        expect(admission).toMatchObject({ outcome: "completed" });
        expect(admission.durationMs).toBeGreaterThanOrEqual(0);
      }
      for (const opened of seen.observations.filter((o) => o.kind === "connection_opened"))
        expect(opened.durationMs).toBeGreaterThan(0);
    } finally {
      await pool.close();
    }
  }, 30_000);

  test("a transaction that waits for a busy pool reports the wait", async () => {
    const seen = recorder();
    const pool = createDb(shared.appUrl, {
      max: 1,
      idleTimeoutSeconds: 0,
      maxLifetimeSeconds: 0,
      poolObserver: seen.observer,
    });
    try {
      await Promise.all([inTransaction(pool.db, 200), inTransaction(pool.db)]);
      const waits = seen.admissions().map((a) => a.durationMs);
      expect(waits).toHaveLength(2);
      expect(Math.max(...waits)).toBeGreaterThanOrEqual(150);
      expect(seen.opened()).toBe(1);
      expect(seen.waiting()).toBe(0);
    } finally {
      await pool.close();
    }
  }, 30_000);

  test("transactions held out of a full pool count as waiting until admitted", async () => {
    const seen = recorder();
    const pool = createDb(shared.appUrl, {
      max: 1,
      idleTimeoutSeconds: 0,
      maxLifetimeSeconds: 0,
      poolObserver: seen.observer,
    });
    try {
      let release!: () => void;
      const released = new Promise<void>((resolve) => (release = resolve));
      const holder = pool.db.transaction(async () => await released);
      const queued = [inTransaction(pool.db), inTransaction(pool.db)];
      await Bun.sleep(100);
      expect(seen.waiting()).toBe(2);
      release();
      await Promise.all([holder, ...queued]);
      expect(seen.waiting()).toBe(0);
    } finally {
      await pool.close();
    }
  }, 30_000);

  test("an observer that throws changes no result", async () => {
    const pool = createDb(shared.appUrl, {
      max: 1,
      poolObserver: () => {
        throw new Error("observer failed");
      },
    });
    try {
      expect(await inTransaction(pool.db)).toBeGreaterThan(0);
    } finally {
      await pool.close();
    }
  }, 30_000);
});

describe("warm connections", () => {
  test("the ping interval stays inside the idle timeout, or is skipped", () => {
    expect(warmDatabaseConnectionIntervalMs(30)).toBe(15_000);
    expect(warmDatabaseConnectionIntervalMs(600)).toBe(60_000);
    // No idle timeout, or one too short to ping inside: no timer.
    expect(warmDatabaseConnectionIntervalMs(0)).toBeNull();
    expect(warmDatabaseConnectionIntervalMs(1)).toBeNull();
  });

  // The floor counts connections in use: N transactions in flight leave the
  // pool at max(N, floor), never N + floor.
  for (const inFlight of [3, 6]) {
    test(`with ${inFlight} transactions in flight the pool holds max(${inFlight}, 4) connections`, async () => {
      const floor = 4;
      const seen = recorder();
      const pool = createDb(shared.appUrl, {
        max: 10,
        idleTimeoutSeconds: 2,
        maxLifetimeSeconds: 0,
        warmConnections: floor,
        poolObserver: seen.observer,
      });
      try {
        await settledAt(pool.db, floor);
        expect(seen.opened()).toBe(floor);
        // Hold the transactions across several 1 s ping ticks.
        await Promise.all(Array.from({ length: inFlight }, () => inTransaction(pool.db, 2_500)));
        expect(seen.opened()).toBe(Math.max(inFlight, floor));
      } finally {
        await pool.close();
      }
    }, 60_000);
  }

  test("keeps the configured connections open past the idle timeout; an unwarmed pool reopens", async () => {
    const warm = recorder();
    const cold = recorder();
    const options = { max: 4, idleTimeoutSeconds: 2, maxLifetimeSeconds: 0 } as const;
    const warmPool = createDb(shared.appUrl, {
      ...options,
      warmConnections: 3,
      poolObserver: warm.observer,
    });
    const coldPool = createDb(shared.appUrl, { ...options, poolObserver: cold.observer });
    try {
      await inTransaction(coldPool.db);
      // The first ping opens the warm connections at once.
      const deadline = Date.now() + 10_000;
      while (warm.opened() < 3 && Date.now() < deadline) await Bun.sleep(50);
      expect(warm.opened()).toBe(3);
      expect(cold.opened()).toBe(1);
      // Wait past the idle timeout.
      await Bun.sleep(3_500);
      // Three overlapping transactions reuse the warm connections.
      await settledAt(warmPool.db, 3);
      await Promise.all([1, 2, 3].map(() => inTransaction(warmPool.db, 50)));
      expect(warm.opened()).toBe(3);
      // The unwarmed connection closed and must be opened again.
      await inTransaction(coldPool.db);
      expect(cold.opened()).toBe(2);
    } finally {
      await warmPool.close();
      await coldPool.close();
    }
  }, 60_000);

  test("never exceeds the pool size", async () => {
    const seen = recorder();
    const pool = createDb(shared.appUrl, {
      max: 2,
      warmConnections: 5,
      poolObserver: seen.observer,
    });
    try {
      const deadline = Date.now() + 10_000;
      while (seen.opened() < 2 && Date.now() < deadline) await Bun.sleep(50);
      await Bun.sleep(200);
      expect(seen.opened()).toBe(2);
    } finally {
      await pool.close();
    }
  }, 30_000);
});

// A caller that knows a burst of parallel reads is coming opens the missing
// connections first. Without that, every read past the idle connections is
// handed a connection that is still opening and waits for the whole open.
describe("connection prewarm", () => {
  const options = { max: 12, idleTimeoutSeconds: 0, maxLifetimeSeconds: 0 } as const;

  test("a burst wider than the open connections opens the rest itself", async () => {
    const seen = recorder();
    const pool = createDb(shared.appUrl, { ...options, poolObserver: seen.observer });
    try {
      await Promise.all([inTransaction(pool.db, 50), inTransaction(pool.db, 50)]);
      await settledAt(pool.db, 2);
      expect(seen.opened()).toBe(2);
      const pids = await Promise.all(Array.from({ length: 8 }, () => inTransaction(pool.db, 50)));
      expect(new Set(pids).size).toBe(8);
      // Six of the eight transactions each waited for a connection to open.
      expect(seen.opened()).toBe(8);
    } finally {
      await pool.close();
    }
  }, 30_000);

  test("a prewarmed pool has them open before the burst, which then opens none", async () => {
    const seen = recorder();
    const pool = createDb(shared.appUrl, { ...options, poolObserver: seen.observer });
    try {
      const first = await Promise.all([inTransaction(pool.db, 50), inTransaction(pool.db, 50)]);
      await settledAt(pool.db, 2);
      await prewarmDatabaseConnections(pool.db, 8);
      // The two idle connections answered their pings before this resolved, so
      // the caller's next query reuses one of them instead of opening a ninth.
      expect(first).toContain(await backendPid(pool.db));
      const during = poolStats(pool.db);
      expect(during.idle + during.active).toBe(8);
      await settledAt(pool.db, 8);
      expect(seen.opened()).toBe(8);
      const pids = await Promise.all(Array.from({ length: 8 }, () => inTransaction(pool.db, 50)));
      expect(new Set(pids).size).toBe(8);
      expect(seen.opened()).toBe(8);
      // Enough are open now: asking again sends nothing.
      await prewarmDatabaseConnections(pool.db, 8);
      expect(poolStats(pool.db)).toEqual({ idle: 8, active: 0 });
      expect(seen.opened()).toBe(8);
    } finally {
      await pool.close();
    }
  }, 30_000);

  test("never opens past the pool size, and a transaction handle opens nothing", async () => {
    const seen = recorder();
    const pool = createDb(shared.appUrl, { ...options, max: 3, poolObserver: seen.observer });
    try {
      await pool.db.transaction(async (tx) => {
        await prewarmDatabaseConnections(tx as unknown as Database, 8);
        await backendPid(tx as unknown as Database);
      });
      await settledAt(pool.db, 1);
      expect(seen.opened()).toBe(1);
      await prewarmDatabaseConnections(pool.db, 8);
      await settledAt(pool.db, 3);
      expect(seen.opened()).toBe(3);
    } finally {
      await pool.close();
    }
  }, 30_000);

  test("a pool that cannot reach the server neither fails nor holds the caller", async () => {
    const unreachable = new URL(shared.appUrl);
    unreachable.port = "1";
    const pool = createDb(unreachable.toString(), { ...options, bootConnectGraceMs: 0 });
    try {
      const started = performance.now();
      await prewarmDatabaseConnections(pool.db, 4);
      expect(performance.now() - started).toBeLessThan(1_000);
    } finally {
      await pool.close();
    }
  }, 30_000);
});

describe("array type discovery", () => {
  test("one fetch per pool serves every connection it opens later", async () => {
    const statements: string[] = [];
    const pool = createDb(shared.appUrl, {
      max: 3,
      idleTimeoutSeconds: 0,
      maxLifetimeSeconds: 0,
    });
    // postgres.js reports each statement a connection runs, including its own
    // startup discovery, to `debug`.
    const client = (pool.db as unknown as { $client: { options: Record<string, unknown> } })
      .$client;
    client.options.debug = (_connection: number, query: string) => statements.push(query);
    try {
      const arrayRow = async (db: Database, holdMs = 0) => {
        const [row] = await rawRows<{ ids: number[]; pid: number }>(
          db,
          sql`select array[1, 2, 3]::int[] as ids, pg_backend_pid() as pid`,
        );
        if (holdMs) await Bun.sleep(holdMs);
        return row!;
      };
      // The first connection discovers the array types.
      const first = await pool.db.transaction((tx) => arrayRow(tx as unknown as Database));
      expect(first.ids).toEqual([1, 2, 3]);
      // Three overlapping transactions: two more connections open after it.
      const arrays = await Promise.all(
        [0, 1, 2].map(() => pool.db.transaction((tx) => arrayRow(tx as unknown as Database, 50))),
      );
      expect(new Set(arrays.map((row) => row.pid)).size).toBe(3);
      // Arrays still parse on the connections that skipped discovery.
      for (const row of arrays) expect(row.ids).toEqual([1, 2, 3]);
      const discoveries = statements.filter((query) => query.includes("typcategory = 'A'"));
      expect(discoveries).toHaveLength(1);
    } finally {
      await pool.close();
    }
  }, 30_000);
});
