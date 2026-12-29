// A saved reference to a connected vault's field keeps reading that field
// when the provider reorders fields that share a name, deletes one of them or
// adds another (migration 2133): names follow the provider's field ids.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { parseSecretReference, SecretSaveInput, type SecretPrincipal } from "@opengeni/contracts";
import { createSecretResolver, createVaultService, syncLinkedProviderVault } from "@opengeni/core";
import {
  createDb,
  ensureManagedAccessForUser,
  linkProviderVault,
  type DbClient,
  type VaultDbContext,
} from "@opengeni/db";
import { createVaultProviderRegistry } from "@opengeni/vaults";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import type { SdkItem } from "../../../packages/vaults-onepassword/src/sdk";
import {
  createFakeOnePasswordSdk,
  fakeServiceAccountToken,
} from "../../../packages/vaults-onepassword/test/fake-sdk";

setDefaultTimeout(180_000);

const VAULT = "stickyvault0000000000000000";
const ITEM = "dooritem000000000000000000";
let shared: SharedTestDatabase | null = null;
let client: DbClient | null = null;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("vault-field-names-follow-fields");
  if (!shared) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1")
      throw new Error("Real PostgreSQL is required");
    return;
  }
  client = createDb(shared.appUrl, { max: 4 });
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
}, 180_000);

function pin(id: string): SdkItem["fields"][number] {
  return { id, title: "pin", fieldType: "Concealed", value: `value-of-${id}` } as never;
}

test("a saved field reference keeps its field when same-named fields are reordered, deleted or added", async () => {
  if (!client) return;
  const db = client.db;
  const userId = `vault-field-names-${crypto.randomUUID()}`;
  const access = await ensureManagedAccessForUser(db, {
    userId,
    email: `${userId}@example.test`,
    name: "Field names",
  });
  const grant = access.workspaceGrants[0]!;
  const subjectId = `user:${userId}`;
  const context: VaultDbContext = {
    kind: "subject",
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    subjectId,
  };
  const principal: SecretPrincipal = {
    kind: "human",
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    subjectId,
    verifiedHuman: true,
    viaApiKey: false,
  };
  const fake = createFakeOnePasswordSdk({
    vaults: [
      {
        id: VAULT,
        title: "Company",
        writable: true,
        items: [{ id: ITEM, title: "Door", category: "Login", fields: [pin("fa"), pin("fb")] }],
      },
    ],
  });
  const { createOnePasswordVaultProvider, OnePasswordClientCache } =
    await import("@opengeni/vaults-onepassword");
  const provider = createOnePasswordVaultProvider({
    token: fakeServiceAccountToken(),
    planTier: "family",
    sdk: fake.sdk,
    clientCache: new OnePasswordClientCache(),
  });
  const providers = createVaultProviderRegistry({ host: async () => provider });
  const vault = await linkProviderVault(db, context, {
    ownerKind: "workspace",
    name: "Company",
    source: "host",
    providerVaultRef: VAULT,
    mode: "read_write",
  });
  const resolver = createSecretResolver({ db, encryptionKey: null, providers }, principal, {
    capabilityEnabled: true,
  });
  const use = { surface: "browser", toolName: "browser_act" } as const;
  // Built at runtime so tooling never treats it as a live reference.
  const reference = (path: string) =>
    parseSecretReference(["{{secret", `Company/${path}}}`].join(":"));
  const read = async (path: string) => {
    const resolved = await resolver.resolve([reference(path)], use);
    return ([...resolved.values()][0]!.material as { value: string }).value;
  };
  const fieldsAre = async (fields: SdkItem["fields"]) => {
    const stored = fake.vaults.get(VAULT)!;
    const item = stored.items.get(ITEM)!;
    stored.items.set(ITEM, { ...item, fields, version: item.version + 1, updatedAt: new Date() });
    stored.contentVersion += 1;
    await syncLinkedProviderVault({ db, context, vaultId: vault.id, providers, force: true });
  };
  const mirrored = async () =>
    (
      await shared!.admin<{ name: string; ref: string }[]>`
        select field.name, field.provider_field_ref as ref
        from vault_item_fields field join vault_items item on item.id = field.item_id
        where item.vault_id = ${vault.id} order by field.position`
    ).map(({ name, ref }) => [name, ref]);

  await syncLinkedProviderVault({ db, context, vaultId: vault.id, providers, force: true });
  expect(await mirrored()).toEqual([
    ["pin", "fa"],
    ["pin (2)", "fb"],
  ]);
  expect(await read("Door/pin")).toBe("value-of-fa");

  // Reordered in the provider: each name stays on its field.
  await fieldsAre([pin("fb"), pin("fa")]);
  expect(await mirrored()).toEqual([
    ["pin (2)", "fb"],
    ["pin", "fa"],
  ]);
  expect(await read("Door/pin")).toBe("value-of-fa");
  expect(await read("Door/pin (2)")).toBe("value-of-fb");

  // A new duplicate, listed first, takes the next number.
  await fieldsAre([pin("fc"), pin("fb"), pin("fa")]);
  expect(await mirrored()).toEqual([
    ["pin (3)", "fc"],
    ["pin (2)", "fb"],
    ["pin", "fa"],
  ]);
  expect(await read("Door/pin (3)")).toBe("value-of-fc");

  // The first duplicate is deleted: its name is retired, not handed on.
  await fieldsAre([pin("fc"), pin("fb")]);
  expect(await mirrored()).toEqual([
    ["pin (3)", "fc"],
    ["pin (2)", "fb"],
  ]);
  await expect(read("Door/pin")).rejects.toMatchObject({ failures: [{ code: "not_found" }] });
  expect(await read("Door/pin (2)")).toBe("value-of-fb");
  expect(await read("Door/pin (3)")).toBe("value-of-fc");

  // Saving to the retired name does not overwrite the field listed as "pin".
  const service = createVaultService({ db, encryptionKey: null, providers });
  const save = (name: string, value: string) =>
    service.saveForAgent(
      principal,
      SecretSaveInput.parse({
        item: "Door",
        vault: "Company",
        mode: "update",
        fields: [{ name, value }],
      }),
    );
  const valuesAre = () =>
    fake.vaults
      .get(VAULT)!
      .items.get(ITEM)!
      .fields.map(({ id, value }) => [id, value]);
  await expect(save("pin", "overwritten")).rejects.toThrow('already has a field named "pin"');
  expect(valuesAre()).toEqual([
    ["fc", "value-of-fc"],
    ["fb", "value-of-fb"],
  ]);
  await save("pin (2)", "changed");
  expect(valuesAre()).toEqual([
    ["fc", "value-of-fc"],
    ["fb", "changed"],
  ]);
  expect(await read("Door/pin (2)")).toBe("changed");

  // Another new one, listed first, takes neither the retired nor a used name.
  await fieldsAre([pin("fd"), pin("fc"), pin("fb")]);
  expect(await mirrored()).toEqual([
    ["pin (4)", "fd"],
    ["pin (3)", "fc"],
    ["pin (2)", "fb"],
  ]);
  await expect(read("Door/pin")).rejects.toMatchObject({ failures: [{ code: "not_found" }] });
  expect(await read("Door/pin (4)")).toBe("value-of-fd");

  // A change by field id never reaches another field through its name.
  const before = valuesAre();
  const actor = { grant, viaApiKey: false } as Parameters<typeof service.updateItem>[0];
  const [door] = await shared!.admin<{ id: string }[]>`
    select id from vault_items where vault_id = ${vault.id}`;
  const rowIds = await shared!.admin<{ id: string; ref: string }[]>`
    select id, provider_field_ref as ref from vault_item_fields where item_id = ${door!.id}`;
  const update = async (field: {
    fieldId: string;
    name: string;
    value?: string;
    remove?: true;
  }) => {
    const { generation } = (
      await shared!.admin<{ generation: string }[]>`
      select generation from vault_items where id = ${door!.id}`
    )[0]!;
    return await service.updateItem(actor, grant.workspaceId, door!.id, {
      expectedGeneration: Number(generation),
      fields: [field],
    });
  };
  const fc = rowIds.find((row) => row.ref === "fc")!.id;
  for (const change of [{ value: "overwritten" }, { remove: true as const }]) {
    await expect(update({ fieldId: fc, name: "pin (2)", ...change })).rejects.toMatchObject({
      code: "vault_name_conflict",
    });
    await expect(
      update({ fieldId: crypto.randomUUID(), name: "pin (2)", ...change }),
    ).rejects.toMatchObject({ code: "vault_field_not_found" });
  }
  expect(valuesAre()).toEqual(before);
  await update({ fieldId: fc, name: "pin (3)", value: "changed by id" });
  expect(await read("Door/pin (3)")).toBe("changed by id");

  // A deleted "password" is not mistaken for another provider's name of "value".
  const named = (id: string, title: string) => ({ ...pin(id), title });
  await fieldsAre([named("p1", "password"), named("p2", "password"), named("v", "value")]);
  expect(await read("Door/password")).toBe("value-of-p1");
  await fieldsAre([named("p2", "password"), named("v", "value")]);
  await expect(read("Door/password")).rejects.toMatchObject({ failures: [{ code: "not_found" }] });
  expect(await read("Door/password (2)")).toBe("value-of-p2");
  // Without one, the names still stand in for each other.
  await fieldsAre([named("v", "value")]);
  expect(await read("Door/password")).toBe("value-of-v");

  // A title's own number is part of it: a reference written from the title
  // shown in the provider reads the field that has it (migration 2181).
  await fieldsAre([named("t", "Tax (2022)")]);
  await fieldsAre([named("u", "Tax (2022)"), named("t", "Tax (2023)")]);
  expect(await read("Door/Tax (2022)")).toBe("value-of-u");
  expect(await read("Door/Tax (2023)")).toBe("value-of-t");
  await fieldsAre([named("u", "Tax (2023)"), named("t", "Tax (2022)")]);
  expect(await read("Door/Tax (2022)")).toBe("value-of-t");
  expect(await read("Door/Tax (2023)")).toBe("value-of-u");

  // A title whose emoji falls on the 120-unit cut does not stop the vault's
  // sync, and the other fields keep their names. Mirrored names hold at most
  // 112 characters of a longer title.
  const long = `${"x".repeat(119)}\u{1f600}`;
  await fieldsAre([
    named("e", long),
    named("g", long),
    named("h", "half\ud83d"),
    named("t", "Tax (2022)"),
  ]);
  expect(await mirrored()).toEqual([
    ["x".repeat(112), "e"],
    [`${"x".repeat(112)} (2)`, "g"],
    ["half\ufffd", "h"],
    ["Tax (2022)", "t"],
  ]);
  expect(await read(`Door/${"x".repeat(112)}`)).toBe("value-of-e");
});
