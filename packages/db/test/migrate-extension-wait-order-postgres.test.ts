import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireBlankTestDatabase } from "@opengeni/testing/shared-pg";
import postgres from "postgres";
import {
  migrate,
  planMigrations,
  type MigrationPhaseResult,
  type MigrationPlan,
} from "../src/migrate";
import type { MigrationPhase } from "../src/migration-phases";

// Files that wait for an extension (`-- opengeni:requires-extension`) when the
// installed version is too old: the plan and the runner leave them out of the
// same phases, and an upgrade later in the same run never applies a guarded
// file ahead of an earlier one that waits. pg_trgm stands in for pgvector: its
// 1.5 can be installed and upgraded to 1.6 in place, as 0.7 to 0.8 can.
const schema = "waits";

async function withDatabase(
  label: string,
  files: Record<string, string>,
  body: (input: {
    sql: postgres.Sql;
    run: (phase?: MigrationPhase) => Promise<MigrationPhaseResult>;
    plan: () => Promise<MigrationPlan>;
  }) => Promise<void>,
) {
  const directory = mkdtempSync(join(tmpdir(), `opengeni-migrate-${label}-`));
  for (const [name, source] of Object.entries(files)) writeFileSync(join(directory, name), source);
  const blank = await acquireBlankTestDatabase(label);
  if (!blank) throw new Error("PostgreSQL test database unavailable");
  const sql = postgres(blank.databaseUrl, { max: 1, onnotice: () => {} });
  try {
    await sql.unsafe(`CREATE SCHEMA "${schema}";
      CREATE TABLE "${schema}".items (id int, name text);
      DROP EXTENSION IF EXISTS pg_trgm;`);
    await body({
      sql,
      run: async (phase) => {
        let result: MigrationPhaseResult | undefined;
        await migrate(blank.databaseUrl, schema, {
          migrationsDirectory: directory,
          ...(phase ? { phase } : {}),
          onPhaseComplete: (value) => {
            result = value;
          },
        });
        return result!;
      },
      plan: () => planMigrations(blank.databaseUrl, schema, directory),
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
    await sql.end();
    await blank.release();
  }
}

async function trgmVersion(sql: postgres.Sql): Promise<string | null> {
  const [row] = await sql`SELECT extversion FROM pg_extension WHERE extname = 'pg_trgm'`;
  return (row?.extversion as string | undefined) ?? null;
}

const GUARDED = "0001_guarded.sql";
const PRE_INDEX = "0002_pre_index.sql";
const TAIL = "0003_tail.sql";

test("with an older extension installed, each phase applies what the plan listed", async () => {
  await withDatabase(
    "migrate-wait-phases",
    {
      // Not pre-release eligible: counted in the partition, it would push the
      // index behind it into the maintenance phase.
      [GUARDED]: `-- deployment-mode: rolling
-- opengeni:requires-extension pg_trgm>=1.6
CREATE TABLE guarded_table (id int);
`,
      [PRE_INDEX]: `-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
-- opengeni:pre-release
CREATE INDEX CONCURRENTLY IF NOT EXISTS items_id_idx ON items (id);
`,
      [TAIL]: "-- deployment-mode: rolling\nCREATE TABLE tail_table (id int);\n",
    },
    async ({ sql, run, plan }) => {
      await sql`CREATE EXTENSION pg_trgm VERSION '1.5' SCHEMA public`;
      const before = await plan();
      expect(before.waitingForExtension).toEqual([GUARDED]);
      expect(before.pending.map((file) => file.name)).toEqual([PRE_INDEX, TAIL]);
      expect(before.phases).toEqual({ pre: [PRE_INDEX], maintenance: [TAIL], post: [] });

      for (const phase of ["pre", "maintenance", "post"] as const) {
        const receipt = await run(phase);
        expect([phase, receipt.applied]).toEqual([phase, before.phases[phase]]);
        expect(receipt.waitingForExtension).toEqual([GUARDED]);
        expect(receipt.remaining).not.toContain(GUARDED);
      }

      await sql`ALTER EXTENSION pg_trgm UPDATE`;
      const after = await plan();
      expect("waitingForExtension" in after).toBe(false);
      expect(after.phases).toEqual({ pre: [], maintenance: [GUARDED], post: [] });
      const upgraded = await run("maintenance");
      expect(upgraded.applied).toEqual([GUARDED]);
      expect("waitingForExtension" in upgraded).toBe(false);
    },
  );
}, 180_000);

const INSTALL_OLD = "0000_install_old.sql";
const PROJECTION = "0001_projection.sql";
const UPGRADE = "0002_upgrade.sql";
const DEPENDENT = "0003_dependent_index.sql";
const sequence = {
  [PROJECTION]: `-- deployment-mode: rolling
-- opengeni:requires-extension pg_trgm>=1.6
CREATE FUNCTION trgm_projection(p_name text) RETURNS text
  LANGUAGE sql IMMUTABLE PARALLEL SAFE RETURN lower(p_name);
`,
  [UPGRADE]: "-- deployment-mode: rolling\nALTER EXTENSION pg_trgm UPDATE;\n",
  [DEPENDENT]: `-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
-- opengeni:requires-extension pg_trgm>=1.6
CREATE INDEX CONCURRENTLY IF NOT EXISTS items_projection_idx ON items (trgm_projection(name));
`,
};

for (const start of ["installed too old", "installed old by an earlier file"] as const) {
  test(`an upgrade mid-run does not apply a guarded file ahead of one that waits (${start})`, async () => {
    const files: Record<string, string> =
      start === "installed too old"
        ? sequence
        : {
            [INSTALL_OLD]:
              "-- deployment-mode: rolling\nCREATE EXTENSION pg_trgm VERSION '1.5' SCHEMA public;\n",
            ...sequence,
          };
    await withDatabase("migrate-wait-sequence", files, async ({ sql, run, plan }) => {
      if (start === "installed too old") {
        await sql`CREATE EXTENSION pg_trgm VERSION '1.5' SCHEMA public`;
        const before = await plan();
        expect(before.waitingForExtension).toEqual([PROJECTION, DEPENDENT]);
        expect(before.pending.map((file) => file.name)).toEqual([UPGRADE]);
      }

      const first = await run();
      expect(first.applied).toEqual(
        start === "installed too old" ? [UPGRADE] : [INSTALL_OLD, UPGRADE],
      );
      expect(first.waitingForExtension).toEqual([PROJECTION, DEPENDENT]);
      expect(first.remaining).toEqual([]);
      expect(await trgmVersion(sql)).toBe("1.6");
      const [absent] = await sql.unsafe(`SELECT
        to_regprocedure('"${schema}".trgm_projection(text)') IS NULL AS function_absent,
        to_regclass('"${schema}".items_projection_idx') IS NULL AS index_absent`);
      expect([absent!.function_absent, absent!.index_absent]).toEqual([true, true]);

      const second = await run();
      expect(second.applied).toEqual([PROJECTION, DEPENDENT]);
      expect("waitingForExtension" in second).toBe(false);
      const [index] = await sql.unsafe(`SELECT i.indisvalid AS valid
        FROM pg_index i WHERE i.indexrelid = '"${schema}".items_projection_idx'::regclass`);
      expect(index?.valid).toBe(true);
    });
  }, 180_000);
}
