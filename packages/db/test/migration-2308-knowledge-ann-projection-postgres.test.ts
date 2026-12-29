import { afterAll, beforeAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import postgres from "postgres";
import { executeMigrationFile } from "../src/migrate";

// Migration 2308: knowledge_ann_v1, the projection the Knowledge HNSW index
// will be built on. Its body is a parsed SQL RETURN body, bound by OID when the
// function is created, so the index builds (PostgreSQL 17+ builds with
// search_path pg_catalog) and takes inserts from any session wherever pgvector
// is installed, and keeps doing so after pgvector moves to another schema.
const FILE = "2308_knowledge_ann_projection.sql";
const source = readFileSync(join(import.meta.dir, "../drizzle", FILE), "utf8");
// Built by the index migration when the shared template runs the full ledger.
const ANN_INDEX = "knowledge_entry_vectors_ann";
let shared: SharedTestDatabase;
let sql: postgres.Sql;

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("knowledge-ann-projection");
  if (!acquired) throw new Error("Knowledge projection verification requires PostgreSQL");
  shared = acquired;
  // Chunks without their entries: replica mode skips the foreign-key triggers,
  // and indexes are still maintained.
  sql = postgres(shared.adminUrl, {
    max: 1,
    onnotice: () => {},
    connection: { session_replication_role: "replica" },
  });
}, 900_000);
afterAll(async () => {
  await sql?.end();
  await shared?.release();
}, 180_000);

/** A deterministic, nonzero vector; `seed` picks its direction. */
function vector(dimensions: number, seed: number): number[] {
  return Array.from({ length: dimensions }, (_, index) =>
    Number(Math.sin(seed * 7.13 + index * 0.37 + 0.1).toFixed(5)),
  );
}

const literal = (values: number[]) => `[${values.join(",")}]`;

type Row = { model: string; dimensions: number; seed: number; eligible: boolean };
const rows: Row[] = [];
for (let seed = 1; seed <= 24; seed += 1) {
  rows.push({ model: "text-embedding-3-large", dimensions: 3072, seed, eligible: true });
}
for (let seed = 25; seed <= 32; seed += 1) {
  rows.push({ model: "text-embedding-3-small", dimensions: 1536, seed, eligible: true });
}
rows.push({ model: "text-embedding-3-small", dimensions: 512, seed: 33, eligible: false });
rows.push({ model: "text-embedding-ada-002", dimensions: 1536, seed: 34, eligible: false });
rows.push({ model: "text-embedding-3-large", dimensions: 1023, seed: 35, eligible: false });

async function dataSchema(): Promise<string> {
  const [row] = await sql<{ schema: string }[]>`SELECT current_schema() AS schema`;
  return row!.schema;
}

/** INSERT text that names every object, for a session with no search path. */
function insertStatement(schema: string, vectorSchema: string, row: Row, chunk: number) {
  return `INSERT INTO ${schema}.knowledge_entry_vectors
    (account_id, entry_id, revision_id, generation, chunk_index, model, dimensions, field,
     start_offset, end_offset, text, text_codec_version, embedding)
    VALUES ('${crypto.randomUUID()}', '${crypto.randomUUID()}', '${crypto.randomUUID()}', 1,
      ${chunk}, '${row.model}', ${row.dimensions}, 'content', 0, 1, 'x', 1,
      '${literal(vector(row.dimensions, row.seed))}'::${vectorSchema}.vector)`;
}

test("the function is owned like the Knowledge functions, inlinable, and not granted", async () => {
  const schema = await dataSchema();
  const [fn] = await sql<
    {
      owner: string;
      reader_owner: string;
      volatility: string;
      parallel: string;
      strict: boolean;
      config: string[] | null;
      parsed_body: boolean;
      public_execute: boolean;
      app_execute: boolean;
    }[]
  >`
    SELECT p.proowner::regrole::text AS owner,
      (SELECT r.proowner::regrole::text FROM pg_proc r
        WHERE r.proname = 'knowledge_entry_read' AND r.pronamespace = p.pronamespace
        LIMIT 1) AS reader_owner,
      p.provolatile AS volatility, p.proparallel AS parallel, p.proisstrict AS strict,
      p.proconfig AS config, p.prosqlbody IS NOT NULL AS parsed_body,
      EXISTS (SELECT 1 FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
        WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE') AS public_execute,
      has_function_privilege('opengeni_app', p.oid, 'EXECUTE') AS app_execute
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE p.proname = 'knowledge_ann_v1' AND n.nspname = ${schema}
  `;
  expect(fn).toEqual({
    owner: fn!.reader_owner,
    reader_owner: fn!.reader_owner,
    volatility: "i",
    parallel: "s",
    strict: false,
    config: null,
    parsed_body: true,
    public_execute: false,
    app_execute: false,
  });
}, 60_000);

test("the full ledger builds the HNSW index over the projection", async () => {
  const [index] = await sql<{ valid: boolean; definition: string }[]>`
    SELECT i.indisvalid AS valid, pg_get_indexdef(i.indexrelid) AS definition
    FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
    WHERE c.relname = ${ANN_INDEX}`;
  expect(index!.valid).toBe(true);
  expect(index!.definition).toContain("ON public.knowledge_entry_vectors USING hnsw");
  expect(index!.definition).toContain(
    "knowledge_ann_v1(model, dimensions, embedding))::halfvec(1024)",
  );
  expect(index!.definition).toContain("halfvec_cosine_ops) WITH (m='16', ef_construction='64')");
}, 60_000);

test("only text-embedding-3 rows of at least 1,024 dimensions are projected", async () => {
  for (const row of rows) {
    const [result] = await sql.unsafe(
      `SELECT knowledge_ann_v1($1, $2, $3::vector)::text AS projected`,
      [row.model, row.dimensions, literal(vector(row.dimensions, row.seed))],
    );
    if (!row.eligible) {
      expect(result!.projected).toBeNull();
      continue;
    }
    const prefix = vector(row.dimensions, row.seed).slice(0, 1024);
    const norm = Math.hypot(...prefix);
    const projected = JSON.parse(result!.projected as string) as number[];
    expect(projected).toHaveLength(1024);
    for (const [index, value] of projected.entries()) {
      // halfvec keeps about three significant digits.
      expect(Math.abs(value - prefix[index]! / norm)).toBeLessThan(2e-3);
    }
  }
  const [nullEmbedding] =
    await sql`SELECT knowledge_ann_v1('text-embedding-3-large', 3072, NULL) IS NULL AS projected_null`;
  expect(nullEmbedding!.projected_null).toBe(true);
}, 60_000);

async function installedVectorSchema(): Promise<string> {
  const [current] = await sql<{ quoted: string }[]>`
    SELECT quote_ident(n.nspname) AS quoted FROM pg_extension e
    JOIN pg_namespace n ON n.oid = e.extnamespace WHERE e.extname = 'vector'`;
  return current!.quoted;
}

async function functionOid(schema: string): Promise<string> {
  const [row] = await sql<{ oid: string }[]>`
    SELECT p.oid::text AS oid FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE p.proname = 'knowledge_ann_v1' AND n.nspname = ${schema}`;
  return row!.oid;
}

/** A new connection that sees nothing but pg_catalog, as an index build on PostgreSQL 17+. */
function catalogOnlyConnection() {
  return postgres(shared.adminUrl, {
    max: 1,
    onnotice: () => {},
    connection: { session_replication_role: "replica", search_path: "pg_catalog" },
  });
}

test("the HNSW index and its writes keep working after pgvector moves, without recreating the function", async () => {
  const schema = await dataSchema();
  expect(await installedVectorSchema()).toBe("public");
  const created = await functionOid(schema);

  await sql`TRUNCATE knowledge_entry_vectors`;
  for (const [chunk, row] of rows.slice(0, 8).entries()) {
    await sql.unsafe(insertStatement(schema, "public", row, chunk));
  }

  let inserted = 8;
  for (const layout of ["ext", '"Vector-Ext"', "public"]) {
    // The function and the index stay; only the extension moves.
    await sql.unsafe(`CREATE SCHEMA IF NOT EXISTS ${layout};
      ALTER EXTENSION vector SET SCHEMA ${layout};`);
    expect(await installedVectorSchema()).toBe(layout);
    expect(await functionOid(schema)).toBe(created);

    const fresh = catalogOnlyConnection();
    try {
      const [direct] = await fresh.unsafe(
        `SELECT ${schema}.knowledge_ann_v1('text-embedding-3-large', 3072,
          '${literal(vector(3072, 3))}'::${layout}.vector)::text AS projected`,
      );
      expect(JSON.parse(direct!.projected as string)).toHaveLength(1024);

      // Each insert evaluates the index expression under this session's path.
      const batch = rows.slice(inserted, inserted + 9);
      for (const [offset, row] of batch.entries()) {
        await fresh.unsafe(insertStatement(schema, layout, row, inserted + offset));
      }
      inserted += batch.length;

      // The planner inlines the index expression to match it to the query:
      // the plan names the index and shows the CASE, not a function call.
      const target = rows.find((row) => row.seed === 5)!;
      const order = `${schema}.knowledge_ann_v1(model, dimensions, embedding)::${layout}.halfvec(1024)
        OPERATOR(${layout}.<=>)
        ${schema}.knowledge_ann_v1('${target.model}', ${target.dimensions},
          '${literal(vector(target.dimensions, target.seed))}'::${layout}.vector)::${layout}.halfvec(1024)`;
      const walked = await fresh.begin(async (transaction) => {
        await transaction.unsafe("SET LOCAL enable_seqscan = off; SET LOCAL enable_sort = off");
        const plan = await transaction.unsafe(
          `EXPLAIN (VERBOSE, COSTS OFF) SELECT model FROM ${schema}.knowledge_entry_vectors
            ORDER BY ${order} LIMIT 100`,
        );
        const found = await transaction.unsafe(
          `SELECT model, dimensions FROM ${schema}.knowledge_entry_vectors ORDER BY ${order} LIMIT 100`,
        );
        return { plan: plan.map((line) => Object.values(line)[0]).join("\n"), found };
      });
      expect(walked.plan).toContain(ANN_INDEX);
      expect(walked.plan).toContain("CASE WHEN");
      expect(walked.plan).not.toContain("knowledge_ann_v1(");
      expect([walked.found[0]!.model, walked.found[0]!.dimensions]).toEqual([
        target.model,
        target.dimensions,
      ]);
      const written = rows.slice(0, inserted);
      expect(walked.found).toHaveLength(written.filter((row) => row.eligible).length);
    } finally {
      await fresh.end();
    }
  }
  expect(inserted).toBe(rows.length);
}, 180_000);

test("created on a database whose pgvector is in a quoted schema off the path", async () => {
  const schema = await dataSchema();
  await sql.unsafe(`DROP INDEX IF EXISTS ${schema}.${ANN_INDEX};
    DROP FUNCTION ${schema}.knowledge_ann_v1;
    CREATE SCHEMA IF NOT EXISTS "Vector-Ext";
    ALTER EXTENSION vector SET SCHEMA "Vector-Ext";`);
  try {
    await executeMigrationFile(sql, FILE, source);
    const [created] = await sql<{ signature: string; result: string }[]>`
      SELECT pg_get_function_identity_arguments(p.oid) AS signature,
        pg_get_function_result(p.oid) AS result
      FROM pg_proc p WHERE p.proname = 'knowledge_ann_v1'`;
    expect(created).toEqual({
      signature: 'p_model text, p_dimensions integer, p_embedding "Vector-Ext".vector',
      // PostgreSQL keeps no type modifier on a result; the index casts to 1,024.
      result: '"Vector-Ext".halfvec',
    });
    const fresh = catalogOnlyConnection();
    try {
      await fresh.unsafe(insertStatement(schema, '"Vector-Ext"', rows[0]!, 99));
      const [direct] = await fresh.unsafe(
        `SELECT ${schema}.knowledge_ann_v1('text-embedding-3-small', 512,
          '${literal(vector(512, 1))}'::"Vector-Ext".vector) IS NULL AS skipped`,
      );
      expect(direct!.skipped).toBe(true);
    } finally {
      await fresh.end();
    }
  } finally {
    await sql.unsafe(`ALTER EXTENSION vector SET SCHEMA public`);
  }
}, 180_000);
