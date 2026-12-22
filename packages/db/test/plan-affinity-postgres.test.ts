import { afterAll, beforeAll, expect, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { sql } from "drizzle-orm";

import { type Database, createDb, rawRows, withRlsContext } from "../src/database";
import type { RlsTransactionConfig } from "../src/plan-affinity";

// A prepared plan lives on one connection. Transactions of one plan family must
// come back to the connection that holds their plans, plan once, and leave
// every other transaction's connection and planning as it was.

let shared: SharedTestDatabase;

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("plan-affinity");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
}, 180_000);

afterAll(async () => {
  await shared?.release();
}, 60_000);

const family: RlsTransactionConfig = { planFamily: "session-list" };

const state = async (tx: Database) => {
  const [row] = await rawRows<{ pid: number; mode: string }>(
    tx,
    sql`select pg_backend_pid() as pid, current_setting('plan_cache_mode') as mode`,
  );
  return row!;
};

async function withClient(
  run: (client: ReturnType<typeof createDb>) => Promise<void>,
  options: Parameters<typeof createDb>[1] = {},
) {
  const client = createDb(shared.appUrl, { max: 4, ...options });
  try {
    await run(client);
  } finally {
    await client.close();
  }
}

function scoped<T>(db: Database, run: (tx: Database) => Promise<T>, config?: RlsTransactionConfig) {
  return withRlsContext(db, { accountId: crypto.randomUUID() }, run, config);
}

test("a family returns to its own connection; other transactions take the latest idle one", async () => {
  await withClient(async ({ db }) => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    // Two connections: one serves the family, the other was idle more recently.
    const other = scoped(db, async (tx) => {
      const { pid } = await state(tx);
      await held;
      return pid;
    });
    const own = await scoped(db, state, family);
    release();
    const otherPid = await other;
    expect(own.pid).not.toBe(otherPid);
    expect(own.mode).toBe("force_generic_plan");

    expect((await scoped(db, state)).pid).toBe(otherPid);
    expect((await scoped(db, state, family)).pid).toBe(own.pid);
    // Now the family's connection is the latest idle one: planning is as usual.
    expect(await scoped(db, state)).toEqual({ pid: own.pid, mode: "auto" });
  });
}, 60_000);

test("a busy family connection is never waited for", async () => {
  await withClient(async ({ db }) => {
    const pids = await scoped(
      db,
      async (tx) => {
        const outer = await state(tx);
        const inner = await scoped(db, state, family);
        return [outer.pid, inner.pid];
      },
      family,
    );
    expect(pids[0]).not.toBe(pids[1]);
  });
}, 60_000);

test("work inside a family's transaction does not join the family", async () => {
  await withClient(async ({ db }) => {
    await scoped(
      db,
      async (tx) => {
        expect((await scoped(db, state)).mode).toBe("auto");
        // A nested scope is a savepoint of the same transaction.
        expect((await scoped(tx, state, { planFamily: "session-list" })).mode).toBe(
          "force_generic_plan",
        );
      },
      family,
    );
    await scoped(db, async (tx) => {
      await scoped(tx, state, family);
      expect((await state(tx)).mode).toBe("auto");
    });
  });
}, 60_000);

test("a family's statement is planned once for all values", async () => {
  await withClient(async ({ db }) => {
    const plans = await (async () => {
      for (let value = 0; value < 4; value += 1)
        await scoped(db, (tx) => rawRows(tx, sql`select ${value}::int + 41 as answer`), family);
      return await scoped(
        db,
        (tx) =>
          rawRows<{ generic: number; custom: number }>(
            tx,
            sql`select generic_plans::int as generic, custom_plans::int as custom
              from pg_prepared_statements where statement like '%+ 41 as answer'
                and statement not like '%pg_prepared_statements%'`,
          ),
        family,
      );
    })();
    expect(plans).toEqual([{ generic: 4, custom: 0 }]);
  });
}, 60_000);

test("a reconnected slot has forgotten the family its last connection served", async () => {
  await withClient(async ({ db }) => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const other = scoped(db, async (tx) => {
      const { pid } = await state(tx);
      await held;
      return pid;
    });
    const own = await scoped(db, state, family);
    await shared.admin`select pg_terminate_backend(${own.pid})`;
    await Bun.sleep(200);
    // Reopens the slot for a transaction of no family.
    const reopened = await scoped(db, state);
    release();
    const otherPid = await other;
    expect(reopened.pid).not.toBe(own.pid);
    // Neither connection serves the family, so the latest idle one is taken.
    expect((await scoped(db, state, family)).pid).toBe(otherPid);
  });
}, 60_000);

test("without prepared statements a family plans with its values", async () => {
  await withClient(async ({ db }) => expect((await scoped(db, state, family)).mode).toBe("auto"), {
    preparedStatements: false,
  });
});
