import { beforeEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { generateSshKeyPair } from "@opengeni/vaults";

import {
  ONEPASSWORD_REQUEST_COST,
  createAttemptProviderBudget,
  onePasswordQuotaFor,
  resetOnePasswordQuotasForTests,
} from "../src/budget";
import { type VaultProviderContext, VaultProviderError } from "../src/contract";
import { OPENGENI_SECTION_ID } from "../src/mapping";
import { createOnePasswordVaultProvider } from "../src/provider";
import { OnePasswordClientCache } from "../src/sdk";
import {
  AuthExpiredError,
  NOT_AUTHENTICATED,
  RateLimitExceededError,
  createFakeOnePasswordSdk,
  fakeServiceAccountToken,
} from "./fake-sdk";

const RW = "rwvault00000000000000000000";
const RO = "rovault00000000000000000000";

function world() {
  const fake = createFakeOnePasswordSdk({
    vaults: [
      {
        id: RW,
        title: "OpenGeni Test RW",
        writable: true,
        items: [
          {
            id: "login0000000000000000000000",
            title: "Test Login",
            category: "Login",
            websites: [
              {
                url: "https://example.test",
                label: "website",
                autofillBehavior: "AnywhereOnWebsite",
              },
            ],
            sections: [{ id: "add more", title: "" }],
            fields: [
              { id: "username", title: "username", fieldType: "Text", value: "alice" },
              { id: "password", title: "password", fieldType: "Concealed", value: "s3cret" },
              {
                id: "TOTP_abc",
                title: "one-time password",
                sectionId: "add more",
                fieldType: "Totp",
                value: "otpauth://totp/x?secret=JBSWY3DPEHPK3PXP&digits=6&period=30",
                details: { type: "Otp", content: { code: "123456" } },
              },
              { id: "passkey", title: "passkey", fieldType: "Unsupported", value: "" },
            ],
          },
          {
            id: "note00000000000000000000000",
            title: "Deploy / notes {x}",
            category: "SecureNote",
            notes: "multi\nline",
          },
          {
            id: "doc000000000000000000000000",
            title: "kubeconfig",
            category: "Document",
            document: { id: "docfile", name: "kubeconfig.yaml", size: 10 },
          },
        ],
      },
      { id: RO, title: "OpenGeni Test RO", writable: false, items: [] },
    ],
  });
  const clientCache = new OnePasswordClientCache();
  const provider = createOnePasswordVaultProvider({
    token: fakeServiceAccountToken(),
    planTier: "family",
    sdk: fake.sdk,
    clientCache,
  });
  const ctx = (): VaultProviderContext => ({
    connectionId: crypto.randomUUID(),
    budget: createAttemptProviderBudget(),
  });
  return { fake, provider, ctx, clientCache };
}

beforeEach(() => resetOnePasswordQuotasForTests());

async function fileText(
  provider: ReturnType<typeof world>["provider"],
  ctx: ReturnType<typeof world>["ctx"],
  itemId: string,
): Promise<string> {
  const [value] = await provider.readFields(ctx(), RW, itemId, ["@document"]);
  if (value?.material.type !== "bytes") throw new Error("expected file bytes");
  return new TextDecoder().decode(value.material.value);
}

describe("1Password adapter", () => {
  test("field names stay what earlier versions listed, so saved references keep their field", async () => {
    // The mirror names new fields from these listed names (and, before
    // migration 2133, renamed every field from them on each sync), and turns
    // U+0080-U+009F into "-" itself. Renumbering these fields here would point
    // `Door/- (3)` at another field after a sync, a deploy or a rollback
    // between versions.
    const fake = createFakeOnePasswordSdk({
      vaults: [
        {
          id: RW,
          title: "OpenGeni Test RW",
          writable: true,
          items: [
            {
              title: "Door",
              category: "Login",
              fields: [
                { id: "fa", title: "\u009f", fieldType: "Concealed", value: "a" },
                { id: "fb", title: "\u0085", fieldType: "Concealed", value: "b" },
                { id: "fc", title: "\u009f", fieldType: "Concealed", value: "c" },
                { id: "fd", title: "-", fieldType: "Concealed", value: "d" },
                { id: "fe", title: "pin\u0085", fieldType: "Concealed", value: "e" },
                { id: "ff", title: "pin-", fieldType: "Concealed", value: "f" },
                { id: "fg", title: "", fieldType: "Concealed", value: "g" },
                { id: "fh", title: "OTP", fieldType: "Totp", value: "" },
                { id: "fi", title: "a/b", fieldType: "Text", value: "i" },
                { id: "fj", title: "a-b", fieldType: "Text", value: "j" },
              ],
              files: [
                {
                  attributes: { id: "file1", name: "\u009f", size: 1 },
                  fieldId: "file1",
                  sectionId: "files",
                },
              ] as never,
            },
            { id: "item1", title: " \u0080b/c ", category: "Login", fields: [] },
            { id: "item2", title: "", category: "Login", fields: [] },
          ],
        },
      ],
    });
    const provider = createOnePasswordVaultProvider({
      token: fakeServiceAccountToken(),
      planTier: "family",
      sdk: fake.sdk,
      clientCache: new OnePasswordClientCache(),
    });
    const items = await provider.listItems(
      { connectionId: crypto.randomUUID(), budget: createAttemptProviderBudget() },
      RW,
    );
    const item = items.find((candidate) => candidate.name === "Door");
    expect(items.map(({ externalItemId, name }) => [externalItemId, name]).slice(1)).toEqual([
      ["item1", "\u0080b-c"],
      ["item2", "item2"],
    ]);
    expect(item?.fields.map(({ externalFieldId, name }) => [externalFieldId, name])).toEqual([
      ["fa", "\u009f"],
      ["fb", "\u0085"],
      ["fc", "\u009f (2)"],
      ["fd", "-"],
      ["fe", "pin\u0085"],
      ["ff", "pin-"],
      ["fg", "fg"],
      ["fh", "otp-code"],
      ["fi", "a-b"],
      ["fj", "a-b (2)"],
      ["@file:file1", "\u009f (3)"],
    ]);
  });

  test("mirrors metadata: categories, safe names, notes/document fields, no values, passkeys skipped", async () => {
    const { provider, ctx, fake } = world();
    const items = await provider.listItems(ctx(), RW);
    expect(fake.calls.map((call) => call.op)).toEqual(["items.list", "items.getAll"]);
    const login = items.find((item) => item.name === "Test Login")!;
    expect(login.type).toBe("login");
    expect(login.username).toBe("alice");
    expect(login.websites).toEqual(["https://example.test"]);
    expect(login.fields).toEqual([
      { externalFieldId: "username", name: "username", kind: "text" },
      { externalFieldId: "password", name: "password", kind: "concealed" },
      { externalFieldId: "TOTP_abc", name: "one-time password", kind: "totp" },
    ]);
    const note = items.find((item) => item.externalItemId === "note00000000000000000000000")!;
    expect(note.name).toBe("Deploy - notes -x-");
    expect(note.type).toBe("note");
    expect(note.username).toBeNull();
    expect(note.fields).toEqual([{ externalFieldId: "@notes", name: "note", kind: "concealed" }]);
    const doc = items.find((item) => item.name === "kubeconfig")!;
    expect(doc.type).toBe("file");
    expect(doc.fields).toEqual([{ externalFieldId: "@document", name: "file", kind: "file" }]);
    expect(JSON.stringify(items)).not.toContain("s3cret");
  });

  test("reads live values: text, TOTP params, notes and document bytes", async () => {
    const { provider, ctx } = world();
    const c = ctx();
    const values = await provider.readFields(c, RW, "login0000000000000000000000", [
      "password",
      "TOTP_abc",
    ]);
    expect(values[0]!.material).toEqual({ type: "text", value: "s3cret" });
    expect(values[1]!.material).toEqual({
      type: "totp",
      params: { secretBase32: "JBSWY3DPEHPK3PXP", algorithm: "SHA1", digits: 6, periodSeconds: 30 },
    });
    const [note] = await provider.readFields(c, RW, "note00000000000000000000000", ["@notes"]);
    expect(note!.material).toEqual({ type: "text", value: "multi\nline" });
    const [doc] = await provider.readFields(c, RW, "doc000000000000000000000000", ["@document"]);
    expect(doc!.material.type).toBe("bytes");
  });

  test("per-attempt cache: single-flight and 60 s reuse; a new attempt reads again", async () => {
    const { provider, ctx, fake } = world();
    const c = ctx();
    await Promise.all([
      provider.readFields(c, RW, "login0000000000000000000000", ["password"]),
      provider.readFields(c, RW, "login0000000000000000000000", ["username"]),
    ]);
    await provider.readFields(c, RW, "login0000000000000000000000", ["TOTP_abc"]);
    expect(fake.calls.filter((call) => call.op === "items.get")).toHaveLength(1);
    await provider.readFields(
      { ...ctx(), connectionId: c.connectionId },
      RW,
      "login0000000000000000000000",
      ["password"],
    );
    expect(fake.calls.filter((call) => call.op === "items.get")).toHaveLength(2);
  });

  test("per-attempt cache: a new durable cache epoch or a forced refresh reads the item again", async () => {
    const { provider, ctx, fake } = world();
    const c = ctx();
    const login = "login0000000000000000000000";
    const gets = () => fake.calls.filter((call) => call.op === "items.get").length;
    await provider.readFields({ ...c, cacheEpoch: "3" }, RW, login, ["password"]);
    await provider.readFields({ ...c, cacheEpoch: "3" }, RW, login, ["username"]);
    expect(gets()).toBe(1);
    // A mirror refresh in another process advanced the vault's epoch.
    await provider.readFields({ ...c, cacheEpoch: "4" }, RW, login, ["password"]);
    expect(gets()).toBe(2);
    await provider.readFields({ ...c, cacheEpoch: "4", forceRefresh: true }, RW, login, [
      "password",
    ]);
    expect(gets()).toBe(3);
    // The forced read replaced the entry; ordinary reads in the attempt reuse it.
    await provider.readFields({ ...c, cacheEpoch: "4" }, RW, login, ["username"]);
    expect(gets()).toBe(3);
  });

  test("per-attempt cache: another connection or token in the same attempt never reuses an item", async () => {
    const { provider, ctx, fake, clientCache } = world();
    const c = ctx();
    const login = "login0000000000000000000000";
    const gets = () => fake.calls.filter((call) => call.op === "items.get").length;
    await provider.readFields(c, RW, login, ["password"]);
    await provider.readFields({ ...c, connectionId: crypto.randomUUID() }, RW, login, ["password"]);
    expect(gets()).toBe(2);
    const otherToken = createOnePasswordVaultProvider({
      token: fakeServiceAccountToken("https://other.1password.com/"),
      planTier: "family",
      sdk: fake.sdk,
      clientCache,
    });
    await otherToken.readFields(c, RW, login, ["password"]);
    expect(gets()).toBe(3);
    await provider.readFields(c, RW, login, ["username"]);
    expect(gets()).toBe(3);
  });

  test("the connection quota is charged measured HTTP requests, including the first sign-in", async () => {
    const { provider, ctx } = world();
    const c = ctx();
    const quota = onePasswordQuotaFor(c.connectionId!, "family");
    const start = quota.remainingDaily;
    await provider.listVaults(c);
    expect(start - quota.remainingDaily).toBe(
      ONEPASSWORD_REQUEST_COST.signIn + ONEPASSWORD_REQUEST_COST.vaultsList,
    );
    const afterList = quota.remainingDaily;
    await provider.readFields(c, RW, "login0000000000000000000000", ["password"]);
    expect(afterList - quota.remainingDaily).toBe(ONEPASSWORD_REQUEST_COST.itemsGet);
  });

  test("the attempt budget stops the 51st provider read before any SDK call", async () => {
    const { provider, fake } = world();
    const c: VaultProviderContext = {
      connectionId: null,
      budget: createAttemptProviderBudget({ reads: 2 }),
    };
    await provider.listVaults(c);
    await provider.readFields(c, RW, "login0000000000000000000000", ["password"]);
    const before = fake.calls.length;
    await expect(
      provider.readFields(c, RW, "note00000000000000000000000", ["@notes"]),
    ).rejects.toMatchObject({
      code: "provider_rate_limited",
    });
    expect(fake.calls.length).toBe(before);
  });

  test("a 429 maps to provider_rate_limited and fails fast for the connection", async () => {
    const { provider, ctx, fake } = world();
    const c = ctx();
    fake.failNext(
      "vaults.list",
      () => new RateLimitExceededError("rate limit exceeded, retry in 5 minutes"),
    );
    await expect(provider.listVaults(c)).rejects.toMatchObject({
      code: "provider_rate_limited",
      retryAfterMs: 300_000,
    });
    const calls = fake.calls.length;
    await expect(
      provider.listVaults({ ...ctx(), connectionId: c.connectionId }),
    ).rejects.toMatchObject({
      code: "provider_rate_limited",
    });
    expect(fake.calls.length).toBe(calls);
  });

  test("an expired token maps to provider_auth_expired and drops the cached client", async () => {
    const { provider, ctx, fake } = world();
    const c = ctx();
    await provider.listVaults(c);
    fake.failNext("vaults.list", () => new AuthExpiredError("service account token expired"));
    await expect(provider.listVaults(c)).rejects.toMatchObject({ code: "provider_auth_expired" });
    await provider.listVaults(c);
    expect(fake.signIns).toBe(2);
  });

  test("a lapsed SDK session signs in again once, transparently", async () => {
    const { provider, ctx, fake } = world();
    const c = ctx();
    await provider.listVaults(c);
    fake.failNext("vaults.list", () => new Error(NOT_AUTHENTICATED));
    expect((await provider.listVaults(c)).length).toBe(2);
    expect(fake.signIns).toBe(2);
  });

  test("a write 1Password fails without a classified answer has an unknown outcome and is not retried", async () => {
    const { provider, ctx, fake } = world();
    const c = ctx();
    const write = {
      name: "Maybe saved",
      type: "api_key" as const,
      websites: [],
      fields: [{ name: "credential", kind: "concealed" as const, value: "sk-maybe" }],
    };
    const creates = () => fake.calls.filter((call) => call.op === "items.create").length;
    fake.failNext("items.create", () => new Error("connection reset by peer"));
    await expect(provider.writeItem(c, RW, write)).rejects.toMatchObject({
      code: "provider_outcome_unknown",
    });
    expect(creates()).toBe(1);
    fake.failNext("items.archive", () => new Error("connection reset by peer"));
    await expect(provider.archiveItem(c, RW, "login0000000000000000000000")).rejects.toMatchObject({
      code: "provider_outcome_unknown",
    });
    // A definitive refusal keeps its code, and a failed read is not a mutation.
    fake.failNext("items.create", () => new Error("you don't have the right permissions"));
    await expect(provider.writeItem(c, RW, write)).rejects.toMatchObject({
      code: "provider_permission_denied",
    });
    fake.failNext("items.get", () => new Error("connection reset by peer"));
    await expect(
      provider.readFields(c, RW, "login0000000000000000000000", ["password"]),
    ).rejects.toMatchObject({ code: "provider_unavailable" });
  });

  test("create: login built-ins plus TOTP in an Opengeni section; api_key value → credential", async () => {
    const { provider, ctx, fake } = world();
    const login = await provider.writeItem(ctx(), RW, {
      name: "GitHub",
      type: "login",
      websites: ["https://github.com"],
      fields: [
        { name: "username", kind: "text", value: "bot" },
        { name: "password", kind: "concealed", value: "generated-Pw-1!" },
        { name: "one-time password", kind: "totp", value: "JBSWY3DPEHPK3PXP" },
      ],
    });
    const stored = fake.vaults.get(RW)!.items.get(login.externalItemId)!;
    expect(stored.category).toBe("Login");
    expect(stored.fields.map((f) => [f.id, f.fieldType, f.sectionId ?? null])).toEqual([
      ["username", "Text", null],
      ["password", "Concealed", null],
      ["opengeni_one_time_password", "Totp", OPENGENI_SECTION_ID],
    ]);
    const key = await provider.writeItem(ctx(), RW, {
      name: "Stripe",
      type: "api_key",
      websites: [],
      fields: [{ name: "value", kind: "concealed", value: "sk_test_x" }],
    });
    const storedKey = fake.vaults.get(RW)!.items.get(key.externalItemId)!;
    expect(storedKey.category).toBe("ApiCredentials");
    expect(storedKey.fields[0]).toMatchObject({
      id: "credential",
      title: "value",
      value: "sk_test_x",
    });
    expect(key.fields).toEqual([
      { externalFieldId: "credential", name: "value", kind: "concealed" },
    ]);
  });

  test("update preserves unknown fields (passkeys), re-applies once on a race, conflicts on stale expected version", async () => {
    const { provider, ctx, fake } = world();
    const id = "login0000000000000000000000";
    // Concurrent edit between our get and put, without an expected version: re-read and re-apply.
    const original = fake.client.items.get.bind(fake.client.items);
    let raced = false;
    fake.client.items.get = async (vaultId, itemId) => {
      const item = await original(vaultId, itemId);
      if (!raced) {
        raced = true;
        fake.touch(vaultId, itemId);
      }
      return item;
    };
    const saved = await provider.writeItem(ctx(), RW, {
      externalItemId: id,
      name: "Test Login",
      type: "login",
      websites: ["https://example.test"],
      fields: [
        { externalFieldId: "password", name: "password", kind: "concealed", value: "rotated" },
      ],
    });
    fake.client.items.get = original;
    const stored = fake.vaults.get(RW)!.items.get(id)!;
    expect(stored.fields.find((f) => f.id === "password")!.value).toBe("rotated");
    expect(stored.fields.some((f) => f.fieldType === "Unsupported")).toBe(true);
    expect(saved.version).toBe("3");
    await expect(
      provider.writeItem(ctx(), RW, {
        externalItemId: id,
        expectedVersion: "1",
        name: "Test Login",
        type: "login",
        websites: [],
        fields: [{ name: "password", kind: "concealed", value: "lost-update" }],
      }),
    ).rejects.toMatchObject({ code: "provider_conflict" });
    expect(stored.fields.find((f) => f.id === "password")!.value).toBe("rotated");
  });

  test("create: a secure note given both note and notes keeps both", async () => {
    const { provider, ctx, fake } = world();
    for (const names of [
      ["note", "notes"],
      ["notes", "note"],
    ]) {
      const saved = await provider.writeItem(ctx(), RW, {
        name: names.join(),
        type: "note",
        websites: [],
        fields: names.map((name) => ({ name, kind: "concealed" as const, value: `${name}!` })),
      });
      const stored = fake.vaults.get(RW)!.items.get(saved.externalItemId)!;
      expect(stored.notes).toBe("note!");
      expect(stored.fields.map(({ title, value }) => [title, value])).toEqual([
        ["notes", "notes!"],
      ]);
    }
  });

  test("field removal and notes updates", async () => {
    const { provider, ctx, fake } = world();
    await provider.writeItem(ctx(), RW, {
      externalItemId: "login0000000000000000000000",
      name: "Test Login",
      type: "login",
      websites: [],
      fields: [
        { externalFieldId: "TOTP_abc", name: "one-time password", kind: "totp", remove: true },
        { name: "notes", kind: "concealed", value: "recovery codes inside" },
      ],
    });
    const stored = fake.vaults.get(RW)!.items.get("login0000000000000000000000")!;
    expect(stored.fields.some((f) => f.id === "TOTP_abc")).toBe(false);
    expect(stored.notes).toBe("recovery codes inside");
    expect(stored.websites).toEqual([]);
  });

  describe("a field is changed by its id, never by a name another field may have", () => {
    const door = "door0000000000000000000000";
    const setup = (extra: Record<string, unknown> = {}) => {
      const made = world();
      const vault = made.fake.vaults.get(RW)!;
      const login = vault.items.get("login0000000000000000000000")!;
      vault.items.set(door, {
        ...login,
        id: door,
        title: "Door",
        websites: [],
        // One of two "pin" fields was deleted: the mirror calls this "pin (2)".
        fields: [{ id: "fb", title: "pin", fieldType: "Concealed", value: "b" }],
        ...extra,
      } as never);
      const stored = () => vault.items.get(door)!;
      const write = (
        fields: Parameters<typeof made.provider.writeItem>[2]["fields"],
        type: "login" | "note" = "login",
      ) =>
        made.provider.writeItem(made.ctx(), RW, {
          externalItemId: door,
          name: "Door",
          type,
          websites: [],
          fields,
        });
      return { ...made, stored, write };
    };

    test("a new or removed field without an id leaves the listed one alone", async () => {
      const { stored, write } = setup();
      for (const field of [
        { name: "pin", kind: "concealed", value: "new" },
        { name: "PIN", kind: "concealed", remove: true },
        { name: "pin", kind: "file", file: { name: "pin", bytes: new Uint8Array([1]) } },
      ] as const) {
        await expect(write([field])).rejects.toMatchObject({ code: "provider_conflict" });
      }
      expect(stored().fields.map(({ id, value }) => [id, value])).toEqual([["fb", "b"]]);
      // Its id changes it, whatever it is called in the mirror.
      await write([{ externalFieldId: "fb", name: "pin (2)", kind: "concealed", value: "b2" }]);
      expect(stored().fields.map(({ id, title, value }) => [id, title, value])).toEqual([
        ["fb", "pin", "b2"],
      ]);
    });

    test("a name freed in the same write is saved for the new field", async () => {
      const added = { name: "pin", kind: "concealed", value: "new" } as const;
      const code = {
        externalFieldId: "fb",
        name: "code",
        renamed: true,
        kind: "concealed",
        value: "b2",
      } as const;
      for (const fields of [
        [code, added],
        [added, code],
      ]) {
        const { stored, write } = setup();
        await write(fields);
        expect(stored().fields.map(({ title, value }) => [title, value])).toEqual([
          ["code", "b2"],
          ["pin", "new"],
        ]);
      }
      const { stored, write } = setup();
      await write([{ externalFieldId: "fb", name: "pin", kind: "concealed", remove: true }, added]);
      expect(stored().fields.map(({ title, value }) => [title, value])).toEqual([["pin", "new"]]);
    });

    test("a rename is saved with the value, in place", async () => {
      const { stored, write } = setup({
        fields: [
          { id: "fb", title: "pin", sectionId: "s", fieldType: "Concealed", value: "b" },
          { id: "fc", title: "Token", fieldType: "Concealed", value: "c" },
        ],
      });
      const [, other] = structuredClone(stored().fields);
      const saved = await write([
        { externalFieldId: "fb", name: "door code", renamed: true, kind: "concealed", value: "b2" },
      ]);
      expect(stored().fields).toEqual([
        { id: "fb", title: "door code", sectionId: "s", fieldType: "Concealed", value: "b2" },
        other,
      ] as never);
      expect(saved.fields.map(({ externalFieldId, name }) => [externalFieldId, name])).toEqual([
        ["fb", "door code"],
        ["fc", "Token"],
      ]);
      // Two fields can swap names; letter case alone is a rename too.
      await write([
        { externalFieldId: "fb", name: "token", renamed: true, kind: "concealed", value: "1" },
        { externalFieldId: "fc", name: "Door code", renamed: true, kind: "concealed", value: "2" },
      ]);
      expect(stored().fields.map(({ id, title, value }) => [id, title, value])).toEqual([
        ["fb", "token", "1"],
        ["fc", "Door code", "2"],
      ]);
    });

    test("a rename that cannot be saved is refused before anything is sent", async () => {
      const { stored, write } = setup({
        notes: "keep",
        fields: [
          { id: "fb", title: "pin", fieldType: "Concealed", value: "b" },
          { id: "fc", title: "token", fieldType: "Concealed", value: "c" },
          {
            id: "k",
            title: "deploy",
            fieldType: "SshKey",
            value: "key",
            details: { type: "SshKey", content: { fingerprint: "SHA256:x" } },
          },
        ],
      });
      const before = structuredClone(stored());
      const rename = (externalFieldId: string, name: string) =>
        ({ externalFieldId, name, renamed: true, kind: "concealed", value: "SHA256:x" }) as const;
      for (const fields of [
        [rename("fb", "Token")],
        [rename("fb", "notes")],
        [rename("fb", "code"), rename("fc", "CODE")],
        [rename("fb", "opengeni.type")],
        [rename("@notes", "remarks")],
        [rename("k#fingerprint", "print")],
      ]) {
        const error = await write(fields).then(
          () => null,
          (thrown: Error & { code?: string }) => thrown,
        );
        expect(error).toMatchObject({ code: "provider_conflict" });
        expect(error!.message).not.toContain("SHA256:x");
        expect(stored()).toEqual(before);
      }
      // Letter case is not another name for a field 1Password names itself.
      await write([rename("@notes", "Notes")]);
      expect(stored().notes).toBe("SHA256:x");
    });

    test("a removed field's name can be taken, and a failed upload keeps the old file", async () => {
      const { fake, stored, write } = setup({
        fields: [
          { id: "fb", title: "a", fieldType: "Concealed", value: "1" },
          { id: "fc", title: "b", fieldType: "Concealed", value: "2" },
        ],
      });
      await write([
        { externalFieldId: "fc", name: "b", kind: "concealed", remove: true },
        { externalFieldId: "fb", name: "b", renamed: true, kind: "concealed", value: "3" },
      ]);
      expect(stored().fields.map(({ id, title, value }) => [id, title, value])).toEqual([
        ["fb", "b", "3"],
      ]);
      const file = (byte: number) => ({ name: "cert", bytes: new Uint8Array([byte]) });
      await write([{ name: "cert", kind: "file", file: file(1) }]);
      const files = structuredClone(stored().files);
      const externalFieldId = `@file:${stored().files![0]!.attributes.id}`;
      fake.failNext("items.files.attach", () => new Error("connection reset by peer"));
      await expect(
        write([{ externalFieldId, name: "cert", kind: "file", file: file(2) }]),
      ).rejects.toBeInstanceOf(Error);
      expect(stored().files).toEqual(files);
    });

    test("a title 1Password does not keep is reported", async () => {
      const { fake, stored, write } = setup();
      fake.titles.kept = true;
      await expect(
        write([
          { externalFieldId: "fb", name: "code", renamed: true, kind: "concealed", value: "b2" },
        ]),
      ).rejects.toMatchObject({ code: "provider_outcome_unknown" });
      expect(stored().fields[0]).toMatchObject({ title: "pin", value: "b2" });
    });

    test("a replaced file keeps its own name, or gets the new one", async () => {
      const { stored, write } = setup();
      const file = (name: string, byte: number) => ({ name, bytes: new Uint8Array([byte]) });
      await write([{ name: "cert", kind: "file", file: file("cert", 1) }]);
      const id = () => `@file:${stored().files![0]!.attributes.id}`;
      await write([
        { externalFieldId: id(), name: "cert (2)", kind: "file", file: file("cert", 2) },
      ]);
      expect(stored().files!.map((entry) => entry.attributes.name)).toEqual(["cert"]);
      await expect(
        write([
          { externalFieldId: id(), name: "pin", renamed: true, kind: "file", file: file("x", 3) },
        ]),
      ).rejects.toMatchObject({ code: "provider_conflict" });
      await write([
        { externalFieldId: id(), name: "key", renamed: true, kind: "file", file: file("x", 3) },
      ]);
      expect(stored().files!.map((entry) => entry.attributes.name)).toEqual(["key"]);
    });

    test("the item's own title and websites stay unless the save changes them", async () => {
      const long = "x".repeat(130);
      const site = (url: string, label: string, autofillBehavior: string) => ({
        url,
        label,
        autofillBehavior,
      });
      const websites = [
        site("https://a.test ", "first", "Never"),
        site("https://b.test", "one", "ExactDomain"),
        site("https://b.test", "two", "Never"),
      ];
      const { provider, ctx, stored } = setup({ title: long, websites });
      const save = (urls: string[], unchanged?: { name?: true; websites?: true }) =>
        provider.writeItem(ctx(), RW, {
          externalItemId: door,
          name: "x".repeat(120),
          type: "login",
          websites: urls,
          ...(unchanged ? { unchanged } : {}),
          fields: [],
        });
      await save([], { name: true, websites: true });
      expect([stored().title, stored().websites]).toEqual([long, websites] as never);
      await save(["https://a.test", "https://b.test", "https://b.test"], { name: true });
      expect(stored().websites).toEqual(websites as never);
      await save(["https://b.test", "https://b.test", "https://c.test"]);
      expect([stored().title, stored().websites]).toEqual([
        "x".repeat(120),
        [websites[1], websites[2], site("https://c.test", "website", "AnywhereOnWebsite")],
      ] as never);
    });

    test("an id the item no longer has is not found, also when the name is listed", async () => {
      const { stored, write } = setup();
      for (const field of [
        { externalFieldId: "fa", name: "pin", kind: "concealed", value: "new" },
        { externalFieldId: "fa", name: "pin", kind: "concealed", remove: true },
        { externalFieldId: "@file:gone", name: "pin", kind: "file", remove: true },
      ] as const) {
        await expect(write([field])).rejects.toMatchObject({ code: "provider_not_found" });
      }
      expect(stored().fields.map(({ id, value }) => [id, value])).toEqual([["fb", "b"]]);
    });

    test("a new field is not saved under a file field's name", async () => {
      const { fake, stored, write } = setup();
      await write([
        { name: "cert", kind: "file", file: { name: "cert", bytes: new Uint8Array([1]) } },
      ]);
      const before = structuredClone(stored());
      expect(before.files).toHaveLength(1);
      for (const field of [
        { name: "cert", kind: "concealed", value: "new" },
        { name: "cert", kind: "concealed", remove: true },
      ] as const) {
        await expect(write([field])).rejects.toMatchObject({ code: "provider_conflict" });
      }
      expect(fake.vaults.get(RW)!.items.get(door)).toEqual(before);
    });

    test("a new field is not saved under the name of a derived SSH detail", async () => {
      const { stored, write } = setup({
        fields: [
          {
            id: "k",
            title: "deploy",
            fieldType: "SshKey",
            value: "key",
            details: { type: "SshKey", content: { fingerprint: "SHA256:x" } },
          },
        ],
      });
      await expect(
        write([{ name: "fingerprint", kind: "concealed", value: "lost" }]),
      ).rejects.toMatchObject({ code: "provider_conflict" });
      expect(stored().fields).toHaveLength(1);
    });

    test("titles with an emoji at the cut, NUL or half a pair are listed as whole characters", async () => {
      const long = `${"x".repeat(119)}\u{1f600}`;
      const titles = [long, long, "a\0b", "half\ud83d", "pin"];
      const { provider, ctx } = setup({
        title: long,
        fields: titles.map((title, index) => ({
          id: `f${index}`,
          title,
          fieldType: "Concealed",
          value: "v",
        })),
      });
      const listed = (await provider.listItems(ctx(), RW)).find(
        (item) => item.externalItemId === door,
      )!;
      expect(listed.name).toBe("x".repeat(119));
      expect(listed.fields.map((field) => field.name)).toEqual([
        "x".repeat(119),
        `${"x".repeat(116)} (2)`,
        "a-b",
        "half\ufffd",
        "pin",
      ]);
    });

    test("notes are filled when empty and otherwise changed by id only", async () => {
      const { stored, write } = setup({
        notes: "",
        fields: [{ id: "fn", title: "notes", fieldType: "Concealed", value: "n" }],
      });
      // A field of the user's that is called "notes" is not the item's notes.
      await write([{ externalFieldId: "fn", name: "notes", kind: "concealed", value: "n2" }]);
      expect([stored().fields[0]!.value, stored().notes]).toEqual(["n2", ""]);
      await expect(
        write([{ name: "notes", kind: "concealed", value: "lost" }]),
      ).rejects.toMatchObject({ code: "provider_conflict" });
      const full = setup({ category: "SecureNote", notes: "keep", fields: [] });
      for (const name of ["note", "notes"])
        await expect(
          full.write([{ name, kind: "concealed", value: "lost" }], "note"),
        ).rejects.toMatchObject({ code: "provider_conflict" });
      expect(full.stored().notes).toBe("keep");
      await full.write(
        [{ externalFieldId: "@notes", name: "note", kind: "concealed", value: "changed" }],
        "note",
      );
      expect(full.stored().notes).toBe("changed");
    });

    test("notes removed and added again in one write stay the item's notes", async () => {
      for (const name of ["notes", "notes (2)"])
        for (const kind of ["text", "concealed"] as const) {
          // The number can come from the user's own field called "notes".
          const { stored, write } = setup({
            notes: "old",
            fields:
              name === "notes"
                ? []
                : [{ id: "fn", title: "notes", fieldType: "Concealed", value: "n" }],
          });
          const before = stored().fields.length;
          await write([
            { externalFieldId: "@notes", name, kind: "text", remove: true },
            { name, kind, value: "new" },
          ]);
          expect(stored().notes).toBe("new");
          expect(stored().fields).toHaveLength(before);
        }
    });
  });

  describe("an SSH key's public key and fingerprint", () => {
    const own = generateSshKeyPair("ed25519");
    const other = generateSshKeyPair("ed25519");
    const keyField = { name: "private key", kind: "concealed", value: own.privateKey } as const;
    type Fields = Parameters<ReturnType<typeof world>["provider"]["writeItem"]>[2]["fields"];

    async function saved() {
      const made = world();
      const write = (fields: Fields, externalItemId?: string) =>
        made.provider.writeItem(made.ctx(), RW, {
          ...(externalItemId ? { externalItemId } : {}),
          name: "Deploy key",
          type: "ssh_key",
          websites: [],
          fields,
        });
      const item = await write([
        keyField,
        { name: "public key", kind: "text", value: `${own.publicKey} me@host` },
        { name: "fingerprint", kind: "text", value: own.fingerprint },
      ]);
      const id = item.externalItemId;
      const ref = (name: string) => item.fields.find((field) => field.name === name)!;
      const change = (name: string, patch: { value?: string; remove?: true }) => ({
        externalFieldId: ref(name).externalFieldId,
        name,
        kind: ref(name).kind,
        ...patch,
      });
      return {
        ...made,
        write,
        item,
        update: (fields: Fields) => write(fields, id),
        change,
        stored: () => structuredClone(made.fake.vaults.get(RW)!.items.get(id)!),
      };
    }
    const refused = { code: "provider_conflict" };

    test("are accepted when they are the private key's own", async () => {
      const { item, update, change, stored } = await saved();
      expect(item.fields.map((field) => field.name)).toEqual([
        "private key",
        "public key",
        "fingerprint",
      ]);
      await update([
        change("public key", { value: own.publicKey }),
        change("fingerprint", { value: own.fingerprint }),
      ]);
      // A new private key brings its own.
      await update([
        change("public key", { value: other.publicKey }),
        change("fingerprint", { value: other.fingerprint }),
        change("private key", { value: other.privateKey }),
      ]);
      expect(stored().fields.map((field) => field.value)).toEqual([other.privateKey]);
    });

    test("are refused, with nothing saved, when 1Password would not keep them", async () => {
      const { write, update, change, stored, fake } = await saved();
      const before = stored();
      const count = fake.vaults.get(RW)!.items.size;
      for (const fields of [
        [change("fingerprint", { value: other.fingerprint })],
        [change("public key", { value: other.publicKey })],
        [change("fingerprint", { value: "" })],
        [change("public key", { remove: true })],
        // The old key's details do not belong to the new key.
        [
          change("private key", { value: other.privateKey }),
          change("fingerprint", { value: own.fingerprint }),
        ],
      ]) {
        await expect(update(fields)).rejects.toMatchObject(refused);
        expect(stored()).toEqual(before);
      }
      for (const fields of [
        [keyField, { name: "fingerprint", kind: "text", value: other.fingerprint }],
        [keyField, { name: "public key", kind: "text", value: other.publicKey }],
        [{ name: "public key", kind: "text", value: own.publicKey }],
      ] as const) {
        const error = await write([...fields]).catch((caught) => caught);
        expect(error).toMatchObject(refused);
        expect(error.message).toContain("from the private key");
        for (const field of fields) expect(error.message).not.toContain(field.value);
      }
      expect(fake.vaults.get(RW)!.items.size).toBe(count);
    });

    test("go with their private key when all three are removed", async () => {
      const { update, change, stored } = await saved();
      await update([
        change("fingerprint", { remove: true }),
        change("public key", { remove: true }),
        change("private key", { remove: true }),
      ]);
      expect(stored().fields).toEqual([]);
    });

    test("of a key only its passphrase opens are refused; the key alone is saved", async () => {
      const { write } = await saved();
      const { privateKey } = generateKeyPairSync("rsa", {
        modulusLength: 2048,
        publicKeyEncoding: { type: "spki", format: "pem" },
        privateKeyEncoding: {
          type: "pkcs8",
          format: "pem",
          cipher: "aes-256-cbc",
          passphrase: "fixture",
        },
      });
      const locked = { name: "private key", kind: "concealed", value: privateKey } as const;
      await expect(
        write([locked, { name: "public key", kind: "text", value: own.publicKey }]),
      ).rejects.toMatchObject(refused);
      expect((await write([locked])).fields.map((field) => field.name)).toEqual(["private key"]);
    });
  });

  test("writes to a read-only vault surface provider_permission_denied", async () => {
    const { provider, ctx } = world();
    const error = await provider
      .writeItem(ctx(), RO, {
        name: "x",
        type: "note",
        websites: [],
        fields: [{ name: "note", kind: "concealed", value: "v" }],
      })
      .catch((caught) => caught);
    expect(error).toBeInstanceOf(VaultProviderError);
    expect(error.code).toBe("provider_permission_denied");
  });

  test("unsupported writes are refused before any call: passkeys, files without bytes", async () => {
    const { provider, ctx, fake } = world();
    await expect(
      provider.writeItem(ctx(), RW, { name: "pk", type: "passkey", websites: [], fields: [] }),
    ).rejects.toMatchObject({ code: "provider_unavailable" });
    // 1Password keeps websites only on logins and API keys, and refuses a note with them.
    await expect(
      provider.writeItem(ctx(), RW, {
        name: "recovery codes",
        type: "note",
        websites: ["https://example.com/"],
        fields: [{ name: "codes", kind: "concealed", value: "x" }],
      }),
    ).rejects.toMatchObject({
      code: "provider_unavailable",
      message: expect.stringContaining("websites only on logins and API keys"),
    });
    await expect(
      provider.writeItem(ctx(), RW, {
        externalItemId: "doc000000000000000000000000",
        name: "kubeconfig",
        type: "file",
        websites: [],
        fields: [{ externalFieldId: "@document", name: "file", kind: "file", value: "x" }],
      }),
    ).rejects.toMatchObject({
      code: "provider_conflict",
      message: expect.stringContaining("no file"),
    });
    expect(fake.calls.some((call) => call.op === "items.put" || call.op === "items.create")).toBe(
      false,
    );
  });

  test("files: a Document is created with its file; file fields attach, replace and delete", async () => {
    const { provider, ctx, fake } = world();
    const bytes = (text: string) => new TextEncoder().encode(text);
    const doc = await provider.writeItem(ctx(), RW, {
      name: "service account key",
      type: "file",
      websites: [],
      fields: [{ name: "file", kind: "file", file: { name: "key.json", bytes: bytes("{}") } }],
    });
    expect(doc.type).toBe("file");
    expect(doc.fields).toEqual([{ externalFieldId: "@document", name: "file", kind: "file" }]);
    expect(await fileText(provider, ctx, doc.externalItemId)).toBe("{}");

    const replaced = await provider.writeItem(ctx(), RW, {
      externalItemId: doc.externalItemId,
      name: "service account key",
      type: "file",
      websites: [],
      fields: [
        {
          externalFieldId: "@document",
          name: "file",
          kind: "file",
          file: { name: "key.json", bytes: bytes('{"v":2}') },
        },
      ],
    });
    expect(fake.calls.map((call) => call.op)).toContain("items.files.replaceDocument");
    expect(await fileText(provider, ctx, replaced.externalItemId)).toBe('{"v":2}');

    const attached = await provider.writeItem(ctx(), RW, {
      externalItemId: "login0000000000000000000000",
      name: "Test Login",
      type: "login",
      websites: ["https://example.test"],
      fields: [{ name: "recovery", kind: "file", file: { name: "codes.txt", bytes: bytes("c") } }],
    });
    const recovery = attached.fields.find((field) => field.name === "recovery")!;
    expect(recovery.kind).toBe("file");
    // The other fields are kept.
    expect(attached.fields.map((field) => field.name)).toContain("password");

    const removed = await provider.writeItem(ctx(), RW, {
      externalItemId: "login0000000000000000000000",
      name: "Test Login",
      type: "login",
      websites: ["https://example.test"],
      fields: [
        { externalFieldId: recovery.externalFieldId, name: "recovery", kind: "file", remove: true },
      ],
    });
    expect(removed.fields.some((field) => field.name === "recovery")).toBe(false);
    expect(fake.calls.map((call) => call.op)).toEqual(
      expect.arrayContaining(["items.files.attach", "items.files.delete"]),
    );
  });

  test("archived items stay in the mirror, marked archived", async () => {
    const { provider, ctx } = world();
    await provider.archiveItem(ctx(), RW, "note00000000000000000000000");
    const items = await provider.listItems(ctx(), RW);
    const note = items.find((item) => item.externalItemId === "note00000000000000000000000")!;
    expect(note.archivedAt).toEqual(expect.any(String));
    const login = items.find((item) => item.externalItemId === "login0000000000000000000000")!;
    expect(login.archivedAt ?? null).toBeNull();
  });

  test("managed vaults: admins access; group grants need Teams or Business", async () => {
    const { provider, ctx, fake } = world();
    const vault = await provider.createVault!(ctx(), {
      name: "OpenGeni – Shared",
      allowAdminsAccess: true,
    });
    expect(vault.itemCount).toBe(0);
    await expect(
      provider.createVault!(ctx(), { name: "x", allowAdminsAccess: true, groupId: "g1" }),
    ).rejects.toMatchObject({ code: "provider_unavailable" });
    const teams = createOnePasswordVaultProvider({
      token: fakeServiceAccountToken(),
      planTier: "teams",
      sdk: fake.sdk,
      clientCache: new OnePasswordClientCache(),
    });
    expect(teams.capabilities().groupGrants).toBe(true);
    await teams.createVault!(ctx(), { name: "Team vault", allowAdminsAccess: true, groupId: "g1" });
    expect(fake.calls.slice(-2).map((call) => call.op)).toEqual([
      "vaults.create",
      "vaults.grantGroupPermissions",
    ]);
  });

  test("a managed vault create with an unconfirmed answer is never retried", async () => {
    const { provider, ctx, fake } = world();
    fake.failNext("vaults.create", () => new Error("connection reset by peer"));
    await expect(
      provider.createVault!(ctx(), { name: "Maybe created", allowAdminsAccess: true }),
    ).rejects.toMatchObject({ code: "provider_outcome_unknown" });
    expect(fake.calls.filter((call) => call.op === "vaults.create")).toHaveLength(1);
  });

  test("a failed group grant preserves the successfully created vault identity", async () => {
    const { fake, ctx } = world();
    const provider = createOnePasswordVaultProvider({
      token: fakeServiceAccountToken(),
      planTier: "teams",
      sdk: fake.sdk,
      clientCache: new OnePasswordClientCache(),
    });
    fake.failNext("vaults.grantGroupPermissions", () => new Error("connection reset by peer"));
    let failure: unknown;
    try {
      await provider.createVault!(ctx(), {
        name: "Created but unshared",
        allowAdminsAccess: true,
        groupId: "g1",
      });
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({
      createdVault: { name: "Created but unshared", externalVaultId: expect.any(String) },
    });
    expect(
      (await provider.listVaults(ctx())).filter((v) => v.name === "Created but unshared"),
    ).toHaveLength(1);
    expect(fake.calls.filter((call) => call.op === "vaults.create")).toHaveLength(1);
    expect(fake.calls.filter((call) => call.op === "vaults.delete")).toHaveLength(0);
  });
});
