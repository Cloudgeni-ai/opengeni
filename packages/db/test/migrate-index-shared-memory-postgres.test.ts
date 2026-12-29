import { afterAll, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ensureTestImage } from "@opengeni/testing/test-image";
import postgres from "postgres";
import { executeMigrationFile } from "../src/migrate";

// A parallel index build keeps its working memory in /dev/shm, and a container
// has 64 MB of it by default. The shared test server has 1 GB, so this file
// runs its own server with the default.
const IMAGE =
  "pgvector/pgvector:0.8.7-pg16@sha256:484e838076e04939d27d3e176e91c86eea96236126023be8d3059761122e579f";
const shipped = join(import.meta.dir, "../drizzle");
const migration = (suffix: string) => {
  const file = readdirSync(shipped).find((name) => name.endsWith(suffix))!;
  return [file, readFileSync(join(shipped, file), "utf8")] as const;
};
const header = "-- deployment-mode: rolling\n-- opengeni:concurrent-index lock-timeout=5s\n";

let container = "";
let sql: postgres.Sql;

function docker(args: string[]): string {
  return execFileSync("docker", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

beforeAll(async () => {
  try {
    const image = await ensureTestImage(IMAGE);
    container = docker([
      ..."run --rm -d --shm-size=64m -e POSTGRES_PASSWORD=x -p 127.0.0.1::5432".split(" "),
      image,
    ]);
  } catch (error) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") throw error;
    console.warn(`[index-shared-memory] docker unavailable, skipping: ${String(error)}`);
    return;
  }
  const address = docker(["port", container, "5432/tcp"]).split("\n")[0]!;
  sql = postgres(`postgres://postgres:x@${address}/postgres`, {
    max: 1,
    connect_timeout: 2,
    onnotice: () => {},
  });
  // The image's setup server listens on a socket only, so TCP means ready.
  const deadline = Date.now() + 120_000;
  while (!(await sql`select 1`.catch(() => null))) {
    if (Date.now() > deadline) throw new Error("PostgreSQL did not become ready in time");
    await Bun.sleep(500);
  }
  // `parallel_workers` makes PostgreSQL build in parallel however small the
  // table is, as it does by itself from 8 MB.
  await sql.unsafe(`CREATE EXTENSION vector;
    CREATE TABLE knowledge_entry_vectors (id serial PRIMARY KEY, model text NOT NULL,
      dimensions integer NOT NULL, embedding vector NOT NULL) WITH (parallel_workers = 2);
    INSERT INTO knowledge_entry_vectors (model, dimensions, embedding)
      SELECT 'text-embedding-3-small', 1536,
        (SELECT array_agg(sin(row * 7.13 + n * 0.37)::real) FROM generate_series(1, 1536) n)::vector
      FROM generate_series(1, 200) row;`);
  await executeMigrationFile(sql, ...migration("_knowledge_ann_projection.sql"));
}, 300_000);

afterAll(async () => {
  await sql?.end().catch(() => undefined);
  if (container) docker(["rm", "-f", "-v", container]);
}, 60_000);

beforeEach(async () => {
  if (!sql) return;
  await sql`select set_config('maintenance_work_mem', '512MB', false),
    set_config('max_parallel_maintenance_workers', '2', false)`;
});

async function settings() {
  const [row] = await sql`select current_setting('maintenance_work_mem') as memory,
    current_setting('max_parallel_maintenance_workers') as workers,
    current_setting('lock_timeout') as lock`;
  return { ...row };
}

async function indexState(name: string) {
  const [row] = await sql`select indisvalid as valid, indisready as ready from pg_index
    where indexrelid = to_regclass(${name})`;
  return row ? { ...row } : null;
}

/** Runs a migration and returns what it warned, and its error if it failed. */
async function run(file: string, text: string) {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const error = await executeMigrationFile(sql, file, text).then(
      () => null,
      (cause: unknown) => cause,
    );
    return { error, warnings: warn.mock.calls.map((call) => String(call[0])) };
  } finally {
    warn.mockRestore();
  }
}

test("the Knowledge index is built without parallel workers when shared memory is too small", async () => {
  if (!sql) return;
  const [file, text] = migration("_knowledge_entry_vectors_ann.sql");
  // What PostgreSQL does with the same statement on its own.
  await expect(sql.unsafe(text)).rejects.toMatchObject({
    code: "53100",
    message: expect.stringContaining("shared memory segment"),
  });
  expect(await indexState("knowledge_entry_vectors_ann")).toEqual({ valid: false, ready: false });
  await sql.unsafe("DROP INDEX CONCURRENTLY knowledge_entry_vectors_ann");

  const before = await settings();
  const { error, warnings } = await run(file, text);
  expect(error).toBeNull();
  expect(warnings).toEqual([expect.stringContaining("building again without parallel workers")]);
  expect(await indexState("knowledge_entry_vectors_ann")).toEqual({ valid: true, ready: true });
  expect(await settings()).toEqual(before);
  expect(before).toMatchObject({ memory: "512MB", workers: "2" });
}, 120_000);

test("a build that fits in shared memory is not repeated", async () => {
  if (!sql) return;
  await sql`select set_config('maintenance_work_mem', '16MB', false)`;
  const { error, warnings } = await run(
    "9990_fits.sql",
    `${header}CREATE INDEX CONCURRENTLY IF NOT EXISTS fits ON knowledge_entry_vectors
      USING hnsw ((embedding::halfvec(1536)) halfvec_cosine_ops);`,
  );
  expect(error).toBeNull();
  expect(warnings).toEqual([]);
  expect(await indexState("fits")).toEqual({ valid: true, ready: true });
}, 120_000);

test("a full disk, which has the same code, still fails the migration at once", async () => {
  if (!sql) return;
  await sql.unsafe(`CREATE TABLE full_disk (id integer); INSERT INTO full_disk VALUES (1);
    CREATE SEQUENCE full_disk_tries;
    CREATE FUNCTION no_space(id integer) RETURNS integer LANGUAGE plpgsql IMMUTABLE AS $f$
    BEGIN
      PERFORM nextval('full_disk_tries');
      RAISE EXCEPTION 'could not extend file: No space left on device' USING ERRCODE = '53100';
    END $f$;`);
  const before = await settings();
  const { error, warnings } = await run(
    "9991_full_disk.sql",
    `${header}CREATE INDEX CONCURRENTLY IF NOT EXISTS full_disk_idx ON full_disk (no_space(id));`,
  );
  expect(error).toMatchObject({ code: "53100" });
  expect(warnings).toEqual([]);
  const [tries] = await sql`select last_value::integer as count from full_disk_tries`;
  expect(tries!.count).toBe(1);
  expect(await settings()).toEqual(before);
}, 120_000);
