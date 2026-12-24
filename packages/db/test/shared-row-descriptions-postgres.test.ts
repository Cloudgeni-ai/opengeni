import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import esm from "postgres";

// Each connection has each of its statements described by PostgreSQL. Our
// driver patch lets the connections of a pool share the columns it read,
// instead of keeping a copy per connection and statement.

const require = createRequire(import.meta.url);
const cjs = require(
  join(dirname(require.resolve("postgres")), "../cjs/src/index.js"),
) as typeof esm;

let shared: SharedTestDatabase;

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("shared-row-descriptions");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
}, 180_000);

afterAll(async () => {
  await shared?.release();
}, 60_000);

type Shared = { columns: Map<string, unknown>; arrayTypesFetched?: boolean };
const rowsOf = (result: Iterable<unknown>): unknown[] => [...result];
const sharedOf = (sql: esm.Sql) => (sql.options as unknown as { shared: Shared }).shared;

describe.each([
  ["esm driver", esm],
  ["cjs driver", cjs],
] as [string, typeof esm][])("%s", (name, postgres) => {
  const pool = (max = 2) => postgres(shared.adminUrl, { max, prepare: true, onnotice: () => {} });

  test("two connections of a pool share the columns of a statement, two pools do not", async () => {
    const [one, two] = [pool(), pool()];
    try {
      const [a, b] = [await one.reserve(), await one.reserve()];
      const text = "select 1 as id, '{\"a\":1}'::jsonb as meta";
      const fromA = await a.unsafe(text, [], { prepare: true });
      const fromB = await b.unsafe(text, [], { prepare: true });
      const elsewhere = await two.unsafe(text, [], { prepare: true });

      expect(rowsOf(fromA)).toEqual([{ id: 1, meta: { a: 1 } }]);
      expect(rowsOf(fromB)).toEqual(rowsOf(fromA));
      expect(rowsOf(elsewhere)).toEqual(rowsOf(fromA));
      expect(fromB.columns).toBe(fromA.columns);
      expect(elsewhere.columns).not.toBe(fromA.columns);
      a.release();
      b.release();
    } finally {
      await Promise.all([one.end({ timeout: 0 }), two.end({ timeout: 0 })]);
    }
  });

  test("columns that differ only in their type are not shared", async () => {
    const sql = pool(1);
    try {
      const read = async (value: string) =>
        rowsOf(await sql.unsafe(`select ${value} as value`, [], { prepare: true }));
      expect(await read("1")).toEqual([{ value: 1 }]);
      expect(await read("'1'::text")).toEqual([{ value: "1" }]);
      expect(await read("'1'::jsonb")).toEqual([{ value: 1 }]);
      expect(await read("'\"1\"'::jsonb")).toEqual([{ value: "1" }]);
      expect(await read("array[1]")).toEqual([{ value: [1] }]);
    } finally {
      await sql.end({ timeout: 0 });
    }
  });

  test("a description read before its array type was known is read again", async () => {
    const sql = pool();
    const type = `shared_row_${name.slice(0, 3)}`;
    try {
      const a = await sql.reserve();
      await a.unsafe(`create type ${type} as enum ('x', 'y')`);
      const text = `select array['x','y']::${type}[] as value`;
      expect(rowsOf(await a.unsafe(text, [], { prepare: true }))).toEqual([{ value: "{x,y}" }]);

      // As when this connection was already opening while the first one read
      // the types: it reads them itself, and now the new one is among them.
      sharedOf(sql).arrayTypesFetched = false;
      const b = await sql.reserve();
      expect(rowsOf(await b.unsafe(text, [], { prepare: true }))).toEqual([{ value: ["x", "y"] }]);
      await b.unsafe(`drop type ${type}`);
      a.release();
      b.release();
    } finally {
      await sql.end({ timeout: 0 });
    }
  });

  test("queries that make up column names can't fill the memory", async () => {
    const sql = pool(1);
    try {
      let most = 0;
      for (let from = 0; from < 2_100; from += 100) {
        const rows = await Promise.all(
          Array.from({ length: 100 }, (_, i) =>
            sql.unsafe(`select ${from + i} as "made_up_${from + i}"`, []),
          ),
        );
        rows.forEach((row, i) =>
          expect(JSON.stringify(row)).toBe(`[{"made_up_${from + i}":${from + i}}]`),
        );
        most = Math.max(most, sharedOf(sql).columns.size);
      }
      expect(most).toBeGreaterThan(1_000);
      expect(most).toBeLessThanOrEqual(2_000);
      expect(sharedOf(sql).columns.size).toBeLessThan(200);
    } finally {
      await sql.end({ timeout: 0 });
    }
  });
});
