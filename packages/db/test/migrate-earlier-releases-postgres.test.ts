import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireBlankTestDatabase, type BlankTestDatabase } from "@opengeni/testing/shared-pg";
import postgres from "postgres";
import { isPreReleaseEligible, migrate, servicesStoppedPolicy } from "../src/migrate";
import { migrationRequiredEarlierReleases } from "../src/migration-phases";

const FIRST = "0001_readers.sql";
const BREAKING = "0002_drop.sql";
const ALL = [FIRST, BREAKING];
const shippedDirectory = join(import.meta.dir, "../drizzle");
let directory: string;
let blank: BlankTestDatabase;

beforeAll(async () => {
  directory = mkdtempSync(join(tmpdir(), "opengeni-migrate-earlier-"));
  writeFileSync(
    join(directory, FIRST),
    "-- deployment-mode: rolling\nCREATE TABLE readers (id int);\n",
  );
  writeFileSync(
    join(directory, BREAKING),
    `-- deployment-mode: rolling\n-- requires-earlier-release: ${FIRST}\nCREATE TABLE dropped (id int);\n`,
  );
  const acquired = await acquireBlankTestDatabase("migrate-earlier-releases");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  blank = acquired;
}, 180_000);
afterAll(async () => {
  rmSync(directory, { recursive: true, force: true });
  await blank?.release();
}, 60_000);

/** A database in use: one chat, hidden from its owner by row security. */
async function fixture(sql: postgres.Sql, schema: string, chats = 1) {
  await sql.unsafe(`CREATE SCHEMA "${schema}"; SET search_path = "${schema}";
    CREATE TABLE schema_migrations (name text PRIMARY KEY);
    CREATE TABLE sessions (id int);
    INSERT INTO sessions SELECT generate_series(1, ${chats});
    ALTER TABLE sessions ENABLE ROW LEVEL SECURITY;
    ALTER TABLE sessions FORCE ROW LEVEL SECURITY;
    CREATE TABLE nested_agent_depth_configuration (
      singleton boolean PRIMARY KEY, max_nested_agent_depth int, policy_source text, updated_at timestamptz);
  `);
}

async function applied(sql: postgres.Sql, schema: string) {
  const rows = await sql`SELECT name FROM ${sql(schema)}.schema_migrations ORDER BY name`;
  return rows.map((row) => row.name as string);
}

function run(schema: string, servicesStopped = false) {
  return migrate(blank.databaseUrl, schema, { migrationsDirectory: directory, servicesStopped });
}

describe("a migration that needs an earlier release to have run", () => {
  test("is refused while something is connected, before anything is applied", async () => {
    const sql = postgres(blank.databaseUrl, { max: 1 });
    try {
      await fixture(sql, "skipped");
      await expect(run("skipped")).rejects.toThrow(`${BREAKING} breaks releases older than`);
      expect(await applied(sql, "skipped")).toEqual([]);
      // The operator says that every service is stopped.
      await run("skipped", true);
      expect(await applied(sql, "skipped")).toEqual(ALL);
    } finally {
      await sql.end();
    }
  }, 60_000);

  test("runs when the earlier release has run, and in a database without chats", async () => {
    const sql = postgres(blank.databaseUrl, { max: 1 });
    try {
      await fixture(sql, "in_order");
      await sql`INSERT INTO in_order.schema_migrations VALUES (${FIRST})`;
      await run("in_order");
      expect(await applied(sql, "in_order")).toEqual(ALL);
      await fixture(sql, "no_chats", 0);
      await run("no_chats");
      expect(await applied(sql, "no_chats")).toEqual(ALL);
    } finally {
      await sql.end();
    }
  }, 60_000);

  test("runs once nothing else has been connected for a while", async () => {
    const setup = postgres(blank.databaseUrl, { max: 1 });
    await fixture(setup, "stopped");
    await setup.end();
    await run("stopped");
    const check = postgres(blank.databaseUrl, { max: 1 });
    try {
      expect(await applied(check, "stopped")).toEqual(ALL);
    } finally {
      await check.end();
    }
  }, 60_000);

  test("the operator's setting is read from the environment and checked", () => {
    const saved = process.env.OPENGENI_MIGRATION_SERVICES_STOPPED;
    try {
      delete process.env.OPENGENI_MIGRATION_SERVICES_STOPPED;
      expect(servicesStoppedPolicy({})).toBe(false);
      process.env.OPENGENI_MIGRATION_SERVICES_STOPPED = "true";
      expect(servicesStoppedPolicy({})).toBe(true);
      expect(servicesStoppedPolicy({ servicesStopped: false })).toBe(false);
      process.env.OPENGENI_MIGRATION_SERVICES_STOPPED = "yes";
      expect(() => servicesStoppedPolicy({})).toThrow("must be true or false");
    } finally {
      if (saved === undefined) delete process.env.OPENGENI_MIGRATION_SERVICES_STOPPED;
      else process.env.OPENGENI_MIGRATION_SERVICES_STOPPED = saved;
    }
  });

  test("the header is read only from the leading comments, and must be whole", () => {
    expect(
      migrationRequiredEarlierReleases("SELECT 1;\n-- requires-earlier-release: a.sql"),
    ).toEqual([]);
    expect(() => migrationRequiredEarlierReleases("-- requires-earlier-release: 2207")).toThrow(
      "Malformed migration header",
    );
  });

  test("every shipped header names an earlier migration that doesn't run ahead of the rest", () => {
    const read = (file: string) => readFileSync(join(shippedDirectory, file), "utf8");
    const files = readdirSync(shippedDirectory).filter((file) => file.endsWith(".sql"));
    const pairs = files.flatMap((file) =>
      migrationRequiredEarlierReleases(read(file)).map((requires) => ({ file, requires })),
    );
    expect(pairs).toContainEqual({
      file: "2290_history_mirror_not_stored.sql",
      requires: "2207_history_readers_use_ordered_item.sql",
    });
    for (const { file, requires } of pairs) {
      expect(files).toContain(requires);
      expect(requires < file).toBe(true);
      // Otherwise the pre phase would apply it, and the next phase of the same
      // upgrade would take it for an earlier release.
      expect(isPreReleaseEligible(requires, read(requires))).toBe(false);
    }
  });
});
