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
// stored. 2163 has the current routine, so it is applied along with 2133.

const MIGRATION = "2133_provider_vault_field_names_follow_fields.sql";
const CURRENT = "2163_provider_vault_titles_own_number.sql";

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
  const refOf = async (kind: "primary" | "totp") => {
    const rows = await owned!.admin<{ ref: string }[]>`
      select field.provider_field_ref as ref
      from vault_item_fields field join vault_items item on item.id = field.item_id
      where item.vault_id = ${vault.id}
        and case ${kind} when 'primary' then field.id = item.primary_field_id
          else field.kind = 'totp' end
      order by field.position, field.name_key limit 1`;
    return rows[0]?.ref;
  };
  const primary = () => refOf("primary");
  const oneTimeCode = () => refOf("totp");
  return { sync, mirrored, names, primary, oneTimeCode };
}

const routinePosture = async () =>
  await owned!.admin`
    select p.prosecdef, p.proconfig, p.proacl::text as acl, p.proowner::regrole::text as owner,
      pg_get_function_arguments(p.oid) as args
    from pg_proc p where p.oid = 'upsert_provider_vault_items(uuid,text,jsonb,jsonb)'::regprocedure`;

// Earlier syncs cut this title through its number.
const LONG = `${"y".repeat(108)} (2024)`;
// ... and could cut one like this at the bracket when adding a number.
const OPEN = [105, 106].map((length) => `${"y".repeat(length)} (20`);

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
    ...OPEN.map((title, n) =>
      item(`open-${n}`, "Open", [field("oa", title), field("ob", `${title} (2)`)]),
    ),
    item("long", "Long", [field("la", LONG), field("lb", `${LONG} (2)`)]),
  ];
  await sync(listing);
  await sync(listing);
  const before = await mirrored();
  const posture = await routinePosture();

  for (const file of [MIGRATION, CURRENT]) {
    await symlink(
      join(new URL("../drizzle/", import.meta.url).pathname, file),
      join(migrations!, file),
    );
  }
  await migrate(owned!.ownerUrl, undefined, { migrationsDirectory: migrations! });
  expect(await routinePosture()).toEqual(posture);

  await sync(listing);
  const { long, ...rest } = await mirrored();
  const { long: longBefore, ...restBefore } = before;
  expect(rest).toEqual(restBefore);
  // The previous routine cut both long names alike and mirrored one field.
  expect(longBefore).toHaveLength(1);
  expect(long).toHaveLength(2);
  expect(long).toContainEqual(longBefore![0]!);
  before.long = long!;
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
    ...OPEN.map((title, n) =>
      item(`open-${n}`, "Open", [field("ob", title), field("oa", `${title} (2)`)]),
    ),
    item("long", "Long", [field("lb", LONG), field("la", `${LONG} (2)`)]),
  ]);
  const reversed = await mirrored();
  const rowOf = (rows: string[][]) =>
    Object.fromEntries(rows.map(([name, ref, id]) => [ref, [name, id]]));
  for (const key of ["door", "dash", "case", "long", ...OPEN.map((_, n) => `open-${n}`)]) {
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

test("a new field does not take over the row of a deleted field that had its name", async () => {
  if (!client) return;
  const { sync, mirrored } = await linkedVault();
  await sync([item("door", "Door", [field("fa", "pin"), field("n", "note", "text")])]);
  const before = Object.fromEntries((await mirrored()).door!.map(([, ref, id]) => [ref, id]));
  await sync([item("door", "Door", [field("fb", "pin"), field("n", "note", "text")])]);
  const after = (await mirrored()).door!;
  expect(after.map(([name, ref]) => [name, ref])).toEqual([
    ["pin", "fb"],
    ["note", "n"],
  ]);
  expect(after[0]![2]).not.toBe(before.fa!);
  expect(after[1]![2]).toBe(before.n!);
  // Next to a remaining duplicate it takes neither the row nor the name.
  await sync([item("two", "Two", [field("fa", "pin"), field("fb", "pin (2)")])]);
  const two = (await mirrored()).two!;
  await sync([item("two", "Two", [field("fc", "pin"), field("fb", "pin (2)")])]);
  const left = (await mirrored()).two!;
  expect(left.map(([name, ref]) => [name, ref])).toEqual([
    ["pin (3)", "fc"],
    ["pin (2)", "fb"],
  ]);
  expect(left[0]![2]).not.toBe(two[0]![2]!);
  expect(left[1]![2]).toBe(two[1]![2]!);
});

test("a title that ends in a number is not a duplicate's number", async () => {
  if (!client) return;
  const { sync, names } = await linkedVault();
  await sync([item("tax", "Tax", [field("y23", "Tax (2023)")])]);
  await sync([item("tax", "Tax", [field("y22", "Tax (2022)"), field("y23", "Tax (2023)")])]);
  await sync([
    item("tax", "Tax", [
      field("y24", "Tax (2024)"),
      field("y22", "Tax (2022)"),
      field("y23", "Tax (2023)"),
    ]),
  ]);
  expect((await names()).tax).toEqual([
    ["Tax (2024)", "y24"],
    ["Tax (2022)", "y22"],
    ["Tax (2023)", "y23"],
  ]);
});

test("a title whose own number changes is renamed, so the title shown in the provider reads that field", async () => {
  if (!client) return;
  const { sync, mirrored } = await linkedVault();
  /** Syncs the titles; each must then name the field that has it, in its old row. */
  let rows: Record<string, string> = {};
  const shows = async (...titles: [ref: string, title: string][]) => {
    await sync([
      item(
        "tax",
        "Tax",
        titles.map(([ref, title]) => field(ref, title)),
      ),
    ]);
    const stored = (await mirrored()).tax!;
    expect(Object.fromEntries(stored.map(([name, ref]) => [name, ref]))).toEqual(
      Object.fromEntries(titles.map(([ref, title]) => [title, ref])),
    );
    const now = Object.fromEntries(stored.map(([, ref, id]) => [ref!, id!]));
    for (const ref of Object.keys(now)) if (rows[ref]) expect(now[ref]).toBe(rows[ref]!);
    rows = now;
  };
  await shows(["a", "Tax (2022)"]);
  await shows(["a", "Tax (2023)"]);
  await shows(["b", "Tax (2022)"], ["a", "Tax (2023)"]);
  // Both at once.
  await shows(["a", "Tax (2024)"], ["c", "Tax (2023)"], ["b", "Tax (2022)"]);
  // Swaps, also next to the plain title.
  await shows(["a", "Tax (2023)"], ["c", "Tax (2024)"], ["b", "Tax (2022)"]);
  await shows(["a", "Tax"], ["c", "Tax (2023)"], ["b", "Tax (2024)"]);
  await shows(["a", "Tax"], ["c", "Tax (2024)"], ["b", "Tax (2023)"]);
  await shows(["a", "Key (1)"], ["b", "Key (2)"]);
  await shows(["a", "Key (2)"], ["b", "Key (1)"]);
  await shows(["a", "Key (3)"], ["b", "Key (2)"]);
  await shows(["a", "Key (2)"], ["b", "Key (3)"]);
  // The number is dropped, and another field gets that title.
  await shows(["a", "Tax (2022)"]);
  await shows(["a", "Tax"], ["b", "Tax (2022)"]);
});

test("limit: a title's own small number next to the plain title looks like a duplicate's number", async () => {
  if (!client) return;
  const { sync, names } = await linkedVault();
  // Three titles "Key", "Key (2)" and "Key (3)", or three fields titled "Key":
  // both are listed like this, so the names stay on their fields.
  await sync([
    item("keys", "Keys", [field("a", "Key"), field("b", "Key (2)"), field("c", "Key (3)")]),
  ]);
  await sync([
    item("keys", "Keys", [field("a", "Key"), field("c", "Key (2)"), field("b", "Key (3)")]),
  ]);
  expect((await names()).keys).toEqual([
    ["Key", "a"],
    ["Key (3)", "c"],
    ["Key (2)", "b"],
  ]);
});

test("limit: a title's own small number can take the name of a deleted duplicate", async () => {
  if (!client) return;
  const { sync, names } = await linkedVault();
  const pins = (...fields: [ref: string, title: string][]) =>
    sync([
      item(
        "door",
        "Door",
        fields.map(([ref, title]) => field(ref, title)),
      ),
    ]);
  await pins(["a", "pin"], ["b", "pin (2)"]);
  // "c" is titled "pin (2)", which the adapter lists as its duplicate.
  await pins(["a", "pin"], ["b", "pin (2)"], ["c", "pin (2) (2)"]);
  const own = (await names()).door!.find(([, ref]) => ref === "c")![0]!;
  expect(own).not.toBe("pin (2)");
  await pins(["c", "pin (2)"]);
  expect((await names()).door).toEqual([["pin (2)", "c"]]);
});

test("duplicates are numbered up to 999, so a reorder never renames them", async () => {
  if (!client) return;
  const { sync, mirrored } = await linkedVault();
  const keys = (...refs: string[]) =>
    sync([
      item(
        "keys",
        "Keys",
        refs.map((ref, index) => field(ref, index ? `Key (${index + 1})` : "Key")),
      ),
    ]);
  const byRef = async () =>
    Object.fromEntries((await mirrored()).keys!.map(([name, ref, row]) => [ref!, [name, row]]));
  await sync([item("keys", "Keys", [field("a", "Key (999)")])]);
  await keys("a");
  await keys("a", "b", "c");
  const before = await byRef();
  expect(Object.values(before).map(([name]) => name)).toEqual(["Key (999)", "Key (2)", "Key (3)"]);
  await keys("a", "c", "b");
  expect(await byRef()).toEqual(before);
  await keys("c", "b", "a", "d");
  expect(await byRef()).toMatchObject(before);
  // A number a field still had before this sync is not handed on either.
  await keys("a", "c", "e");
  const { a, c, e } = await byRef();
  expect([a, c]).toEqual([before.a, before.c]);
  expect(e![0]).not.toBe("Key (2)");
});

test("titles that really are numbered keep their numbers next to the plain title", async () => {
  if (!client) return;
  // Titles that really are "key (3)" and "key (2)" keep them next to "key".
  const keys = await linkedVault();
  await keys.sync([item("keys", "Keys", [field("k1", "key")])]);
  await keys.sync([
    item("keys", "Keys", [field("k1", "key"), field("k3", "key (3)"), field("k2", "key (2)")]),
  ]);
  expect((await keys.names()).keys).toEqual([
    ["key", "k1"],
    ["key (3)", "k3"],
    ["key (2)", "k2"],
  ]);
});

test("same-named fields with names around and over the length limit follow their fields too", async () => {
  if (!client) return;
  const labels = [
    ...[107, 108, 109, 110, 111, 112, 113, 118, 120].map((length) => "x".repeat(length)),
    // Titles that end in a number of their own, cut by the adapters at 120.
    ...[100, 104, 105, 106, 107, 108, 109, 110, 111, 112, 113, 114, 118].flatMap((length) =>
      [" (2024)", " (2024) (7)"].map((number) => ("x".repeat(length) + number).slice(0, 120)),
    ),
  ];
  for (const label of labels) {
    const { sync, names } = await linkedVault();
    // The adapters cut a name at 120 characters, before the number they add.
    const second = `${label.slice(0, 116)} (2)`;
    await sync([item("door", "Door", [field("fa", label), field("fb", second)])]);
    const before = Object.fromEntries((await names()).door!.map(([name, ref]) => [ref, name]));
    expect(Object.keys(before).sort()).toEqual(["fa", "fb"]);
    expect(before.fa).not.toBe(before.fb);
    await sync([item("door", "Door", [field("fb", label), field("fa", second)])]);
    const after = Object.fromEntries((await names()).door!.map(([name, ref]) => [ref, name]));
    expect({ label, ...after }).toEqual({ label, ...before });
    await sync([item("door", "Door", [field("fb", label)])]);
    expect((await names()).door).toEqual([[before.fb!, "fb"]]);
  }
});

test("long titles cut through their own number keep their names as fields are added, reordered and deleted", async () => {
  if (!client) return;
  const namesOf = (rows: (string | undefined)[][]): Record<string, string> =>
    Object.fromEntries(rows.map(([name, ref]) => [ref!, name!]));
  // As the adapters' uniqueName: by position, cut before the number, untrimmed.
  const listed = (title: string, ids: string[]) => {
    const label = title.slice(0, 120).trim();
    const taken = new Set<string>();
    return ids.map((id) => {
      let name = label;
      for (let n = 2; taken.has(name.toLowerCase()); n += 1) {
        const suffix = ` (${n})`;
        name = `${label.slice(0, 120 - suffix.length)}${suffix}`;
      }
      taken.add(name.toLowerCase());
      return field(id, name);
    });
  };
  const endings = [
    " (2024)",
    " (12)",
    " (1) (2)",
    " (12) (3)",
    " (2024) (2)",
    " (1) (2) (3)",
    " (20",
  ];
  const lengths = [105, 106, 108, 110, 111, 112, 113, 114, 116];
  const { sync: syncAll, names: allNames } = await linkedVault();
  const titles = endings.flatMap((ending) => lengths.map((n) => "x".repeat(n) + ending));
  const syncTitles = async (...ids: string[]) => {
    await syncAll(titles.map((title, t) => item(`door-${t}`, `Door ${t}`, listed(title, ids))));
    const stored = await allNames();
    return titles.map((_, t) => namesOf(stored[`door-${t}`]!));
  };
  await syncTitles("fa", "fb");
  const three = await syncTitles("fc", "fa", "fb");
  const four = await syncTitles("fd", "fb", "fc", "fa");
  const left = await syncTitles("fc", "fd", "fb");
  titles.forEach((title, t) => {
    expect(new Set(Object.values(four[t]!)).size, title).toBe(4);
    expect(four[t]!, title).toEqual({ ...three[t]!, fd: four[t]!.fd! });
    const { fa: _deleted, ...rest } = four[t]!;
    expect(left[t]!, title).toEqual(rest);
  });
  // Different titles that the cut makes the same.
  const { sync, names } = await linkedVault();
  const one = field("f1", `${"x".repeat(112)}a (2024)`);
  const two = field("f2", `${"x".repeat(112)}b (2024)`);
  await sync([item("door", "Door", [one, two])]);
  const before = namesOf((await names()).door!);
  await sync([item("door", "Door", [two, one])]);
  expect(namesOf((await names()).door!)).toEqual(before);
});

test("the item's own value and its one-time code stay on their field after a reorder", async () => {
  if (!client) return;
  const { sync, primary, oneTimeCode } = await linkedVault();
  const listing = (fields: Field[], primaryFieldRef: string) => [
    { ...item("door", "Door", fields), primaryFieldRef },
  ];
  await sync(
    listing(
      [
        field("p1", "password"),
        field("p2", "password (2)"),
        field("t1", "code", "totp"),
        field("t2", "code (2)", "totp"),
      ],
      "p1",
    ),
  );
  expect([await primary(), await oneTimeCode()]).toEqual(["p1", "t1"]);
  await sync(
    listing(
      [
        field("p2", "password"),
        field("p1", "password (2)"),
        field("t2", "code", "totp"),
        field("t1", "code (2)", "totp"),
      ],
      "p2",
    ),
  );
  expect([await primary(), await oneTimeCode()]).toEqual(["p1", "t1"]);
  // Both name the item rather than a field, so they go to its next one.
  await sync(listing([field("p2", "password"), field("t2", "code", "totp")], "p2"));
  expect([await primary(), await oneTimeCode()]).toEqual(["p2", "t2"]);
});

test("the item's own value stays on its field when a file and a one-time code change places", async () => {
  if (!client) return;
  const { sync, primary } = await linkedVault();
  const file = field("f", "key", "file");
  const code = field("t", "code", "totp");
  for (const [first, second, expected] of [
    [file, code, "f"],
    [code, file, "t"],
  ] as const) {
    await sync([]);
    await sync([{ ...item("door", "Door", [first, second]), primaryFieldRef: null }]);
    expect(await primary()).toBe(expected);
    await sync([{ ...item("door", "Door", [second, first]), primaryFieldRef: null }]);
    expect(await primary()).toBe(expected);
    // A secret the listing names is a better pick.
    await sync([
      { ...item("door", "Door", [second, first, field("s", "pin")]), primaryFieldRef: "s" },
    ]);
    expect(await primary()).toBe("s");
  }
});

test("a better pick for the item's own value still replaces the current one", async () => {
  if (!client) return;
  const { sync, primary } = await linkedVault();
  await sync([{ ...item("door", "Door", [field("a", "alpha")]), primaryFieldRef: "a" }]);
  expect(await primary()).toBe("a");
  await sync([
    {
      ...item("door", "Door", [field("a", "alpha"), field("p", "password")]),
      primaryFieldRef: "p",
    },
  ]);
  expect(await primary()).toBe("p");
});

test("random edits: a field keeps its name and row until it is deleted or renamed", async () => {
  if (!client) return;
  const { sync, mirrored } = await linkedVault();
  let seed = 20261223;
  const random = (below: number) => {
    seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
    return Math.floor((seed / 0x80000000) * below);
  };
  const long = "y".repeat(118);
  // Titles with a small number of their own next to "pin" are the limit above.
  const titles = ["pin", "PIN", "Tax (2022)", "Tax (2023)", "Key (1)", "Tax", "note", long];
  // As the adapters number the titles of an item, in listing order.
  const listed = (fields: { ref: string; title: string }[]) => {
    const taken = new Set<string>();
    return fields.map(({ ref, title }) => {
      let name = title;
      for (let n = 2; taken.has(name.toLowerCase()); n += 1)
        name = `${title.slice(0, 120 - ` (${n})`.length)} (${n})`;
      taken.add(name.toLowerCase());
      return field(ref, name);
    });
  };
  let next = 0;
  const items = Array.from({ length: 25 }, (_, index) => ({
    ref: `item-${index}`,
    fields: [] as { ref: string; title: string }[],
  }));
  let before: Record<string, string[][]> = {};
  for (let round = 0; round < 30; round += 1) {
    const renamed = new Set<string>();
    for (const { fields } of items) {
      for (let edits = random(4); edits > 0; edits -= 1) {
        const at = random(Math.max(fields.length, 1));
        const action = random(5);
        if (action <= 1 || fields.length === 0) {
          fields.splice(at, 0, { ref: `f${(next += 1)}`, title: titles[random(titles.length)]! });
        } else if (action === 2) fields.splice(at, 1);
        else if (action === 3) fields.splice(random(fields.length), 0, ...fields.splice(at, 1));
        else {
          fields[at]!.title = titles[random(titles.length)]!;
          renamed.add(fields[at]!.ref);
        }
      }
    }
    const listing = items.map(({ ref, fields }) => item(ref, ref, listed(fields)));
    await sync(listing);
    const after = await mirrored();
    for (const { ref, fields } of items) {
      const rows = after[ref] ?? [];
      expect(rows.map(([, id]) => id)).toEqual(fields.map((each) => each.ref));
      expect(new Set(rows.map(([name]) => name!.toLowerCase())).size).toBe(rows.length);
      for (const [name, id, row] of before[ref] ?? []) {
        const now = rows.find((each) => each[1] === id);
        if (!now) continue;
        expect(now[2]).toBe(row!);
        // References ignore case, so a name may follow its title's case.
        if (!renamed.has(id!)) expect(now[0]!.toLowerCase()).toBe(name!.toLowerCase());
      }
    }
    await sync(listing);
    expect(await mirrored()).toEqual(after);
    before = after;
  }
});

test("fields without a usable id keep their names and rows while the listing is unchanged", async () => {
  if (!client) return;
  const { sync, mirrored } = await linkedVault();
  await sync([
    item("door", "Door", [field("fa", "pin"), field("fb", "pin (5)"), field("", "pin (2)")]),
  ]);
  const listing = [
    item("door", "Door", [
      field("fb", "pin"),
      field("", "pin (2)"),
      field("same", "pin (3)"),
      field("same", "pin (4)"),
    ]),
  ];
  await sync(listing);
  const first = await mirrored();
  await sync(listing);
  expect(await mirrored()).toEqual(first);
});
