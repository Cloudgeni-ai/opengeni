import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtemp, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acquireOwnerMigratedTestDatabase,
  type OwnerMigratedTestDatabase,
} from "@opengeni/testing/shared-pg";
import { createDb, ensureManagedAccessForUser, linkProviderVault, type DbClient } from "../src";
import { migrate } from "../src/migrate";
import { provisionRoles } from "../src/provision-roles";
import type { ProviderVaultItemMirror, VaultDbContext } from "../src/vaults";
import { upsertProviderVaultItems } from "./helpers/workspace-rows";

// Migration 2133: a connected vault's fields keep their names per provider
// field id, so a saved reference never moves to another field of the item.
// The first sync after the migration keeps every name the previous routine
// stored.

const MIGRATION = "2133_provider_vault_field_names_follow_fields.sql";

setDefaultTimeout(180_000);

let owned: OwnerMigratedTestDatabase | null = null;
let client: DbClient | null = null;
let migrations: string | null = null;

beforeAll(async () => {
  owned = await acquireOwnerMigratedTestDatabase("provider-vault-field-names");
  if (!owned) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") throw new Error("PostgreSQL required");
    return;
  }
  const shipped = new URL("../drizzle/", import.meta.url).pathname;
  migrations = await mkdtemp(join(tmpdir(), "provider-vault-field-names-"));
  for (const file of await readdir(shipped)) {
    if (file.endsWith(".sql") && file < MIGRATION) {
      await symlink(join(shipped, file), join(migrations, file));
    }
  }
  await migrate(owned.ownerUrl, undefined, { migrationsDirectory: migrations });
  await provisionRoles(owned.adminUrl, { appPassword: owned.appPassword, rlsStrategy: "force" });
  const appUrl = new URL(owned.ownerUrl);
  appUrl.username = "opengeni_app";
  appUrl.password = owned.appPassword;
  client = createDb(appUrl.toString(), { max: 4, rlsStrategy: "force" });
}, 900_000);

afterAll(async () => {
  await client?.close();
  await owned?.release();
  if (migrations) await rm(migrations, { recursive: true, force: true });
}, 180_000);

type Field = ProviderVaultItemMirror["fields"][number];
const field = (providerFieldRef: string, name: string, kind: Field["kind"] = "concealed") => ({
  providerFieldRef,
  name,
  kind,
});
const item = (providerItemRef: string, name: string, fields: Field[]): ProviderVaultItemMirror => ({
  providerItemRef,
  providerVersion: "1",
  type: "login",
  name,
  fields,
});

async function linkedVault() {
  const userId = `field-names-${crypto.randomUUID()}`;
  const access = await ensureManagedAccessForUser(client!.db, {
    userId,
    email: `${userId}@example.test`,
    name: "Field names",
  });
  const grant = access.workspaceGrants[0]!;
  const context: VaultDbContext = {
    kind: "subject",
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    subjectId: `user:${userId}`,
  };
  const vault = await linkProviderVault(client!.db, context, {
    ownerKind: "workspace",
    name: "Company",
    source: "host",
    providerVaultRef: `vault-${crypto.randomUUID()}`,
    mode: "read_only",
  });
  const sync = (items: ProviderVaultItemMirror[]) =>
    upsertProviderVaultItems(client!.db, context, {
      vaultId: vault.id,
      contentVersion: "1",
      items,
    });
  /** Each item's fields in order: [name, field id, row id]. */
  const mirrored = async () => {
    const rows = await owned!.admin<{ item: string; name: string; ref: string; id: string }[]>`
      select item.provider_item_ref as item, field.name, field.provider_field_ref as ref, field.id
      from vault_item_fields field join vault_items item on item.id = field.item_id
      where item.vault_id = ${vault.id} order by item.provider_item_ref, field.position`;
    const byItem: Record<string, string[][]> = {};
    for (const row of rows) (byItem[row.item] ??= []).push([row.name, row.ref, row.id]);
    return byItem;
  };
  const names = async () =>
    Object.fromEntries(
      Object.entries(await mirrored()).map(([key, rows]) => [
        key,
        rows.map(([name, ref]) => [name, ref]),
      ]),
    );
  return { sync, mirrored, names };
}

const routinePosture = async () =>
  await owned!.admin`
    select p.prosecdef, p.proconfig, p.proacl::text as acl, p.proowner::regrole::text as owner,
      pg_get_function_arguments(p.oid) as args
    from pg_proc p where p.oid = 'upsert_provider_vault_items(uuid,text,jsonb,jsonb)'::regprocedure`;

test("names the previous routine stored stay, and then follow their fields", async () => {
  if (!client) return;
  const { sync, mirrored, names } = await linkedVault();
  // What earlier releases send: duplicate names numbered in listing order.
  const listing = [
    item("door", "Door", [
      field("fa", "pin"),
      field("fb", "pin (2)"),
      field("fc", "pin (3)"),
      field("user", "username", "text"),
      field("TOTP_1", "otp", "totp"),
    ]),
    item("dash", "Dash", [
      field("d1", "-"),
      field("d2", "- (2)"),
      field("d3", "- (2) (2)"),
      field("d4", "- (3)"),
    ]),
    item("case", "Case", [field("upper", "PIN"), field("lower", "pin (2)")]),
  ];
  await sync(listing);
  await sync(listing);
  const before = await mirrored();
  const posture = await routinePosture();

  await symlink(
    join(new URL("../drizzle/", import.meta.url).pathname, MIGRATION),
    join(migrations!, MIGRATION),
  );
  await migrate(owned!.ownerUrl, undefined, { migrationsDirectory: migrations! });
  expect(await routinePosture()).toEqual(posture);

  await sync(listing);
  expect(await mirrored()).toEqual(before);
  expect((await names()).door).toEqual([
    ["pin", "fa"],
    ["pin (2)", "fb"],
    ["pin (3)", "fc"],
    ["username", "user"],
    ["otp code", "TOTP_1"],
  ]);

  // The provider reverses the duplicates; the adapter renumbers them by
  // position, and every name stays on its field (and row).
  await sync([
    item("door", "Door", [
      field("fc", "pin"),
      field("fb", "pin (2)"),
      field("fa", "pin (3)"),
      field("user", "username", "text"),
      field("TOTP_1", "otp", "totp"),
    ]),
    item("dash", "Dash", [
      field("d4", "-"),
      field("d3", "- (2)"),
      field("d2", "- (2) (2)"),
      field("d1", "- (3)"),
    ]),
    item("case", "Case", [field("lower", "pin"), field("upper", "PIN (2)")]),
  ]);
  const reversed = await mirrored();
  const rowOf = (rows: string[][]) =>
    Object.fromEntries(rows.map(([name, ref, id]) => [ref, [name, id]]));
  for (const key of ["door", "dash", "case"]) {
    expect(rowOf(reversed[key]!)).toEqual(rowOf(before[key]!));
  }
  expect((await names()).door!.slice(0, 3)).toEqual([
    ["pin (3)", "fc"],
    ["pin (2)", "fb"],
    ["pin", "fa"],
  ]);
});

test("a deleted field's name is not handed to another field", async () => {
  if (!client) return;
  const { sync, names } = await linkedVault();
  await sync([item("door", "Door", [field("fa", "pin"), field("fb", "pin (2)")])]);
  // The first is deleted; the second is now listed as "pin".
  await sync([item("door", "Door", [field("fb", "pin")])]);
  expect((await names()).door).toEqual([["pin (2)", "fb"]]);
  // A new one listed first does not take the retired "pin".
  await sync([item("door", "Door", [field("fc", "pin"), field("fb", "pin (2)")])]);
  expect((await names()).door).toEqual([
    ["pin (3)", "fc"],
    ["pin (2)", "fb"],
  ]);
  // Deleted together with a new one in the same sync.
  await sync([item("door", "Door", [field("fd", "pin"), field("fc", "pin (2)")])]);
  expect((await names()).door).toEqual([
    ["pin (4)", "fd"],
    ["pin (3)", "fc"],
  ]);
});

test("limit: names of deleted fields are not remembered, so a later new field can reuse the highest-numbered one", async () => {
  if (!client) return;
  const { sync, names } = await linkedVault();
  await sync([item("door", "Door", [field("fa", "pin"), field("fb", "pin (2)")])]);
  await sync([item("door", "Door", [field("fa", "pin")])]);
  await sync([item("door", "Door", [field("fa", "pin"), field("fc", "pin (2)")])]);
  expect((await names()).door).toEqual([
    ["pin", "fa"],
    ["pin (2)", "fc"],
  ]);
  // The same holds when no field of that name is left.
  await sync([item("door", "Door", [field("fd", "pin")])]);
  expect((await names()).door).toEqual([["pin", "fd"]]);
});

test("limit: Keeper, Proton Pass and Bitwarden duplicate labels have positional ids, so their names stay positional", async () => {
  if (!client) return;
  const { sync, mirrored } = await linkedVault();
  // Their adapters derive ids from the label and its occurrence. After a
  // reorder or the deletion of the first duplicate, the listing carries the
  // same ids for other fields, which nothing here can tell apart.
  const both = [item("door", "Door", [field("c:pin", "pin"), field("c:pin#2", "pin (2)")])];
  await sync(both);
  const before = await mirrored();
  await sync(both);
  expect(await mirrored()).toEqual(before);
  await sync([item("door", "Door", [field("c:pin", "pin")])]);
  expect((await mirrored()).door).toEqual([before.door![0]!]);
});

test("a renamed field leaves its family, and renames that swap names keep their rows", async () => {
  if (!client) return;
  const { sync, mirrored, names } = await linkedVault();
  await sync([
    item("door", "Door", [
      field("fa", "pin"),
      field("fb", "pin (2)"),
      field("x", "alpha"),
      field("y", "beta"),
    ]),
  ]);
  const rows = Object.fromEntries((await mirrored()).door!.map(([, ref, id]) => [ref, id]));
  // fa is renamed to "code" and a new "pin" arrives; x and y swap names.
  await sync([
    item("door", "Door", [
      field("fa", "code"),
      field("fn", "pin"),
      field("fb", "pin (2)"),
      field("x", "beta"),
      field("y", "alpha"),
    ]),
  ]);
  expect((await names()).door).toEqual([
    ["code", "fa"],
    ["pin (3)", "fn"],
    ["pin (2)", "fb"],
    ["beta", "x"],
    ["alpha", "y"],
  ]);
  const after = Object.fromEntries((await mirrored()).door!.map(([, ref, id]) => [ref, id]));
  for (const ref of ["fa", "fb", "x", "y"]) expect(after[ref]).toBe(rows[ref]);
  // A case-only rename shows the new spelling.
  await sync([item("door", "Door", [field("fa", "Code"), field("fb", "pin (2)")])]);
  expect((await names()).door).toEqual([
    ["Code", "fa"],
    ["pin (2)", "fb"],
  ]);
});

test("fields without a usable id keep the earlier by-name behaviour", async () => {
  if (!client) return;
  const { sync, mirrored, names } = await linkedVault();
  const listing = [item("door", "Door", [field("same", "a"), field("same", "b"), field("", "c")])];
  await sync(listing);
  const first = await mirrored();
  await sync(listing);
  expect(await mirrored()).toEqual(first);
  expect((await names()).door).toEqual([
    ["a", "same"],
    ["b", "same"],
    ["c", ""],
  ]);
});
