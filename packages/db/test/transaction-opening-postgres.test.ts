import { afterAll, beforeAll, expect, test } from "bun:test";
import { type PgWireProxy, startPgWireProxy } from "@opengeni/testing/pg-wire-proxy";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { sql } from "drizzle-orm";

import {
  type Database,
  createDb,
  rawRows,
  withRlsContext,
  withSessionRlsActorContext,
} from "../src/database";

// A scoped transaction sends its scope together with BEGIN. That must save the
// wait and change nothing else: whose scope it is, what a failed BEGIN leaves
// behind, and how transactions opened inside it open.

let shared: SharedTestDatabase;
let proxy: PgWireProxy;

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("transaction-opening");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  proxy = await startPgWireProxy(shared.appUrl, { trace: true });
}, 180_000);

afterAll(async () => {
  await proxy?.close();
  await shared?.release();
}, 60_000);

async function withPool(
  run: (db: Database) => Promise<void>,
  options: Parameters<typeof createDb>[1] = {},
) {
  const client = createDb(proxy.url, { max: 1, ...options });
  try {
    // Open the connection and its type lookups before anything is counted.
    await rawRows(client.db, sql`select 1`);
    await run(client.db);
  } finally {
    await client.close();
  }
}

const settings = async (db: Database) =>
  (
    await rawRows<{ account: string; initiator: string; isolation: string }>(
      db,
      sql`select coalesce(current_setting('opengeni.account_id', true), '') as account,
        coalesce(current_setting('opengeni.initiating_human_subject_id', true), '') as initiator,
        current_setting('transaction_isolation') as isolation`,
    )
  )[0]!;

const verbs = () => proxy.statements().map((text) => text.trim().split(/\s+/)[0]!.toLowerCase());

for (const preparedStatements of [true, false]) {
  test(`the scope travels with BEGIN (${preparedStatements ? "prepared" : "unprepared"} statements)`, async () => {
    await withPool(
      async (db) => {
        const accountId = crypto.randomUUID();
        // An unprepared statement with parameters is described before it runs,
        // and a prepared one the first time only.
        await withRlsContext(db, { accountId }, settings);
        proxy.reset();
        const seen = await withRlsContext(db, { accountId }, settings);
        expect(seen.account).toBe(accountId);
        expect(verbs()).toEqual(["begin", "with", "select", "commit"]);
        if (preparedStatements) expect(proxy.flights()).toBe(3);
      },
      { preparedStatements },
    );
  }, 60_000);
}

test("transaction modes are part of BEGIN", async () => {
  await withPool(async (db) => {
    proxy.reset();
    const seen = await withRlsContext(db, { accountId: crypto.randomUUID() }, settings, {
      isolationLevel: "repeatable read",
      accessMode: "read only",
    });
    expect(seen.isolation).toBe("repeatable read");
    expect(proxy.statements()[0]!.trim()).toBe("begin isolation level repeatable read read only");
    expect(verbs()).toEqual(["begin", "with", "select", "commit"]);
  });
}, 60_000);

test("a transaction that waited for a connection opens as its own caller", async () => {
  await withPool(async (db) => {
    const as = (subject: string, hold = 0) => {
      const accountId = crypto.randomUUID();
      return withSessionRlsActorContext(
        { subjectId: subject, initiatingHumanSubjectId: subject },
        async () => {
          const seen = await withRlsContext(db, { accountId }, async (tx) => {
            if (hold) await rawRows(tx, sql`select pg_sleep(${hold})`);
            return settings(tx);
          });
          return { expected: [accountId, subject], seen: [seen.account, seen.initiator] };
        },
      );
    };
    // One connection: the later two open from the event that frees it, which
    // runs in the context of whoever used the connection before.
    const results = await Promise.all([as("user:first", 0.1), as("user:second"), as("user:third")]);
    for (const { expected, seen } of results) expect(seen).toEqual(expected);
  });
}, 60_000);

test("a transaction opened inside another one opens on its own terms", async () => {
  await withPool(
    async (db) => {
      const outer = crypto.randomUUID();
      const inner = crypto.randomUUID();
      const seen = await withRlsContext(
        db,
        { accountId: outer },
        async (tx) => {
          const separate = await withRlsContext(db, { accountId: inner }, settings);
          const plain = await db.transaction((other) => settings(other as unknown as Database));
          return { own: await settings(tx), separate, plain };
        },
        { isolationLevel: "serializable" },
      );
      expect(seen.own).toMatchObject({ account: outer, isolation: "serializable" });
      expect(seen.separate).toMatchObject({ account: inner, isolation: "read committed" });
      expect(seen.plain).toMatchObject({ account: "", isolation: "read committed" });
    },
    { max: 2 },
  );
}, 60_000);

test("a BEGIN that fails runs no callback and leaves no scope behind", async () => {
  await withPool(async (db) => {
    let ran = false;
    await expect(
      withRlsContext(
        db,
        { accountId: crypto.randomUUID() },
        async () => {
          ran = true;
        },
        { isolationLevel: "not a level" as never },
      ),
    ).rejects.toThrow();
    expect(ran).toBe(false);
    // The same connection serves the next caller, without the scope that was
    // sent with the failed BEGIN and without the locks it took.
    expect(await settings(db)).toEqual({ account: "", initiator: "", isolation: "read committed" });
    const [locks] = await rawRows<{ held: number }>(
      db,
      sql`select count(*)::int as held from pg_locks
        where locktype = 'advisory' and pid = pg_backend_pid()`,
    );
    expect(locks!.held).toBe(0);
    const accountId = crypto.randomUUID();
    expect((await withRlsContext(db, { accountId }, settings)).account).toBe(accountId);
  });
}, 60_000);
