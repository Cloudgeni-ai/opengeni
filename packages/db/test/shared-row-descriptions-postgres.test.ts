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

  test("two pools that name columns differently keep their own columns", async () => {
    const from = (column: string) => column.replaceAll("_b", "B");
    const one = pool(1);
    const two = postgres(shared.adminUrl, { max: 1, prepare: true, transform: { column: from } });
    // As the driver itself makes its replication connection.
    const derived = postgres({
      ...one.options,
      transform: { ...one.options.transform, column: { from } },
    } as unknown as esm.Options<{}>);
    try {
      // The first query also reads the array types, so each pool runs one first.
      for (const sql of [one, two, derived]) await sql.unsafe("select 1 as id", []);
      const text = "select 2 as a_b";
      for (let round = 0; round < 2; round += 1) {
        expect(rowsOf(await one.unsafe(text, []))).toEqual([{ a_b: 2 }]);
        expect(rowsOf(await two.unsafe(text, []))).toEqual([{ aB: 2 }]);
        expect(rowsOf(await derived.unsafe(text, []))).toEqual([{ aB: 2 }]);
      }
    } finally {
      await Promise.all([one, two, derived].map((sql) => sql.end({ timeout: 0 })));
    }
  });

  test("a parser replaced after the first use reads the next statement", async () => {
    const sql = pool(1);
    try {
      const read = (comment: string) =>
        sql.unsafe(`select '2026-01-02'::date as day -- ${comment}`, []);
      const before = await read("before");
      expect(rowsOf(before)).toEqual([{ day: new Date("2026-01-02") }]);
      // drizzle does this when it wraps a pool. 1082 is a date.
      sql.options.parsers[1082] = (value: string) => value;
      const after = await read("after");
      expect(rowsOf(after)).toEqual([{ day: "2026-01-02" }]);
      const later = await read("later");
      expect(rowsOf(later)).toEqual([{ day: "2026-01-02" }]);
      expect(later.columns).toBe(after.columns);
    } finally {
      await sql.end({ timeout: 0 });
    }
  });

  test("descriptions that differ in one late column or one byte are not shared", async () => {
    const sql = pool(1);
    try {
      const read = async (text: string) => rowsOf(await sql.unsafe(text, []));
      const wide = Array.from({ length: 30 }, (_, i) => `${i} as column_${i}`).join(", ");
      const [row] = (await read(`select ${wide}`)) as [Record<string, number>];
      expect(await read(`select ${wide}, 1 as first`)).toEqual([{ ...row, first: 1 }]);
      expect(await read(`select ${wide}, 1 as other`)).toEqual([{ ...row, other: 1 }]);

      // The same bytes when only seven bits of each are read.
      for (const column of ["sm\u00e5", "smC%", "sm\u00e4"])
        expect(await read(`select 1 as "${column}"`)).toEqual([{ [column]: 1 }]);
      // Types 2205 and 2206: the same text when read as UTF-8.
      for (const [type, oid] of [
        ["regclass", 2205],
        ["regtype", 2206],
      ] as const)
        expect((await sql.unsafe(`select null::${type} as v`, [])).columns[0]?.type).toBe(oid);
    } finally {
      await sql.end({ timeout: 0 });
    }
  });

  test("the table and the place of a column belong to its description", async () => {
    const sql = pool(1);
    const table = `shared_place_${name.slice(0, 3)}`;
    try {
      await sql.unsafe(`create table ${table}_a (x int, y int)`);
      await sql.unsafe(`create table ${table}_b (x int, y int)`);
      const place = async (text: string) => {
        const [column] = (await sql.unsafe(text, [])).columns as unknown as [
          { table: number; number: number },
        ];
        return [column.table, column.number];
      };
      const oids = (await sql.unsafe(
        `select '${table}_a'::regclass::oid::int as a, '${table}_b'::regclass::oid::int as b`,
      )) as unknown as [{ a: number; b: number }];
      const [{ a, b }] = oids;
      expect(await place(`select x as v from ${table}_a`)).toEqual([a, 1]);
      expect(await place(`select x as v from ${table}_b`)).toEqual([b, 1]);
      expect(await place(`select y as v from ${table}_a`)).toEqual([a, 2]);
      expect(await place(`select y as v from ${table}_b`)).toEqual([b, 2]);
      expect(await place("select 1 as v")).toEqual([0, 0]);
    } finally {
      await sql.unsafe(`drop table if exists ${table}_a, ${table}_b`);
      await sql.end({ timeout: 0 });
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
