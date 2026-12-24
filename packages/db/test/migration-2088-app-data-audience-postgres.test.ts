import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { copyFile, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acquireOwnerMigratedTestDatabase,
  type OwnerMigratedTestDatabase,
} from "@opengeni/testing/shared-pg";
import { sql } from "drizzle-orm";
import { bootstrapWorkspace, createDb, type DbClient } from "../src";
import { rawRows, withRlsContext } from "../src/database";
import { migrate } from "../src/migrate";
import { provisionRoles } from "../src/provision-roles";

const MIGRATION = "2088_app_data_audience_and_server_grants.sql";
const requireRealDatabase = process.env.OPENGENI_REQUIRE_REAL_DB === "1";
const subjectId = "user:app-data-audience";

let owned: OwnerMigratedTestDatabase | null = null;
let client: DbClient | null = null;
let before: string | null = null;

type Scope = { accountId: string; workspaceId: string };
let scope: Scope;
let site: string;
let otherSite: string;
/** An app whose current server code reaches shared accounts, and one whose code doesn't. */
let toolsSite: string;
let plainSite: string;

const SERVER_CODE_TOOL = { serverId: "opengeni", toolName: "app_server_run" };

beforeAll(async () => {
  owned = await acquireOwnerMigratedTestDatabase("app-data-audience");
  if (!owned) {
    if (requireRealDatabase) throw new Error("2088 PostgreSQL fixture is unavailable");
    return;
  }
  const source = join(import.meta.dir, "../drizzle");
  before = await mkdtemp(join(tmpdir(), "opengeni-before-2088-"));
  for (const name of await readdir(source)) {
    if (name.endsWith(".sql") && name < MIGRATION)
      await copyFile(join(source, name), join(before, name));
  }
  // The NOSUPERUSER NOBYPASSRLS owner, exactly like production.
  await migrate(owned.ownerUrl, undefined, { migrationsDirectory: before });
  await provisionRoles(owned.adminUrl, { appPassword: owned.appPassword });
  const appUrl = new URL(owned.ownerUrl);
  appUrl.username = "opengeni_app";
  appUrl.password = owned.appPassword;
  client = createDb(appUrl.toString(), { max: 2 });

  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "app-data-audience-test",
    accountExternalId: crypto.randomUUID(),
    accountName: "Audience",
    workspaceExternalSource: "app-data-audience-test",
    workspaceExternalId: crypto.randomUUID(),
    workspaceName: "Audience",
    subjectId,
  });
  scope = { accountId: access.defaultAccountId!, workspaceId: access.defaultWorkspaceId! };
  site = await seedSite("App");
  otherSite = await seedSite("Other app");
  toolsSite = await seedSite("Code with tools", {
    main: "index.js",
    files: [],
    egress: [],
    secrets: [],
    tools: ["linear/list_issues"],
    digest: "e".repeat(64),
  });
  plainSite = await seedSite("Plain code", {
    main: "index.js",
    files: [],
    egress: ["api.example.com"],
    secrets: [],
    digest: "f".repeat(64),
  });
  for (const name of ["marked", "synced", "deleted", "reset", "personal", "plain"])
    await seedCollection(site, name);
  for (const name of ["ran", "never-ran", "paused", "deleted-code"])
    await seedCollection(toolsSite, name);
  for (const name of ["plain-code", "plain-ran"]) await seedCollection(plainSite, name);
  await seedDatabase(site);
  await seedDatabase(otherSite);
  await seedDatabase(toolsSite);
  await seedDatabase(plainSite);

  const admin = owned.admin;
  // What the previous release recorded for shared-account data.
  await admin`insert into site_tool_data_sources
      (account_id, workspace_id, site_id, target, connector, route, shared)
    values (${scope.accountId}, ${scope.workspaceId}, ${site}, 'collection:marked',
      'github', 'github', true)`;
  // Shared syncs: into a collection, into the SQL database, and a deleted one
  // whose data stays until a reset after its deletion.
  await seedSync("synced", { mode: "shared", siteId: site, collection: "synced" }, null);
  await seedSync(
    "sql",
    { mode: "shared", siteId: site, target: { table: "issues", key: "id" } },
    null,
  );
  await seedSync("deleted", { mode: "shared", siteId: site, collection: "deleted" }, "2 hours");
  await seedSync("reset", { mode: "shared", siteId: site, collection: "reset" }, "2 hours");
  await admin`insert into site_tool_data_resets (account_id, workspace_id, site_id, target, reset_at)
    values (${scope.accountId}, ${scope.workspaceId}, ${site}, 'collection:reset',
      now() - interval '1 hour')`;
  // A personal sync stores each person's own data, never shared-account data.
  await seedSync("personal", { mode: "personal", siteId: site, collection: "personal" }, null);

  // Syncs of the app's own server code. The previous release restricts their
  // targets only by the marks each run wrote before storing, from what the
  // version that ran may reach.
  const codeSync = (siteId: string, where: Record<string, unknown>) => ({
    mode: "shared",
    siteId,
    tool: SERVER_CODE_TOOL,
    arguments: { path: "/refresh" },
    ...where,
  });
  await seedSync("ran", codeSync(toolsSite, { collection: "ran" }), null);
  await admin`insert into site_tool_data_sources
      (account_id, workspace_id, site_id, target, connector, route, shared)
    values (${scope.accountId}, ${scope.workspaceId}, ${toolsSite}, 'collection:ran',
      'linear', 'linear__team', true)`;
  // Never ran yet: its next run would have marked it.
  await seedSync("never-ran", codeSync(toolsSite, { collection: "never-ran" }), null);
  await seedSync(
    "never-ran-sql",
    codeSync(toolsSite, { target: { table: "issues", key: "id" } }),
    null,
  );
  // Deleted without data stored: nothing to keep from guests.
  await seedSync("deleted-code", codeSync(toolsSite, { collection: "deleted-code" }), "2 hours");
  // Paused: it runs again once resumed.
  await seedSync("paused", codeSync(toolsSite, { collection: "paused" }), null, "paused");
  // Code without tools or secrets stores no shared-account data.
  await seedSync("plain-code", codeSync(plainSite, { collection: "plain-code" }), null);
  await seedSync(
    "plain-code-sql",
    codeSync(plainSite, { target: { table: "issues", key: "id" } }),
    null,
  );
  // Earlier code with tools wrote and marked it; the current code is plain.
  await seedSync("plain-ran", codeSync(plainSite, { collection: "plain-ran" }), null);
  await admin`insert into site_tool_data_sources
      (account_id, workspace_id, site_id, target, connector, route, shared)
    values (${scope.accountId}, ${scope.workspaceId}, ${plainSite}, 'collection:plain-ran',
      'vault', 'vault', false)`;

  await migrate(owned.ownerUrl, undefined, { migrationsDirectory: source });
}, 900_000);

afterAll(async () => {
  await client?.close();
  await owned?.release();
  if (before) await rm(before, { recursive: true, force: true });
}, 180_000);

async function seedSite(title: string, serverManifest?: Record<string, unknown>): Promise<string> {
  const id = crypto.randomUUID();
  const versionId = serverManifest ? crypto.randomUUID() : null;
  await owned!.admin.begin(async (tx) => {
    // The site and its current version point at each other.
    await tx`set local session_replication_role = replica`;
    await tx`
      insert into workspace_artifacts
        (id, account_id, workspace_id, slug, title, current_version_id, created_by_subject_id,
         visibility)
      values (${id}, ${scope.accountId}, ${scope.workspaceId}, ${`s-${id.slice(0, 8)}`},
        ${title}, ${versionId}, ${subjectId}, 'workspace_shared')`;
    if (versionId)
      await tx`
        insert into workspace_artifact_versions
          (id, account_id, workspace_id, artifact_id, revision, content_key, content_sha256,
           size_bytes, operation_key, source_session_id, source_turn_id, source_attempt_id,
           source_execution_generation, created_by_subject_id, server_manifest)
        values (${versionId}, ${scope.accountId}, ${scope.workspaceId}, ${id}, 1, ${`blob-${id}`},
          ${"a".repeat(64)}, 10, ${`op-${id}`}, ${crypto.randomUUID()}, ${crypto.randomUUID()},
          ${crypto.randomUUID()}, 1, ${subjectId}, ${tx.json(serverManifest as never)})`;
  });
  return id;
}

async function seedCollection(siteId: string, name: string): Promise<void> {
  await owned!.admin`insert into site_data_collections
      (account_id, workspace_id, site_id, name, access_mode, created_by, updated_by)
    values (${scope.accountId}, ${scope.workspaceId}, ${siteId}, ${name}, 'shared_read',
      ${subjectId}, ${subjectId})`;
}

async function seedDatabase(siteId: string): Promise<void> {
  await owned!.admin`insert into site_sql_databases
      (account_id, workspace_id, site_id, enabled, created_by, updated_by)
    values (${scope.accountId}, ${scope.workspaceId}, ${siteId}, true, ${subjectId}, ${subjectId})`;
}

async function seedSync(
  name: string,
  action: Record<string, unknown>,
  deletedAgo: string | null,
  status: "active" | "paused" = deletedAgo === null ? "active" : "paused",
): Promise<void> {
  await owned!.admin.begin(async (tx) => {
    await tx`select set_config('opengeni.initiating_human_subject_id', ${subjectId}, true)`;
    await tx`
      insert into scheduled_tasks
        (account_id, workspace_id, name, schedule, temporal_schedule_id, agent_config,
         execution_digest, visibility, owner_subject_id, created_by_kind, created_by_subject_id,
         overlap_policy, action, status, deleted_at)
      values (${scope.accountId}, ${scope.workspaceId}, ${name},
        ${tx.json({ type: "manual" })}, ${`t-${crypto.randomUUID()}`}, ${tx.json({})},
        ${"d".repeat(64)}, 'workspace_shared', null, 'subject', ${subjectId}, 'skip',
        ${tx.json({ kind: "app_sync", ...action } as never)},
        ${status},
        ${deletedAgo === null ? null : tx`now() - ${deletedAgo}::interval`})`;
  });
}

async function collectionAudiences(siteId: string): Promise<Record<string, string | null>> {
  const rows = await owned!.admin<{ name: string; audience: string | null }[]>`
    select name, audience from site_data_collections where site_id = ${siteId}`;
  return Object.fromEntries(rows.map((row) => [row.name, row.audience]));
}

async function databaseAudience(siteId: string): Promise<string | null> {
  const [row] = await owned!.admin<{ audience: string | null }[]>`
    select audience from site_sql_databases where site_id = ${siteId}`;
  return row!.audience;
}

/** Run one statement as the application role inside the workspace's row-level security. */
async function asApp(statement: () => ReturnType<typeof sql>) {
  await withRlsContext(client!.db, scope, async (tx) => {
    await rawRows(tx, statement());
  });
}

// The previous release's own statements (packages/db/src/site-tool-data.ts
// before audiences), verbatim, run as the application role.

async function previousReleaseRead(siteId: string) {
  return await withRlsContext(client!.db, scope, async (tx) =>
    rawRows<{ target: string; connector: string; route: string; shared: boolean }>(
      tx,
      sql`select target, connector, route, shared from site_tool_data_sources
        where workspace_id = ${scope.workspaceId} and site_id = ${siteId}
        limit 2000`,
    ),
  );
}

/** The targets the previous release holds to members who may use vault secrets. */
async function previousReleaseMarkers(siteId: string): Promise<string[]> {
  return (await previousReleaseRead(siteId))
    .filter((row) => row.connector === "vault" && row.route === "members")
    .map((row) => row.target)
    .sort();
}

async function previousReleaseMark(
  siteId: string,
  target: string,
  connector: string,
  route: string,
  shared: boolean,
) {
  await withRlsContext(client!.db, scope, async (tx) => {
    await rawRows(
      tx,
      sql`insert into site_tool_data_sources
          (account_id, workspace_id, site_id, target, connector, route, shared)
        values (${scope.accountId}, ${scope.workspaceId}, ${siteId}, ${target},
          ${connector}, ${route}, ${shared})
        on conflict (workspace_id, site_id, target, connector, route)
          do update set created_at = now(),
            shared = site_tool_data_sources.shared or excluded.shared`,
    );
  });
}

async function previousReleaseReset(siteId: string, target: string) {
  await withRlsContext(client!.db, scope, async (tx) => {
    await rawRows(
      tx,
      sql`insert into site_tool_data_resets (account_id, workspace_id, site_id, target)
        values (${scope.accountId}, ${scope.workspaceId}, ${siteId}, ${target})
        on conflict (workspace_id, site_id, target) do update set reset_at = now()`,
    );
    await rawRows(
      tx,
      sql`delete from site_tool_data_sources
        where workspace_id = ${scope.workspaceId} and site_id = ${siteId} and target = ${target}
          and created_at <= now() - interval '1 minute'`,
    );
  });
}

describe("2088 app data audiences (real PostgreSQL, non-superuser owner)", () => {
  test("everything the previous release restricted becomes members-only, nothing else", async () => {
    if (!owned || !client) return;
    // Everything else stays never set (NULL), which reads as app.
    expect(await collectionAudiences(site)).toEqual({
      marked: "members",
      synced: "members",
      deleted: "members",
      reset: null,
      personal: null,
      plain: null,
    });
    expect(await databaseAudience(site)).toBe("members");
    expect(await databaseAudience(otherSite)).toBe(null);
  });

  test("server code syncs count by their marks, or by live code that reaches shared accounts", async () => {
    if (!owned || !client) return;
    expect(await collectionAudiences(toolsSite)).toEqual({
      ran: "members",
      "never-ran": "members",
      paused: "members",
      "deleted-code": null,
    });
    expect(await databaseAudience(toolsSite)).toBe("members");
    expect(await collectionAudiences(plainSite)).toEqual({
      "plain-code": null,
      "plain-ran": "members",
    });
    expect(await databaseAudience(plainSite)).toBe(null);
  });

  test("every members-only target carries the marker the previous release reads", async () => {
    if (!owned || !client) return;
    expect(await previousReleaseMarkers(site)).toEqual([
      "collection:deleted",
      "collection:marked",
      "collection:synced",
      "sql",
    ]);
    expect(await previousReleaseMarkers(otherSite)).toEqual([]);
    expect(await previousReleaseMarkers(toolsSite)).toEqual([
      "collection:never-ran",
      "collection:paused",
      "collection:ran",
      "sql",
    ]);
    expect(await previousReleaseMarkers(plainSite)).toEqual(["collection:plain-ran"]);
  });

  test("a mark the previous release writes during the rollout narrows its target and marks it", async () => {
    if (!owned || !client) return;
    // The previous release's own writer, as the application role.
    await previousReleaseMark(site, "collection:plain", "github", "github", true);
    await previousReleaseMark(otherSite, "sql", "vault", "vault", false);
    expect((await collectionAudiences(site)).plain).toBe("members");
    expect((await collectionAudiences(site)).personal).toBe(null);
    expect(await databaseAudience(otherSite)).toBe("members");
    expect(await previousReleaseMarkers(site)).toContain("collection:plain");
    expect(await previousReleaseMarkers(otherSite)).toEqual(["sql"]);
  });

  test("a target set to members by hand stays restricted for the previous release through resets by either release", async () => {
    if (!owned || !client) return;
    await seedCollection(site, "manual");
    expect(await previousReleaseMarkers(site)).not.toContain("collection:manual");
    // This release sets the audience (as the application role).
    await asApp(
      () =>
        sql`update site_data_collections set audience = 'members'
          where workspace_id = ${scope.workspaceId} and site_id = ${site} and name = 'manual'`,
    );
    expect(await previousReleaseMarkers(site)).toContain("collection:manual");
    // Long past the previous release's reset grace, so its reset would lift any
    // other mark: the marker stays while the collection is members-only.
    await owned.admin`update site_tool_data_sources set created_at = now() - interval '2 hours'
      where site_id = ${site} and target = 'collection:manual'`;
    await previousReleaseReset(site, "collection:manual");
    expect(await previousReleaseMarkers(site)).toContain("collection:manual");
    // This release's reset (the same statements, run by its data reset) keeps it too.
    await previousReleaseReset(site, "collection:manual");
    expect(await previousReleaseMarkers(site)).toContain("collection:manual");
    // A shared-account mark on the same target is still lifted by the reset.
    await previousReleaseMark(site, "collection:manual", "github", "github", true);
    await owned.admin`update site_tool_data_sources set created_at = now() - interval '2 hours'
      where site_id = ${site} and target = 'collection:manual'`;
    await previousReleaseReset(site, "collection:manual");
    const rows = await previousReleaseRead(site);
    expect(rows.filter((row) => row.target === "collection:manual")).toEqual([
      { target: "collection:manual", connector: "vault", route: "members", shared: false },
    ]);
    // The SQL database too.
    await owned.admin`update site_tool_data_sources set created_at = now() - interval '2 hours'
      where site_id = ${otherSite} and target = 'sql'`;
    await previousReleaseReset(otherSite, "sql");
    expect(await previousReleaseMarkers(otherSite)).toEqual(["sql"]);
  });

  test("the marker goes when its target is set back to app, renamed or deleted", async () => {
    if (!owned || !client) return;
    await seedCollection(site, "widened");
    const setAudience = (name: string, audience: string) =>
      asApp(
        () =>
          sql`update site_data_collections set audience = ${audience}
            where workspace_id = ${scope.workspaceId} and site_id = ${site} and name = ${name}`,
      );
    await setAudience("widened", "members");
    expect(await previousReleaseMarkers(site)).toContain("collection:widened");
    await setAudience("widened", "app");
    expect(await previousReleaseMarkers(site)).not.toContain("collection:widened");
    await setAudience("widened", "members");
    await asApp(
      () =>
        sql`update site_data_collections set name = 'renamed'
          where workspace_id = ${scope.workspaceId} and site_id = ${site} and name = 'widened'`,
    );
    expect(await previousReleaseMarkers(site)).not.toContain("collection:widened");
    expect(await previousReleaseMarkers(site)).toContain("collection:renamed");
    await asApp(
      () =>
        sql`delete from site_data_collections
          where workspace_id = ${scope.workspaceId} and site_id = ${site} and name = 'renamed'`,
    );
    expect(await previousReleaseMarkers(site)).not.toContain("collection:renamed");
    // The SQL database set back to app.
    await asApp(
      () =>
        sql`update site_sql_databases set audience = 'app'
          where workspace_id = ${scope.workspaceId} and site_id = ${otherSite}`,
    );
    expect(await previousReleaseMarkers(otherSite)).toEqual([]);
  });

  test("deleting a workspace takes its apps' markers with it", async () => {
    if (!owned || !client) return;
    // Apps go only with their workspace (their history is immutable otherwise).
    const doomed = await bootstrapWorkspace(client.db, {
      accountExternalSource: "app-data-audience-test",
      accountExternalId: crypto.randomUUID(),
      accountName: "Doomed",
      workspaceExternalSource: "app-data-audience-test",
      workspaceExternalId: crypto.randomUUID(),
      workspaceName: "Doomed",
      subjectId,
    });
    const doomedScope = {
      accountId: doomed.defaultAccountId!,
      workspaceId: doomed.defaultWorkspaceId!,
    };
    const saved = scope;
    scope = doomedScope;
    try {
      const doomedSite = await seedSite("Doomed app");
      await seedCollection(doomedSite, "kept");
      await owned.admin`update site_data_collections set audience = 'members'
        where site_id = ${doomedSite}`;
      expect(await previousReleaseMarkers(doomedSite)).toEqual(["collection:kept"]);
      await owned.admin`delete from workspaces where id = ${doomedScope.workspaceId}`;
      const [gone] = await owned.admin<{ count: number }[]>`
        select count(*)::int as count from site_tool_data_sources
        where workspace_id = ${doomedScope.workspaceId}`;
      expect(gone!.count).toBe(0);
    } finally {
      scope = saved;
    }
  });

  test("the database refuses an audience other than app or members", async () => {
    if (!owned || !client) return;
    await expect(
      owned.admin`update site_data_collections set audience = 'everyone' where site_id = ${site}`,
    ).rejects.toThrow(/site_data_collections_audience_check/);
  });

  test("a target an older writer creates has no audience until set; a mark makes it members, an explicit app stays distinct", async () => {
    if (!owned || !client) return;
    // The previous release inserts without the column: never set, read as app.
    await asApp(
      () =>
        sql`insert into site_data_collections
            (account_id, workspace_id, site_id, name, access_mode, created_by, updated_by)
          values (${scope.accountId}, ${scope.workspaceId}, ${otherSite}, 'late', 'shared_read',
            ${subjectId}, ${subjectId})`,
    );
    await seedCollection(otherSite, "stated");
    await owned.admin`update site_data_collections set audience = 'app'
      where site_id = ${otherSite} and name = 'stated'`;
    expect(await collectionAudiences(otherSite)).toMatchObject({ late: null, stated: "app" });
    expect(await previousReleaseMarkers(otherSite)).not.toContain("collection:late");
    // Its mark narrows a never-set target as it narrows one set to app.
    await previousReleaseMark(otherSite, "collection:late", "github", "github", true);
    expect((await collectionAudiences(otherSite)).late).toBe("members");
    expect(await previousReleaseMarkers(otherSite)).toContain("collection:late");
    expect((await collectionAudiences(otherSite)).stated).toBe("app");
  });
});
