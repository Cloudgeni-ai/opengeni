// A saved reference to a 1Password item or field keeps reading it across
// syncs. Every sync renames the mirror's fields from the listing and binds
// each name to the field listed under it, and new items are numbered in the
// order of their listed names, so the names the adapter lists must not change,
// also not between versions running side by side.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { parseSecretReference, type SecretPrincipal } from "@opengeni/contracts";
import { createSecretResolver, syncLinkedProviderVault } from "@opengeni/core";
import {
  createDb,
  ensureManagedAccessForUser,
  linkProviderVault,
  type DbClient,
  type VaultDbContext,
} from "@opengeni/db";
import { createVaultProviderRegistry } from "@opengeni/vaults";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  createFakeOnePasswordSdk,
  fakeServiceAccountToken,
} from "../../../packages/vaults-onepassword/test/fake-sdk";

setDefaultTimeout(180_000);

const VAULT = "rwvault00000000000000000000";
let shared: SharedTestDatabase | null = null;
let client: DbClient | null = null;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("onepassword-field-names");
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

test("saved references to 1Password items and fields with control characters in their names keep their target", async () => {
  if (!client) return;
  const db = client.db;
  const userId = `onepassword-field-names-${crypto.randomUUID()}`;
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
        items: [
          {
            title: "Door",
            category: "Login",
            fields: [
              { id: "fa", title: "\u009f", fieldType: "Concealed", value: "value-of-fa" },
              { id: "fb", title: "\u0085", fieldType: "Concealed", value: "value-of-fb" },
              { id: "fc", title: "\u009f", fieldType: "Concealed", value: "value-of-fc" },
              { id: "fd", title: "-", fieldType: "Concealed", value: "value-of-fd" },
            ],
          },
          {
            id: "item1",
            title: "\u0080b",
            category: "Login",
            fields: [
              {
                id: "password",
                title: "password",
                fieldType: "Concealed",
                value: "value-of-item1",
              },
            ],
          },
          {
            id: "item2",
            title: "-b",
            category: "Login",
            fields: [
              {
                id: "password",
                title: "password",
                fieldType: "Concealed",
                value: "value-of-item2",
              },
            ],
          },
        ],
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
    mode: "read_only",
  });
  const resolver = createSecretResolver({ db, encryptionKey: null, providers }, principal, {
    capabilityEnabled: true,
  });
  const use = { surface: "browser", toolName: "browser_act" } as const;
  const read = async (path: string) => {
    // Built at runtime so tooling never treats it as a live reference.
    const reference = parseSecretReference(["{{secret", `Company/${path}}}`].join(":"));
    const resolved = await resolver.resolve([reference], use);
    return ([...resolved.values()][0]!.material as { value: string }).value;
  };
  const mirrored = async () =>
    (
      await shared!.admin<{ name: string; ref: string }[]>`
        select field.name, field.provider_field_ref as ref
        from vault_item_fields field join vault_items item on item.id = field.item_id
        where item.vault_id = ${vault.id} and item.name = 'Door' order by field.position`
    ).map(({ name, ref }) => [name, ref]);

  // The names earlier versions gave these fields.
  const expected = [
    ["-", "fa"],
    ["- (2)", "fb"],
    ["- (2) (2)", "fc"],
    ["- (3)", "fd"],
  ];
  for (let sync = 0; sync < 2; sync += 1) {
    await syncLinkedProviderVault({ db, context, vaultId: vault.id, providers, force: true });
    expect(await mirrored()).toEqual(expected);
    expect(await read("Door/- (3)")).toBe("value-of-fd");
    expect(await read("Door/- (2) (2)")).toBe("value-of-fc");
    expect(await read("-b")).toBe("value-of-item2");
    expect(await read("-b (2)")).toBe("value-of-item1");
  }
});
