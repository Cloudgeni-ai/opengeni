import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { copyFile, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acquireOwnerMigratedTestDatabase,
  type OwnerMigratedTestDatabase,
} from "@opengeni/testing/shared-pg";
import { sql } from "drizzle-orm";
import postgres from "postgres";
import { bootstrapWorkspace, createDb, type DbClient } from "../src";
import { rawRows, withRlsContext } from "../src/database";
import { migrate } from "../src/migrate";
import { provisionRoles } from "../src/provision-roles";

// 2088 backfilled audiences in its own transaction after NO FORCE ROW LEVEL
// SECURITY on seven tables, holding ACCESS EXCLUSIVE on scheduled_tasks and
// the artifact tables for the whole scan. A database that has not applied it
// runs 2092 in its place (SUPERSEDED_MIGRATIONS) and 2100 backfills in
// batches; a database that already ran it converges to the same end state.

const ORIGINAL = "2088_app_data_audience_and_server_grants.sql";
const REPLACEMENT = "2092_app_data_audience_schema.sql";
const BACKFILL = "2100_app_data_audience_backfill.sql";
const requireRealDatabase = process.env.OPENGENI_REQUIRE_REAL_DB === "1";
const subjectId = "user:app-data-audience-backfill";
const source = join(import.meta.dir, "../drizzle");
const SERVER_CODE_TOOL = { serverId: "opengeni", toolName: "app_server_run" };
const TABLES = [
  "site_data_collections",
  "site_sql_databases",
  "site_tool_data_sources",
  "site_tool_data_resets",
  "scheduled_tasks",
  "workspace_artifacts",
  "workspace_artifact_versions",
];
/** Table locks that never block a reader or an ordinary writer. */
const ROW_LEVEL_MODES = new Set(["AccessShareLock", "RowShareLock", "RowExclusiveLock"]);

type Scope = { accountId: string; workspaceId: string };
type Fixture = {
  owned: OwnerMigratedTestDatabase;
  client: DbClient;
  scope: Scope;
  /** Site ids by title. */
  sites: Record<string, string>;
};

const directories: string[] = [];
const fixtures: Fixture[] = [];
let original: Fixture | null = null;
let batched: Fixture | null = null;

/** The shipped chain up to `include`, as an earlier release shipped it. */
async function chain(include: (name: string) => boolean): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "opengeni-2100-"));
  directories.push(directory);
  for (const name of await readdir(source)) {
    if (name.endsWith(".sql") && include(name))
      await copyFile(join(source, name), join(directory, name));
  }
  return directory;
}

/** A database at the release before 2088, with the application role. */
async function fixture(label: string): Promise<Fixture | null> {
  const owned = await acquireOwnerMigratedTestDatabase(label);
  if (!owned) {
    if (requireRealDatabase) throw new Error("2100 PostgreSQL fixture is unavailable");
    return null;
  }
  await migrate(owned.ownerUrl, undefined, {
    migrationsDirectory: await chain((name) => name < ORIGINAL),
  });
  await provisionRoles(owned.adminUrl, { appPassword: owned.appPassword });
  const appUrl = new URL(owned.ownerUrl);
  appUrl.username = "opengeni_app";
  appUrl.password = owned.appPassword;
  const client = createDb(appUrl.toString(), { max: 4 });
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "app-data-audience-backfill-test",
    accountExternalId: crypto.randomUUID(),
    accountName: "Audience",
    workspaceExternalSource: "app-data-audience-backfill-test",
    workspaceExternalId: crypto.randomUUID(),
    workspaceName: "Audience",
    subjectId,
  });
  const made: Fixture = {
    owned,
    client,
    scope: { accountId: access.defaultAccountId!, workspaceId: access.defaultWorkspaceId! },
    sites: {},
  };
  fixtures.push(made);
  return made;
}

async function seedSite(
  f: Fixture,
  title: string,
  serverManifest?: Record<string, unknown>,
): Promise<string> {
  const id = crypto.randomUUID();
  const versionId = serverManifest ? crypto.randomUUID() : null;
  await f.owned.admin.begin(async (tx) => {
    // The site and its current version point at each other.
    await tx`set local session_replication_role = replica`;
    await tx`
      insert into workspace_artifacts
        (id, account_id, workspace_id, slug, title, current_version_id, created_by_subject_id,
         visibility)
      values (${id}, ${f.scope.accountId}, ${f.scope.workspaceId}, ${`s-${id.slice(0, 8)}`},
        ${title}, ${versionId}, ${subjectId}, 'workspace_shared')`;
    if (versionId)
      await tx`
        insert into workspace_artifact_versions
          (id, account_id, workspace_id, artifact_id, revision, content_key, content_sha256,
           size_bytes, operation_key, source_session_id, source_turn_id, source_attempt_id,
           source_execution_generation, created_by_subject_id, server_manifest)
        values (${versionId}, ${f.scope.accountId}, ${f.scope.workspaceId}, ${id}, 1,
          ${`blob-${id}`}, ${"a".repeat(64)}, 10, ${`op-${id}`}, ${crypto.randomUUID()},
          ${crypto.randomUUID()}, ${crypto.randomUUID()}, 1, ${subjectId},
          ${tx.json(serverManifest as never)})`;
  });
  f.sites[title] = id;
  return id;
}

async function seedCollection(f: Fixture, siteId: string, name: string): Promise<void> {
  await f.owned.admin`insert into site_data_collections
      (account_id, workspace_id, site_id, name, access_mode, created_by, updated_by)
    values (${f.scope.accountId}, ${f.scope.workspaceId}, ${siteId}, ${name}, 'shared_read',
      ${subjectId}, ${subjectId})`;
}

async function seedDatabase(f: Fixture, siteId: string): Promise<void> {
  await f.owned.admin`insert into site_sql_databases
      (account_id, workspace_id, site_id, enabled, created_by, updated_by)
    values (${f.scope.accountId}, ${f.scope.workspaceId}, ${siteId}, true, ${subjectId},
      ${subjectId})`;
}

async function seedMark(f: Fixture, siteId: string, target: string, connector: string) {
  await f.owned.admin`insert into site_tool_data_sources
      (account_id, workspace_id, site_id, target, connector, route, shared)
    values (${f.scope.accountId}, ${f.scope.workspaceId}, ${siteId}, ${target}, ${connector},
      ${connector}, ${connector !== "vault"})`;
}

async function seedSync(
  f: Fixture,
  name: string,
  action: Record<string, unknown>,
  deletedAgo: string | null,
  status: "active" | "paused" = deletedAgo === null ? "active" : "paused",
): Promise<void> {
  await f.owned.admin.begin(async (tx) => {
    await tx`select set_config('opengeni.initiating_human_subject_id', ${subjectId}, true)`;
    await tx`
      insert into scheduled_tasks
        (account_id, workspace_id, name, schedule, temporal_schedule_id, agent_config,
         execution_digest, visibility, owner_subject_id, created_by_kind, created_by_subject_id,
         overlap_policy, action, status, deleted_at)
      values (${f.scope.accountId}, ${f.scope.workspaceId}, ${name},
        ${tx.json({ type: "manual" })}, ${`t-${crypto.randomUUID()}`}, ${tx.json({})},
        ${"d".repeat(64)}, 'workspace_shared', null, 'subject', ${subjectId}, 'skip',
        ${tx.json({ kind: "app_sync", ...action } as never)},
        ${status},
        ${deletedAgo === null ? null : tx`now() - ${deletedAgo}::interval`})`;
  });
}

/** The same apps, data and syncs as the 2088 suite, on both paths. */
async function seedPreviousRelease(f: Fixture): Promise<void> {
  const site = await seedSite(f, "App");
  const otherSite = await seedSite(f, "Other app");
  const toolsSite = await seedSite(f, "Code with tools", {
    main: "index.js",
    files: [],
    egress: [],
    secrets: [],
    tools: ["linear/list_issues"],
    digest: "e".repeat(64),
  });
  const plainSite = await seedSite(f, "Plain code", {
    main: "index.js",
    files: [],
    egress: ["api.example.com"],
    secrets: [],
    digest: "f".repeat(64),
  });
  for (const name of ["marked", "synced", "deleted", "reset", "personal", "plain"])
    await seedCollection(f, site, name);
  for (const name of ["ran", "never-ran", "paused", "deleted-code"])
    await seedCollection(f, toolsSite, name);
  for (const name of ["plain-code", "plain-ran"]) await seedCollection(f, plainSite, name);
  for (const siteId of [site, otherSite, toolsSite, plainSite]) await seedDatabase(f, siteId);
  await seedMark(f, site, "collection:marked", "github");
  await seedSync(f, "synced", { mode: "shared", siteId: site, collection: "synced" }, null);
  await seedSync(
    f,
    "sql",
    { mode: "shared", siteId: site, target: { table: "issues", key: "id" } },
    null,
  );
  await seedSync(f, "deleted", { mode: "shared", siteId: site, collection: "deleted" }, "2 hours");
  await seedSync(f, "reset", { mode: "shared", siteId: site, collection: "reset" }, "2 hours");
  await f.owned.admin`insert into site_tool_data_resets
      (account_id, workspace_id, site_id, target, reset_at)
    values (${f.scope.accountId}, ${f.scope.workspaceId}, ${site}, 'collection:reset',
      now() - interval '1 hour')`;
  await seedSync(f, "personal", { mode: "personal", siteId: site, collection: "personal" }, null);
  const codeSync = (siteId: string, where: Record<string, unknown>) => ({
    mode: "shared",
    siteId,
    tool: SERVER_CODE_TOOL,
    arguments: { path: "/refresh" },
    ...where,
  });
  await seedSync(f, "ran", codeSync(toolsSite, { collection: "ran" }), null);
  await seedMark(f, toolsSite, "collection:ran", "linear");
  await seedSync(f, "never-ran", codeSync(toolsSite, { collection: "never-ran" }), null);
  await seedSync(
    f,
    "never-ran-sql",
    codeSync(toolsSite, { target: { table: "issues", key: "id" } }),
    null,
  );
  await seedSync(f, "deleted-code", codeSync(toolsSite, { collection: "deleted-code" }), "2 hours");
  await seedSync(f, "paused", codeSync(toolsSite, { collection: "paused" }), null, "paused");
  await seedSync(f, "plain-code", codeSync(plainSite, { collection: "plain-code" }), null);
  await seedSync(
    f,
    "plain-code-sql",
    codeSync(plainSite, { target: { table: "issues", key: "id" } }),
    null,
  );
  await seedSync(f, "plain-ran", codeSync(plainSite, { collection: "plain-ran" }), null);
  await seedMark(f, plainSite, "collection:plain-ran", "vault");
}

/** What 2088's own backfill made of seedPreviousRelease (the 2088 suite's expectations). */
const EXPECTED = {
  App: {
    collections: {
      marked: "members",
      synced: "members",
      deleted: "members",
      reset: null,
      personal: null,
      plain: null,
    },
    database: "members",
    markers: ["collection:deleted", "collection:marked", "collection:synced", "sql"],
  },
  "Other app": { collections: {}, database: null, markers: [] },
  "Code with tools": {
    collections: {
      ran: "members",
      "never-ran": "members",
      paused: "members",
      "deleted-code": null,
    },
    database: "members",
    markers: ["collection:never-ran", "collection:paused", "collection:ran", "sql"],
  },
  "Plain code": {
    collections: { "plain-code": null, "plain-ran": "members" },
    database: null,
    markers: ["collection:plain-ran"],
  },
};

async function collectionAudiences(f: Fixture, siteId: string) {
  const rows = await f.owned.admin<{ name: string; audience: string | null }[]>`
    select name, audience from site_data_collections where site_id = ${siteId}`;
  return Object.fromEntries(rows.map((row) => [row.name, row.audience]));
}

async function databaseAudience(f: Fixture, siteId: string): Promise<string | null> {
  const [row] = await f.owned.admin<{ audience: string | null }[]>`
    select audience from site_sql_databases where site_id = ${siteId}`;
  return row?.audience ?? null;
}

/** The targets the previous release holds to members, read as it reads them. */
async function previousReleaseMarkers(f: Fixture, siteId: string): Promise<string[]> {
  const rows = await withRlsContext(f.client.db, f.scope, async (tx) =>
    rawRows<{ target: string; connector: string; route: string }>(
      tx,
      sql`select target, connector, route from site_tool_data_sources
        where workspace_id = ${f.scope.workspaceId} and site_id = ${siteId}
        limit 2000`,
    ),
  );
  return rows
    .filter((row) => row.connector === "vault" && row.route === "members")
    .map((row) => row.target)
    .sort();
}

/** The previous release's mark (packages/db/src/site-tool-data.ts before audiences), verbatim. */
async function previousReleaseMark(f: Fixture, siteId: string, target: string) {
  await withRlsContext(f.client.db, f.scope, async (tx) => {
    await rawRows(
      tx,
      sql`insert into site_tool_data_sources
          (account_id, workspace_id, site_id, target, connector, route, shared)
        values (${f.scope.accountId}, ${f.scope.workspaceId}, ${siteId}, ${target},
          'github', 'github', true)
        on conflict (workspace_id, site_id, target, connector, route)
          do update set created_at = now(),
            shared = site_tool_data_sources.shared or excluded.shared`,
    );
  });
}

/** The previous release's reset, verbatim. */
async function previousReleaseReset(f: Fixture, siteId: string, target: string) {
  await withRlsContext(f.client.db, f.scope, async (tx) => {
    await rawRows(
      tx,
      sql`insert into site_tool_data_resets (account_id, workspace_id, site_id, target)
        values (${f.scope.accountId}, ${f.scope.workspaceId}, ${siteId}, ${target})
        on conflict (workspace_id, site_id, target) do update set reset_at = now()`,
    );
    await rawRows(
      tx,
      sql`delete from site_tool_data_sources
        where workspace_id = ${f.scope.workspaceId} and site_id = ${siteId} and target = ${target}
          and created_at <= now() - interval '1 minute'`,
    );
  });
}

/** Hold a row lock in another session until `release` is called. */
async function holdRowLock(
  f: Fixture,
  lock: (tx: postgres.TransactionSql) => Promise<unknown>,
): Promise<() => Promise<void>> {
  const holder = postgres(f.owned.adminUrl, { max: 1 });
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  let locked!: () => void;
  const isLocked = new Promise<void>((resolve) => (locked = resolve));
  const done = holder.begin(async (tx) => {
    await lock(tx);
    locked();
    await released;
  });
  await Promise.race([isLocked, done]);
  return async () => {
    release();
    await done;
    await holder.end();
  };
}

async function until<T>(read: () => Promise<T | null>, what: string): Promise<T> {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const value = await read();
    if (value !== null) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(25);
  }
}

function errorCode(error: unknown): string | undefined {
  let current = error as { code?: unknown; cause?: unknown } | undefined;
  while (current) {
    if (typeof current.code === "string") return current.code;
    current = current.cause as typeof current;
  }
  return undefined;
}

/** Run `read` as the application role, giving up on any lock wait after 500 ms. */
async function appReadWithin500ms(f: Fixture, statement: ReturnType<typeof sql>) {
  const started = performance.now();
  try {
    await withRlsContext(f.client.db, f.scope, async (tx) => {
      await rawRows(tx, sql`set local lock_timeout = '500ms'`);
      await rawRows(tx, statement);
    });
    return { ok: true as const, ms: performance.now() - started };
  } catch (error) {
    return { ok: false as const, code: errorCode(error), ms: performance.now() - started };
  }
}

const SCHEDULE_AND_ARTIFACT_READS = (f: Fixture) => [
  sql`select count(*) from scheduled_tasks where workspace_id = ${f.scope.workspaceId}`,
  sql`select id, title from workspace_artifacts where workspace_id = ${f.scope.workspaceId}`,
  sql`select id, server_manifest from workspace_artifact_versions
    where workspace_id = ${f.scope.workspaceId}`,
  sql`select name, audience from site_data_collections where workspace_id = ${f.scope.workspaceId}`,
];

async function ledger(f: Fixture): Promise<Set<string>> {
  const rows = await f.owned.admin<{ name: string }[]>`select name from schema_migrations`;
  return new Set(rows.map((row) => row.name));
}

async function backfillLeftovers(f: Fixture) {
  const [row] = await f.owned.admin<{ columns: number; policies: number }[]>`
    select
      (select count(*)::int from pg_attribute
        where attname = 'audience_backfill_pending' and not attisdropped and attnum > 0
          and attrelid in ('site_data_collections'::regclass, 'site_sql_databases'::regclass))
        as columns,
      (select count(*)::int from pg_policies
        where policyname like 'app\\_data\\_audience\\_backfill%')
        as policies`;
  return row!;
}

async function expectPreviousReleaseOutcome(f: Fixture) {
  for (const [title, expected] of Object.entries(EXPECTED)) {
    const siteId = f.sites[title]!;
    expect({ title, collections: await collectionAudiences(f, siteId) }).toEqual({
      title,
      collections: expected.collections,
    });
    expect({ title, database: await databaseAudience(f, siteId) }).toEqual({
      title,
      database: expected.database,
    });
    expect({ title, markers: await previousReleaseMarkers(f, siteId) }).toEqual({
      title,
      markers: expected.markers,
    });
  }
}

/** Everything 2088 or 2092 defines, as the catalog has it, with role names normalized. */
async function catalogSnapshot(f: Fixture) {
  const owner = f.owned.ownerRole;
  const tables = [...TABLES, "app_server_grants"];
  const normalize = (value: unknown) =>
    JSON.parse(JSON.stringify(value).replaceAll(owner, "OWNER")) as unknown;
  const admin = f.owned.admin;
  return normalize({
    columns: await admin`
      select c.relname, a.attname, pg_catalog.format_type(a.atttypid, a.atttypmod) as type,
        a.attnotnull, pg_catalog.pg_get_expr(d.adbin, d.adrelid) as default_value
      from pg_attribute a join pg_class c on c.oid = a.attrelid
      left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
      where c.relname = any(${tables}) and c.relnamespace = 'public'::regnamespace
        and a.attnum > 0 and not a.attisdropped
      order by c.relname, a.attname`,
    constraints: await admin`
      select c.relname, k.conname, pg_catalog.pg_get_constraintdef(k.oid) as definition,
        k.convalidated
      from pg_constraint k join pg_class c on c.oid = k.conrelid
      where c.relname = any(${tables}) and c.relnamespace = 'public'::regnamespace
      order by c.relname, k.conname`,
    indexes: await admin`
      select tablename, indexname, indexdef from pg_indexes
      where schemaname = 'public' and tablename = any(${tables})
      order by tablename, indexname`,
    triggers: await admin`
      select c.relname, t.tgname, pg_catalog.pg_get_triggerdef(t.oid) as definition, t.tgenabled
      from pg_trigger t join pg_class c on c.oid = t.tgrelid
      where c.relname = any(${tables}) and c.relnamespace = 'public'::regnamespace
        and not t.tgisinternal
      order by c.relname, t.tgname`,
    policies: await admin`
      select tablename, policyname, permissive, roles::text, cmd, qual, with_check
      from pg_policies where schemaname = 'public' and tablename = any(${tables})
      order by tablename, policyname`,
    security: await admin`
      select relname, relrowsecurity, relforcerowsecurity, relacl::text
      from pg_class where relname = any(${tables}) and relnamespace = 'public'::regnamespace
      order by relname`,
    functions: await admin`
      select p.proname, pg_catalog.pg_get_functiondef(p.oid) as definition, p.proconfig::text,
        p.prosecdef, p.proacl::text
      from pg_proc p
      where p.pronamespace = 'public'::regnamespace
        and (p.proname like 'app\\_data\\_%' or p.proname like 'app\\_server\\_%')
      order by p.proname`,
  });
}

beforeAll(async () => {
  original = await fixture("audience-original");
  batched = await fixture("audience-batched");
}, 900_000);

afterAll(async () => {
  for (const f of fixtures) {
    await f.client.close();
    await f.owned.release();
  }
  for (const directory of directories) await rm(directory, { recursive: true, force: true });
}, 180_000);

describe("a database that already ran the original 2088", () => {
  test("the original held ACCESS EXCLUSIVE on schedules and artifacts while it backfilled", async () => {
    const f = original;
    if (!f) return;
    await seedPreviousRelease(f);
    // Restricted by its mark, then widened on purpose under this release.
    const later = await seedSite(f, "Changed later");
    await seedCollection(f, later, "widened");
    await seedMark(f, later, "collection:widened", "github");
    await seedCollection(f, later, "failed-save");

    // A transaction holding the workspace row keeps 2088's backfill waiting
    // where it adds a members marker (its foreign key check), after its DDL
    // (a row lock on a table it alters would stop it before the backfill).
    // The runner's last attempt waits up to 5 s, its earlier ones 300 ms, all
    // holding what they took before the wait.
    const release = await holdRowLock(f, async (tx) => {
      await tx`select 1 from workspaces where id = ${f.scope.workspaceId} for update`;
    });
    const migrating = migrate(f.owned.ownerUrl, undefined, {
      migrationsDirectory: await chain((name) => name <= ORIGINAL),
    });
    try {
      // Until one wait outlasts the short attempts: the last attempt's.
      const holder = await until(async () => {
        const [row] = await f.owned.admin<{ pid: number }[]>`
          select a.pid from pg_locks l join pg_stat_activity a on a.pid = l.pid
          where l.relation = 'scheduled_tasks'::regclass and l.mode = 'AccessExclusiveLock'
            and l.granted and a.wait_event_type = 'Lock'
            and a.xact_start < now() - interval '600 milliseconds'`;
        return row ?? null;
      }, "2088 to hold scheduled_tasks while it waits");
      const held = await f.owned.admin<{ relname: string }[]>`
        select c.relname from pg_locks l join pg_class c on c.oid = l.relation
        where l.pid = ${holder.pid} and l.mode = 'AccessExclusiveLock' and l.granted
          and c.relname = any(${TABLES})
        order by c.relname`;
      expect(held.map((row) => row.relname)).toEqual([...TABLES].sort());
      for (const statement of SCHEDULE_AND_ARTIFACT_READS(f).slice(0, 3)) {
        const read = await appReadWithin500ms(f, statement);
        expect(read).toMatchObject({ ok: false, code: "55P03" });
      }
    } finally {
      await release();
    }
    await migrating;
    expect((await ledger(f)).has(ORIGINAL)).toBe(true);
    expect((await ledger(f)).has(REPLACEMENT)).toBe(false);
    await expectPreviousReleaseOutcome(f);
    expect((await collectionAudiences(f, later)).widened).toBe("members");
  }, 900_000);

  test("the replacement chain changes nothing it settled and nothing changed since", async () => {
    const f = original;
    if (!f) return;
    const later = f.sites["Changed later"]!;
    // This release: a manager widens a restricted target, and a shared sync
    // save that failed was compensated (soft-deleted, no reset) over a
    // never-set target. Rerunning 2088's rule would narrow both.
    await withRlsContext(f.client.db, f.scope, async (tx) => {
      await rawRows(
        tx,
        sql`update site_data_collections set audience = 'app'
          where workspace_id = ${f.scope.workspaceId} and site_id = ${later}
            and name = 'widened'`,
      );
    });
    await seedSync(
      f,
      "failed-save",
      { mode: "shared", siteId: later, collection: "failed-save" },
      "0 seconds",
    );

    await migrate(f.owned.ownerUrl, undefined, { migrationsDirectory: source });
    const applied = await ledger(f);
    for (let ordinal = 2092; ordinal <= 2108; ordinal += 1)
      expect([...applied].some((name) => name.startsWith(`${ordinal}_`))).toBe(true);
    expect(await collectionAudiences(f, later)).toEqual({ widened: "app", "failed-save": null });
    expect(await previousReleaseMarkers(f, later)).toEqual([]);
    await expectPreviousReleaseOutcome(f);
    expect(await backfillLeftovers(f)).toEqual({ columns: 0, policies: 0 });
  }, 900_000);
});

describe("a database that had not run 2088", () => {
  let many = "";
  let lockedRow = "";

  test("2092 runs in 2088's place and the backfill takes only row locks, so schedules and artifacts stay readable", async () => {
    const f = batched;
    if (!f) return;
    await seedPreviousRelease(f);
    many = await seedSite(f, "Many");
    // More than one batch of never-set collections.
    await f.owned.admin`insert into site_data_collections
        (account_id, workspace_id, site_id, name, access_mode, created_by, updated_by)
      select ${f.scope.accountId}, ${f.scope.workspaceId}, ${many},
        'bulk-' || lpad(n::text, 4, '0'), 'shared_read', ${subjectId}, ${subjectId}
      from generate_series(1, 600) n`;
    // The schema step and the owner-only policies, in 2088's place.
    await migrate(f.owned.ownerUrl, undefined, {
      migrationsDirectory: await chain((name) => name < BACKFILL),
    });
    const beforeBackfill = await ledger(f);
    expect(beforeBackfill.has(ORIGINAL)).toBe(true);
    expect(beforeBackfill.has(REPLACEMENT)).toBe(true);
    // 2088's own body never ran: every existing row waits for the batches.
    const [flagged] = await f.owned.admin<{ pending: number; set: number }[]>`
      select count(*) filter (where audience_backfill_pending)::int as pending,
        count(audience)::int as set
      from site_data_collections`;
    expect(flagged).toEqual({ pending: 612, set: 0 });

    // The row the second batch reaches last stays locked by a transaction.
    const [last] = await f.owned.admin<{ id: string }[]>`
      select id from site_data_collections
      order by workspace_id desc, site_id desc, name desc limit 1`;
    lockedRow = last!.id;
    const release = await holdRowLock(f, async (tx) => {
      await tx`select 1 from site_data_collections where id = ${lockedRow} for update`;
    });
    let failure: unknown = null;
    try {
      const migrating = migrate(f.owned.ownerUrl, undefined, {
        migrationsDirectory: source,
      }).catch((error: unknown) => {
        failure = error;
      });
      const waiting = await until(async () => {
        const [row] = await f.owned.admin<{ pid: number }[]>`
          select pid from pg_stat_activity
          where wait_event_type = 'Lock' and pid <> pg_backend_pid()
            and query like '%collection\\_batch%'`;
        return row ?? null;
      }, "the second batch to wait on the locked row");
      // The first batch committed; the second waits holding only row locks.
      const [progress] = await f.owned.admin<{ settled: number; pending: number }[]>`
        select count(*) filter (where not audience_backfill_pending)::int as settled,
          count(*) filter (where audience_backfill_pending)::int as pending
        from site_data_collections`;
      expect(progress).toEqual({ settled: 500, pending: 112 });
      // Table locks only; the waiter's tuple lock on the held row is row-level.
      const locks = await f.owned.admin<{ relname: string; mode: string }[]>`
        select c.relname, l.mode from pg_locks l join pg_class c on c.oid = l.relation
        where l.pid = ${waiting.pid} and l.locktype = 'relation'
          and c.relname = any(${TABLES})`;
      expect(locks.length).toBeGreaterThan(0);
      for (const lock of locks)
        expect({ ...lock, rowLevel: ROW_LEVEL_MODES.has(lock.mode) }).toEqual({
          ...lock,
          rowLevel: true,
        });
      for (const statement of SCHEDULE_AND_ARTIFACT_READS(f)) {
        const read = await appReadWithin500ms(f, statement);
        expect(read.ok).toBe(true);
      }
      // The schema step ran under 2088's name; 2088's own body never did.
      const applied = await ledger(f);
      expect(applied.has(ORIGINAL)).toBe(true);
      expect(applied.has("2099_app_data_audience_backfill_artifact_versions_policy.sql")).toBe(
        true,
      );
      expect(applied.has(BACKFILL)).toBe(false);
      // Nobody gives way: the batch times out after its 5 s lock wait and the
      // deploy stops there, its committed batches kept.
      await migrating;
    } finally {
      await release();
    }
    expect(errorCode(failure)).toBe("55P03");
    expect((await ledger(f)).has(BACKFILL)).toBe(false);
    const [after] = await f.owned.admin<{ settled: number; pending: number }[]>`
      select count(*) filter (where not audience_backfill_pending)::int as settled,
        count(*) filter (where audience_backfill_pending)::int as pending
      from site_data_collections`;
    expect(after).toEqual({ settled: 500, pending: 112 });
    const [databases] = await f.owned.admin<{ pending: number }[]>`
      select count(*) filter (where audience_backfill_pending)::int as pending
      from site_sql_databases`;
    expect(databases!.pending).toBe(0);
  }, 900_000);

  test("while interrupted the previous release's marks, markers and resets behave as under 2088; the restart converges", async () => {
    const f = batched;
    if (!f || !many) return;
    const pick = async (pending: boolean) => {
      const [row] = await f.owned.admin<{ name: string }[]>`
        select name from site_data_collections
        where site_id = ${many} and audience is null and id <> ${lockedRow}
          and audience_backfill_pending = ${pending}
        order by name limit 1`;
      return row!.name;
    };
    const unsettled = await pick(true);
    const settled = await pick(false);
    // The previous release marks an unsettled target before storing
    // shared-account data: the trigger narrows and marks it at once.
    await previousReleaseMark(f, many, `collection:${unsettled}`);
    expect((await collectionAudiences(f, many))[unsettled]).toBe("members");
    expect(await previousReleaseMarkers(f, many)).toEqual([`collection:${unsettled}`]);
    // Its reset long after lifts the mark but not the members marker.
    await f.owned.admin`update site_tool_data_sources set created_at = now() - interval '2 hours'
      where site_id = ${many}`;
    await previousReleaseReset(f, many, `collection:${unsettled}`);
    expect(await previousReleaseMarkers(f, many)).toEqual([`collection:${unsettled}`]);
    // It saves a shared sync into a target its batch already settled.
    await seedSync(f, "late", { mode: "shared", siteId: many, collection: settled }, null);
    expect((await collectionAudiences(f, many))[settled]).toBe(null);

    await migrate(f.owned.ownerUrl, undefined, { migrationsDirectory: source });
    const audiences = await collectionAudiences(f, many);
    expect(audiences[unsettled]).toBe("members");
    expect(audiences[settled]).toBe("members");
    expect(Object.values(audiences).filter((audience) => audience !== null).length).toBe(2);
    expect(await previousReleaseMarkers(f, many)).toEqual(
      [`collection:${unsettled}`, `collection:${settled}`].sort(),
    );
    await expectPreviousReleaseOutcome(f);
    expect(await backfillLeftovers(f)).toEqual({ columns: 0, policies: 0 });
    expect((await ledger(f)).has(BACKFILL)).toBe(true);
  }, 900_000);
});

describe("both paths", () => {
  test("end in the same schema", async () => {
    if (!original || !batched) return;
    expect(await catalogSnapshot(batched)).toEqual(await catalogSnapshot(original));
  });
});
