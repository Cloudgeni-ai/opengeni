import { afterAll, beforeAll, expect, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { sql } from "drizzle-orm";

import { createDb } from "../src/database";

let shared: SharedTestDatabase;
let pool: ReturnType<typeof createDb>;

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("hot-session-tables-analyze-cadence");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  pool = createDb(shared.appUrl, { max: 1 });
}, 180_000);

afterAll(async () => {
  await pool?.close();
  await shared?.release();
}, 60_000);

test("hot per-session tables refresh statistics after a fixed number of row changes", async () => {
  const rows = (await pool.db.execute(sql`
    SELECT c.relname AS "table", c.reloptions AS options
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname IN ('sessions', 'session_event_cursors')
    ORDER BY c.relname
  `)) as unknown as Array<{ table: string; options: string[] | null }>;

  expect(rows.map((row) => row.table)).toEqual(["session_event_cursors", "sessions"]);
  for (const row of rows) {
    expect(row.options).toEqual(
      expect.arrayContaining([
        "autovacuum_analyze_scale_factor=0",
        "autovacuum_analyze_threshold=50000",
      ]),
    );
    // Vacuum cadence keeps its defaults.
    expect(row.options?.some((option) => option.startsWith("autovacuum_vacuum_"))).toBe(false);
  }
});

test("session events refresh statistics after 1% of the rows have changed", async () => {
  const [row] = (await pool.db.execute(sql`
    SELECT c.reloptions AS options
    FROM pg_catalog.pg_class c
    WHERE c.oid = 'public.session_events'::pg_catalog.regclass
  `)) as unknown as Array<{ options: string[] | null }>;

  expect(row?.options).toContain("autovacuum_analyze_scale_factor=0.01");
});

test("the largest chat tables are vacuumed long before a fifth of their rows are dead", async () => {
  const rows = (await pool.db.execute(sql`
    SELECT c.relname AS "table", c.reloptions AS options, t.reloptions AS "largeValues"
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_class t ON t.oid = c.reltoastrelid
    WHERE c.oid IN ('public.session_events'::pg_catalog.regclass,
      'public.session_history_items'::pg_catalog.regclass)
    ORDER BY c.relname
  `)) as unknown as Array<{ table: string; options: string[]; largeValues: string[] }>;

  expect(rows.map((row) => row.table)).toEqual(["session_events", "session_history_items"]);
  for (const row of rows) {
    expect(row.options).toContain("autovacuum_vacuum_scale_factor=0.05");
    expect(row.largeValues).toEqual(["autovacuum_vacuum_scale_factor=0.05"]);
  }
});
