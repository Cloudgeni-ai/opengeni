// Text PostgreSQL cannot store must not stop a vault's sync, and a change by
// field id must reach that field, not another one that has the given name.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { parseSecretReference, type SecretPrincipal } from "@opengeni/contracts";
import {
  createDb,
  createVault,
  ensureManagedAccessForUser,
  linkProviderVault,
  type DbClient,
  type VaultDbContext,
} from "@opengeni/db";
import { createVaultProviderRegistry, VaultProviderError } from "@opengeni/vaults";
import { createFakeVaultProvider } from "@opengeni/vaults/testing/fake-provider";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { createSecretResolver, createVaultService } from "../src/domain/vaults";
import { syncLinkedProviderVault } from "../src/domain/vaults/provider-sync";
import {
  observeProviderItemVersion,
  writeProviderVaultItemOutcome,
} from "../src/domain/vaults/provider-writes";

setDefaultTimeout(180_000);

let shared: SharedTestDatabase | null = null;
let client: DbClient | null = null;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("vault-unstorable-text");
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

async function person(db: DbClient["db"]) {
  const userId = `vault-text-${crypto.randomUUID()}`;
  const access = await ensureManagedAccessForUser(db, {
    userId,
    email: `${userId}@example.test`,
    name: "Vault test",
  });
  const grant = access.workspaceGrants[0]!;
  const context: VaultDbContext = {
    kind: "subject",
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    subjectId: `user:${userId}`,
  };
  const principal: SecretPrincipal = {
    kind: "human",
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    subjectId: context.subjectId,
    verifiedHuman: true,
    viaApiKey: false,
  };
  return { grant, context, principal };
}

type Resolver = ReturnType<typeof createSecretResolver>;
async function read(resolver: Resolver, path: string) {
  // Built at runtime so tooling never treats it as a live reference.
  const reference = parseSecretReference(["{{secret", `${path}}}`].join(":"));
  const resolved = await resolver.resolve([reference], {
    surface: "browser",
    toolName: "browser_act",
  });
  return ([...resolved.values()][0]!.material as { value: string }).value;
}

test("one item with text PostgreSQL cannot store does not stop the vault's sync", async () => {
  if (!client) return;
  const db = client.db;
  const { context, principal } = await person(db);
  const half = "\ud83d";
  const items = [
    {
      externalItemId: "good",
      name: "Good",
      fields: [{ externalFieldId: "p", name: "password", value: "good-value" }],
    },
    {
      externalItemId: "named",
      name: `Named${half}`,
      websites: [`https://a.example/${half}`],
      fields: [
        { externalFieldId: "p", name: `pin${half}`, value: "one" },
        { externalFieldId: "q", name: "pin\0", value: "two" },
      ],
    },
    {
      externalItemId: `id${half}`,
      name: "Odd id",
      fields: [{ externalFieldId: "f\0", name: "password", value: "odd" }],
    },
  ];
  const host = createFakeVaultProvider({
    vaults: [{ externalVaultId: "host", name: "Host", items }],
  });
  const providers = createVaultProviderRegistry({ host: async () => host });
  const vault = await linkProviderVault(db, context, {
    ownerKind: "workspace",
    name: "Host",
    source: "host",
    providerVaultRef: "host",
    mode: "read_write",
  });
  const mirrored = () =>
    shared!.admin<{ item: string; field: string; id: string }[]>`
      select item.name as item, field.name as field, field.id
      from vault_item_fields field join vault_items item on item.id = field.item_id
      where item.vault_id = ${vault.id} order by item.name, field.position`;
  const sync = () =>
    syncLinkedProviderVault({ db, context, vaultId: vault.id, providers, force: true });

  await sync();
  const first = await mirrored();
  expect(first.map((row) => [row.item, row.field])).toEqual([
    ["Good", "password"],
    ["Named\ufffd", "pin\ufffd"],
    ["Named\ufffd", "pin-"],
    ["Odd id", "password"],
  ]);
  // The stand-ins are stable: another sync keeps every row.
  await sync();
  expect([...(await mirrored())]).toEqual([...first]);

  const resolver = createSecretResolver({ db, encryptionKey: null, providers }, principal, {
    capabilityEnabled: true,
  });
  expect(await read(resolver, "Host/Good/password")).toBe("good-value");
  expect(await read(resolver, "Host/Named\ufffd/pin\ufffd")).toBe("one");
  // Its real id cannot be asked for, so it is not found rather than another's.
  await expect(read(resolver, "Host/Odd id/password")).rejects.toMatchObject({
    failures: [{ code: "not_found" }],
  });

  // Its stand-in is found again in a fresh listing and after a save.
  const deps = { db, context, encryptionKey: null, providers, resolveReference: async () => "" };
  const [odd] = await shared!.admin<{ ref: string }[]>`
    select provider_item_ref as ref from vault_items
    where vault_id = ${vault.id} and name = 'Odd id'`;
  expect(
    await observeProviderItemVersion(deps, { vault, providerItemRef: odd!.ref }),
  ).toMatchObject({ listed: true });
  const writeItem = host.writeItem!.bind(host);
  host.writeItem = async (...args) => ({
    ...(await writeItem(...args)),
    externalItemId: `id${half}`,
  });
  expect(
    await writeProviderVaultItemOutcome(deps, {
      vault,
      existing: null,
      change: { name: "Saved", type: "login", fields: [{ name: "password", value: "v" }] },
    }),
  ).toMatchObject({ status: "listed" });

  // A provider's error text is recorded even with half an emoji in it.
  host.listItems = async () => {
    throw new VaultProviderError("provider_auth_invalid", `refused ${half}`);
  };
  await sync().catch(() => undefined);
  const [state] = await shared!.admin<{ row: string }[]>`
    select to_jsonb(vaults)::text as row from vaults where id = ${vault.id}`;
  expect(state!.row).toContain("refused \ufffd");
});

test("a hosted field changed by id is that field, whichever one has the given name", async () => {
  if (!client) return;
  const db = client.db;
  const { grant, context, principal } = await person(db);
  const encryptionKey = new Uint8Array(32).fill(7);
  const service = createVaultService({ db, encryptionKey });
  const resolver = createSecretResolver({ db, encryptionKey }, principal, {
    capabilityEnabled: true,
  });
  const vault = await createVault(db, context, { name: "Team", ownerKind: "workspace" });
  const actor = { grant, viaApiKey: false } as Parameters<typeof service.updateItem>[0];
  let item = await service.createItem(actor, grant.workspaceId, vault.id, {
    name: "Door",
    type: "login",
    websites: [],
    fields: [
      { name: "a", kind: "concealed", value: "value-a" },
      { name: "b", kind: "concealed", value: "value-b" },
    ],
  } as Parameters<typeof service.createItem>[3]);
  const id = Object.fromEntries(item.fields.map((field) => [field.name, field.id]));
  type Change = NonNullable<Parameters<typeof service.updateItem>[3]["fields"]>;
  const update = async (fields: Change) => {
    item = await service.updateItem(actor, grant.workspaceId, item.id, {
      expectedGeneration: item.generation,
      fields,
    });
  };
  const values = async () => {
    const out: Record<string, string> = {};
    for (const field of item.fields) {
      out[`${Object.keys(id).find((key) => id[key] === field.id)}:${field.name}`] = await read(
        resolver,
        `Team/Door/${field.name}`,
      );
    }
    return out;
  };

  // "a" is listed first and has the name; the id says "b". Nothing is changed,
  // as two fields cannot share a name.
  await expect(update([{ fieldId: id.b!, name: "a", value: "new" }])).rejects.toMatchObject({
    code: "invalid_secret_name",
  });
  expect(await values()).toEqual({ "a:a": "value-a", "b:b": "value-b" });

  // Renames in one save go to their fields: b becomes c, then a becomes b.
  await update([
    { fieldId: id.b!, name: "c", value: "value-b2" },
    { fieldId: id.a!, name: "b", value: "value-a2" },
  ]);
  expect(await values()).toEqual({ "a:b": "value-a2", "b:c": "value-b2" });

  // Without an id, or with one that is gone, the name finds the field as before.
  await update([{ name: "B", value: "value-a3" }]);
  await update([{ fieldId: crypto.randomUUID(), name: "c", value: "value-b3" }]);
  expect(Object.values(await values()).sort()).toEqual(["value-a3", "value-b3"]);

  // Removing by id removes that field, not the one that has the given name.
  await update([{ fieldId: id.b!, name: "B", remove: true }]);
  expect(item.fields.map((field) => field.id)).toEqual([id.a!]);
});

test.each(["opengeni", "host"])(
  "a name freed in the same save is a new field (%s)",
  async (source) => {
    if (!client) return;
    const db = client.db;
    const { grant, context, principal } = await person(db);
    const encryptionKey = new Uint8Array(32).fill(7);
    const host = createFakeVaultProvider({
      vaults: [{ externalVaultId: "host", name: "Host" }],
      capabilities: {
        operations: {
          createItemTypes: ["login"],
          updateItem: true,
          removeField: true,
          archiveItem: true,
          archiveKind: "archive",
          deleteItem: false,
          restoreItem: false,
          readFiles: true,
          writeFiles: true,
          createTotp: true,
          updateTotp: true,
          createVault: false,
          restoreFieldHistory: false,
        },
      },
    });
    const providers = createVaultProviderRegistry({ host: async () => host });
    const service = createVaultService({ db, encryptionKey, providers });
    const resolver = createSecretResolver({ db, encryptionKey, providers }, principal, {
      capabilityEnabled: true,
    });
    const vault =
      source === "opengeni"
        ? await createVault(db, context, { name: "Team", ownerKind: "workspace" })
        : await linkProviderVault(db, context, {
            ownerKind: "workspace",
            name: "Team",
            source: "host",
            providerVaultRef: "host",
            mode: "read_write",
          });
    if (source === "host")
      await syncLinkedProviderVault({ db, context, vaultId: vault.id, providers, force: true });
    const actor = { grant, viaApiKey: false } as Parameters<typeof service.updateItem>[0];
    type Change = NonNullable<Parameters<typeof service.updateItem>[3]["fields"]>;
    let count = 0;
    /** Saves the changes to a fresh item with fields a and b; its values by name. */
    const save = async (changes: (id: { a: string; b: string }) => Change) => {
      const name = `Door ${(count += 1)}`;
      const item = await service.createItem(actor, grant.workspaceId, vault.id, {
        name,
        type: "login",
        websites: [],
        fields: [
          { name: "a", kind: "concealed", value: "old-a" },
          { name: "b", kind: "concealed", value: "old-b" },
        ],
      } as Parameters<typeof service.createItem>[3]);
      const id = (field: string) => item.fields.find((each) => each.name === field)!.id;
      const ids = { a: id("a"), b: id("b") };
      let failure: unknown;
      const saved = await service
        .updateItem(actor, grant.workspaceId, item.id, {
          expectedGeneration: item.generation,
          fields: changes(ids),
        })
        .catch(async (error) => {
          failure = error;
          return await service.getItem(actor, grant.workspaceId, item.id);
        });
      const values: Record<string, string> = {};
      for (const field of saved.fields)
        values[field.name] = await read(resolver, `Team/${name}/${field.name}`);
      return { values, code: (failure as { code?: string } | undefined)?.code };
    };

    // Renamed and removed fields free their name, whichever change comes first.
    const orders = (one: Change[number], two: Change[number]) => [
      [one, two],
      [two, one],
    ];
    for (const flip of [0, 1]) {
      // A connected vault can keep the old name for the renamed field.
      expect(
        await save(
          ({ a }) =>
            orders({ fieldId: a, name: "c", value: "moved" }, { name: "A", value: "new" })[flip]!,
        ),
      ).toEqual(
        source === "opengeni"
          ? { values: { A: "new", b: "old-b", c: "moved" }, code: undefined }
          : { values: { a: "old-a", b: "old-b" }, code: "vault_name_conflict" },
      );
      expect(
        await save(
          ({ b }) =>
            orders({ fieldId: b, name: "b", remove: true }, { name: "b", value: "new" })[flip]!,
        ),
      ).toEqual({ values: { a: "old-a", b: "new" }, code: undefined });
      expect(
        await save(() => orders({ name: "b", remove: true }, { name: "b", value: "new" })[flip]!),
      ).toEqual({ values: { a: "old-a", b: "new" }, code: undefined });
      // Two fields can't end up with one name.
      expect(
        await save(
          ({ a }) =>
            orders({ fieldId: a, name: "c", value: "moved" }, { name: "C", value: "new" })[flip]!,
        ),
      ).toEqual({ values: { a: "old-a", b: "old-b" }, code: "vault_name_conflict" });
    }

    // As before: a removed field's name can go to another one, and two changes
    // of one field both reach it.
    if (source === "opengeni") {
      expect(
        await save(({ a }) => [
          { name: "b", remove: true },
          { fieldId: a, name: "b", value: "moved" },
        ]),
      ).toEqual({ values: { b: "moved" }, code: undefined });
    }
    expect(
      await save(({ a }) => [
        { fieldId: a, name: "a", value: "first" },
        { name: "a", value: "last" },
      ]),
    ).toEqual({ values: { a: "last", b: "old-b" }, code: undefined });

    // Repeating a rename keeps the new name and the last value.
    if (source === "opengeni") {
      expect(
        await save(({ a }) => [
          { fieldId: a, name: "c", value: "first" },
          { fieldId: a, name: "c", value: "last" },
          { name: "a", value: "new" },
        ]),
      ).toEqual({ values: { a: "new", b: "old-b", c: "last" }, code: undefined });
    }
    // A field that ends up with its own name again does not free it.
    expect(
      await save(({ a }) => [
        { fieldId: a, name: "c", value: "first" },
        { fieldId: a, name: "a", value: "last" },
        { name: "c", value: "new" },
      ]),
    ).toEqual({ values: { a: "last", b: "old-b", c: "new" }, code: undefined });

    // Changes that contradict each other are refused with nothing changed.
    const untouched = { a: "old-a", b: "old-b" };
    expect(
      await save(({ a }) => [
        { fieldId: a, name: "c", value: "moved" },
        { name: "a", remove: true },
      ]),
    ).toEqual({ values: untouched, code: "vault_field_not_found" });
    expect(
      await save(({ b }) => [
        { fieldId: b, name: "b", remove: true },
        { fieldId: b, name: "b", value: "lost" },
      ]),
    ).toEqual({ values: untouched, code: "vault_field_not_found" });
    expect(
      await save(({ a, b }) => [
        { fieldId: a, name: "c", value: "moved" },
        { fieldId: b, name: "a", value: "moved-b" },
        { name: "a", value: "new" },
      ]),
    ).toEqual({ values: untouched, code: "vault_name_conflict" });

    // In a connected vault a field removed and added again keeps its kind when none is sent.
    if (source === "host") {
      const item = await service.createItem(actor, grant.workspaceId, vault.id, {
        name: "Kinds",
        type: "login",
        websites: [],
        fields: [{ name: "site", kind: "text", value: "old" }],
      } as Parameters<typeof service.createItem>[3]);
      const saved = await service.updateItem(actor, grant.workspaceId, item.id, {
        expectedGeneration: item.generation,
        fields: [
          { fieldId: item.fields[0]!.id, name: "site", remove: true },
          { name: "site", value: "new" },
        ],
      });
      expect(saved.fields.map(({ name, kind }) => [name, kind])).toEqual([["site", "text"]]);
      expect(await read(resolver, "Team/Kinds/site")).toBe("new");

      // The provider gets a removed field's own name, whatever name came with its id.
      const sent: Array<Array<[string, boolean]>> = [];
      const write = host.writeItem!.bind(host);
      host.writeItem = async (ctx, ref, input) => {
        sent.push(input.fields.map((field) => [field.name, field.remove === true]));
        return await write(ctx, ref, input);
      };
      await service.updateItem(actor, grant.workspaceId, item.id, {
        expectedGeneration: saved.generation,
        fields: [
          { fieldId: saved.fields[0]!.id, name: "door", remove: true },
          { name: "door", value: "opened" },
        ],
      });
      host.writeItem = write;
      expect(sent).toEqual([
        [
          ["site", true],
          ["door", false],
        ],
      ]);
      expect(await read(resolver, "Team/Kinds/door")).toBe("opened");

      // Text under a removed file's name is not taken for a file.
      const files = await service.createItem(actor, grant.workspaceId, vault.id, {
        name: "Files",
        type: "login",
        websites: [],
        fields: [{ name: "doc", kind: "file", fileBase64: btoa("file"), fileName: "doc.txt" }],
      } as Parameters<typeof service.createItem>[3]);
      const replaced = await service.updateItem(actor, grant.workspaceId, files.id, {
        expectedGeneration: files.generation,
        fields: [
          { fieldId: files.fields[0]!.id, name: "doc", remove: true },
          { name: "doc", value: "words" },
        ],
      });
      expect(replaced.fields.map(({ name, kind }) => [name, kind])).toEqual([["doc", "concealed"]]);
      expect(await read(resolver, "Team/Files/doc")).toBe("words");
    }
  },
);
