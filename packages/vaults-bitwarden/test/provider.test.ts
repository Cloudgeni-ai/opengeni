import { beforeEach, describe, expect, test } from "bun:test";
import {
  createProviderCallBudget,
  generateSshKeyPair,
  VaultProviderError,
  type VaultProviderContext,
  type VaultProviderErrorCode,
} from "@opengeni/vaults";
import { runVaultProviderContractSuite } from "@opengeni/vaults/testing";
import {
  decryptString,
  encryptString,
  generateSymmetricKey,
  symmetricKeyBytes,
  toB64,
} from "../src/crypto";
import {
  connectBitwarden,
  createBitwardenVaultProvider,
  PERSONAL_VAULT_ID,
  resetBitwardenTokens,
  type BitwardenCredentials,
} from "../src/provider";
import {
  FAKE_CLIENT_ID,
  FAKE_CLIENT_SECRET,
  FAKE_MASTER_PASSWORD,
  FAKE_SERVER,
  FAKE_USER_ID,
  FakeBitwarden,
} from "./fake-server";

const TOTP_SEED = "JBSWY3DPEHPK3PXP";

const input = (
  overrides: Partial<
    Record<"serverUrl" | "clientId" | "clientSecret" | "masterPassword", string>
  > = {},
) => ({
  serverUrl: FAKE_SERVER,
  clientId: FAKE_CLIENT_ID,
  clientSecret: FAKE_CLIENT_SECRET,
  masterPassword: FAKE_MASTER_PASSWORD,
  ...overrides,
});

const context = (): VaultProviderContext => ({
  connectionId: "conn-fake",
  budget: createProviderCallBudget(50),
});

async function refusal(
  promise: Promise<unknown>,
  code: VaultProviderErrorCode,
): Promise<VaultProviderError> {
  const error = await promise.then(
    () => null,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(VaultProviderError);
  expect((error as VaultProviderError).code).toBe(code);
  return error as VaultProviderError;
}

async function connect(fake: FakeBitwarden, fetch = fake.fetch) {
  const connected = await connectBitwarden(input(), { fetch });
  return {
    ...connected,
    provider: createBitwardenVaultProvider({ credentials: connected.credentials, fetch }),
  };
}

function itemNamed(items: { name: string; externalItemId: string }[], name: string) {
  const found = items.find((item) => item.name === name);
  if (!found) throw new Error(`no item ${name}`);
  return found;
}

/** A non-login item in My vault, written as clients write it. */
function typedCipher(
  fake: FakeBitwarden,
  type: 2 | 3 | 4 | 5,
  name: string,
  values: Record<string, string>,
) {
  const section = { 2: "secureNote", 3: "card", 4: "identity", 5: "sshKey" }[type];
  const body: Record<string, any> = { ...fake.login(name, {}), type, login: null };
  body[section] =
    type === 2
      ? { type: 0 }
      : Object.fromEntries(
          Object.entries(values).map(([key, value]) => [key, encryptString(value, fake.userKey)]),
        );
  if (type === 2 && values.notes) body.notes = encryptString(values.notes, fake.userKey);
  return body;
}

beforeEach(() => resetBitwardenTokens());

runVaultProviderContractSuite("Bitwarden adapter (wire fake)", async () => {
  const fake = await FakeBitwarden.create();
  fake.addCipher(
    fake.login("Test Login", {
      username: "fixture@example.test",
      password: "fixture-password",
      totp: TOTP_SEED,
      uri: "https://fixture.example.test",
    }),
  );
  const readOnly = fake.addCollection("Read only", { readOnly: true });
  fake.addCipher(fake.login("Shared read", { username: "ro" }, fake.orgKey, fake.orgId), [
    readOnly,
  ]);
  const { provider } = await connect(fake);
  return {
    provider,
    externalVaultId: PERSONAL_VAULT_ID,
    readOnlyVaultId: readOnly,
    fixtureItemName: "Test Login",
    context,
  };
});

describe("Bitwarden setup", () => {
  test("stores the user key and endpoints, never the master password", async () => {
    const fake = await FakeBitwarden.create();
    const { credentials, accountName, accountId } = await connectBitwarden(input(), {
      fetch: fake.fetch,
    });
    expect(accountName).toBe("Agents@Example.test");
    expect(accountId).toBe(FAKE_USER_ID);
    expect(credentials).toEqual({
      serverUrl: FAKE_SERVER,
      apiUrl: `${FAKE_SERVER}/api`,
      identityUrl: `${FAKE_SERVER}/identity`,
      clientId: FAKE_CLIENT_ID,
      clientSecret: FAKE_CLIENT_SECRET,
      userKey: toB64(symmetricKeyBytes(fake.userKey)),
    });
    expect(JSON.stringify(credentials)).not.toContain(FAKE_MASTER_PASSWORD);
  });

  test("refuses an organization API key before sending anything", async () => {
    const fake = await FakeBitwarden.create();
    const error = await refusal(
      connectBitwarden(input({ clientId: `organization.${FAKE_USER_ID}` }), { fetch: fake.fetch }),
      "provider_auth_invalid",
    );
    expect(error.message).toContain("personal API key");
    expect(fake.requests).toEqual([]);
  });

  test("a wrong API key and a wrong master password are both provider_auth_invalid", async () => {
    const fake = await FakeBitwarden.create();
    await refusal(
      connectBitwarden(input({ clientSecret: "not-the-secret" }), { fetch: fake.fetch }),
      "provider_auth_invalid",
    );
    resetBitwardenTokens();
    const error = await refusal(
      connectBitwarden(input({ masterPassword: "wrong horse" }), { fetch: fake.fetch }),
      "provider_auth_invalid",
    );
    expect(error.message).toContain("master password");
  });

  test("a rate-limited login is provider_rate_limited with the server's retry time", async () => {
    const fake = await FakeBitwarden.create();
    fake.rateLimitLogins = true;
    const error = await refusal(
      connectBitwarden(input(), { fetch: fake.fetch }),
      "provider_rate_limited",
    );
    expect(error.retryAfterMs).toBe(30_000);
  });

  test("refuses a server whose configuration points the API at another site", async () => {
    const fake = await FakeBitwarden.create();
    fake.environment = {
      vault: FAKE_SERVER,
      api: "https://collector.example.net/api",
      identity: "https://collector.example.net/identity",
    };
    const error = await refusal(
      connectBitwarden(input(), { fetch: fake.fetch }),
      "provider_unavailable",
    );
    expect(error.message).toContain("another site");
    // The API key never left: only the configuration was read.
    expect(fake.requests).toEqual(["GET /api/config"]);
  });

  test("refuses plain http outside local development", async () => {
    const fake = await FakeBitwarden.create();
    const error = await refusal(
      connectBitwarden(input({ serverUrl: "http://vault.example.test" }), { fetch: fake.fetch }),
      "provider_auth_invalid",
    );
    expect(error.message).toContain("HTTPS");
    expect(fake.requests).toEqual([]);
  });
});

describe("Bitwarden adapter beyond the contract", () => {
  test("inventory includes only the username display hint from login values", async () => {
    const fake = await FakeBitwarden.create();
    fake.addCipher(
      fake.login("Login", {
        username: "alice@example.com",
        password: "must-not-leak",
        totp: TOTP_SEED,
      }),
    );
    fake.addCipher(fake.login("No username", {}));
    fake.addCipher(typedCipher(fake, 2, "Note", { notes: "private-note" }));
    const { provider } = await connect(fake);
    const items = await provider.listItems(context(), PERSONAL_VAULT_ID);
    expect(items.find((item) => item.name === "Login")!.username).toBe("alice@example.com");
    expect(items.find((item) => item.name === "No username")!.username).toBeNull();
    expect(items.find((item) => item.name === "Note")!.username).toBeNull();
    for (const secret of ["must-not-leak", TOTP_SEED, "private-note"])
      expect(JSON.stringify(items)).not.toContain(secret);
  });
  test("lists My vault first, then the collections this account can open", async () => {
    const fake = await FakeBitwarden.create();
    fake.addCipher(fake.login("Mine", { password: "p" }));
    const team = fake.addCollection("Team");
    const readOnly = fake.addCollection("Reference", { readOnly: true });
    fake.addCipher(fake.login("Team login", { password: "t" }, fake.orgKey, fake.orgId), [team]);
    fake.addCipher(fake.login("Both", { password: "b" }, fake.orgKey, fake.orgId), [
      team,
      readOnly,
    ]);
    const { provider } = await connect(fake);
    const vaults = await provider.listVaults(context());
    expect(
      vaults.map(({ externalVaultId, name, itemCount, writeAccess }) => ({
        externalVaultId,
        name,
        itemCount,
        writeAccess,
      })),
    ).toEqual([
      {
        externalVaultId: PERSONAL_VAULT_ID,
        name: "My vault",
        itemCount: 1,
        writeAccess: "read_write",
      },
      { externalVaultId: team, name: "Team", itemCount: 2, writeAccess: "read_write" },
      { externalVaultId: readOnly, name: "Reference", itemCount: 1, writeAccess: "read_only" },
    ]);
    const teamItems = await provider.listItems(context(), team);
    expect(teamItems.map((item) => item.name).sort()).toEqual(["Both", "Team login"]);
  });

  test("a collection name with an emoji at the cut is listed whole", async () => {
    const fake = await FakeBitwarden.create();
    const id = fake.addCollection(`${"x".repeat(119)}\u{1f600}`);
    const { provider } = await connect(fake);
    const vaults = await provider.listVaults(context());
    expect(vaults.find((vault) => vault.externalVaultId === id)!.name).toBe("x".repeat(119));
  });

  test("the change token moves when an item changes elsewhere", async () => {
    const fake = await FakeBitwarden.create();
    const id = fake.addCipher(fake.login("Mine", { password: "p" }));
    const { provider } = await connect(fake);
    const [before] = await provider.listVaults(context());
    fake.touch(id);
    const [after] = await provider.listVaults(context());
    expect(after!.contentVersion).not.toBe(before!.contentVersion);
  });

  test("a value is read again after a mirror check, however recent the last read", async () => {
    const fake = await FakeBitwarden.create();
    const id = fake.addCipher(fake.login("Rotating", { password: "first" }));
    const { provider } = await connect(fake);
    const ctx = context();
    const item = itemNamed(await provider.listItems(ctx, PERSONAL_VAULT_ID), "Rotating");
    const read = async (cacheEpoch: string) =>
      (
        await provider.readFields({ ...ctx, cacheEpoch }, PERSONAL_VAULT_ID, item.externalItemId, [
          "login.password",
        ])
      )[0]!.material;
    expect(await read("1")).toEqual({ type: "text", value: "first" });
    fake.touch(id, (cipher) => {
      cipher.login.password = encryptString("second", fake.userKey);
    });
    expect(await read("2")).toEqual({ type: "text", value: "second" });
  });

  test("a hide-passwords collection allows the username but not the password", async () => {
    const fake = await FakeBitwarden.create();
    const hidden = fake.addCollection("Use only", { hidePasswords: true });
    fake.addCipher(
      fake.login("Service", { username: "svc", password: "hidden" }, fake.orgKey, fake.orgId),
      [hidden],
    );
    const { provider } = await connect(fake);
    const item = itemNamed(await provider.listItems(context(), hidden), "Service");
    const [username] = await provider.readFields(context(), hidden, item.externalItemId, [
      "login.username",
    ]);
    expect(username!.material).toEqual({ type: "text", value: "svc" });
    await refusal(
      provider.readFields(context(), hidden, item.externalItemId, ["login.password"]),
      "provider_permission_denied",
    );
  });

  test("an item is only reachable through its own vault", async () => {
    const fake = await FakeBitwarden.create();
    const team = fake.addCollection("Team");
    fake.addCipher(fake.login("Team login", { password: "t" }, fake.orgKey, fake.orgId), [team]);
    const { provider } = await connect(fake);
    const item = itemNamed(await provider.listItems(context(), team), "Team login");
    await refusal(
      provider.readFields(context(), PERSONAL_VAULT_ID, item.externalItemId, ["login.password"]),
      "provider_not_found",
    );
  });

  test("creates an item in a collection under the organization's key", async () => {
    const fake = await FakeBitwarden.create();
    const team = fake.addCollection("Team");
    const { provider } = await connect(fake);
    const created = await provider.writeItem(context(), team, {
      name: "ogtest-team",
      type: "login",
      websites: [],
      fields: [{ name: "token", kind: "concealed", value: "s3cret" }],
    });
    const stored = fake.ciphers.get(created.externalItemId)!;
    expect(stored.organizationId).toBe(fake.orgId);
    expect(stored.collectionIds).toEqual([team]);
    const tokenField = created.fields.find((field) => field.name === "token")!;
    const [value] = await provider.readFields(context(), team, created.externalItemId, [
      tokenField.externalFieldId,
    ]);
    expect(value!.material).toEqual({ type: "text", value: "s3cret" });
  });

  test("a write that loses a race with another client is provider_conflict", async () => {
    const fake = await FakeBitwarden.create();
    const id = fake.addCipher(fake.login("Raced", { password: "p" }));
    const racing = (url: string, init: RequestInit) => {
      if (init.method === "PUT" && new URL(url).pathname === `/api/ciphers/${id}`) fake.touch(id);
      return fake.fetch(url, init);
    };
    const { provider } = await connect(fake, racing);
    const item = itemNamed(await provider.listItems(context(), PERSONAL_VAULT_ID), "Raced");
    await refusal(
      provider.writeItem(context(), PERSONAL_VAULT_ID, {
        externalItemId: item.externalItemId,
        name: "Raced",
        type: "login",
        websites: [],
        fields: [
          { externalFieldId: "login.password", name: "password", kind: "concealed", value: "q" },
        ],
      }),
      "provider_conflict",
    );
  });

  test("updates and removes a card's and an identity's own fields", async () => {
    const fake = await FakeBitwarden.create();
    const cardId = fake.addCipher(
      typedCipher(fake, 3, "Company card", {
        cardholderName: "A Person",
        number: "4111111111111111",
        code: "123",
      }),
    );
    const identityId = fake.addCipher(
      typedCipher(fake, 4, "Me", { firstName: "A", email: "a@example.test", phone: "+1 555 0100" }),
    );
    const { provider } = await connect(fake);
    const ctx = context();
    const items = await provider.listItems(ctx, PERSONAL_VAULT_ID);
    const card = itemNamed(items, "Company card");
    const identity = itemNamed(items, "Me");

    await provider.writeItem(ctx, PERSONAL_VAULT_ID, {
      externalItemId: card.externalItemId,
      name: "Company card",
      type: "card",
      websites: [],
      fields: [
        {
          externalFieldId: "card.number",
          name: "number",
          kind: "concealed",
          value: "5555555555554444",
        },
        { externalFieldId: "card.code", name: "security code", kind: "concealed", remove: true },
        { name: "expiry month", kind: "text", value: "07" },
      ],
    });
    await provider.writeItem(ctx, PERSONAL_VAULT_ID, {
      externalItemId: identity.externalItemId,
      name: "Me",
      type: "identity",
      websites: [],
      fields: [
        { externalFieldId: "identity.email", name: "email", kind: "text", value: "b@example.test" },
        { externalFieldId: "identity.phone", name: "phone", kind: "text", remove: true },
      ],
    });

    const storedCard = fake.ciphers.get(cardId)!;
    expect(storedCard.type).toBe(3);
    expect(storedCard.card.code).toBeNull();
    const cardValues = await provider.readFields(ctx, PERSONAL_VAULT_ID, card.externalItemId, [
      "card.number",
      "card.expMonth",
      "card.cardholderName",
    ]);
    expect(cardValues.map((value) => value.material)).toEqual([
      { type: "text", value: "5555555555554444" },
      { type: "text", value: "07" },
      { type: "text", value: "A Person" },
    ]);

    const storedIdentity = fake.ciphers.get(identityId)!;
    expect(storedIdentity.identity.phone).toBeNull();
    const identityValues = await provider.readFields(
      ctx,
      PERSONAL_VAULT_ID,
      identity.externalItemId,
      ["identity.email", "identity.firstName"],
    );
    expect(identityValues.map((value) => value.material)).toEqual([
      { type: "text", value: "b@example.test" },
      { type: "text", value: "A" },
    ]);
  });

  test("an update keeps passkeys, match rules, linked fields, history and settings it does not model", async () => {
    const fake = await FakeBitwarden.create();
    const enc = (value: string) => encryptString(value, fake.userKey);
    const body = fake.login("Everything", {
      username: "user",
      password: "old-password",
      uri: "https://example.test/login",
    });
    const passkey = {
      credentialId: enc("credential-id"),
      keyType: enc("public-key"),
      keyAlgorithm: enc("ECDSA"),
      keyCurve: enc("P-256"),
      keyValue: enc("private-key-value"),
      rpId: enc("example.test"),
      counter: enc("0"),
      discoverable: enc("true"),
      creationDate: "2026-09-01T00:00:00.000Z",
    };
    body.login.fido2Credentials = [passkey];
    body.login.uris[0].match = 3;
    body.fields = [{ name: enc("login name"), value: null, type: 3, linkedId: 100 }];
    body.passwordHistory = [{ password: enc("older"), lastUsedDate: "2026-08-01T00:00:00.000Z" }];
    body.favorite = true;
    body.reprompt = 1;
    body.folderId = "3c4a5b6c-0000-4000-8000-000000000001";
    const id = fake.addCipher(body);
    fake.addAttachment(id, "notes.txt", new TextEncoder().encode("hello"), fake.userKey);
    const attachments = fake.ciphers.get(id)!.attachments;
    const { provider } = await connect(fake);
    const item = itemNamed(await provider.listItems(context(), PERSONAL_VAULT_ID), "Everything");

    await provider.writeItem(context(), PERSONAL_VAULT_ID, {
      externalItemId: item.externalItemId,
      name: "Everything",
      type: "login",
      websites: ["https://example.test/login"],
      fields: [
        {
          externalFieldId: "login.password",
          name: "password",
          kind: "concealed",
          value: "new-password",
        },
      ],
    });

    const stored = fake.ciphers.get(id)!;
    expect(stored.login.fido2Credentials).toEqual([passkey]);
    expect(stored.login.uris).toEqual(body.login.uris);
    expect(stored.fields).toEqual(body.fields);
    expect(stored.attachments).toEqual(attachments);
    expect(stored.favorite).toBe(true);
    expect(stored.reprompt).toBe(1);
    expect(stored.folderId).toBe(body.folderId);
    expect(stored.passwordHistory).toHaveLength(2);
    expect(stored.passwordHistory[0].password).toBe(body.login.password);
    expect(stored.passwordHistory[1]).toEqual(body.passwordHistory[0]);
  });

  test("an SSH key is created and its key pair replaced here, as a Bitwarden SSH key", async () => {
    const fake = await FakeBitwarden.create();
    const { provider } = await connect(fake);
    const first = generateSshKeyPair("ed25519");
    const created = await provider.writeItem(context(), PERSONAL_VAULT_ID, {
      name: "Deploy key",
      type: "ssh_key",
      websites: [],
      fields: [
        { name: "private key", kind: "concealed", value: first.privateKey },
        { name: "public key", kind: "text", value: first.publicKey },
        { name: "fingerprint", kind: "text", value: first.fingerprint },
      ],
    });
    expect([created.type, created.category ?? null]).toEqual(["ssh_key", null]);
    const id = created.externalItemId;
    const sshKeyOf = () => {
      const stored = fake.ciphers.get(id)!;
      expect(stored.type).toBe(5);
      return Object.fromEntries(
        ["privateKey", "publicKey", "keyFingerprint"].map((key) => [
          key,
          decryptString(stored.sshKey[key], fake.userKey),
        ]),
      );
    };
    expect(sshKeyOf()).toEqual({
      privateKey: first.privateKey,
      publicKey: first.publicKey,
      keyFingerprint: first.fingerprint,
    });

    const next = generateSshKeyPair("ed25519");
    await provider.writeItem(context(), PERSONAL_VAULT_ID, {
      externalItemId: id,
      name: "Deploy key (rotated)",
      type: "ssh_key",
      websites: [],
      fields: [
        {
          externalFieldId: "sshKey.privateKey",
          name: "private key",
          kind: "concealed",
          value: next.privateKey,
        },
        {
          externalFieldId: "sshKey.publicKey",
          name: "public key",
          kind: "text",
          value: next.publicKey,
        },
        {
          externalFieldId: "sshKey.keyFingerprint",
          name: "fingerprint",
          kind: "text",
          value: next.fingerprint,
        },
        { name: "notes", kind: "text", value: "rotated" },
      ],
    });
    expect(sshKeyOf()).toEqual({
      privateKey: next.privateKey,
      publicKey: next.publicKey,
      keyFingerprint: next.fingerprint,
    });
  });

  test("cards, identities and categorized API keys are created as their own Bitwarden types", async () => {
    const fake = await FakeBitwarden.create();
    const { provider } = await connect(fake);
    const card = await provider.writeItem(context(), PERSONAL_VAULT_ID, {
      name: "Card",
      type: "card",
      websites: [],
      fields: [
        { name: "cardholder name", kind: "text", value: "Ada Example" },
        { name: "cvv", kind: "concealed", value: "123" },
        { name: "number", kind: "concealed", value: "4111111111111111" },
      ],
    });
    expect([card.type, card.category ?? null]).toEqual(["card", null]);
    expect(fake.ciphers.get(card.externalItemId)!.type).toBe(3);
    const [code] = await provider.readFields(context(), PERSONAL_VAULT_ID, card.externalItemId, [
      card.fields.find((field) => field.name === "security code")!.externalFieldId,
    ]);
    expect(code!.material).toEqual({ type: "text", value: "123" });

    const identity = await provider.writeItem(context(), PERSONAL_VAULT_ID, {
      name: "Me",
      type: "identity",
      category: "person",
      websites: [],
      fields: [{ name: "first name", kind: "text", value: "Ada" }],
    });
    expect(identity).toMatchObject({ type: "identity", category: "person" });
    expect(fake.ciphers.get(identity.externalItemId)!.type).toBe(4);

    const database = await provider.writeItem(context(), PERSONAL_VAULT_ID, {
      name: "DB",
      type: "api_key",
      category: "database",
      websites: [],
      fields: [{ name: "value", kind: "concealed", value: "pg" }],
    });
    expect(database).toMatchObject({ type: "api_key", category: "database" });
    expect(database.fields.map((field) => field.name)).toEqual(["value"]);
    const listed = itemNamed(await provider.listItems(context(), PERSONAL_VAULT_ID), "DB");
    expect(listed).toMatchObject({ type: "api_key", category: "database" });
  });

  test("an item's type can't change", async () => {
    const fake = await FakeBitwarden.create();
    fake.addCipher(typedCipher(fake, 2, "Plain note", { notes: "text" }));
    const { provider } = await connect(fake);
    const item = itemNamed(await provider.listItems(context(), PERSONAL_VAULT_ID), "Plain note");
    await refusal(
      provider.writeItem(context(), PERSONAL_VAULT_ID, {
        externalItemId: item.externalItemId,
        name: "Plain note",
        type: "login",
        websites: [],
        fields: [],
      }),
      "provider_conflict",
    );
  });

  test("an update to a shared item keeps its organization and collections", async () => {
    const fake = await FakeBitwarden.create();
    const team = fake.addCollection("Team");
    const other = fake.addCollection("Other");
    const id = fake.addCipher(
      fake.login("Team login", { password: "t" }, fake.orgKey, fake.orgId),
      [team, other],
    );
    const { provider } = await connect(fake);
    const item = itemNamed(await provider.listItems(context(), team), "Team login");
    await provider.writeItem(context(), team, {
      externalItemId: item.externalItemId,
      name: "Team login",
      type: "login",
      websites: [],
      fields: [
        { externalFieldId: "login.password", name: "password", kind: "concealed", value: "u" },
      ],
    });
    const stored = fake.ciphers.get(id)!;
    expect(stored.organizationId).toBe(fake.orgId);
    expect(stored.collectionIds).toEqual([team, other]);
    const [value] = await provider.readFields(context(), other, item.externalItemId, [
      "login.password",
    ]);
    expect(value!.material).toEqual({ type: "text", value: "u" });
  });

  test("reads an attachment as bytes", async () => {
    const fake = await FakeBitwarden.create();
    const id = fake.addCipher(fake.login("With file", { username: "u" }));
    const bytes = new TextEncoder().encode("-----BEGIN KEY-----\nabc\n-----END KEY-----\n");
    fake.addAttachment(id, "deploy.pem", bytes, fake.userKey);
    const { provider } = await connect(fake);
    const item = (await provider.listItems(context(), PERSONAL_VAULT_ID))[0]!;
    const file = item.fields.find((field) => field.kind === "file")!;
    expect(file.name).toBe("deploy.pem");
    const [value] = await provider.readFields(context(), PERSONAL_VAULT_ID, item.externalItemId, [
      file.externalFieldId,
    ]);
    expect(value!.material).toEqual({ type: "bytes", value: bytes });
  });

  test("archiving uses Bitwarden's Archive for this account; the item stays listed, archived", async () => {
    const fake = await FakeBitwarden.create();
    const id = fake.addCipher(fake.login("Old", { password: "p" }));
    const { provider } = await connect(fake);
    const [vault] = await provider.listVaults(context());
    expect(vault!.operations?.archiveKind ?? "archive").toBe("archive");
    expect(vault!.itemCount).toBe(1);
    await provider.archiveItem(context(), PERSONAL_VAULT_ID, id);
    expect(fake.requests).toContain(`PUT /api/ciphers/${id}/archive`);
    expect(fake.ciphers.get(id)!.deletedDate).toBeNull();
    const [item] = await provider.listItems(context(), PERSONAL_VAULT_ID);
    expect(item!.externalItemId).toBe(id);
    expect(item!.archivedAt).toBeString();
    const [after] = await provider.listVaults(context());
    expect(after!.itemCount).toBe(0);
    expect(after!.contentVersion).not.toBe(vault!.contentVersion);
  });

  test("an update keeps the item archived (Vaultwarden unarchives when archivedDate is left out)", async () => {
    const fake = await FakeBitwarden.create();
    const id = fake.addCipher(fake.login("Old", { password: "p" }));
    const { provider } = await connect(fake);
    await provider.archiveItem(context(), PERSONAL_VAULT_ID, id);
    const archivedDate = fake.ciphers.get(id)!.archivedDate;
    await provider.writeItem(context(), PERSONAL_VAULT_ID, {
      externalItemId: id,
      name: "Old",
      type: "login",
      websites: [],
      fields: [
        { externalFieldId: "login.password", name: "password", kind: "concealed", value: "q" },
      ],
    });
    expect(fake.ciphers.get(id)!.archivedDate).toBe(archivedDate);
  });

  test("without Bitwarden's Archive, archiving moves the item to the trash", async () => {
    const fake = await FakeBitwarden.create();
    fake.archiveFeature = false;
    const id = fake.addCipher(fake.login("Old", { password: "p" }));
    const { provider } = await connect(fake);
    const [vault] = await provider.listVaults(context());
    expect(vault!.operations?.archiveKind).toBe("trash");
    await provider.archiveItem(context(), PERSONAL_VAULT_ID, id);
    expect(fake.ciphers.get(id)!.deletedDate).toBeString();
    expect(await provider.listItems(context(), PERSONAL_VAULT_ID)).toEqual([]);
  });

  test("every request declares a client version, so SSH keys sync", async () => {
    const fake = await FakeBitwarden.create();
    fake.addCipher(
      typedCipher(fake, 5, "Deploy key", {
        privateKey: "-----BEGIN OPENSSH PRIVATE KEY-----\nx\n-----END OPENSSH PRIVATE KEY-----",
        publicKey: "ssh-ed25519 AAAA",
        keyFingerprint: "SHA256:abc",
      }),
    );
    const { provider } = await connect(fake);
    const items = await provider.listItems(context(), PERSONAL_VAULT_ID);
    expect(itemNamed(items, "Deploy key")).toBeDefined();
    const id = fake.addCipher(fake.login("Mine", { password: "p" }));
    await provider.writeItem(context(), PERSONAL_VAULT_ID, {
      externalItemId: id,
      name: "Mine",
      type: "login",
      websites: [],
      fields: [
        { name: "key", kind: "file", file: { name: "k", bytes: new Uint8Array([1, 2, 3]) } },
      ],
    });
    await provider.archiveItem(context(), PERSONAL_VAULT_ID, id);
    expect(fake.requests.length).toBeGreaterThan(5);
    expect(fake.unversioned).toEqual([]);
  });

  test("API keys and files are created as secure notes; their fields and files keep their names", async () => {
    const fake = await FakeBitwarden.create();
    const { provider } = await connect(fake);
    const apiKey = await provider.writeItem(context(), PERSONAL_VAULT_ID, {
      name: "Payments API",
      type: "api_key",
      websites: [],
      fields: [{ name: "credential", kind: "concealed", value: "sk_test_1" }],
    });
    expect(fake.ciphers.get(apiKey.externalItemId)!.type).toBe(2);
    const credential = apiKey.fields.find((field) => field.name === "credential")!;
    const [value] = await provider.readFields(context(), PERSONAL_VAULT_ID, apiKey.externalItemId, [
      credential.externalFieldId,
    ]);
    expect(value!.material).toEqual({ type: "text", value: "sk_test_1" });

    const bytes = new TextEncoder().encode("apiVersion: v1\n");
    const file = await provider.writeItem(context(), PERSONAL_VAULT_ID, {
      name: "kubeconfig",
      type: "file",
      websites: [],
      fields: [{ name: "file", kind: "file", file: { name: "config.yaml", bytes } }],
    });
    const attachment = file.fields.find((field) => field.kind === "file")!;
    expect(attachment.name).toBe("file");
    const [read] = await provider.readFields(context(), PERSONAL_VAULT_ID, file.externalItemId, [
      attachment.externalFieldId,
    ]);
    expect(read!.material).toEqual({ type: "bytes", value: bytes });
  });

  test("a mirrored name that differs only in its number does not rename the field", async () => {
    const fake = await FakeBitwarden.create();
    const custom = (name: string, value: string) => ({
      name: encryptString(name, fake.userKey),
      value: encryptString(value, fake.userKey),
      type: 1,
      linkedId: null,
    });
    const { provider } = await connect(fake);
    for (const [password, mirrored] of [
      // A login password was added later: listed as "password (2)".
      ["login-pw", "password"],
      // The login password was deleted: listed as "password".
      [undefined, "password (2)"],
    ] as const) {
      const id = fake.addCipher({
        ...fake.login("Door", password ? { password } : {}),
        fields: [custom("password", "old")],
      });
      const listed = (await provider.listItems(context(), PERSONAL_VAULT_ID)).find(
        (item) => item.externalItemId === id,
      )!;
      const target = listed.fields.find((field) => field.externalFieldId !== "login.password")!;
      const write = (name: string, renamed?: true) =>
        provider.writeItem(context(), PERSONAL_VAULT_ID, {
          externalItemId: id,
          name: "Door",
          type: "login",
          websites: [],
          fields: [
            {
              externalFieldId: target.externalFieldId,
              name,
              ...(renamed ? { renamed } : {}),
              kind: "concealed",
              value: "new",
            },
          ],
        });
      await write(mirrored);
      const stored = () =>
        fake.ciphers
          .get(id)!
          .fields.map((field: { name: string; value: string }) => [
            decryptString(field.name, fake.userKey),
            decryptString(field.value, fake.userKey),
          ]);
      expect(stored()).toEqual([["password", "new"]]);
      // A real rename still goes through.
      await write("door code");
      expect(stored()).toEqual([["door code", "new"]]);
    }
  });

  test("a name freed in the same write is saved for the new field", async () => {
    const fake = await FakeBitwarden.create();
    const { provider } = await connect(fake);
    const id = fake.addCipher({
      ...fake.login("Door", { password: "login-pw" }),
      fields: [
        {
          name: encryptString("pin", fake.userKey),
          value: encryptString("old", fake.userKey),
          type: 1,
          linkedId: null,
        },
      ],
    });
    const listed = (await provider.listItems(context(), PERSONAL_VAULT_ID)).find(
      (item) => item.externalItemId === id,
    )!;
    const { externalFieldId } = listed.fields.find((field) => field.name === "pin")!;
    const write = (freed: { name: string; renamed?: true; remove?: true; value?: string }) =>
      provider.writeItem(context(), PERSONAL_VAULT_ID, {
        externalItemId: id,
        name: "Door",
        type: "login",
        websites: [],
        fields: [
          { externalFieldId, kind: "concealed", ...freed },
          { name: "pin", kind: "concealed", value: "new" },
        ],
      });
    const stored = () =>
      fake.ciphers
        .get(id)!
        .fields.map((field: { name: string; value: string }) => [
          decryptString(field.name, fake.userKey),
          decryptString(field.value, fake.userKey),
        ]);
    await write({ name: "pin", remove: true });
    expect(stored()).toEqual([["pin", "new"]]);
    await write({ name: "code", renamed: true, value: "kept" });
    expect(stored()).toEqual([
      ["code", "kept"],
      ["pin", "new"],
    ]);
  });

  test("a built-in field removed by id and added again in one write holds the new value", async () => {
    const fake = await FakeBitwarden.create();
    const { provider } = await connect(fake);
    const seed = "otpauth://totp/Door?secret=JBSWY3DPEHPK3PXP";
    const create = (item: Omit<Parameters<typeof provider.writeItem>[2], "websites">) =>
      provider.writeItem(context(), PERSONAL_VAULT_ID, { ...item, websites: [] });
    const login = await create({
      name: "Door",
      type: "login",
      fields: [
        { name: "username", kind: "text", value: "me" },
        { name: "password", kind: "concealed", value: "old" },
        { name: "one-time password", kind: "totp", value: seed },
        { name: "notes", kind: "text", value: "old note" },
      ],
    });
    const card = await create({
      name: "Card",
      type: "card",
      fields: [
        { name: "number", kind: "concealed", value: "4111111111111111" },
        { name: "expiry month", kind: "text", value: "12" },
      ],
    });
    const listed = async (id: string) =>
      (await provider.listItems(context(), PERSONAL_VAULT_ID)).find(
        (item) => item.externalItemId === id,
      )!;
    for (const { externalItemId: id } of [login, card]) {
      for (const { externalFieldId, name, kind } of (await listed(id)).fields) {
        for (const reverse of [false, true]) {
          const item = await listed(id);
          const value = kind === "totp" ? seed.replace("JBSW", "KBSW") : reverse ? "7" : "8";
          const fields = [
            { externalFieldId, name, kind, remove: true as const },
            { name, kind, value },
          ];
          await provider.writeItem(context(), PERSONAL_VAULT_ID, {
            externalItemId: id,
            name: item.name,
            type: item.type,
            websites: [],
            fields: reverse ? fields.reverse() : fields,
          });
          const after = await listed(id);
          expect(after.fields.map((field) => [field.externalFieldId, field.name])).toEqual(
            item.fields.map((field) => [field.externalFieldId, field.name]),
          );
          const [stored] = await provider.readFields(context(), PERSONAL_VAULT_ID, id, [
            externalFieldId,
          ]);
          expect(JSON.stringify(stored!.material)).toContain(
            kind === "totp" ? "KBSWY3DPEHPK3PXP" : value,
          );
        }
      }
    }
  });

  test("a built-in field added again keeps its place whatever kind is sent", async () => {
    const fake = await FakeBitwarden.create();
    const { provider } = await connect(fake);
    for (const label of [null, "Username", "notes"]) {
      const id = fake.addCipher({
        ...fake.login("Door", { username: "me", password: "old" }),
        notes: encryptString("old note", fake.userKey),
        fields:
          label === null
            ? []
            : [
                {
                  name: encryptString(label, fake.userKey),
                  value: encryptString("own", fake.userKey),
                  type: 0,
                  linkedId: null,
                },
              ],
      });
      const listed = async () =>
        (await provider.listItems(context(), PERSONAL_VAULT_ID)).find(
          (item) => item.externalItemId === id,
        )!.fields;
      const before = await listed();
      for (const [externalFieldId, kind, sent] of [
        ["login.username", "concealed"],
        ["login.password", "text"],
        ["notes", "concealed"],
        // The mirror can know it by another number than this read.
        ["notes", "concealed", "notes (3)"],
      ] as const) {
        const own = before.find((field) => field.externalFieldId === externalFieldId)!;
        const name = sent ?? own.name;
        await provider.writeItem(context(), PERSONAL_VAULT_ID, {
          externalItemId: id,
          name: "Door",
          type: "login",
          websites: [],
          fields: [
            { name, kind, value: `new ${name}` },
            { externalFieldId, name, kind: own.kind, remove: true },
          ],
        });
        expect(await listed()).toEqual(before);
        const [stored] = await provider.readFields(context(), PERSONAL_VAULT_ID, id, [
          externalFieldId,
        ]);
        expect(JSON.stringify(stored!.material)).toContain(`new ${name}`);
      }
    }
  });

  test("the last of several changes to one field decides its name and value", async () => {
    const fake = await FakeBitwarden.create();
    const { provider } = await connect(fake);
    for (const [names, stored] of [
      [["code", "pin"], "pin"],
      [["code", "code"], "code"],
      [["code", "door code"], "door code"],
    ] as const) {
      const id = fake.addCipher({
        ...fake.login("Door", {}),
        fields: [
          {
            name: encryptString("pin", fake.userKey),
            value: encryptString("old", fake.userKey),
            type: 1,
            linkedId: null,
          },
        ],
      });
      const listed = (await provider.listItems(context(), PERSONAL_VAULT_ID)).find(
        (item) => item.externalItemId === id,
      )!;
      const { externalFieldId } = listed.fields.find((field) => field.name === "pin")!;
      await provider.writeItem(context(), PERSONAL_VAULT_ID, {
        externalItemId: id,
        name: "Door",
        type: "login",
        websites: [],
        fields: names.map((name, index) => ({
          externalFieldId,
          name,
          ...(name === "pin" ? {} : { renamed: true as const }),
          kind: "concealed" as const,
          value: `value ${index + 1}`,
        })),
      });
      expect(
        fake.ciphers
          .get(id)!
          .fields.map((field: { name: string; value: string }) => [
            decryptString(field.name, fake.userKey),
            decryptString(field.value, fake.userKey),
          ]),
      ).toEqual([[stored, "value 2"]]);
    }
  });

  test("a rename the caller made only in the number goes through", async () => {
    const fake = await FakeBitwarden.create();
    const { provider } = await connect(fake);
    const custom = (name: string, value: string) => ({
      name: encryptString(name, fake.userKey),
      value: encryptString(value, fake.userKey),
      type: 1,
      linkedId: null,
    });
    const id = fake.addCipher({
      ...fake.login("Door", {}),
      fields: [custom("Key (1)", "old"), custom("Key (4)", "old")],
    });
    const listed = (await provider.listItems(context(), PERSONAL_VAULT_ID)).find(
      (item) => item.externalItemId === id,
    )!;
    const target = listed.fields.find((field) => field.name === "Key (1)")!;
    const rename = (name: string) =>
      provider.writeItem(context(), PERSONAL_VAULT_ID, {
        externalItemId: id,
        name: "Door",
        type: "login",
        websites: [],
        fields: [
          {
            externalFieldId: target.externalFieldId,
            name,
            renamed: true,
            kind: "concealed",
            value: "new",
          },
        ],
      });
    await expect(rename("Key (4)")).rejects.toMatchObject({ code: "provider_conflict" });
    await rename("Key (2)");
    expect(
      fake.ciphers
        .get(id)!
        .fields.map((field: { name: string }) => decryptString(field.name, fake.userKey)),
    ).toEqual(["Key (2)", "Key (4)"]);
  });

  test("a freed name is refused while another field keeps the same label", async () => {
    const fake = await FakeBitwarden.create();
    const { provider } = await connect(fake);
    const custom = (name: string, value: string) => ({
      name: encryptString(name, fake.userKey),
      value: encryptString(value, fake.userKey),
      type: 1,
      linkedId: null,
    });
    const card = await provider.writeItem(context(), PERSONAL_VAULT_ID, {
      name: "Card",
      type: "card",
      websites: [],
      fields: [{ name: "number", kind: "concealed", value: "4111111111111111" }],
    });
    const login = fake.addCipher(fake.login("Door", {}));
    for (const id of [login, card.externalItemId]) {
      const cipher = fake.ciphers.get(id)!;
      cipher.fields = [custom("pin", "P1"), custom("pin", "P2"), custom("code", "C")];
      const item = (await provider.listItems(context(), PERSONAL_VAULT_ID)).find(
        (candidate) => candidate.externalItemId === id,
      )!;
      const change = (name: string, to: { name?: string; remove?: true; value?: string }) => ({
        externalFieldId: item.fields.find((field) => field.name === name)!.externalFieldId,
        name,
        kind: "concealed" as const,
        ...(to.name ? { renamed: true as const } : {}),
        ...to,
      });
      const write = (fields: Parameters<typeof provider.writeItem>[2]["fields"]) =>
        provider.writeItem(context(), PERSONAL_VAULT_ID, {
          externalItemId: id,
          name: item.name,
          type: item.type,
          websites: [],
          fields,
        });
      const added = { name: "pin", kind: "concealed" as const, value: "new" };
      const stored = () =>
        fake.ciphers
          .get(id)!
          .fields.map((field: { name: string; value: string }) => [
            decryptString(field.name, fake.userKey),
            decryptString(field.value, fake.userKey),
          ]);
      const before = stored();
      for (const fields of [
        [change("pin", { remove: true }), added],
        [change("pin", { name: "door", value: "P1" }), added],
        [change("pin", { remove: true }), change("code", { name: "pin", value: "C" })],
      ]) {
        await expect(write(fields)).rejects.toMatchObject({ code: "provider_conflict" });
        expect(stored()).toEqual(before);
      }
      // With both removed, the label is free; other changes are not affected.
      await write([change("code", { value: "C2" })]);
      await write([change("pin", { remove: true }), change("pin (2)", { remove: true }), added]);
      expect(stored()).toEqual([
        ["code", "C2"],
        ["pin", "new"],
      ]);
    }
  });

  test("a freed name that differs from its label is refused while a same-label field moves up", async () => {
    const fake = await FakeBitwarden.create();
    const { provider } = await connect(fake);
    type Fields = Parameters<typeof provider.writeItem>[2]["fields"];
    const save = async (labels: string[], build: (id: (name: string) => string) => Fields) => {
      const id = fake.addCipher({
        ...fake.login("Door", {}),
        fields: labels.map((label, index) => ({
          name: encryptString(label, fake.userKey),
          value: encryptString(`V${index}`, fake.userKey),
          type: 1,
          linkedId: null,
        })),
      });
      const list = async () =>
        (await provider.listItems(context(), PERSONAL_VAULT_ID)).find(
          (item) => item.externalItemId === id,
        )!.fields;
      const before = await list();
      const stored = JSON.stringify(fake.ciphers.get(id)!.fields);
      const fields = build((name) => before.find((field) => field.name === name)!.externalFieldId);
      const result = await provider
        .writeItem(context(), PERSONAL_VAULT_ID, {
          externalItemId: id,
          name: "Door",
          type: "login",
          websites: [],
          fields,
        })
        .then(
          () => "saved",
          (error: { code?: string }) => error.code,
        );
      if (result !== "saved") {
        expect(JSON.stringify(fake.ciphers.get(id)!.fields)).toBe(stored);
        return result;
      }
      const after = await list();
      const values = await provider.readFields(
        context(),
        PERSONAL_VAULT_ID,
        id,
        after.map((field) => field.externalFieldId),
      );
      return Object.fromEntries(
        after.map((field) => [
          field.name,
          (
            values.find((value) => value.externalFieldId === field.externalFieldId)!.material as {
              value: string;
            }
          ).value,
        ]),
      );
    };
    const add = (name: string) => ({ name, kind: "concealed" as const, value: "new" });
    const remove = (externalFieldId: string, name: string) => ({
      externalFieldId,
      name,
      kind: "concealed" as const,
      remove: true as const,
    });
    const rename = (externalFieldId: string, name: string) => ({
      externalFieldId,
      name,
      renamed: true as const,
      kind: "concealed" as const,
    });

    for (const [labels, freed, reused] of [
      [["pin", "pin", "pin"], "pin (2)", "pin (2)"],
      [["a/b", "a/b"], "a-b", "a-b"],
      [["pin", "pin"], "pin", "Pin"],
    ] as Array<[string[], string, string]>) {
      expect(await save(labels, (id) => [remove(id(freed), freed), add(reused)])).toBe(
        "provider_conflict",
      );
      expect(await save(labels, (id) => [rename(id(freed), "door"), add(reused)])).toBe(
        "provider_conflict",
      );
      expect(
        await save([...labels, "code"], (id) => [
          remove(id(freed), freed),
          rename(id("code"), reused),
        ]),
      ).toBe("provider_conflict");
    }
    expect(await save(["pin", "pin"], (id) => [rename(id("pin"), "Pin")])).toBe(
      "provider_conflict",
    );
    // The mirror's own number for the removed field counts as well.
    expect(await save(["a/b", "a/b"], (id) => [remove(id("a-b"), "a-b (3)"), add("a-b (3)")])).toBe(
      "provider_conflict",
    );

    // Nothing moves up into the last one's place, and a new name is not reused.
    expect(
      await save(["pin", "pin"], (id) => [remove(id("pin (2)"), "pin (2)"), add("pin (2)")]),
    ).toEqual({ pin: "V0", "pin (2)": "new" });
    expect(await save(["pin", "pin"], (id) => [remove(id("pin"), "pin"), add("door")])).toEqual({
      pin: "V1",
      door: "new",
    });
    expect(
      await save(["pin", "pin", "pin"], (id) => [
        remove(id("pin"), "pin"),
        { externalFieldId: id("pin (2)"), name: "pin (2)", kind: "concealed", value: "new" },
      ]),
    ).toEqual({ pin: "new", "pin (2)": "V2" });
  });

  test("a field can't be renamed to the reserved item type name", async () => {
    const fake = await FakeBitwarden.create();
    const { provider } = await connect(fake);
    const id = fake.addCipher({
      ...fake.login("Door", {}),
      fields: [
        {
          name: encryptString("code", fake.userKey),
          value: encryptString("C", fake.userKey),
          type: 0,
          linkedId: null,
        },
      ],
    });
    const stored = JSON.stringify(fake.ciphers.get(id));
    const [item] = await provider.listItems(context(), PERSONAL_VAULT_ID);
    await expect(
      provider.writeItem(context(), PERSONAL_VAULT_ID, {
        externalItemId: id,
        name: "Door",
        type: "login",
        websites: [],
        fields: [
          {
            externalFieldId: item!.fields[0]!.externalFieldId,
            name: "opengeni.type",
            renamed: true,
            kind: "text",
          },
        ],
      }),
    ).rejects.toMatchObject({ code: "provider_conflict" });
    expect(JSON.stringify(fake.ciphers.get(id))).toBe(stored);
  });

  test("a label held only by a blank or linked field, which is not listed, can be used", async () => {
    const fake = await FakeBitwarden.create();
    const { provider } = await connect(fake);
    const code = {
      name: encryptString("code", fake.userKey),
      value: encryptString("C", fake.userKey),
      type: 1,
      linkedId: null,
    };
    for (const unlisted of [
      { value: null, type: 0, linkedId: null },
      { value: null, type: 3, linkedId: 100 },
    ]) {
      for (const rename of [false, true]) {
        const id = fake.addCipher({
          ...fake.login("Door", {}),
          fields: [{ name: encryptString("autofill", fake.userKey), ...unlisted }, code],
        });
        const listed = async () =>
          (await provider.listItems(context(), PERSONAL_VAULT_ID)).find(
            (item) => item.externalItemId === id,
          )!.fields;
        const before = await listed();
        expect(before.map((field) => field.name)).toEqual(["code"]);
        await provider.writeItem(context(), PERSONAL_VAULT_ID, {
          externalItemId: id,
          name: "Door",
          type: "login",
          websites: [],
          fields: [
            {
              ...(rename
                ? { externalFieldId: before[0]!.externalFieldId, renamed: true as const }
                : {}),
              name: "autofill",
              kind: "concealed",
              value: "new",
            },
          ],
        });
        const after = await listed();
        expect(after.map((field) => field.name)).toEqual(
          rename ? ["autofill"] : ["code", "autofill"],
        );
        const [stored] = await provider.readFields(context(), PERSONAL_VAULT_ID, id, [
          after.at(-1)!.externalFieldId,
        ]);
        expect(stored!.material).toMatchObject({ value: "new" });
      }
    }
  });

  test("attachments are added, replaced and removed", async () => {
    const fake = await FakeBitwarden.create();
    const id = fake.addCipher(fake.login("With file", { username: "u", password: "p" }));
    const { provider } = await connect(fake);
    const write = (fields: Parameters<typeof provider.writeItem>[2]["fields"]) =>
      provider.writeItem(context(), PERSONAL_VAULT_ID, {
        externalItemId: id,
        name: "With file",
        type: "login",
        websites: [],
        fields,
      });
    const encode = (text: string) => new TextEncoder().encode(text);
    const added = await write([
      { name: "deploy.pem", kind: "file", file: { name: "deploy.pem", bytes: encode("one") } },
    ]);
    const first = added.fields.find((field) => field.name === "deploy.pem")!;
    expect(added.fields.map((field) => field.name)).toEqual(
      expect.arrayContaining(["username", "password", "deploy.pem"]),
    );
    await refusal(
      write([{ name: "deploy.pem", kind: "file", file: { name: "x", bytes: encode("x") } }]),
      "provider_conflict",
    );
    const replaced = await write([
      {
        externalFieldId: first.externalFieldId,
        name: "deploy.pem",
        kind: "file",
        file: { name: "deploy.pem", bytes: encode("two") },
      },
    ]);
    const second = replaced.fields.find((field) => field.name === "deploy.pem")!;
    expect(second.externalFieldId).not.toBe(first.externalFieldId);
    expect(fake.ciphers.get(id)!.attachments).toHaveLength(1);
    const [value] = await provider.readFields(context(), PERSONAL_VAULT_ID, id, [
      second.externalFieldId,
    ]);
    expect(value!.material).toEqual({ type: "bytes", value: encode("two") });
    const removed = await write([
      { externalFieldId: second.externalFieldId, name: "deploy.pem", kind: "file", remove: true },
    ]);
    expect(removed.fields.some((field) => field.kind === "file")).toBe(false);
    expect(fake.ciphers.get(id)!.attachments).toEqual([]);
  });

  test("a replaced attachment keeps its file name; a renamed one takes the new name", async () => {
    const fake = await FakeBitwarden.create();
    const id = fake.addCipher(fake.login("Files", { username: "u" }));
    const bytes = (text: string) => new TextEncoder().encode(text);
    // Opengeni lists a name without the slash.
    fake.addAttachment(id, "keys/deploy.pem", bytes("one"), fake.userKey);
    fake.addAttachment(id, "other.pem", bytes("other"), fake.userKey);
    const { provider } = await connect(fake);
    const files = async () =>
      (await provider.listItems(context(), PERSONAL_VAULT_ID))[0]!.fields.filter(
        (field) => field.kind === "file",
      );
    const names = () =>
      fake.ciphers
        .get(id)!
        .attachments.map((file: { fileName: string }) => decryptString(file.fileName, fake.userKey))
        .sort();
    const replace = async (from: string, name: string, renamed: boolean) =>
      provider.writeItem(context(), PERSONAL_VAULT_ID, {
        externalItemId: id,
        name: "Files",
        type: "login",
        websites: [],
        fields: [
          {
            externalFieldId: (await files()).find((field) => field.name === from)!.externalFieldId,
            name,
            ...(renamed ? { renamed: true as const } : {}),
            kind: "file",
            file: { name, bytes: bytes("two") },
          },
        ],
      });
    const mirrored = (await files()).find((field) => field.name !== "other.pem")!.name;
    expect(mirrored).not.toContain("/");
    await replace(mirrored, mirrored, false);
    expect(names()).toEqual(["keys/deploy.pem", "other.pem"]);
    await refusal(replace(mirrored, "other.pem", true), "provider_conflict");
    expect(names()).toEqual(["keys/deploy.pem", "other.pem"]);
    await replace(mirrored, "release.pem", true);
    expect(names()).toEqual(["other.pem", "release.pem"]);
  });

  test("a file's new name is judged as the save leaves the item", async () => {
    const fake = await FakeBitwarden.create();
    const { provider } = await connect(fake);
    const bytes = (text: string) => new TextEncoder().encode(text);
    type Change = { from: string; to?: string } | { add: string; kind: "text" | "file" };
    const save = async (label: string, attachment: string, changes: Change[]) => {
      const id = fake.addCipher(fake.login("Files", { username: "u" }));
      const cipher = fake.ciphers.get(id)!;
      cipher.fields = [
        {
          name: encryptString(label, fake.userKey),
          value: encryptString("v", fake.userKey),
          type: 1,
          linkedId: null,
        },
      ];
      fake.addAttachment(id, attachment, bytes("one"), fake.userKey);
      const listed = async () =>
        (await provider.listItems({ ...context(), forceRefresh: true }, PERSONAL_VAULT_ID)).find(
          (item) => item.externalItemId === id,
        )!;
      const before = JSON.stringify(cipher);
      const { fields } = await listed();
      const code = await provider
        .writeItem(context(), PERSONAL_VAULT_ID, {
          externalItemId: id,
          name: "Files",
          type: "login",
          websites: [],
          fields: changes.map((change) => {
            if ("add" in change) {
              const { add: name, kind } = change;
              return kind === "file"
                ? { kind, name, file: { name, bytes: bytes("new") } }
                : { kind, name, value: "new" };
            }
            const { from, to } = change;
            const field = fields.find((candidate) => candidate.name === from)!;
            const { externalFieldId, kind } = field;
            if (to === undefined) {
              return { externalFieldId, kind, name: from, remove: true as const };
            }
            const content =
              kind === "file" ? { file: { name: to, bytes: bytes("two") } } : { value: "v2" };
            return { externalFieldId, kind, name: to, renamed: true as const, ...content };
          }),
        })
        .then(
          () => null,
          (error: VaultProviderError) => error.code,
        );
      return {
        code,
        same: JSON.stringify(fake.ciphers.get(id)) === before,
        names: (await listed()).fields
          .filter(({ name }) => name !== "username")
          .map(({ name, kind }) => [name, kind]),
      };
    };
    expect(
      await save("a", "f1", [
        { from: "a", to: "z" },
        { from: "f1", to: "a" },
      ]),
    ).toMatchObject({
      code: null,
      names: [
        ["z", "concealed"],
        ["a", "file"],
      ],
    });
    expect(await save("doc", "f1", [{ from: "doc" }, { from: "f1", to: "doc" }])).toMatchObject({
      code: null,
      names: [["doc", "file"]],
    });
    expect(
      await save("a", "f1", [
        { from: "a", to: "z" },
        { from: "f1", to: "z" },
      ]),
    ).toMatchObject({ code: "provider_conflict", same: true });
    expect(
      await save("a", "f1", [
        { add: "n", kind: "text" },
        { add: "n", kind: "file" },
      ]),
    ).toMatchObject({ code: "provider_conflict", same: true });
  });

  test("renaming a built-in field or the notes is refused with nothing saved", async () => {
    const fake = await FakeBitwarden.create();
    const login = fake.addCipher({
      ...fake.login("Site", { username: "u", password: "p" }),
      notes: encryptString("remember", fake.userKey),
    });
    const card = fake.addCipher(typedCipher(fake, 3, "Card", { number: "4111", expMonth: "1" }));
    const { provider } = await connect(fake);
    const items = await provider.listItems(context(), PERSONAL_VAULT_ID);
    for (const [id, from, to] of [
      [login, "username", "account"],
      [login, "password", "passphrase"],
      [login, "notes", "memo"],
      [card, "number", "card"],
    ] as const) {
      const item = items.find((candidate) => candidate.externalItemId === id)!;
      const { externalFieldId, kind } = item.fields.find((field) => field.name === from)!;
      const save = (name: string) =>
        provider.writeItem(context(), PERSONAL_VAULT_ID, {
          externalItemId: id,
          name: item.name,
          type: item.type,
          websites: item.websites,
          fields: [{ externalFieldId, name, renamed: true, kind, value: "private-new-value" }],
        });
      const before = structuredClone(fake.ciphers.get(id)!);
      const error = await refusal(save(to), "provider_conflict");
      expect(error.message).toContain(`can't rename the field "${from}"`);
      expect(error.message).not.toContain("private-new-value");
      expect(fake.ciphers.get(id)).toEqual(before);
      // Another case is the same name.
      await save(from.toUpperCase());
      const [value] = await provider.readFields(context(), PERSONAL_VAULT_ID, id, [
        externalFieldId,
      ]);
      expect(value!.material).toEqual({ type: "text", value: "private-new-value" });
    }
  });

  test("a new website list keeps each address's own entry and the ones it never listed", async () => {
    const fake = await FakeBitwarden.create();
    const enc = (value: string) => encryptString(value, fake.userKey);
    const entry = (uri: string | null, match: number) => ({
      uri: uri === null ? null : enc(uri),
      uriChecksum: null,
      match,
    });
    const { provider } = await connect(fake);
    const a = "https://a.example.test";
    const b = "https://b.example.test";
    const uris = [
      entry(a, 1),
      entry(a, 3),
      entry(`${b} `, 4),
      entry("https://x\u0001", 5),
      entry(null, 0),
    ];
    const body = fake.login("Sites", { username: "u" });
    const id = fake.addCipher({ ...body, login: { ...body.login, uris } });
    const save = (websites: string[], unchanged?: { websites: true }) =>
      provider.writeItem(context(), PERSONAL_VAULT_ID, {
        externalItemId: id,
        name: "Sites",
        type: "login",
        websites,
        ...(unchanged ? { unchanged } : {}),
        fields: [],
      });
    const stored = () => fake.ciphers.get(id)!.login.uris;
    // The same list, trimmed or marked as unchanged, touches nothing.
    await save([a, a, b]);
    expect(stored()).toEqual(uris);
    await save(["https://shortened"], { websites: true });
    expect(stored()).toEqual(uris);
    const added = "https://new.example.test";
    const saved = await save([b, a, added, a]);
    expect(saved.websites.map((uri) => uri.trim())).toEqual([b, a, added, a]);
    const [first, second, third, ...rest] = stored();
    expect([first, second]).toEqual([uris[2], uris[0]]);
    expect(decryptString(third.uri, fake.userKey)).toBe(added);
    expect(rest).toEqual([uris[1], uris[3], uris[4]]);
  });

  test("a name the caller left alone stays as Bitwarden has it", async () => {
    const fake = await FakeBitwarden.create();
    const id = fake.addCipher(fake.login("Team/Site", { username: "u" }));
    const { provider } = await connect(fake);
    const [item] = await provider.listItems(context(), PERSONAL_VAULT_ID);
    expect(item!.name).not.toBe("Team/Site");
    const save = (name: string, unchanged: { name?: true }) =>
      provider.writeItem(context(), PERSONAL_VAULT_ID, {
        externalItemId: id,
        name,
        type: "login",
        websites: [],
        unchanged,
        fields: [],
      });
    const stored = () => decryptString(fake.ciphers.get(id)!.name, fake.userKey);
    await save(item!.name, { name: true });
    expect(stored()).toBe("Team/Site");
    await save("Renamed", {});
    expect(stored()).toBe("Renamed");
  });

  test("logs in once and reuses the token across attempts; a revoked token is replaced once", async () => {
    const fake = await FakeBitwarden.create();
    fake.addCipher(fake.login("Mine", { password: "p" }));
    const { provider } = await connect(fake);
    for (let attempt = 0; attempt < 3; attempt += 1)
      await provider.listItems(context(), PERSONAL_VAULT_ID);
    const second = createBitwardenVaultProvider({
      credentials: (await connectBitwarden(input(), { fetch: fake.fetch })).credentials,
      fetch: fake.fetch,
    });
    await second.listVaults(context());
    expect(fake.logins).toBe(1);
    fake.revokeTokens();
    await provider.listVaults(context());
    expect(fake.logins).toBe(2);
  });

  test("an unconfirmed organization member sees My vault only and gets an actionable refusal", async () => {
    const fake = await FakeBitwarden.create();
    fake.orgConfirmed = false;
    const team = fake.addCollection("Team");
    fake.addCipher(fake.login("Team login", { password: "t" }, fake.orgKey, fake.orgId), [team]);
    const { provider } = await connect(fake);
    expect((await provider.listVaults(context())).map((vault) => vault.externalVaultId)).toEqual([
      PERSONAL_VAULT_ID,
    ]);
    const error = await refusal(provider.listItems(context(), team), "provider_permission_denied");
    expect(error.message).toContain("confirm");
  });

  test("a saved key that no longer opens the account asks for a reconnect", async () => {
    const fake = await FakeBitwarden.create();
    const { credentials } = await connectBitwarden(input(), { fetch: fake.fetch });
    const rotated: BitwardenCredentials = {
      ...credentials,
      userKey: toB64(symmetricKeyBytes(generateSymmetricKey())),
    };
    const provider = createBitwardenVaultProvider({ credentials: rotated, fetch: fake.fetch });
    const error = await refusal(provider.listVaults(context()), "provider_auth_invalid");
    expect(error.message).toContain("Reconnect");
  });

  test("a rate-limited vault read is provider_rate_limited", async () => {
    const fake = await FakeBitwarden.create();
    const limited = (url: string, init: RequestInit) =>
      new URL(url).pathname === "/api/sync"
        ? Promise.resolve(new Response("{}", { status: 429, headers: { "retry-after": "5" } }))
        : fake.fetch(url, init);
    const { provider } = await connect(fake, limited);
    const error = await refusal(provider.listVaults(context()), "provider_rate_limited");
    expect(error.retryAfterMs).toBe(5_000);
  });
});
