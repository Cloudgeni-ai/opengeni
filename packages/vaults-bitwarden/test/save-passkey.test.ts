// New passkeys kept in Bitwarden: on the login they belong to or on a new one,
// written as Bitwarden's own apps write them, and read back as they came.
import { beforeEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import {
  createProviderCallBudget,
  loginForPasskey,
  type ProviderPasskey,
  type VaultProviderContext,
  type VaultProviderError,
} from "@opengeni/vaults";
import { decryptString } from "../src/crypto";
import {
  connectBitwarden,
  createBitwardenVaultProvider,
  PERSONAL_VAULT_ID,
  resetBitwardenTokens,
} from "../src/provider";
import {
  FAKE_CLIENT_ID,
  FAKE_CLIENT_SECRET,
  FAKE_MASTER_PASSWORD,
  FAKE_SERVER,
  FakeBitwarden,
} from "./fake-server";

const context = (): VaultProviderContext => ({
  connectionId: "conn-fake",
  budget: createProviderCallBudget(50),
});

beforeEach(() => resetBitwardenTokens());

function passkey(overrides: Partial<ProviderPasskey> = {}): ProviderPasskey {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  return {
    credentialId: randomBytes(32).toString("base64url"),
    rpId: "shop.test",
    userHandle: Buffer.from("user handle 42").toString("base64url"),
    userName: "person@example.test",
    userDisplayName: "A Person",
    privateKey: privateKey.export({ format: "der", type: "pkcs8" }).toString("base64url"),
    signCount: 3,
    backupEligibility: true,
    backupState: true,
    ...overrides,
  };
}

async function setup() {
  const fake = await FakeBitwarden.create();
  const { credentials } = await connectBitwarden(
    {
      serverUrl: FAKE_SERVER,
      clientId: FAKE_CLIENT_ID,
      clientSecret: FAKE_CLIENT_SECRET,
      masterPassword: FAKE_MASTER_PASSWORD,
    },
    { fetch: fake.fetch },
  );
  const provider = createBitwardenVaultProvider({ credentials, fetch: fake.fetch });
  const save = async (input: ProviderPasskey, vault = PERSONAL_VAULT_ID) =>
    (
      await provider.savePasskey!(context(), vault, {
        passkey: input,
        name: "shop.test passkey for person@example.test",
        websites: ["https://shop.test"],
      })
    ).externalItemId;
  const refusal = async (input: ProviderPasskey, vault?: string) =>
    (await save(input, vault).catch((error: unknown) => error)) as VaultProviderError;
  const read = async (id: string, vault = PERSONAL_VAULT_ID) =>
    await provider.readPasskeys!(context(), vault, id);
  const item = async (id: string, vault = PERSONAL_VAULT_ID) =>
    (await provider.listItems(context(), vault)).find((each) => each.externalItemId === id)!;
  const writes = () => fake.requests.filter((request) => /^(PUT|POST) .*cipher/u.test(request));
  return { fake, provider, save, refusal, read, item, writes };
}

const SHOP = { username: "person@example.test", password: "pw", uri: "https://www.shop.test/in" };

describe("saving a passkey in Bitwarden", () => {
  test("goes on the only login for the site and account, which keeps everything else", async () => {
    const { fake, save, read, item } = await setup();
    const id = fake.addCipher(fake.login("Shop", { ...SHOP, notes: "keep" }));
    fake.addCipher(fake.login("Shop, someone else", { ...SHOP, username: "other@example.test" }));
    fake.addCipher(fake.login("Another site", { ...SHOP, uri: "https://notshop.test" }));
    const before = structuredClone(fake.ciphers.get(id)!);
    const saved = passkey();
    expect(await save(saved)).toBe(id);
    expect(await read(id)).toEqual([saved]);

    const after = fake.ciphers.get(id)!;
    expect(after.login.password).toBe(before.login.password);
    expect(after.login.uris).toEqual(before.login.uris);
    expect(after.notes).toBe(before.notes);
    expect(after.fields).toEqual([]);
    expect((await item(id)).fields.map(({ name }) => name)).toEqual([
      "username",
      "password",
      "notes",
    ]);
    // The entry as Bitwarden's own apps write it.
    const [stored] = after.login.fido2Credentials;
    const plain = Object.fromEntries(
      Object.entries(stored as Record<string, string>)
        .filter(([name]) => name !== "creationDate")
        .map(([name, value]) => [name, decryptString(value, fake.userKey)]),
    );
    expect(plain).toEqual({
      credentialId: `b64.${saved.credentialId}`,
      keyType: "public-key",
      keyAlgorithm: "ECDSA",
      keyCurve: "P-256",
      keyValue: saved.privateKey,
      rpId: "shop.test",
      rpName: "shop.test",
      userHandle: saved.userHandle!,
      userName: "person@example.test",
      userDisplayName: "A Person",
      counter: "3",
      discoverable: "true",
    });
  });

  test("makes a new login when none or several fit, or the one already has a passkey", async () => {
    const { fake, save, read, item } = await setup();
    const saved = passkey({ credentialId: randomBytes(16).toString("base64url") });
    const id = await save(saved);
    expect(await read(id)).toEqual([saved]);
    expect(await item(id)).toMatchObject({
      name: "shop.test passkey for person@example.test",
      type: "login",
      websites: ["https://shop.test"],
      username: "person@example.test",
    });
    // Sixteen bytes are a GUID to Bitwarden, as its own passkeys are.
    const stored = fake.ciphers.get(id)!.login.fido2Credentials[0].credentialId;
    expect(decryptString(stored, fake.userKey)).toMatch(
      /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u,
    );

    const second = await save(passkey());
    expect(second).not.toBe(id);
    expect(await read(id)).toEqual([saved]);
  });

  test("makes a new login when the one that fits is not to take it", async () => {
    const { fake, provider, read, item } = await setup();
    const id = fake.addCipher(fake.login("Shop", SHOP));
    const before = structuredClone(fake.ciphers.get(id)!);
    const saved = passkey();
    const input = { passkey: saved, name: "shop.test passkey", websites: ["https://shop.test"] };
    const { externalItemId } = await provider.savePasskey!(context(), PERSONAL_VAULT_ID, {
      ...input,
      notOn: [id],
    });
    expect(externalItemId).not.toBe(id);
    expect(await read(externalItemId)).toEqual([saved]);
    expect(await item(externalItemId)).toMatchObject({ name: "shop.test passkey" });
    expect(fake.ciphers.get(id)).toEqual(before);
  });

  test("a new login arrives with its passkeys, or not at all", async () => {
    const { provider, read, item, writes } = await setup();
    const login = {
      name: "Shop",
      type: "login" as const,
      websites: ["https://shop.test"],
      fields: [
        { name: "username", kind: "text" as const, value: "person@example.test" },
        { name: "password", kind: "concealed" as const, value: "pw" },
      ],
    };
    const passkeys = [
      passkey(),
      passkey({ userName: "second", backupEligibility: false, backupState: false }),
    ];
    const { externalItemId: id } = await provider.writeItem(context(), PERSONAL_VAULT_ID, {
      ...login,
      passkeys,
    });
    expect(await read(id)).toEqual(passkeys);
    expect((await item(id)).fields.map(({ name }) => name)).toEqual(["username", "password"]);
    const before = writes().length;
    const other = generateKeyPairSync("ed25519").privateKey.export({
      format: "der",
      type: "pkcs8",
    });
    const refused = provider.writeItem(context(), PERSONAL_VAULT_ID, {
      ...login,
      passkeys: [passkey({ privateKey: other.toString("base64url") })],
    });
    await expect(refused).rejects.toThrow("P-256");
    expect(writes()).toHaveLength(before);
  });

  test("saving the same passkey again makes no second copy", async () => {
    const { save, read, writes } = await setup();
    const saved = passkey();
    const id = await save(saved);
    const before = writes().length;
    expect(await save(saved)).toBe(id);
    expect(writes()).toHaveLength(before);
    expect(await read(id)).toHaveLength(1);
  });

  test("goes into the collection it is saved in, never on another vault's or an archived login", async () => {
    const { fake, save, read } = await setup();
    const team = fake.addCollection("Team");
    const own = fake.addCipher(fake.login("Shop", SHOP));
    const archived = fake.addCipher(
      { ...fake.login("Old shop", SHOP, fake.orgKey, fake.orgId), archivedDate: "2026-01-01" },
      [team],
    );
    const saved = passkey();
    const id = await save(saved, team);
    expect([own, archived]).not.toContain(id);
    expect(fake.ciphers.get(id)).toMatchObject({
      organizationId: fake.orgId,
      collectionIds: [team],
    });
    expect(await read(id, team)).toEqual([saved]);
    const readOnly = fake.addCollection("Read-only", { readOnly: true });
    expect((await setupRefusal(fake, saved, readOnly)).code).toBe("provider_permission_denied");
  });

  test("a key Bitwarden's apps can't sign with is refused before anything is written", async () => {
    const { fake, refusal, writes } = await setup();
    fake.addCipher(fake.login("Shop", SHOP));
    for (const { privateKey } of [
      generateKeyPairSync("rsa", { modulusLength: 2048 }),
      generateKeyPairSync("ed25519"),
      generateKeyPairSync("ec", { namedCurve: "P-384" }),
    ]) {
      const other = privateKey.export({ format: "der", type: "pkcs8" }).toString("base64url");
      const error = await refusal(passkey({ privateKey: other }));
      expect(error.code).toBe("provider_conflict");
      expect(error.message).toContain("P-256");
      expect(error.message).not.toContain(other);
    }
    expect(writes()).toEqual([]);
  });

  test("a passkey a site knows as not backed up reads back so, also after the login changes", async () => {
    const { fake, provider, save, read, item } = await setup();
    const id = fake.addCipher(fake.login("Shop", SHOP));
    const saved = passkey({ backupEligibility: false, backupState: false, userDisplayName: null });
    expect(await save(saved)).toBe(id);
    expect(await read(id)).toEqual([saved]);
    // Opengeni's own record is no field of the item, and can't be written as one.
    const listed = await item(id);
    expect(listed.fields.map(({ name }) => name)).toEqual(["username", "password"]);
    const change = (name: string) =>
      provider.writeItem(context(), PERSONAL_VAULT_ID, {
        externalItemId: id,
        name: "Shop",
        type: "login",
        websites: listed.websites,
        fields: [{ name, kind: "text", value: "x" }],
      });
    const error = (await change("opengeni.passkeys").catch((caught: unknown) => caught)) as Error;
    expect(error.message).toContain("reserved for Opengeni");
    await change("plan");
    expect(await read(id)).toEqual([saved]);
    // The count rises without losing it either.
    await provider.updatePasskeySignCount!(context(), PERSONAL_VAULT_ID, id, {
      credentialId: saved.credentialId,
      signCount: 8,
    });
    expect(await read(id)).toEqual([{ ...saved, signCount: 8 }]);

    const alone = passkey({ rpId: "other.test", backupEligibility: false, backupState: false });
    expect(await read(await save(alone))).toEqual([alone]);
  });

  async function setupRefusal(fake: FakeBitwarden, input: ProviderPasskey, vault: string) {
    resetBitwardenTokens();
    const { credentials } = await connectBitwarden(
      {
        serverUrl: FAKE_SERVER,
        clientId: FAKE_CLIENT_ID,
        clientSecret: FAKE_CLIENT_SECRET,
        masterPassword: FAKE_MASTER_PASSWORD,
      },
      { fetch: fake.fetch },
    );
    return (await createBitwardenVaultProvider({ credentials, fetch: fake.fetch }).savePasskey!(
      context(),
      vault,
      { passkey: input, name: "x", websites: [] },
    ).catch((error: unknown) => error)) as VaultProviderError;
  }
});

test("the login a passkey belongs on is the only one for its site and account", () => {
  const login = (website: string, username: string | null, hasPasskey = false) => ({
    websites: [website],
    username,
    hasPasskey,
  });
  const key = { rpId: "shop.test", userName: "Person@Example.test" };
  const fits = login("https://accounts.shop.test/login", "person@example.test");
  expect(loginForPasskey([fits, login("https://shop.test", "other")], key)).toBe(fits);
  expect(loginForPasskey([fits, login("shop.test", "person@example.test")], key)).toBeNull();
  expect(loginForPasskey([login("https://myshop.test", "person@example.test")], key)).toBeNull();
  expect(loginForPasskey([login("https://test", "person@example.test")], key)).toBeNull();
  expect(loginForPasskey([{ ...fits, hasPasskey: true }], key)).toBeNull();
  expect(loginForPasskey([fits], { ...key, userName: null })).toBeNull();
  expect(loginForPasskey([login("https://shop.test", null)], key)).toBeNull();
});
