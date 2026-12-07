import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { createDb, type DbClient } from "../src";
import {
  createOrchestratorPgBoss,
  ORCHESTRATOR_JOB_QUEUE_NAMES,
  ORCHESTRATOR_JOBS_SCHEMA_VERSION,
  orchestratorJobsSchema,
} from "../src/orchestrator-jobs";
import { provisionRoles } from "../src/provision-roles";
import { assertRuntimeDatabasePosture } from "../src/runtime-posture";

// Migration 1874 creates pg-boss's schema for the Postgres orchestrator
// (docs/postgres-orchestrator.md §2.3), migrated by the non-superuser owner
// into a dedicated data schema and used by the restricted runtime role.

const realDatabase = process.env.OPENGENI_REQUIRE_REAL_DB === "1";
let shared: RestrictedRuntimeTestDatabase | null = null;
let client: DbClient | null = null;
let jobs = "";

beforeAll(async () => {
  shared = await acquireRestrictedRuntimeTestDatabase("orchestrator-job-queue", "og_jq");
  if (!shared) {
    if (realDatabase) throw new Error("Real PostgreSQL is required for migration 1874");
    return;
  }
  jobs = orchestratorJobsSchema(shared.schema);
  client = createDb(shared.appUrl, { max: 4, searchPath: shared.schema });
}, 600_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 180_000);

async function privileges(role: string) {
  const [row] = await shared!.admin<
    {
      usage: boolean;
      create: boolean;
      dml: boolean;
      execute: boolean;
    }[]
  >`
    select has_schema_privilege(${role}, ${jobs}, 'USAGE') as usage,
      has_schema_privilege(${role}, ${jobs}, 'CREATE') as create,
      has_table_privilege(${role}, ${`${jobs}.job`}, 'SELECT, INSERT, UPDATE, DELETE') as dml,
      has_function_privilege(${role}, ${`${jobs}.job_now()`}, 'EXECUTE') as execute`;
  return row;
}

describe.skipIf(!realDatabase)("1874 orchestrator job queue", () => {
  test("is a rolling, pinned pg-boss construction plan", async () => {
    const source = await Bun.file(
      new URL("../drizzle/1874_orchestrator_job_queue.sql", import.meta.url),
    ).text();
    expect(source).toStartWith("-- deployment-mode: rolling");
    expect(source).toContain(`schema version ${ORCHESTRATOR_JOBS_SCHEMA_VERSION}`);
    expect(source).toContain("pg-boss 12.41.0");
  });

  test("creates schema version 48 and the four exclusive queues, owned by the migration owner", async () => {
    expect(jobs).toBe("og_jq_jobs");
    const [version] = await shared!.admin.unsafe<{ version: number }[]>(
      `select version from ${jobs}.version`,
    );
    expect(version).toEqual({ version: ORCHESTRATOR_JOBS_SCHEMA_VERSION });
    const queues = await shared!.admin.unsafe<
      { name: string; policy: string; partition: boolean }[]
    >(`select name, policy, partition from ${jobs}.queue order by name`);
    expect(Array.from(queues)).toEqual(
      [...ORCHESTRATOR_JOB_QUEUE_NAMES]
        .sort()
        .map((name) => ({ name, policy: "exclusive", partition: false })),
    );
    const owners = await shared!.admin<{ owner: string }[]>`
      select distinct pg_get_userbyid(c.relowner) as owner
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = ${jobs}
      union
      select distinct pg_get_userbyid(p.proowner)
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = ${jobs}`;
    expect(Array.from(owners)).toEqual([{ owner: shared!.ownerRole }]);
  });

  test("the runtime role uses the queue without owning or creating anything; PUBLIC gets nothing", async () => {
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
      REVOKE ALL ON SCHEMA ${jobs} FROM opengeni_app;
      REVOKE ALL ON ALL TABLES IN SCHEMA ${jobs} FROM opengeni_app;
      REVOKE ALL ON ALL FUNCTIONS IN SCHEMA ${jobs} FROM opengeni_app;
      GRANT CREATE ON SCHEMA ${jobs} TO opengeni_app;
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

  test("pg-boss runs on the runtime role with migrate off", async () => {
    const boss = createOrchestratorPgBoss({
      db: client!.db,
      dbSchema: shared!.schema,
      role: "control",
    });
    boss.on("error", () => undefined);
    await boss.start();
    try {
      const queue = ORCHESTRATOR_JOB_QUEUE_NAMES[0]!;
      const id = await boss.send(queue, { probe: true }, { singletonKey: "probe" });
      expect(id).toBeString();
      // The exclusive policy keeps one queued or active job per singleton key.
      expect(await boss.send(queue, { probe: true }, { singletonKey: "probe" })).toBeNull();
      const [job] = await boss.fetch(queue);
      expect(job?.id).toBe(id!);
      await boss.complete(queue, job!.id, { done: true });
      const [row] = await shared!.admin.unsafe<{ state: string }[]>(
        `select state from ${jobs}.job where id = $1`,
        [id!],
      );
      expect(row).toEqual({ state: "completed" });
    } finally {
      await boss.stop({ graceful: false, timeout: 5_000 });
    }
  });
});
