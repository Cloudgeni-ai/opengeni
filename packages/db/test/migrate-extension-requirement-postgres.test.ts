import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireBlankTestDatabase, type BlankTestDatabase } from "@opengeni/testing/shared-pg";
import postgres from "postgres";
import { migrate, planMigrations, type MigrationPhaseResult } from "../src/migrate";

// A file with `-- opengeni:requires-extension` waits, unapplied, until the
// extension reaches the version, and the next run after that applies it.
const FIRST = "0001_first.sql";
const NEEDS_TRGM = "0002_needs_trgm.sql";
const NEEDS_NEWER_VECTOR = "0003_needs_newer_vector.sql";
const LAST = "0004_last.sql";
const INDEX_NEEDS_TRGM = "0005_index_needs_trgm.sql";
const sources: Record<string, string> = {
  [FIRST]: "-- deployment-mode: rolling\nCREATE TABLE first_table (id int);\n",
  [NEEDS_TRGM]: `-- deployment-mode: rolling
-- opengeni:requires-extension pg_trgm>=1.0
CREATE INDEX first_table_trgm ON first_table USING gin ((id::text) public.gin_trgm_ops);
`,
  [NEEDS_NEWER_VECTOR]: `-- deployment-mode: rolling
-- opengeni:requires-extension vector>=999.0
CREATE TABLE never_table (id int);
`,
  [LAST]: "-- deployment-mode: rolling\nCREATE TABLE last_table (id int);\n",
  [INDEX_NEEDS_TRGM]: `-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
-- opengeni:requires-extension pg_trgm>=1.0
CREATE INDEX CONCURRENTLY IF NOT EXISTS last_table_id_idx ON last_table (id);
`,
};
const schema = "requirement";
let directory: string;
let blank: BlankTestDatabase;
let sql: postgres.Sql;

beforeAll(async () => {
  directory = mkdtempSync(join(tmpdir(), "opengeni-migrate-requirement-"));
  for (const [name, source] of Object.entries(sources))
    writeFileSync(join(directory, name), source);
  const acquired = await acquireBlankTestDatabase("migrate-requirement");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  blank = acquired;
  sql = postgres(blank.databaseUrl, { max: 1, onnotice: () => {} });
  await sql.unsafe(`CREATE SCHEMA "${schema}";
    CREATE EXTENSION IF NOT EXISTS vector SCHEMA public;
    DROP EXTENSION IF EXISTS pg_trgm;`);
}, 180_000);
afterAll(async () => {
  rmSync(directory, { recursive: true, force: true });
  await sql?.end();
  await blank?.release();
}, 60_000);

async function run(): Promise<MigrationPhaseResult> {
  let result: MigrationPhaseResult | undefined;
  await migrate(blank.databaseUrl, schema, {
    migrationsDirectory: directory,
    onPhaseComplete: (value) => {
      result = value;
    },
  });
  return result!;
}

async function ledger(): Promise<string[]> {
  const rows = await sql.unsafe(`SELECT name FROM "${schema}".schema_migrations ORDER BY name`);
  return rows.map((row) => row.name as string);
}

test("a file waits for its extension and runs on the first migration after an upgrade", async () => {
  // Not installed: may still come from an earlier pending file, so it is pending.
  // Installed at an older version: waiting, not pending.
  const before = await planMigrations(blank.databaseUrl, schema, directory);
  expect(before.pending.map((file) => file.name)).toEqual([
    FIRST,
    NEEDS_TRGM,
    LAST,
    INDEX_NEEDS_TRGM,
  ]);
  expect(before.waitingForExtension).toEqual([NEEDS_NEWER_VECTOR]);

  const first = await run();
  expect(first.applied).toEqual([FIRST, LAST]);
  expect(first.waitingForExtension).toEqual([NEEDS_TRGM, NEEDS_NEWER_VECTOR, INDEX_NEEDS_TRGM]);
  expect(await ledger()).toEqual([FIRST, LAST]);
  const [tables] = await sql.unsafe(`SELECT
    to_regclass('"${schema}".never_table') IS NULL AS never_absent,
    to_regclass('"${schema}".last_table_id_idx') IS NULL AS index_absent`);
  expect([tables!.never_absent, tables!.index_absent]).toEqual([true, true]);

  await sql`CREATE EXTENSION pg_trgm SCHEMA public`;
  const second = await run();
  expect(second.applied).toEqual([NEEDS_TRGM, INDEX_NEEDS_TRGM]);
  expect(second.waitingForExtension).toEqual([NEEDS_NEWER_VECTOR]);
  expect(await ledger()).toEqual([FIRST, NEEDS_TRGM, LAST, INDEX_NEEDS_TRGM]);
  const [index] = await sql.unsafe(`SELECT i.indisvalid AS valid
    FROM pg_index i WHERE i.indexrelid = '"${schema}".last_table_id_idx'::regclass`);
  expect(index?.valid).toBe(true);

  const after = await planMigrations(blank.databaseUrl, schema, directory);
  expect(after.pending).toEqual([]);
  expect(after.waitingForExtension).toEqual([NEEDS_NEWER_VECTOR]);

  // Nothing waiting: the field is left out of both receipts.
  rmSync(join(directory, NEEDS_NEWER_VECTOR));
  const settled = await run();
  expect(settled.applied).toEqual([]);
  expect("waitingForExtension" in settled).toBe(false);
  expect(
    "waitingForExtension" in (await planMigrations(blank.databaseUrl, schema, directory)),
  ).toBe(false);
}, 180_000);
