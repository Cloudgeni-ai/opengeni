import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { DBOS } from "@dbos-inc/dbos-sdk";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { assertRuntimeDatabasePosture, createDb, type DbClient } from "@opengeni/db";
import { provisionRoles } from "@opengeni/db/provision-roles";
import {
  createOrchestratorDbosClient,
  createOrchestratorDbosPool,
  ORCHESTRATOR_DBOS_APP_VERSION,
  ORCHESTRATOR_DBOS_APPLICATION,
  ORCHESTRATOR_DBOS_SCHEMA_VERSION,
  ORCHESTRATOR_DBOS_SERIALIZER,
  orchestratorDbosSchema,
} from "../src/testing";

// Migration 1896 creates DBOS Transact's system schema for the Postgres
// orchestrator's jobs (docs/postgres-orchestrator.md §2.3), migrated by the
// non-superuser owner into a dedicated schema and used by the restricted
// runtime role, which launches DBOS with its own migrations off.

const realDatabase = process.env.OPENGENI_REQUIRE_REAL_DB === "1";
let shared: RestrictedRuntimeTestDatabase | null = null;
let client: DbClient | null = null;
let dbos = "";

beforeAll(async () => {
  shared = await acquireRestrictedRuntimeTestDatabase("orchestrator-dbos", "og_jq");
  if (!shared) {
    if (realDatabase) throw new Error("Real PostgreSQL is required for migration 1896");
    return;
  }
  dbos = orchestratorDbosSchema(shared.schema);
  client = createDb(shared.appUrl, { max: 4, searchPath: shared.schema });
}, 600_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 180_000);

async function privileges(role: string) {
  const [row] = await shared!.admin<
    { usage: boolean; create: boolean; dml: boolean; execute: boolean }[]
  >`
    select has_schema_privilege(${role}, ${dbos}, 'USAGE') as usage,
      has_schema_privilege(${role}, ${dbos}, 'CREATE') as create,
      has_table_privilege(${role}, ${`${dbos}.workflow_status`}, 'SELECT, INSERT, UPDATE, DELETE') as dml,
      has_function_privilege(${role}, ${`${dbos}.send_message(text, json, text, text)`}, 'EXECUTE') as execute`;
  return row;
}

/** Columns, indexes, constraints, routines and triggers of `schema`, with its name normalised. */
async function catalog(schema: string): Promise<string[]> {
  const strip = (text: string) =>
    text.replaceAll(`"${schema}".`, "S.").replaceAll(`${schema}.`, "S.");
  const rows = await shared!.admin.unsafe<{ line: string }[]>(
    `select 'col ' || table_name || '.' || column_name || ' ' || data_type || ' '
        || coalesce(column_default, '') || ' ' || is_nullable as line
      from information_schema.columns where table_schema = $1
    union all select 'idx ' || indexdef from pg_indexes where schemaname = $1
    union all select 'con ' || conrelid::regclass::text || ' ' || pg_get_constraintdef(oid)
      from pg_constraint where connamespace = to_regnamespace($1)
    union all select 'fn ' || proname || ' ' || pg_get_function_identity_arguments(oid) || ' '
        || prosrc
      from pg_proc where pronamespace = to_regnamespace($1)
    union all select 'trg ' || tgname from pg_trigger t join pg_class c on c.oid = t.tgrelid
      where c.relnamespace = to_regnamespace($1) and not tgisinternal`,
    [schema],
  );
  return rows.map((row) => strip(row.line)).sort();
}

describe.skipIf(!realDatabase)("1896 orchestrator DBOS schema", () => {
  test("is a rolling migration pinned to DBOS 5.7.0's schema version", async () => {
    const source = await Bun.file(
      new URL("../../db/drizzle/1896_orchestrator_dbos.sql", import.meta.url),
    ).text();
    expect(source).toStartWith("-- deployment-mode: rolling");
    expect(source).toContain("@dbos-inc/dbos-sdk 5.7.0");
    expect(source).toContain(`VALUES (${ORCHESTRATOR_DBOS_SCHEMA_VERSION})`);
    // No NOTIFY trigger on any table (invariant 6: no NOTIFY in state-changing transactions).
    expect(source).not.toMatch(/pg_notify|CREATE TRIGGER/i);
  });

  test("creates the schema at version 136, owned by the migration owner", async () => {
    expect(dbos).toBe("og_jq_dbos");
    const versions = await shared!.admin.unsafe<{ version: number }[]>(
      `select version::int as version from ${dbos}.dbos_migrations`,
    );
    expect(Array.from(versions)).toEqual([{ version: ORCHESTRATOR_DBOS_SCHEMA_VERSION }]);
    const owners = await shared!.admin<{ owner: string }[]>`
      select distinct pg_get_userbyid(c.relowner) as owner
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = ${dbos}
      union
      select distinct pg_get_userbyid(p.proowner)
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = ${dbos}`;
    expect(Array.from(owners)).toEqual([{ owner: shared!.ownerRole }]);
  });

  test("the schema equals what DBOS's own migrations build (without NOTIFY triggers)", async () => {
    const reference = `${shared!.schema}_dbosref`;
    await shared!.admin.unsafe(`drop schema if exists ${reference} cascade`);
    DBOS.setConfig({
      name: "migration-reference",
      systemDatabaseUrl: shared!.adminUrl,
      systemDatabaseSchemaName: reference,
      useListenNotify: false,
      runAdminServer: false,
    } as never);
    await DBOS.launch();
    await DBOS.shutdown({ deregister: true });
    try {
      expect(await catalog(dbos)).toEqual(await catalog(reference));
    } finally {
      await shared!.admin.unsafe(`drop schema if exists ${reference} cascade`);
    }
  }, 120_000);

  test("the runtime role uses the schema without owning or creating anything; PUBLIC gets nothing", async () => {
    expect(await privileges("opengeni_app")).toEqual({
      usage: true,
      create: false,
      dml: true,
      execute: true,
    });
    expect(await privileges("public")).toEqual({
      usage: false,
      create: false,
      dml: false,
      execute: false,
    });
    await assertRuntimeDatabasePosture(client!.db, {
      rlsStrategy: "force",
      targetSchema: shared!.schema,
    });
  });

  test("role provisioning after the migration re-converges the runtime grants", async () => {
    await shared!.admin.unsafe(`
      REVOKE ALL ON SCHEMA ${dbos} FROM opengeni_app;
      REVOKE ALL ON ALL TABLES IN SCHEMA ${dbos} FROM opengeni_app;
      REVOKE ALL ON ALL FUNCTIONS IN SCHEMA ${dbos} FROM opengeni_app;
      GRANT CREATE ON SCHEMA ${dbos} TO opengeni_app;
    `);
    expect(await privileges("opengeni_app")).toEqual({
      usage: false,
      create: true,
      dml: false,
      execute: false,
    });
    const appPassword = new URL(shared!.appUrl).password;
    await provisionRoles(shared!.adminUrl, {
      targetSchema: shared!.schema,
      appRole: "opengeni_app",
      appPassword: decodeURIComponent(appPassword),
      rlsStrategy: "force",
    });
    expect(await privileges("opengeni_app")).toEqual({
      usage: true,
      create: false,
      dml: true,
      execute: true,
    });
  });

  test("DBOS launches on the runtime role with its migrations off and runs a queued workflow", async () => {
    const settings = { databaseUrl: shared!.appUrl, dbSchema: shared!.schema };
    const pool = createOrchestratorDbosPool(settings, 4);
    const sender = await createOrchestratorDbosClient({ settings, pool });
    const probe = DBOS.registerWorkflow(async (value: number) => value + 1, {
      name: "migrationProbe",
    });
    void probe;
    DBOS.setConfig({
      name: ORCHESTRATOR_DBOS_APPLICATION,
      systemDatabaseUrl: shared!.appUrl,
      systemDatabasePool: pool,
      systemDatabaseSchemaName: dbos,
      applicationVersion: ORCHESTRATOR_DBOS_APP_VERSION,
      executorID: `migration-probe-${process.pid}`,
      listenQueues: ["migration-probe"],
      runAdminServer: false,
      useListenNotify: false,
      runMigrations: false,
      serializer: ORCHESTRATOR_DBOS_SERIALIZER,
    } as never);
    try {
      await sender.registerQueue("migration-probe", { minPollingIntervalMs: 100 } as never);
      await DBOS.launch();
      const handle = await sender.enqueue(
        {
          queueName: "migration-probe",
          workflowName: "migrationProbe",
          workflowID: `probe-${crypto.randomUUID()}`,
          appVersion: ORCHESTRATOR_DBOS_APP_VERSION,
        } as never,
        41,
      );
      expect(await handle.getResult()).toBe(42);
      const [row] = await shared!.admin.unsafe<{ status: string; serialization: string }[]>(
        `select status, serialization from ${dbos}.workflow_status where workflow_uuid = $1`,
        [handle.workflowID],
      );
      expect(row).toEqual({ status: "SUCCESS", serialization: "opengeni_json" });
    } finally {
      await DBOS.shutdown({ deregister: true });
      await sender.destroy();
      await pool.end();
    }
  }, 120_000);
});
