import { expect, test } from "bun:test";

import {
  PREWARM_IDLE_PING_WAIT_MS,
  createConnectionPrewarmer,
  prewarmDatabaseConnections,
  type Database,
} from "../src/database";

// The prewarm's plan against a pool whose pings are held by the test: how many
// pings it sends, which of them it waits for, and that it never fails or holds
// its caller. `database-pool-observer-postgres.test.ts` covers a real pool.

function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

/** A pool whose pings stay unanswered until the test answers them, in send order. */
function gatedPool(stats: { idle: number; active: number }) {
  const pings: ReturnType<typeof deferred>[] = [];
  return {
    pings,
    stats,
    pool: {
      poolStats: () => ({ ...stats }),
      ping: () => {
        const ping = deferred();
        pings.push(ping);
        return ping.promise;
      },
    },
  };
}

/** Whether `promise` has resolved once pending microtasks ran. */
async function resolved(promise: Promise<void>): Promise<boolean> {
  let done = false;
  void promise.then(() => {
    done = true;
  });
  for (let i = 0; i < 10; i++) await Promise.resolve();
  return done;
}

test("sends nothing when enough connections are open or opening", async () => {
  for (const stats of [
    { idle: 8, active: 0 },
    { idle: 3, active: 5 },
    { idle: 0, active: 9 },
  ]) {
    const { pool, pings } = gatedPool(stats);
    const prewarm = createConnectionPrewarmer(pool, 32);
    expect(await resolved(prewarm(8))).toBe(true);
    expect(pings).toHaveLength(0);
  }
});

test("pings every idle connection plus one per missing connection, and waits only for the idle ones", async () => {
  // 3 idle and 1 in use of the 8 wanted: 4 are missing. The first 3 pings take
  // the idle connections, so each of the other 4 opens a connection.
  const { pool, pings } = gatedPool({ idle: 3, active: 1 });
  const prewarm = createConnectionPrewarmer(pool, 32, 60_000);
  const waited = prewarm(8);
  expect(pings).toHaveLength(7);
  expect(await resolved(waited)).toBe(false);
  // Two of the three idle connections answering is not enough: a query sent
  // now could still find no idle connection.
  pings[0]!.resolve();
  pings[2]!.resolve();
  expect(await resolved(waited)).toBe(false);
  pings[1]!.resolve();
  // All idle connections are back. The four opening connections are not waited for.
  expect(await resolved(waited)).toBe(true);
  for (const ping of pings.slice(3)) ping.resolve();
});

test("with no idle connection it returns at once and opens the missing ones in the background", async () => {
  const { pool, pings } = gatedPool({ idle: 0, active: 2 });
  const prewarm = createConnectionPrewarmer(pool, 32, 60_000);
  expect(await resolved(prewarm(6))).toBe(true);
  expect(pings).toHaveLength(4);
  for (const ping of pings) ping.resolve();
});

test("never opens past the pool size", async () => {
  const { pool, pings } = gatedPool({ idle: 1, active: 1 });
  const prewarm = createConnectionPrewarmer(pool, 4, 60_000);
  const waited = prewarm(12);
  // 4 at most: 1 idle + 2 missing.
  expect(pings).toHaveLength(3);
  for (const ping of pings) ping.resolve();
  expect(await resolved(waited)).toBe(true);
});

test("a failed ping, a throwing pool and a failing count are ignored", async () => {
  const failing = gatedPool({ idle: 2, active: 0 });
  const waited = createConnectionPrewarmer(failing.pool, 32, 60_000)(4);
  for (const ping of failing.pings) ping.reject(new Error("connection refused"));
  expect(await resolved(waited)).toBe(true);

  const throwing = createConnectionPrewarmer(
    {
      poolStats: () => ({ idle: 1, active: 0 }),
      ping: () => {
        throw new Error("pool ended");
      },
    },
    32,
    60_000,
  );
  expect(await resolved(throwing(3))).toBe(true);

  const uncounted = createConnectionPrewarmer(
    {
      poolStats: () => {
        throw new Error("no counts");
      },
      ping: () => Promise.reject(new Error("unused")),
    },
    32,
  );
  expect(await resolved(uncounted(3))).toBe(true);
});

test("a ping that never answers holds the caller no longer than the bound", async () => {
  expect(PREWARM_IDLE_PING_WAIT_MS).toBe(25);
  const { pool, pings } = gatedPool({ idle: 1, active: 0 });
  const prewarm = createConnectionPrewarmer(pool, 32, 20);
  const started = performance.now();
  await prewarm(3);
  const waitedMs = performance.now() - started;
  expect(waitedMs).toBeGreaterThanOrEqual(15);
  expect(waitedMs).toBeLessThan(1_000);
  for (const ping of pings) ping.resolve();
});

test("a second prewarm while the first is still opening connections sends nothing more", async () => {
  const gated = gatedPool({ idle: 2, active: 0 });
  const prewarm = createConnectionPrewarmer(gated.pool, 32, 60_000);
  const first = prewarm(6);
  // The pool's counts have not moved yet: a second caller in the same tick
  // would otherwise open the same four connections again.
  const second = prewarm(6);
  expect(gated.pings).toHaveLength(6);
  gated.pings[0]!.resolve();
  gated.pings[1]!.resolve();
  expect(await resolved(first)).toBe(true);
  expect(await resolved(second)).toBe(true);
  // Still opening: a later caller neither waits nor pings.
  expect(await resolved(prewarm(6))).toBe(true);
  expect(gated.pings).toHaveLength(6);
  // Once every ping answered, the next shortfall is prewarmed again.
  for (const ping of gated.pings) ping.resolve();
  for (let i = 0; i < 10; i++) await Promise.resolve();
  gated.stats.idle = 4;
  void prewarm(6);
  expect(gated.pings).toHaveLength(6 + 4 + 2);
  for (const ping of gated.pings) ping.resolve();
});

test("a handle createDb did not build is left alone", async () => {
  const foreign = {} as unknown as Database;
  expect(await resolved(prewarmDatabaseConnections(foreign, 12))).toBe(true);
  expect(await resolved(prewarmDatabaseConnections(undefined as unknown as Database, 12))).toBe(
    true,
  );
});
