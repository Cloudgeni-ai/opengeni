import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtemp, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acquireOwnerMigratedTestDatabase,
  type OwnerMigratedTestDatabase,
} from "@opengeni/testing/shared-pg";
import {
  createDb,
  ensureManagedAccessForUser,
  getProviderVaultSyncTarget,
  linkProviderVault,
  type DbClient,
} from "../src";
import { migrate } from "../src/migrate";
import { provisionRoles } from "../src/provision-roles";
import type { VaultDbContext } from "../src/vaults";
import { upsertProviderVaultItems } from "./helpers/workspace-rows";

// Migration 2181 corrects names that 2133 kept although a title's own number
// had changed. The routine's rules are tested in the 2133 file.

const MIGRATION = "2181_provider_vault_titles_own_number.sql";
const shipped = new URL("../drizzle/", import.meta.url).pathname;

setDefaultTimeout(180_000);

let owned: OwnerMigratedTestDatabase | null = null;
let client: DbClient | null = null;
let migrations: string | null = null;

beforeAll(async () => {
  owned = await acquireOwnerMigratedTestDatabase("provider-vault-own-number");
  if (!owned) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") throw new Error("PostgreSQL required");
    return;
  }
  migrations = await mkdtemp(join(tmpdir(), "provider-vault-own-number-"));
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

test("the next sync after the migration corrects names kept from an earlier title", async () => {
  if (!client || !owned) return;
  const { db } = client;
  const userId = `own-number-${crypto.randomUUID()}`;
  const access = await ensureManagedAccessForUser(db, {
    userId,
    email: `${userId}@example.test`,
    name: "Own number",
  });
  const grant = access.workspaceGrants[0]!;
  const context: VaultDbContext = {
    kind: "subject",
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    subjectId: `user:${userId}`,
  };
  const vault = await linkProviderVault(db, context, {
    ownerKind: "workspace",
    name: "Company",
    source: "host",
    providerVaultRef: `vault-${crypto.randomUUID()}`,
    mode: "read_only",
  });
  type Listing = Record<string, [ref: string, title: string][]>;
  const sync = (items: Listing) =>
    upsertProviderVaultItems(db, context, {
      vaultId: vault.id,
      contentVersion: "7",
      items: Object.entries(items).map(([name, fields]) => ({
        providerItemRef: name,
        providerVersion: "1",
        type: "login" as const,
        name,
        fields: fields.map(([providerFieldRef, title]) => ({
          providerFieldRef,
          name: title,
          kind: "concealed" as const,
        })),
      })),
    });
  /** Per item: field id to [name, row id]. */
  const stored = async () => {
    const rows = await owned!.admin<{ item: string; name: string; ref: string; id: string }[]>`
      select item.name as item, field.name, field.provider_field_ref as ref, field.id
      from vault_item_fields field join vault_items item on item.id = field.item_id
      where item.vault_id = ${vault.id}`;
    const byItem: Record<string, Record<string, [string, string]>> = {};
    for (const { item, name, ref, id } of rows) (byItem[item] ??= {})[ref] = [name, id];
    return byItem;
  };
  const namesOf = (items: Awaited<ReturnType<typeof stored>>) =>
    Object.fromEntries(
      Object.entries(items).map(([item, fields]) => [
        item,
        Object.fromEntries(Object.entries(fields).map(([ref, [name]]) => [ref, name])),
      ]),
    );
  const contentVersion = async () =>
    (await getProviderVaultSyncTarget(db, context, vault.id)).providerContentVersion;

  await sync({
    retitled: [["a", "Tax (2022)"]],
    reused: [["a", "Tax (2022)"]],
    swapped: [
      ["a", "Key (1)"],
      ["b", "Key (2)"],
    ],
    duplicates: [
      ["a", "pin"],
      ["b", "pin (2)"],
    ],
  });
  const listing: Listing = {
    retitled: [["a", "Tax (2023)"]],
    reused: [
      ["b", "Tax (2022)"],
      ["a", "Tax (2023)"],
    ],
    swapped: [
      ["a", "Key (2)"],
      ["b", "Key (1)"],
    ],
    duplicates: [
      ["b", "pin"],
      ["a", "pin (2)"],
    ],
  };
  await sync(listing);
  const before = await stored();
  expect(namesOf(before)).toEqual({
    retitled: { a: "Tax (2022)" },
    reused: { a: "Tax (2022)", b: "Tax (2022) (2)" },
    swapped: { a: "Key (1)", b: "Key (2)" },
    duplicates: { a: "pin", b: "pin (2)" },
  });
  // With this version a sync of an unchanged vault would not list its items.
  expect(await contentVersion()).toBe("7");

  await symlink(join(shipped, MIGRATION), join(migrations!, MIGRATION));
  await migrate(owned.ownerUrl, undefined, { migrationsDirectory: migrations! });
  expect(await contentVersion()).toBeNull();
  const [table] = await owned.admin<{ forced: boolean }[]>`
    select relforcerowsecurity as forced from pg_class where oid = 'vaults'::regclass`;
  expect(table!.forced).toBe(true);

  // The same listing again: only the wrong names change, and no row does.
  await sync(listing);
  const after = await stored();
  expect(namesOf(after)).toEqual({
    retitled: { a: "Tax (2023)" },
    // Limit: "b" looks like a duplicate whose first field was deleted, so it
    // keeps its number, and "Tax (2022)" reads no field.
    reused: { a: "Tax (2023)", b: "Tax (2022) (2)" },
    swapped: { a: "Key (2)", b: "Key (1)" },
    duplicates: { a: "pin", b: "pin (2)" },
  });
  for (const [item, fields] of Object.entries(before))
    for (const [ref, [, id]] of Object.entries(fields)) expect(after[item]![ref]![1]).toBe(id);
  expect(await contentVersion()).toBe("7");
});
