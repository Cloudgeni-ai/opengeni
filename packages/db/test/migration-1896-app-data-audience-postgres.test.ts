import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { copyFile, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acquireOwnerMigratedTestDatabase,
  type OwnerMigratedTestDatabase,
} from "@opengeni/testing/shared-pg";
import { bootstrapWorkspace, createDb, type DbClient } from "../src";
import { migrate } from "../src/migrate";
import { provisionRoles } from "../src/provision-roles";
import { markSharedDataForPreviousRelease } from "../src/site-tool-data";

const MIGRATION = "1896_app_data_audience_and_server_grants.sql";
const requireRealDatabase = process.env.OPENGENI_REQUIRE_REAL_DB === "1";
const subjectId = "user:app-data-audience";

let owned: OwnerMigratedTestDatabase | null = null;
let client: DbClient | null = null;
let before: string | null = null;

type Scope = { accountId: string; workspaceId: string };
let scope: Scope;
let site: string;
let otherSite: string;

beforeAll(async () => {
  owned = await acquireOwnerMigratedTestDatabase("app-data-audience");
  if (!owned) {
    if (requireRealDatabase) throw new Error("1896 PostgreSQL fixture is unavailable");
    return;
  }
  const source = join(import.meta.dir, "../drizzle");
  before = await mkdtemp(join(tmpdir(), "opengeni-before-1896-"));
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
  for (const name of ["marked", "synced", "deleted", "reset", "personal", "plain"])
    await seedCollection(site, name);
  await seedDatabase(site);
  await seedDatabase(otherSite);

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

  await migrate(owned.ownerUrl, undefined, { migrationsDirectory: source });
}, 900_000);

afterAll(async () => {
  await client?.close();
  await owned?.release();
  if (before) await rm(before, { recursive: true, force: true });
}, 180_000);

async function seedSite(title: string): Promise<string> {
  const [row] = await owned!.admin<{ id: string }[]>`
    insert into workspace_artifacts
      (account_id, workspace_id, slug, title, created_by_subject_id, visibility)
    values (${scope.accountId}, ${scope.workspaceId}, ${`s-${crypto.randomUUID().slice(0, 8)}`},
      ${title}, ${subjectId}, 'workspace_shared')
    returning id`;
  return row!.id;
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
        ${deletedAgo === null ? "active" : "paused"},
        ${deletedAgo === null ? null : tx`now() - ${deletedAgo}::interval`})`;
  });
}

async function collectionAudiences(siteId: string): Promise<Record<string, string>> {
  const rows = await owned!.admin<{ name: string; audience: string }[]>`
    select name, audience from site_data_collections where site_id = ${siteId}`;
  return Object.fromEntries(rows.map((row) => [row.name, row.audience]));
}

async function databaseAudience(siteId: string): Promise<string> {
  const [row] = await owned!.admin<{ audience: string }[]>`
    select audience from site_sql_databases where site_id = ${siteId}`;
  return row!.audience;
}

describe("1896 app data audiences (real PostgreSQL, non-superuser owner)", () => {
  test("everything the previous release restricted becomes members-only, nothing else", async () => {
    if (!owned || !client) return;
    expect(await collectionAudiences(site)).toEqual({
      marked: "members",
      synced: "members",
      deleted: "members",
      reset: "app",
      personal: "app",
      plain: "app",
    });
    expect(await databaseAudience(site)).toBe("members");
    expect(await databaseAudience(otherSite)).toBe("app");
  });

  test("a mark the previous release writes during the rollout narrows its target too", async () => {
    if (!owned || !client) return;
    // As the application role, inside the workspace's row-level security.
    await markSharedDataForPreviousRelease(client.db, scope, site, { collection: "plain" });
    await markSharedDataForPreviousRelease(client.db, scope, otherSite, "sql");
    expect((await collectionAudiences(site)).plain).toBe("members");
    expect((await collectionAudiences(site)).personal).toBe("app");
    expect(await databaseAudience(otherSite)).toBe("members");
  });

  test("the database refuses an audience other than app or members", async () => {
    if (!owned || !client) return;
    await expect(
      owned.admin`update site_data_collections set audience = 'everyone' where site_id = ${site}`,
    ).rejects.toThrow(/site_data_collections_audience_check/);
  });
});
