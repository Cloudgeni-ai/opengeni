import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { sql } from "drizzle-orm";
import esm from "postgres";

import { createDb } from "../src/database";
import { startPooledStatementsProxy } from "./pooled-statements-proxy";

// A transaction pooler hands a client's next transaction to any of its server
// connections, and prepares the statements that one lacks without telling the
// client. If the table changed since the client had a statement described, its
// rows have other columns than the client remembers. Our driver patch has every
// prepared statement describe its rows again, in the same round trip.

const require = createRequire(import.meta.url);
const cjs = require(
  join(dirname(require.resolve("postgres")), "../cjs/src/index.js"),
) as typeof esm;

let shared: SharedTestDatabase;

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("pooled-row-columns");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
}, 180_000);

afterAll(async () => {
  await shared?.release();
}, 60_000);

const drivers: [string, typeof esm][] = [
  ["esm driver", esm],
  ["cjs driver", cjs],
];

const changes: [string, string, Record<string, unknown>][] = [
  [
    "one column dropped and another added",
    "drop column label, add column size int default 7",
    { id: 1, meta: { a: 1 }, size: 7 },
  ],
  [
    "a column that got another type",
    "alter column label type int using length(label)",
    { id: 1, label: 3, meta: { a: 1 } },
  ],
  ["the last column dropped", "drop column meta", { id: 1, label: "one" }],
  [
    "a column added",
    "add column size int default 7",
    { id: 1, label: "one", meta: { a: 1 }, size: 7 },
  ],
  ["every column but one dropped", "drop column label, drop column meta", { id: 1 }],
];

describe.each(drivers)("%s behind a pooler", (_name, postgres) => {
  describe.each(["on its own", "in a transaction"])("a statement %s", (where) => {
    test.each(changes)("reads its rows after %s", async (_change, alteration, expected) => {
      await shared.admin.unsafe(`
        drop table if exists pooled_rows;
        create table pooled_rows (id int, label text, meta jsonb);
        insert into pooled_rows values (1, 'one', '{"a": 1}')`);
      const proxy = await startPooledStatementsProxy(shared.adminUrl);
      const client = postgres(proxy.url, { max: 1, prepare: true, onnotice: () => {} });
      const select = (on: esm.Sql | esm.TransactionSql) =>
        on`select * from pooled_rows where id = ${1}`;
      const read = async () => {
        const rows = await (where === "on its own"
          ? select(client)
          : client.begin((tx) => select(tx)));
        return { rows: [...rows], columns: rows.columns.map((column) => column.name) };
      };
      try {
        const before = { id: 1, label: "one", meta: { a: 1 } };
        expect(await read()).toEqual({ rows: [before], columns: Object.keys(before) });
        await shared.admin.unsafe(`alter table pooled_rows ${alteration}`);
        proxy.moveToAnotherServerConnection();
        const after = { rows: [expected], columns: Object.keys(expected) };
        // The next one runs where the statement is prepared by now.
        for (let time = 0; time < 2; time += 1) expect(await read()).toEqual(after);
        // A cursor reads its rows in pieces, each with the columns of that run.
        proxy.moveToAnotherServerConnection();
        const pieces: unknown[] = [];
        await select(client).cursor(1, (rows) => void pieces.push(...rows));
        expect(pieces).toEqual([expected]);
        // A statement that returns nothing, and one sent before its answer.
        proxy.moveToAnotherServerConnection();
        const removed = client`delete from pooled_rows where id = ${2}`;
        expect(await Promise.all([removed.then((rows) => rows.count), read()])).toEqual([0, after]);
      } finally {
        await client.end({ timeout: 1 });
        await proxy.close();
      }
    });
  });
});

// PostgreSQL also reads a value as the type its column has by then, while the
// driver wrote it for the type it was told first. Our clients write JSON, dates,
// numbers and text the same way for every type, and name the type of booleans
// and bytes themselves, which PostgreSQL then checks.
const values: [from: string, to: string, value: unknown][] = [
  ["text", "jsonb", '{"a": 1}'],
  ["text", "jsonb", "1"],
  ["text", "timestamptz", "2026-01-02T03:04:05.678Z"],
  ["text", "text[]", "{a,b}"],
  ["jsonb", "text", '{"a": 1}'],
  ["int", "text", 7],
  ["int", "numeric", 7],
  ["boolean", "text", true],
  ["timestamptz", "text", "2026-01-02T03:04:05.678Z"],
  ["bytea", "text", Buffer.from("hi")],
];

test.each(values)(
  "a value saved behind a pooler after its column went from %s to %s",
  async (from, to, value) => {
    const insert = sql`insert into pooled_values (value) values (${value})`;
    const saved = async () =>
      (await shared.admin`select value::text from pooled_values order by id desc limit 1`)[0];
    await shared.admin.unsafe(`
      drop table if exists pooled_values;
      create table pooled_values (id serial, value ${from});
      grant all on pooled_values, pooled_values_id_seq to public`);
    const proxy = await startPooledStatementsProxy(shared.adminUrl);
    const pooled = createDb(proxy.url, { max: 1, preparedStatements: true });
    const fresh = createDb(shared.adminUrl, { max: 1 });
    try {
      for (let time = 0; time < 2; time += 1) await pooled.db.execute(insert);
      await shared.admin.unsafe(`
        truncate pooled_values;
        alter table pooled_values drop column value, add column value ${to}`);
      const outcome = async (db: typeof pooled.db) =>
        await db.execute(insert).then(saved, (error) => ({ code: error.cause?.code }));
      const expected = await outcome(fresh.db);
      proxy.moveToAnotherServerConnection();
      expect(await outcome(pooled.db)).toEqual(expected);
    } finally {
      await pooled.close();
      await fresh.close();
      await proxy.close();
    }
  },
);
