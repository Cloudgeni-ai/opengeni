import { afterAll, beforeAll, expect, test } from "bun:test";
import { copyFileSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireBlankTestDatabase, type BlankTestDatabase } from "@opengeni/testing/shared-pg";
import postgres from "postgres";
import { migrate } from "../src/migrate";

// Migration 2312: the Knowledge HNSW index, built concurrently through the real
// runner. Its statement names pgvector's halfvec and halfvec_cosine_ops
// unqualified, so the runner appends the extension's schema to the path for a
// concurrent-index statement when it is off the path, and restores the path for
// the next file. Each layout gets its own blank database: an extension lives in
// one schema per database.
const shipped = join(import.meta.dir, "../drizzle");
// Found by its name, not its number: a queued PR's migration is renumbered
// when main takes its number first.
const isProjection = (file: string) => file.endsWith("_knowledge_ann_projection.sql");
const PROJECTION = readdirSync(shipped).find(isProjection)!;
const INDEX = "2312_knowledge_entry_vectors_ann.sql";
// The runner sorts by file name; these must run after the index, whatever
// number it gets.
const NEXT = "9990_next.sql";
const MEMORY_INDEX = "9991_memory_probe.sql";
const MEMORY_NEXT = "9992_memory_next.sql";
const extraSources: Record<string, string> = {
  [NEXT]: `-- deployment-mode: rolling
CREATE TABLE path_seen AS SELECT current_setting('search_path') AS path;
`,
  [MEMORY_INDEX]: `-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s maintenance-work-mem=77MB
CREATE INDEX CONCURRENTLY IF NOT EXISTS memory_probe_idx ON memory_probe (memory_probe_seen(id));
`,
  [MEMORY_NEXT]: `-- deployment-mode: rolling
CREATE TABLE memory_seen AS SELECT current_setting('maintenance_work_mem') AS setting;
`,
};
const databases: BlankTestDatabase[] = [];
const directories: string[] = [];
let priorSchemaEnvironment: string | undefined;

beforeAll(() => {
  priorSchemaEnvironment = process.env.OPENGENI_DB_SCHEMA;
  delete process.env.OPENGENI_DB_SCHEMA;
});
afterAll(async () => {
  if (priorSchemaEnvironment !== undefined) process.env.OPENGENI_DB_SCHEMA = priorSchemaEnvironment;
  for (const directory of directories) rmSync(directory, { recursive: true, force: true });
  for (const database of databases) await database.release();
}, 120_000);

function vector(dimensions: number, seed: number): string {
  const values = Array.from({ length: dimensions }, (_, index) =>
    Number(Math.sin(seed * 7.13 + index * 0.37 + 0.1).toFixed(5)),
  );
  return `[${values.join(",")}]`;
}

const rows = [
  ...Array.from({ length: 16 }, (_, index) => ["text-embedding-3-large", 3072, index + 1] as const),
  ...Array.from({ length: 6 }, (_, index) => ["text-embedding-3-small", 1536, index + 40] as const),
  ["text-embedding-3-small", 512, 60] as const,
  ["text-embedding-ada-002", 1536, 61] as const,
];
const eligible = rows.filter(
  ([model, dimensions]) => model !== "text-embedding-ada-002" && dimensions >= 1024,
).length;

async function insertRows(
  sql: postgres.Sql | postgres.TransactionSql,
  dataSchema: string,
  vectorSchema: string,
  selected: readonly (readonly [string, number, number])[],
) {
  for (const [model, dimensions, seed] of selected) {
    await sql.unsafe(`INSERT INTO ${dataSchema}.knowledge_entry_vectors (model, dimensions, embedding)
      VALUES ('${model}', ${dimensions}, '${vector(dimensions, seed)}'::${vectorSchema}.vector)`);
  }
}

type Layout = {
  name: string;
  /** Migration schema (embedded mode), or undefined for standalone. */
  schema: string | undefined;
  /** Where pgvector is when the projection migration runs. */
  initialVector: string;
  /** Where pgvector moves after the projection and before the index. */
  movedVector?: string;
  /** The path the runner keeps for ordinary files. */
  runnerPath: string;
};

const layouts: Layout[] = [
  {
    name: "embedded, pgvector in the data schema",
    schema: "og",
    initialVector: "og",
    runnerPath: "og, opengeni_private, public",
  },
  {
    name: "standalone, pgvector in public",
    schema: undefined,
    initialVector: "public",
    runnerPath: '"$user", public',
  },
  {
    name: 'embedded, pgvector moved to "Vector-Ext" after the projection',
    schema: "og",
    initialVector: "og",
    movedVector: '"Vector-Ext"',
    runnerPath: "og, opengeni_private, public",
  },
];

for (const layout of layouts) {
  test(`${layout.name}: the index builds through migrate() and the next file keeps the runner's path`, async () => {
    const database = await acquireBlankTestDatabase("knowledge-ann-index");
    if (!database) throw new Error("PostgreSQL test database unavailable");
    databases.push(database);
    const directory = mkdtempSync(join(tmpdir(), "opengeni-knowledge-ann-index-"));
    directories.push(directory);
    const dataSchema = layout.schema ?? "public";
    const sql = postgres(database.databaseUrl, { max: 1, onnotice: () => {} });
    try {
      await sql.unsafe(`CREATE SCHEMA IF NOT EXISTS ${dataSchema};
        CREATE EXTENSION vector SCHEMA ${layout.initialVector};
        CREATE TABLE ${dataSchema}.knowledge_entry_vectors (
          id serial PRIMARY KEY, model text NOT NULL, dimensions integer NOT NULL,
          embedding ${layout.initialVector}.vector NOT NULL);
        CREATE TABLE ${dataSchema}.memory_probe (id integer);
        INSERT INTO ${dataSchema}.memory_probe VALUES (1);
        CREATE FUNCTION ${dataSchema}.memory_probe_seen(p integer) RETURNS integer
        LANGUAGE plpgsql IMMUTABLE AS $f$
        BEGIN
          RAISE NOTICE 'memory_probe maintenance_work_mem=%', current_setting('maintenance_work_mem');
          RETURN p;
        END $f$;`);
      const run = () =>
        migrate(database.databaseUrl, layout.schema, { migrationsDirectory: directory });

      copyFileSync(join(shipped, PROJECTION), join(directory, PROJECTION));
      await run();
      // An extension moved (ALTER EXTENSION ... SET SCHEMA) after the projection ran:
      // the function's parsed body follows it, and the index statement's
      // unqualified halfvec needs the runner's appended path.
      const vectorSchema = layout.movedVector ?? layout.initialVector;
      if (layout.movedVector) {
        await sql.unsafe(`CREATE SCHEMA ${layout.movedVector};
          ALTER EXTENSION vector SET SCHEMA ${layout.movedVector};`);
      }
      await insertRows(sql, dataSchema, vectorSchema, rows.slice(0, 12));

      copyFileSync(join(shipped, INDEX), join(directory, INDEX));
      for (const [name, source] of Object.entries(extraSources)) {
        writeFileSync(join(directory, name), source);
      }
      // The probe index's expression reports the setting it was built under.
      const seen: string[] = [];
      const log = console.log;
      console.log = (...values: unknown[]) => {
        const message = (values[0] as { message?: unknown } | undefined)?.message;
        if (typeof message === "string" && message.startsWith("memory_probe")) seen.push(message);
        else log(...values);
      };
      try {
        await run();
      } finally {
        console.log = log;
      }
      expect(seen.length).toBeGreaterThan(0);
      expect(new Set(seen)).toEqual(new Set(["memory_probe maintenance_work_mem=77MB"]));

      const ledger = await sql.unsafe(
        `SELECT name FROM ${dataSchema}.schema_migrations ORDER BY name`,
      );
      expect(ledger.map((row) => row.name)).toEqual([
        PROJECTION,
        INDEX,
        NEXT,
        MEMORY_INDEX,
        MEMORY_NEXT,
      ]);
      const [path] = await sql.unsafe(`SELECT path FROM ${dataSchema}.path_seen`);
      expect(path!.path).toBe(layout.runnerPath);
      const [memory] = await sql.unsafe(`SELECT setting FROM ${dataSchema}.memory_seen`);
      expect(memory!.setting).not.toBe("77MB");

      const [index] = await sql.unsafe(`SELECT i.indisvalid AS valid, i.indisready AS ready,
          pg_get_indexdef(i.indexrelid) AS definition
        FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relname = 'knowledge_entry_vectors_ann' AND n.nspname = '${dataSchema}'`);
      expect([index!.valid, index!.ready]).toEqual([true, true]);
      expect(index!.definition).toContain("USING hnsw");
      expect(index!.definition).toContain("m='16'");
      expect(index!.definition).toContain("ef_construction='64'");

      // Inserts after the build, from a session whose path is pg_catalog only.
      await sql.begin(async (transaction) => {
        await transaction.unsafe("SET LOCAL search_path = pg_catalog");
        await insertRows(transaction, dataSchema, vectorSchema, rows.slice(12));
      });
      const [target] = rows.filter(([, , seed]) => seed === 42);
      const walked = await sql.begin(async (transaction) => {
        await transaction.unsafe(
          "SET LOCAL search_path = pg_catalog; SET LOCAL enable_seqscan = off; SET LOCAL enable_sort = off",
        );
        const order = `${dataSchema}.knowledge_ann_v1(model, dimensions, embedding)::${vectorSchema}.halfvec(1024)
          OPERATOR(${vectorSchema}.<=>)
          ${dataSchema}.knowledge_ann_v1('${target![0]}', ${target![1]},
            '${vector(target![1], target![2])}'::${vectorSchema}.vector)::${vectorSchema}.halfvec(1024)`;
        const query = `SELECT model, dimensions FROM ${dataSchema}.knowledge_entry_vectors
          ORDER BY ${order} LIMIT 100`;
        const plan = await transaction.unsafe(`EXPLAIN ${query}`);
        const found = await transaction.unsafe(query);
        return { plan: plan.map((line) => Object.values(line)[0]).join("\n"), found };
      });
      expect(walked.plan).toContain("knowledge_entry_vectors_ann");
      expect([walked.found[0]!.model, walked.found[0]!.dimensions]).toEqual([
        target![0],
        target![1],
      ]);
      expect(walked.found).toHaveLength(eligible);
    } finally {
      await sql.end();
    }
  }, 180_000);
}
