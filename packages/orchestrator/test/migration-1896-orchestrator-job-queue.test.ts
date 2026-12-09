import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import {
  assertRuntimeDatabasePosture,
  createDb,
  ORCHESTRATOR_JOBS_SCHEMA_SQL,
  type DbClient,
} from "@opengeni/db";
import { createOrchestratorPgBoss } from "../src/jobs/index";
import {
  ORCHESTRATOR_JOB_QUEUE_NAMES,
  ORCHESTRATOR_JOBS_SCHEMA_VERSION,
  orchestratorJobsSchema,
} from "../src/testing";
import { provisionRoles } from "@opengeni/db/provision-roles";

// Migration 1896 creates pg-boss's schema for the Postgres orchestrator
// (docs/postgres-orchestrator.md §2.3), migrated by the non-superuser owner
// into a dedicated data schema and used by the restricted runtime role.

const realDatabase = process.env.OPENGENI_REQUIRE_REAL_DB === "1";
let shared: RestrictedRuntimeTestDatabase | null = null;
let client: DbClient | null = null;
let jobs = "";

beforeAll(async () => {
  shared = await acquireRestrictedRuntimeTestDatabase("orchestrator-job-queue", "og_jq");
  if (!shared) {
    if (realDatabase) throw new Error("Real PostgreSQL is required for migration 1896");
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

describe.skipIf(!realDatabase)("1896 orchestrator job queue", () => {
  const migration = () =>
    Bun.file(new URL("../../db/drizzle/1896_orchestrator_job_queue.sql", import.meta.url)).text();

  test("is a rolling, pinned pg-boss construction plan", async () => {
    const source = await migration();
    expect(source).toStartWith("-- deployment-mode: rolling");
    expect(source).toContain(`schema version ${ORCHESTRATOR_JOBS_SCHEMA_VERSION}`);
    expect(source).toContain("pg-boss 12.41.0");
    // The schema name has one definition: the migration holds it verbatim.
    expect(source).toContain(ORCHESTRATOR_JOBS_SCHEMA_SQL);
  });

  test("refuses, with a clear error, an install whose job queue schema another install already uses", async () => {
    const source = await migration();
    // A public install and one in schema opengeni both map to opengeni_jobs.
    const failure = await shared!.admin
      .begin(async (tx) => {
        const [row] = await tx<{ present: boolean }[]>`
          select to_regclass('opengeni_jobs.version') is not null as present`;
        if (!row!.present) await tx.unsafe(`set local search_path = public;\n${source}`);
        await tx.unsafe(`create schema if not exists opengeni;
          set local search_path = opengeni;\n${source}`);
      })
      .then(
        () => null,
        (error: unknown) => error as Error,
      );
    expect(failure?.message).toBe(
      "Opengeni job queue schema opengeni_jobs already belongs to another install in this database",
    );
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

  test("finished jobs are deleted after the queues' 7-day retention; nothing is archived", async () => {
    // The orchestrator's queues; pg-boss's own cron queue (__pgboss__send-it)
    // keeps pg-boss's defaults, with the same 7-day deletion.
    const [queueOptions] = await shared!.admin.unsafe<
      { deletion: number[]; retention: number[]; every: number[]; notify: boolean[] }[]
    >(
      `select array_agg(distinct deletion_seconds) filter (where name = any($1)) as deletion,
         array_agg(distinct retention_seconds) filter (where name = any($1)) as retention,
         array_agg(distinct deletion_seconds) as every,
         array_agg(distinct notify) as notify
       from ${jobs}.queue`,
      [[...ORCHESTRATOR_JOB_QUEUE_NAMES]],
    );
    // No queue NOTIFYs on insert: a notifying commit takes Postgres's
    // database-wide notify lock, so pg-boss polls instead.
    expect(queueOptions).toEqual({
      deletion: [604_800],
      retention: [2_592_000],
      every: [604_800],
      notify: [false],
    });
    // pg-boss 12 has no archive table: retention deletes the rows themselves.
    const [archive] = await shared!.admin.unsafe<{ archive: string | null }[]>(
      `select to_regclass('${jobs}.archive')::text as archive`,
    );
    expect(archive).toEqual({ archive: null });

    const boss = createOrchestratorPgBoss({
      db: client!.db,
      dbSchema: shared!.schema,
      role: "control",
    });
    boss.on("error", () => undefined);
    await boss.start();
    try {
      const queue = ORCHESTRATOR_JOB_QUEUE_NAMES[1]!;
      const recent = (await boss.send(queue, { probe: "recent" }))!;
      const old = (await boss.send(queue, { probe: "old" }))!;
      for (const job of await boss.fetch(queue, { batchSize: 2 })) {
        await boss.complete(queue, job.id);
      }
      // One finished just over the retention ago; the other just now.
      await shared!.admin.unsafe(
        `update ${jobs}.job set completed_on = now() - interval '7 days 1 minute' where id = $1`,
        [old],
      );
      // Due for maintenance now (the background supervisor may have claimed it already).
      await shared!.admin.unsafe(`update ${jobs}.queue set maintain_on = null where name = $1`, [
        queue,
      ]);
      await boss.supervise(queue);
      const remaining = await shared!.admin.unsafe<{ id: string }[]>(
        `select id from ${jobs}.job where name = $1 and id in ($2, $3)`,
        [queue, recent, old],
      );
      expect(remaining.map((row) => row.id)).toEqual([recent]);
    } finally {
      await boss.stop({ graceful: false, timeout: 5_000 });
    }
  });
});
