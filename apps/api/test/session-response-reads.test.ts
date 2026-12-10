import { expect, test } from "bun:test";
import { createDb, type Database } from "@opengeni/db";
import {
  SESSION_CREATE_RESPONSE_CONNECTIONS,
  prewarmSessionCreateResponseReads,
  readSessionResponsePair,
} from "../src/routes/session-response-reads";
const pool = {} as Database;
const transaction = {
  rollback() {
    throw new Error("rollback");
  },
} as unknown as Database;
function gate() {
  let release!: () => void;
  const promise = new Promise<void>((done) => {
    release = done;
  });
  return { promise, release };
}

test("independent pool reads start together and preserve response order", async () => {
  const first = gate();
  const second = gate();
  const started: number[] = [];
  const result = readSessionResponsePair(
    pool,
    async () => {
      started.push(1);
      await first.promise;
      return "primary";
    },
    async () => {
      started.push(2);
      await second.promise;
      return "usage";
    },
  );
  await Promise.resolve();
  expect(started).toEqual([1, 2]);
  second.release();
  first.release();
  expect(await result).toEqual(["primary", "usage"]);
});
test("transaction readers never overlap their scoped connection", async () => {
  const first = gate();
  const started: number[] = [];
  const result = readSessionResponsePair(
    transaction,
    async () => {
      started.push(1);
      await first.promise;
      return "primary";
    },
    async () => {
      started.push(2);
      return "usage";
    },
  );
  await Promise.resolve();
  expect(started).toEqual([1]);
  first.release();
  expect(await result).toEqual(["primary", "usage"]);
  expect(started).toEqual([1, 2]);
});
test("failure waits for the other read and preserves primary error precedence", async () => {
  const second = gate();
  let finished = false;
  const result = readSessionResponsePair(
    pool,
    async () => {
      throw new Error("primary failure");
    },
    async () => {
      await second.promise;
      throw new Error("usage failure");
    },
  );
  const observed = result.catch((error) => {
    finished = true;
    return error.message;
  });
  await Promise.resolve();
  await Promise.resolve();
  expect(finished).toBe(false);
  second.release();
  expect(await observed).toBe("primary failure");
});
test("synchronous reader failure still drains the sibling", async () => {
  let sibling = false;
  await expect(
    readSessionResponsePair(
      pool,
      () => {
        throw new Error("sync");
      },
      async () => {
        sibling = true;
        return 2;
      },
    ),
  ).rejects.toThrow("sync");
  expect(sibling).toBe(true);
});

// A pool that cannot reach a server still counts the connections it was asked
// to open, so the request is visible without PostgreSQL.
async function connectionsAskedFor(compact: boolean, max = 32): Promise<number> {
  const client = createDb("postgres://opengeni:x@127.0.0.1:1/unreachable", {
    max,
    bootConnectGraceMs: 0,
  });
  try {
    await prewarmSessionCreateResponseReads(client.db, compact);
    // Pings reach the pool one microtask after they are sent.
    for (let i = 0; i < 10; i++) await Promise.resolve();
    const stats = (
      client.db as unknown as { $client: { poolStats(): { idle: number; active: number } } }
    ).$client.poolStats();
    return stats.idle + stats.active;
  } finally {
    await client.close().catch(() => undefined);
  }
}

test("a create asks a cold pool for the connections its response reads use at once", async () => {
  expect(SESSION_CREATE_RESPONSE_CONNECTIONS).toEqual({ full: 12, compact: 7 });
  expect(await connectionsAskedFor(false)).toBe(12);
  expect(await connectionsAskedFor(true)).toBe(7);
  // Never more than the pool may hold.
  expect(await connectionsAskedFor(false, 5)).toBe(5);
});

test("a transaction or a foreign database handle is left alone and never fails the create", async () => {
  await expect(prewarmSessionCreateResponseReads(transaction, false)).resolves.toBeUndefined();
  await expect(prewarmSessionCreateResponseReads(pool, true)).resolves.toBeUndefined();
});
