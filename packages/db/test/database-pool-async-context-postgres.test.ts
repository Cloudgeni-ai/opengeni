import { afterAll, beforeAll, expect, test } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { sql } from "drizzle-orm";

import { createDb, rawRows } from "../src/database";

// A pooled connection outlives the query that opened it, and its idle and
// lifetime timers outlive the query that last used it. Neither may keep that
// caller's async context alive: a turn's AsyncLocalStorage values reach its
// whole per-turn state (model request bodies, tool results, caches), so one
// pinned context per connection held hundreds of megabytes on a long-running
// worker until the connection retired.

let shared: SharedTestDatabase;

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("pool-async-context");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
}, 180_000);

afterAll(async () => {
  await shared?.release();
}, 60_000);

test("pooled connections do not retain the async context of finished callers", async () => {
  const client = createDb(shared.appUrl, {
    max: 4,
    // Long enough that no connection closes during the test: the idle and
    // lifetime timers stay armed, as on a busy worker.
    idleTimeoutSeconds: 600,
    maxLifetimeSeconds: 600,
  });
  const context = new AsyncLocalStorage<{ label: string; payload: Uint8Array }>();
  const finalized = new Set<string>();
  const registry = new FinalizationRegistry<string>((label) => finalized.add(label));
  const labels: string[] = [];
  const asCaller = async (label: string, work: () => Promise<unknown>) => {
    const value = { label, payload: new Uint8Array(1024 * 1024) };
    registry.register(value, label);
    labels.push(label);
    await context.run(value, work);
  };
  try {
    // Concurrent callers open every connection of the pool, then sequential
    // queries and transactions re-arm each connection's idle timer.
    await Promise.all(
      [0, 1, 2, 3].map((index) =>
        asCaller(`open-${index}`, async () => {
          await client.db.transaction(async (tx) => {
            await rawRows(tx, sql`select pg_sleep(0.05)`);
          });
        }),
      ),
    );
    for (let index = 0; index < 4; index += 1) {
      await asCaller(`query-${index}`, () => rawRows(client.db, sql`select 1`));
      await asCaller(`transaction-${index}`, () =>
        client.db.transaction((tx) => rawRows(tx, sql`select 1`)),
      );
    }
    for (let round = 0; round < 10 && finalized.size < labels.length; round += 1) {
      Bun.gc(true);
      await Bun.sleep(50);
    }
    expect(labels.filter((label) => !finalized.has(label))).toEqual([]);
  } finally {
    await client.close();
  }
}, 60_000);

test("pooled connections do not retain the last finished transaction's callback", async () => {
  // postgres.js armed each connection's close handler with a closure over
  // the transaction (and so its callback and everything that callback
  // captures) and left it there after the transaction ended, so every pooled
  // connection held its last transaction's state until its next transaction.
  const client = createDb(shared.appUrl, {
    max: 3,
    idleTimeoutSeconds: 600,
    maxLifetimeSeconds: 600,
  });
  const finalized = new Set<string>();
  const registry = new FinalizationRegistry<string>((label) => finalized.add(label));
  const labels = ["first", "second", "third"];
  try {
    // Concurrent transactions, so each one runs on its own connection.
    await Promise.all(
      labels.map((label) => {
        const captured = { label, payload: new Uint8Array(1024 * 1024) };
        registry.register(captured, label);
        return client.db.transaction(async (tx) => {
          await rawRows(tx, sql`select pg_sleep(0.05)`);
          return captured.payload.length;
        });
      }),
    );
    for (let round = 0; round < 10 && finalized.size < labels.length; round += 1) {
      Bun.gc(true);
      await Bun.sleep(50);
    }
    expect(labels.filter((label) => !finalized.has(label))).toEqual([]);
  } finally {
    await client.close();
  }
}, 60_000);
