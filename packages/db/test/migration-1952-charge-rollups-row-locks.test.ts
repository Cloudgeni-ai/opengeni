import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  acquireOwnerMigratedTestDatabase,
  type OwnerMigratedTestDatabase,
} from "@opengeni/testing/shared-pg";
import { bootstrapWorkspace, createDb, type DbClient } from "../src/index";
import { migrate } from "../src/migrate";
import { provisionRoles } from "../src/provision-roles";

// 1952 gives every account and workspace a charge rollup scope row, whose
// foreign keys lock each account and workspace row. Sessions lock a
// workspace row for update (a workspace deletion, a setting change) and may
// then write to the tables 1952 locks; 1952 waits such a session out with its
// retried, bounded lock attempts instead of failing the release.

const requireRealDatabase = process.env.OPENGENI_REQUIRE_REAL_DB === "1";
const SHIPPED = join(dirname(fileURLToPath(import.meta.url)), "../drizzle");

let owned: OwnerMigratedTestDatabase | null = null;
let client: DbClient | null = null;
let directory: string | null = null;
let shippedFiles: string[] = [];
let ours = -1;

async function linkThrough(last: number) {
  for (const file of shippedFiles.slice(0, last + 1)) {
    await symlink(join(SHIPPED, file), join(directory!, file)).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
      },
    );
  }
}

beforeAll(async () => {
  owned = await acquireOwnerMigratedTestDatabase("migration-1952-row-locks");
  if (!owned) {
    if (requireRealDatabase) throw new Error("PostgreSQL fixture is unavailable");
    return;
  }
  directory = await mkdtemp(join(tmpdir(), "og-migration-1952-"));
  shippedFiles = (await readdir(SHIPPED)).filter((file) => file.endsWith(".sql")).sort();
  ours = shippedFiles.findIndex((file) => file.endsWith("_insights_usage_charge_rollups.sql"));
  if (ours < 0) throw new Error("the charge rollups migration is missing");
  await linkThrough(ours - 1);
  await migrate(owned.ownerUrl, undefined, { migrationsDirectory: directory });
  await provisionRoles(owned.adminUrl, { appPassword: owned.appPassword, rlsStrategy: "force" });
  const appUrl = new URL(owned.ownerUrl);
  appUrl.username = "opengeni_app";
  appUrl.password = owned.appPassword;
  client = createDb(appUrl.toString(), { max: 2, rlsStrategy: "force" });
}, 600_000);

afterAll(async () => {
  await client?.close();
  await owned?.release();
  if (directory) await rm(directory, { recursive: true, force: true });
}, 120_000);

test("1952 waits out sessions holding a workspace row for update", async () => {
  if (!owned || !client) return;
  const workspaces = [];
  for (const label of ["held", "deleting"]) {
    const access = await bootstrapWorkspace(client.db, {
      accountExternalSource: "charge-rollups-row-locks",
      accountExternalId: `account:${crypto.randomUUID()}`,
      accountName: `Row locks ${label}`,
      workspaceExternalSource: "charge-rollups-row-locks",
      workspaceExternalId: `workspace:${crypto.randomUUID()}`,
      workspaceName: `Row locks ${label}`,
      subjectId: `user:${crypto.randomUUID()}`,
    });
    const grant = access.workspaceGrants[0]!;
    workspaces.push({ accountId: grant.accountId, workspaceId: grant.workspaceId! });
  }
  const [held, deleting] = workspaces as [
    { accountId: string; workspaceId: string },
    { accountId: string; workspaceId: string },
  ];
  const admin = owned.admin;
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let locked!: () => void;
  const lockedRows = new Promise<void>((resolve) => {
    locked = resolve;
  });
  // One session only holds a workspace row; another holds one and then
  // writes a charge, as a workspace deletion locks the row and then writes.
  const holder = admin.begin(async (tx) => {
    await tx`select id from workspaces where id = ${held.workspaceId}::uuid for update`;
    await tx`select id from workspaces where id = ${deleting.workspaceId}::uuid for update`;
    locked();
    await released;
  });
  await lockedRows;
  const writer = admin.begin(async (tx) => {
    await tx`select pg_catalog.set_config('lock_timeout', '20s', true)`;
    await tx`select id from workspaces where id = ${deleting.workspaceId}::uuid for update`;
    await tx`insert into credit_ledger_entries (account_id, workspace_id, type, amount_micros,
        source_type, source_id, idempotency_key, occurred_at)
      values (${deleting.accountId}::uuid, ${deleting.workspaceId}::uuid, 'model_usage_debit', -5,
        'model_response', ${`${crypto.randomUUID()}:k`}, ${`row-locks-${crypto.randomUUID()}`}, now())`;
  });
  await linkThrough(ours);
  const started = performance.now();
  const migrated = migrate(owned.ownerUrl, undefined, { migrationsDirectory: directory! });
  // Past several of 1952's 300 ms lock attempts: it has to wait them out.
  await Bun.sleep(1_500);
  release();
  await holder;
  await writer;
  await migrated;
  expect(performance.now() - started).toBeGreaterThan(1_500);
  const scopes = await admin<{ workspace_id: string | null; ready: boolean }[]>`
    select workspace_id, ready from opengeni_private.insights_usage_charge_rollup_scopes
    where account_id in (${held.accountId}::uuid, ${deleting.accountId}::uuid)
    order by workspace_id nulls first`;
  expect(scopes.filter((scope) => scope.workspace_id === null)).toHaveLength(2);
  expect(
    scopes.flatMap((scope) => (scope.workspace_id === null ? [] : [scope.workspace_id])).sort(),
  ).toEqual([held.workspaceId, deleting.workspaceId].sort());
  expect(scopes.every((scope) => !scope.ready)).toBe(true);
}, 600_000);
