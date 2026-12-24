import { describe, expect, test } from "bun:test";
import {
  createProviderCallBudget,
  VaultProviderError,
  type ProviderWriteItem,
  type VaultProviderContext,
} from "@opengeni/vaults";
import { bootstrapKeeperConfiguration, bootstrapKeeperVaultProvider } from "../src/bootstrap";
import { createKeeperVaultProvider, type KeeperVaultProvider } from "../src/provider";
import { keeperConfigurationRecord } from "../src/config";
import { createKeeperSdkLoader } from "../src/sdk";
import { FakeKsm, loginData, uid } from "./fake-ksm";

const SEED = "JBSWY3DPEHPK3PXP";

function ctx(extra: Partial<VaultProviderContext> = {}): VaultProviderContext {
  return { connectionId: "conn-k", budget: createProviderCallBudget(100), ...extra };
}

async function errorOf(promise: Promise<unknown>): Promise<VaultProviderError> {
  const error = await promise.then(
    () => null,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(VaultProviderError);
  return error as VaultProviderError;
}

type World = {
  fake: FakeKsm;
  provider: KeeperVaultProvider;
  persisted: Array<{ configuration: string; previous: string | null; reason: string }>;
  rw: string;
  ro: string;
  sub: string;
  login: string;
  subRecord: string;
  direct: string;
};

async function world(options: { persistFails?: () => boolean } = {}): Promise<World> {
  const fake = new FakeKsm();
  const rw = fake.addFolder("Engineering");
  const ro = fake.addFolder("Read only", { editable: false });
  const sub = fake.addFolder("Nested", { parent: rw.uid });
  const login = fake.addRecord(rw.uid, loginData("Test Login"));
  fake.addFile(login, "cert.pem", Buffer.from("hello"));
  fake.addFile(login, "big.bin", Buffer.alloc(16), 300_000);
  const subRecord = fake.addRecord(sub.uid, {
    type: "encryptedNotes",
    title: "Nested note",
    fields: [
      { type: "note", value: ["deep"] },
      { type: "date", value: [1_760_000_000_000] },
    ],
    custom: [],
  });
  fake.addRecord(ro.uid, loginData("Shared Login"));
  const direct = fake.addRecord(undefined, loginData("Direct"));
  const { configuration } = await bootstrapKeeperConfiguration({
    oneTimeToken: fake.createToken(),
    queryFunction: fake.queryFunction,
  });
  const persisted: World["persisted"] = [];
  const provider = createKeeperVaultProvider({
    configuration,
    persistConfiguration: async (next, context) => {
      if (options.persistFails?.()) throw new Error("storage down");
      persisted.push({ configuration: next, ...context });
    },
    queryFunction: fake.queryFunction,
    fetchFile: fake.fetchFile,
  });
  return {
    fake,
    provider,
    persisted,
    rw: rw.uid,
    ro: ro.uid,
    sub: sub.uid,
    login: login.uid,
    subRecord: subRecord.uid,
    direct: direct.uid,
  };
}

describe("bootstrap", () => {
  test("redeems a one-time token into a bound configuration", async () => {
    const fake = new FakeKsm();
    const token = fake.createToken();
    const result = await bootstrapKeeperConfiguration({
      oneTimeToken: token,
      queryFunction: fake.queryFunction,
    });
    const config = JSON.parse(result.configuration);
    expect(Object.keys(config).sort()).toEqual([
      "appKey",
      "appOwnerPublicKey",
      "clientId",
      "hostname",
      "privateKey",
    ]);
    expect(config.hostname).toBe("keepersecurity.com");
    expect(result.accountName).toBe("Opengeni CI App");
    expect(result.configuration).not.toContain(token.split(":")[1]!);

    const again = await errorOf(
      bootstrapKeeperConfiguration({ oneTimeToken: token, queryFunction: fake.queryFunction }),
    );
    expect(again.code).toBe("provider_auth_invalid");
  });

  test("refuses hosts outside the allowlist before any request", async () => {
    const fake = new FakeKsm();
    const token = fake.createToken("evil.example.test");
    const error = await errorOf(
      bootstrapKeeperConfiguration({ oneTimeToken: token, queryFunction: fake.queryFunction }),
    );
    expect(error.code).toBe("provider_auth_invalid");
    const bare = fake.createToken(null);
    expect(
      (
        await errorOf(
          bootstrapKeeperConfiguration({ oneTimeToken: bare, queryFunction: fake.queryFunction }),
        )
      ).code,
    ).toBe("provider_auth_invalid");
    expect(
      (
        await bootstrapKeeperConfiguration({
          oneTimeToken: bare,
          hostname: "keepersecurity.com",
          queryFunction: fake.queryFunction,
        })
      ).accountName,
    ).toBe("Opengeni CI App");
    expect(fake.requests.filter((request) => request.path === "get_secret").length).toBe(2);
    expect(
      (await errorOf(bootstrapKeeperConfiguration({ oneTimeToken: "not a token" }))).code,
    ).toBe("provider_auth_invalid");
  });

  test("a lost bind response is ambiguous and never retried", async () => {
    const fake = new FakeKsm();
    const token = fake.createToken();
    const error = await errorOf(
      bootstrapKeeperConfiguration({
        oneTimeToken: token,
        queryFunction: async () => {
          throw new Error("socket hang up");
        },
      }),
    );
    expect(error.code).toBe("provider_outcome_unknown");
    expect(error.message).toContain("generate a new one");
  });

  test("a bind answered by a gateway error after Keeper applied it is ambiguous", async () => {
    for (const body of ["<html><body>502 Bad Gateway</body></html>", ""]) {
      const fake = new FakeKsm();
      const token = fake.createToken();
      fake.hooks.answerAfterApply = { path: "get_secret", status: 502, body };
      const saved: string[] = [];
      const error = await errorOf(
        bootstrapKeeperConfiguration({
          oneTimeToken: token,
          queryFunction: fake.queryFunction,
          persistConfiguration: async (configuration) => {
            saved.push(configuration);
          },
        }),
      );
      expect(error.code).toBe("provider_outcome_unknown");
      expect(error.message).toContain("generate a new one");
      expect(saved).toHaveLength(0);
      expect(fake.requests.filter((request) => request.path === "get_secret")).toHaveLength(1);
      // The token really was spent: it cannot bind again.
      expect(
        (
          await errorOf(
            bootstrapKeeperConfiguration({
              oneTimeToken: token,
              queryFunction: fake.queryFunction,
            }),
          )
        ).code,
      ).toBe("provider_auth_invalid");
    }
  });

  test("a bind refused with a known rejection status stays definite", async () => {
    const fake = new FakeKsm();
    fake.hooks.failNext = {
      path: "get_secret",
      status: 403,
      body: { result_code: "access_denied", message: "One-time token was already used" },
    };
    const error = await errorOf(
      bootstrapKeeperConfiguration({
        oneTimeToken: fake.createToken(),
        queryFunction: fake.queryFunction,
      }),
    );
    expect(error.code).toBe("provider_auth_invalid");
  });

  test("bootstrapKeeperVaultProvider returns a working provider", async () => {
    const fake = new FakeKsm();
    fake.addFolder("Ops");
    const saved: Array<{ configuration: string; previous: string | null; reason: string }> = [];
    let requestsAtSave = -1;
    const { provider, configuration } = await bootstrapKeeperVaultProvider({
      oneTimeToken: fake.createToken(),
      queryFunction: fake.queryFunction,
      persistConfiguration: async (next, context) => {
        requestsAtSave = fake.requests.length;
        saved.push({ configuration: next, ...context });
      },
    });
    // Saved once, when the binding call (the bind plus the SDK's own refetch)
    // returns, before the provider makes any request.
    expect(saved).toEqual([{ configuration, previous: null, reason: "bind" }]);
    expect(requestsAtSave).toBe(2);
    expect(provider.currentConfiguration()).toBe(configuration);
    expect((await provider.listVaults(ctx())).map((vault) => vault.name)).toEqual(["Ops"]);
    expect(saved).toHaveLength(1);
  });

  test("a bind that succeeds before a later failure still keeps and saves the configuration", async () => {
    const fake = new FakeKsm();
    fake.addFolder("Ops");
    fake.hooks.corruptAppData = true;
    const saved: string[] = [];
    const result = await bootstrapKeeperConfiguration({
      oneTimeToken: fake.createToken(),
      queryFunction: fake.queryFunction,
      persistConfiguration: async (next) => {
        saved.push(next);
      },
    });
    expect(result.accountName).toBeNull();
    expect(saved).toEqual([result.configuration]);
    fake.hooks.corruptAppData = false;
    const provider = createKeeperVaultProvider({
      configuration: keeperConfigurationRecord(result.configuration),
      persistConfiguration: async () => {},
      queryFunction: fake.queryFunction,
    });
    expect((await provider.listVaults(ctx())).map((vault) => vault.name)).toEqual(["Ops"]);
  });

  test("a failed save after binding is reported without the configuration", async () => {
    const fake = new FakeKsm();
    const error = await errorOf(
      bootstrapKeeperVaultProvider({
        oneTimeToken: fake.createToken(),
        queryFunction: fake.queryFunction,
        persistConfiguration: async () => {
          throw new Error("storage down");
        },
      }),
    );
    expect(error.code).toBe("provider_unavailable");
    expect(error.message).toContain("generate a new token");
    expect(error.message).not.toContain("appKey");
    expect(fake.requests).toHaveLength(2);
  });
});

describe("configuration", () => {
  test("rejects unbound or malformed configurations", () => {
    const persistConfiguration = async () => {};
    for (const configuration of [
      "",
      "{}",
      "[1]",
      JSON.stringify({ hostname: "keepersecurity.com", clientId: "a", privateKey: "b" }),
    ]) {
      expect(() => createKeeperVaultProvider({ configuration, persistConfiguration })).toThrow(
        VaultProviderError,
      );
    }
  });

  test("a configuration naming another host makes no request", async () => {
    const { fake, provider } = await world();
    const config = JSON.parse(provider.currentConfiguration());
    const evil = createKeeperVaultProvider({
      configuration: JSON.stringify({ ...config, hostname: "evil.example.test" }),
      persistConfiguration: async () => {},
      queryFunction: fake.queryFunction,
    });
    const before = fake.requests.length;
    expect((await errorOf(evil.listVaults(ctx()))).code).toBe("provider_auth_invalid");
    expect(fake.requests.length).toBe(before);
  });

  test("accepts base64 configurations as Keeper tools export them", async () => {
    const { fake, provider } = await world();
    const encoded = Buffer.from(provider.currentConfiguration()).toString("base64");
    const again = createKeeperVaultProvider({
      configuration: encoded,
      persistConfiguration: async () => {},
      queryFunction: fake.queryFunction,
    });
    expect((await again.listVaults(ctx())).length).toBe(2);
  });

  test("persists a server key rotation through the callback", async () => {
    const { fake, provider, persisted } = await world();
    const before = provider.currentConfiguration();
    fake.hooks.requireKeyId = 8;
    expect((await provider.listVaults(ctx())).length).toBe(2);
    expect(persisted).toHaveLength(1);
    expect(JSON.parse(persisted[0]!.configuration).serverPublicKeyId).toBe("8");
    expect(persisted[0]!.previous).toBe(before);
    expect(persisted[0]!.reason).toBe("rotation");
    await provider.listVaults(ctx());
    expect(persisted).toHaveLength(1);
    expect(fake.requests.at(-1)!.keyId).toBe(8);
  });

  test("a failed persistence fails reads and is retried before the next call", async () => {
    let failing = true;
    const { fake, provider, persisted } = await world({ persistFails: () => failing });
    fake.hooks.requireKeyId = 8;
    expect((await errorOf(provider.listVaults(ctx()))).code).toBe("provider_unavailable");
    expect((await errorOf(provider.listVaults(ctx()))).code).toBe("provider_unavailable");
    failing = false;
    expect((await provider.listVaults(ctx())).length).toBe(2);
    expect(persisted).toHaveLength(1);
  });
});

describe("reads", () => {
  test("lists shared folders only, with unknown write access", async () => {
    const { provider, rw, ro } = await world();
    const vaults = await provider.listVaults(ctx());
    expect(vaults).toEqual([
      {
        externalVaultId: rw,
        name: "Engineering",
        contentVersion: null,
        itemCount: null,
        writeAccess: "unknown",
      },
      {
        externalVaultId: ro,
        name: "Read only",
        contentVersion: null,
        itemCount: null,
        writeAccess: "unknown",
      },
    ]);
  });

  test("lists records of a shared folder, including subfolders, without values", async () => {
    const { provider, rw, login, subRecord, direct } = await world();
    const items = await provider.listItems(ctx(), rw);
    expect(items.map((item) => item.externalItemId).sort()).toEqual([login, subRecord].sort());
    expect(items.some((item) => item.externalItemId === direct)).toBe(false);
    const meta = items.find((item) => item.externalItemId === login)!;
    expect(meta).toMatchObject({
      name: "Test Login",
      type: "login",
      username: "alice",
      websites: ["https://login.example.test"],
      version: "1",
    });
    expect(meta.fields.map((field) => [field.externalFieldId, field.name, field.kind])).toEqual([
      ["f:login", "username", "text"],
      ["f:password", "password", "concealed"],
      ["f:url", "website", "text"],
      ["f:oneTimeCode", "one-time password", "totp"],
      ["c:otp", "otp-code", "text"],
      ["c:recovery", "recovery", "concealed"],
      ["c:recovery#2", "recovery (2)", "concealed"],
      ["c:paymentCard.cardNumber", "number", "concealed"],
      ["c:paymentCard.cardExpirationDate:month", "expiry month", "text"],
      ["c:paymentCard.cardExpirationDate:year", "expiry year", "text"],
      ["c:paymentCard.cardSecurityCode", "security code", "concealed"],
      ["@notes", "notes", "concealed"],
      [expect.stringMatching(/^@file:/), "cert.pem", "file"],
      [expect.stringMatching(/^@file:/), "big.bin", "file"],
    ]);
    const note = items.find((item) => item.externalItemId === subRecord)!;
    expect(note.type).toBe("note");
    expect(note.username).toBeNull();
    const text = JSON.stringify(items);
    for (const secret of ["pw-123", "rc-1", SEED, "4111", "rotate monthly", "deep"])
      expect(text).not.toContain(secret);
  });

  test("reads text, TOTP, structured, notes and bounded file values", async () => {
    const { fake, provider, rw, login } = await world();
    const meta = (await provider.listItems(ctx(), rw)).find(
      (item) => item.externalItemId === login,
    )!;
    const fileId = meta.fields.find((field) => field.name === "cert.pem")!.externalFieldId;
    const values = await provider.readFields(ctx(), rw, login, [
      "f:password",
      "f:oneTimeCode",
      "c:paymentCard.cardNumber",
      "@notes",
      "c:recovery#2",
      fileId,
    ]);
    expect(values[0]!.material).toEqual({ type: "text", value: "pw-123" });
    const otp = values[1]!.material;
    expect(otp.type === "totp" && otp.params.secretBase32).toBe(SEED);
    expect(values[2]!.material).toEqual({ type: "text", value: "4111" });
    expect(values[3]!.material).toEqual({ type: "text", value: "rotate monthly" });
    expect(values[4]!.material).toEqual({ type: "text", value: "rc-2" });
    const file = values[5]!.material;
    expect(file.type === "bytes" && Buffer.from(file.value).toString()).toBe("hello");

    const bigId = meta.fields.find((field) => field.name === "big.bin")!.externalFieldId;
    let fetched = 0;
    const counting = createKeeperVaultProvider({
      configuration: provider.currentConfiguration(),
      persistConfiguration: async () => {},
      queryFunction: fake.queryFunction,
      fetchFile: async (url, options) => {
        fetched += 1;
        return fake.fetchFile(url, options);
      },
    });
    expect((await errorOf(counting.readFields(ctx(), rw, login, [bigId]))).code).toBe(
      "provider_unavailable",
    );
    expect(fetched).toBe(0);
  });

  test("file downloads go through the runtime fetch (the server's pinned fetch) by default", async () => {
    const { provider, fake, rw, login } = await world();
    const meta = (await provider.listItems(ctx(), rw)).find(
      (item) => item.externalItemId === login,
    )!;
    const fileId = meta.fields.find((field) => field.name === "cert.pem")!.externalFieldId;
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const pinned = createKeeperVaultProvider({
      configuration: provider.currentConfiguration(),
      persistConfiguration: async () => {},
      queryFunction: fake.queryFunction,
      // No fetchFile: production relies on this default.
      fetch: async (input, init) => {
        calls.push({ url: String(input), init });
        // The encrypted bytes Keeper's file storage serves for this URL.
        const bytes = await fake.fetchFile(String(input), {
          maxBytes: 1_000_000,
          timeoutMs: 1_000,
        });
        return new Response(Buffer.from(bytes));
      },
    });
    const controller = new AbortController();
    const [value] = await pinned.readFields(ctx({ signal: controller.signal }), rw, login, [
      fileId,
    ]);
    expect(value!.material.type === "bytes" && Buffer.from(value!.material.value).toString()).toBe(
      "hello",
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toStartWith("https://files.keeper.test/");
    expect(calls[0]!.init.redirect).toBe("error");
    controller.abort();
    expect(calls[0]!.init.signal!.aborted).toBe(true);
  });

  test("never reads a record through another folder, and unknown ids are not found", async () => {
    const { provider, ro, rw, login } = await world();
    expect((await errorOf(provider.readFields(ctx(), ro, login, ["f:password"]))).code).toBe(
      "provider_not_found",
    );
    expect((await errorOf(provider.readFields(ctx(), rw, uid(), ["f:password"]))).code).toBe(
      "provider_not_found",
    );
    expect((await errorOf(provider.readFields(ctx(), rw, login, ["f:nothing"]))).code).toBe(
      "provider_not_found",
    );
    expect((await errorOf(provider.readFields(ctx(), rw, "../etc", ["f:password"]))).code).toBe(
      "provider_not_found",
    );
  });

  test("records the SDK cannot decrypt make listings incomplete", async () => {
    const { fake, provider, rw } = await world();
    const bad = fake.addRecord(rw, loginData("Corrupt"), { corrupt: true });
    expect((await errorOf(provider.listItems(ctx(), rw))).code).toBe(
      "provider_inventory_incomplete",
    );
    expect((await errorOf(provider.readFields(ctx(), rw, bad.uid, ["f:password"]))).code).toBe(
      "provider_unavailable",
    );
  });

  test("records with more fields or websites than Opengeni mirrors make the listing incomplete", async () => {
    const fields = await world();
    fields.fake.addRecord(fields.rw, {
      type: "login",
      title: "Many fields",
      fields: [],
      custom: Array.from({ length: 51 }, (_, index) => ({
        type: "text",
        label: `field ${index}`,
        value: ["v"],
      })),
    });
    expect((await errorOf(fields.provider.listItems(ctx(), fields.rw))).code).toBe(
      "provider_inventory_incomplete",
    );
    const sites = await world();
    sites.fake.addRecord(sites.rw, {
      type: "login",
      title: "Many sites",
      fields: [
        {
          type: "url",
          value: Array.from({ length: 21 }, (_, index) => `https://s${index}.example.test`),
        },
      ],
      custom: [],
    });
    expect((await errorOf(sites.provider.listItems(ctx(), sites.rw))).code).toBe(
      "provider_inventory_incomplete",
    );
  });

  test("caches values per attempt only", async () => {
    const { fake, provider, rw, login } = await world();
    const attempt = ctx();
    const count = () => fake.requests.filter((request) => request.path === "get_secret").length;
    const start = count();
    await provider.readFields(attempt, rw, login, ["f:password"]);
    await provider.readFields(attempt, rw, login, ["f:login"]);
    expect(count() - start).toBe(1);
    await provider.readFields(ctx(), rw, login, ["f:login"]);
    expect(count() - start).toBe(2);
    await provider.readFields({ ...attempt, forceRefresh: true }, rw, login, ["f:login"]);
    expect(count() - start).toBe(3);
  });

  test("throttling surfaces at once with the server's retry hint", async () => {
    const { fake, provider } = await world();
    fake.hooks.failNext = {
      path: "get_folders",
      status: 429,
      body: { error: "throttled", retry_after: 7 },
    };
    const started = Date.now();
    const error = await errorOf(provider.listVaults(ctx()));
    expect(error.code).toBe("provider_rate_limited");
    expect(error.retryAfterMs).toBeGreaterThanOrEqual(7_000);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  test("budget exhaustion and aborts stop before any request", async () => {
    const { fake, provider, rw } = await world();
    const before = fake.requests.length;
    expect(
      (await errorOf(provider.listItems(ctx({ budget: createProviderCallBudget(0) }), rw))).code,
    ).toBe("provider_rate_limited");
    const controller = new AbortController();
    controller.abort();
    await expect(provider.listVaults(ctx({ signal: controller.signal }))).rejects.toThrow();
    expect(fake.requests.length).toBe(before);
  });

  test("two connections in one process never share SDK key state", async () => {
    const a = await world();
    const b = await world();
    const work = [];
    for (let index = 0; index < 8; index += 1) {
      work.push(a.provider.readFields(ctx(), a.rw, a.login, ["f:password", "@notes"]));
      work.push(b.provider.listItems(ctx(), b.rw));
      work.push(b.provider.readFields(ctx(), b.rw, b.login, ["f:password"]));
      work.push(a.provider.listVaults(ctx()));
    }
    const results = await Promise.all(work);
    expect(results).toHaveLength(32);
    const clientsA = new Set(a.fake.requests.map((request) => request.clientId));
    const clientsB = new Set(b.fake.requests.map((request) => request.clientId));
    expect(clientsA.size).toBe(1);
    expect(clientsB.size).toBe(1);
    expect([...clientsA][0]).not.toBe([...clientsB][0]);
  });

  test("providers sharing one attempt budget never share cached records or values", async () => {
    // Core shares one budget across every provider in an attempt; two
    // connections to the same application see the same folder and record uids.
    const a = await world();
    const { configuration } = await bootstrapKeeperConfiguration({
      oneTimeToken: a.fake.createToken(),
      queryFunction: a.fake.queryFunction,
    });
    const b = createKeeperVaultProvider({
      configuration,
      persistConfiguration: async () => {},
      queryFunction: a.fake.queryFunction,
      fetchFile: a.fake.fetchFile,
    });
    const shared = ctx();
    expect((await a.provider.listItems(shared, a.rw)).length).toBeGreaterThan(0);
    const values = await a.provider.readFields(shared, a.rw, a.login, ["f:password"]);
    expect(values[0]!.material).toEqual({ type: "text", value: "pw-123" });

    a.fake.revoke(keeperConfigurationRecord(configuration).clientId!);
    const before = a.fake.requests.length;
    expect((await errorOf(b.readFields(shared, a.rw, a.login, ["f:password"]))).code).toBe(
      "provider_auth_invalid",
    );
    expect((await errorOf(b.listItems(shared, a.rw))).code).toBe("provider_auth_invalid");
    expect(a.fake.requests.length - before).toBe(2);
    // A's own cache is unaffected.
    const again = await a.provider.readFields(shared, a.rw, a.login, ["f:password"]);
    expect(again).toEqual(values);
    expect(a.fake.requests.length - before).toBe(2);
  });
});

describe("writes", () => {
  test("creates logins and notes in a shared folder", async () => {
    const { fake, provider, rw } = await world();
    const created = await provider.writeItem(ctx(), rw, {
      name: "New Login",
      type: "login",
      websites: ["https://a.example.test", "https://b.example.test"],
      fields: [
        { name: "username", kind: "text", value: "bob" },
        { name: "password", kind: "concealed", value: "s3cret" },
        { name: "one-time password", kind: "totp", value: SEED },
        { name: "pin", kind: "concealed", value: "1234" },
      ],
    });
    expect(created.type).toBe("login");
    expect(created.version).toBe("1");
    expect(created.websites).toEqual(["https://a.example.test", "https://b.example.test"]);
    const stored = fake.records.get(created.externalItemId)!;
    expect(stored.folderUid).toBe(rw);
    expect(
      (stored.data.fields as Array<{ type: string; value: string[] }>).find(
        (field) => field.type === "oneTimeCode",
      )!.value[0],
    ).toStartWith("otpauth://totp/");
    const [otp] = await provider.readFields(ctx(), rw, created.externalItemId, ["f:oneTimeCode"]);
    expect(otp!.material.type === "totp" && otp!.material.params.secretBase32).toBe(SEED);

    const note = await provider.writeItem(ctx(), rw, {
      name: "Runbook",
      type: "note",
      websites: [],
      fields: [{ name: "note", kind: "concealed", value: "step 1" }],
    });
    expect(note.type).toBe("note");
    expect(fake.records.get(note.externalItemId)!.data.type).toBe("encryptedNotes");
  });

  test("creates cards, identities, SSH keys and API keys as Keeper record types", async () => {
    const { fake, provider, rw } = await world();
    const card = await provider.writeItem(ctx(), rw, {
      name: "Team card",
      type: "card",
      websites: [],
      fields: [
        { name: "cardholder name", kind: "text", value: "Ada Example" },
        { name: "number", kind: "concealed", value: "4111111111111111" },
        { name: "expiry month", kind: "text", value: "6" },
        { name: "expiry year", kind: "text", value: "2030" },
        { name: "cvv", kind: "concealed", value: "321" },
        { name: "brand", kind: "text", value: "Visa" },
      ],
    });
    expect(card).toMatchObject({ type: "card" });
    expect(card).not.toHaveProperty("category");
    const cardData = fake.records.get(card.externalItemId)!.data;
    expect(cardData.type).toBe("bankCard");
    expect((cardData.fields as Array<{ type: string; value: unknown[] }>)[0]).toEqual({
      type: "paymentCard",
      value: [
        { cardNumber: "4111111111111111", cardExpirationDate: "06/2030", cardSecurityCode: "321" },
      ],
    });
    expect(card.fields.map((field) => [field.name, field.kind])).toEqual([
      ["number", "concealed"],
      ["expiry month", "text"],
      ["expiry year", "text"],
      ["security code", "concealed"],
      ["cardholder name", "text"],
      ["PIN", "concealed"],
      ["brand", "text"],
    ]);

    const identity = await provider.writeItem(ctx(), rw, {
      name: "Ada",
      type: "identity",
      websites: [],
      fields: [
        { name: "first name", kind: "text", value: "Ada" },
        { name: "last name", kind: "text", value: "Example" },
        { name: "email", kind: "text", value: "ada@example.test" },
        { name: "passport number", kind: "concealed", value: "P123" },
      ],
    });
    expect(identity.type).toBe("identity");
    expect(fake.records.get(identity.externalItemId)!.data.type).toBe("contact");
    const [first, passport] = await provider.readFields(ctx(), rw, identity.externalItemId, [
      "f:name.first",
      identity.fields.find((field) => field.name === "passport number")!.externalFieldId,
    ]);
    expect(first!.material).toEqual({ type: "text", value: "Ada" });
    expect(passport!.material).toEqual({ type: "text", value: "P123" });

    const ssh = await provider.writeItem(ctx(), rw, {
      name: "Deploy key",
      type: "ssh_key",
      websites: [],
      fields: [
        { name: "private key", kind: "concealed", value: "PRIVATE" },
        { name: "public key", kind: "text", value: "ssh-ed25519 AAAA test" },
        { name: "fingerprint", kind: "text", value: "SHA256:abc" },
      ],
    });
    expect(ssh.type).toBe("ssh_key");
    const sshData = fake.records.get(ssh.externalItemId)!.data;
    expect(sshData.type).toBe("sshKeys");
    expect((sshData.fields as Array<{ type: string; value: unknown[] }>)[1]).toEqual({
      type: "keyPair",
      value: [{ privateKey: "PRIVATE", publicKey: "ssh-ed25519 AAAA test" }],
    });

    const server = await provider.writeItem(ctx(), rw, {
      name: "Build host",
      type: "api_key",
      category: "server",
      websites: [],
      fields: [
        { name: "hostname", kind: "text", value: "build.example.test" },
        { name: "password", kind: "concealed", value: "pw" },
      ],
    });
    expect(server).toMatchObject({ type: "api_key", category: "server" });
    expect(fake.records.get(server.externalItemId)!.data.type).toBe("serverCredentials");

    // No Keeper record type says "API key" or "passport": the marker does.
    const token = await provider.writeItem(ctx(), rw, {
      name: "Token",
      type: "api_key",
      websites: [],
      fields: [{ name: "value", kind: "concealed", value: "tok" }],
    });
    expect(token.type).toBe("api_key");
    expect(token).not.toHaveProperty("category");
    expect(token.fields.map((field) => field.name)).toEqual(["value"]);
    const tokenData = fake.records.get(token.externalItemId)!.data;
    expect(tokenData.type).toBe("encryptedNotes");
    expect(tokenData.custom).toContainEqual({
      type: "text",
      label: "opengeni.type",
      value: ["api_key"],
    });
    const passportItem = await provider.writeItem(ctx(), rw, {
      name: "Passport",
      type: "note",
      category: "passport",
      websites: [],
      fields: [{ name: "note", kind: "concealed", value: "P123" }],
    });
    expect(passportItem).toMatchObject({ type: "note", category: "passport" });
    const listed = await provider.listItems(ctx({ forceRefresh: true }), rw);
    expect(listed.find((item) => item.externalItemId === token.externalItemId)!.type).toBe(
      "api_key",
    );

    // A record keeps its record type.
    const retype = await errorOf(
      provider.writeItem(ctx(), rw, {
        externalItemId: card.externalItemId,
        name: "Team card",
        type: "ssh_key",
        websites: [],
        fields: [],
      }),
    );
    expect(retype.code).toBe("provider_conflict");
    expect(retype.message).toContain("Keeper cannot change a bankCard record");
    // A note record may become an API key: only its marker changes.
    const retyped = await provider.writeItem(ctx(), rw, {
      externalItemId: passportItem.externalItemId,
      name: "Passport",
      type: "note",
      websites: [],
      fields: [],
    });
    expect(retyped.type).toBe("note");
    expect(retyped).not.toHaveProperty("category");
    expect(fake.records.get(passportItem.externalItemId)!.data.custom).toEqual([]);
  });

  test("refuses files and passkeys before any request", async () => {
    const { fake, provider, rw } = await world();
    const before = fake.requests.length;
    for (const type of ["file", "passkey"] as const) {
      expect(
        (
          await errorOf(
            provider.writeItem(ctx(), rw, { name: "x", type, websites: [], fields: [] }),
          )
        ).code,
      ).toBe("provider_unavailable");
    }
    expect(fake.requests.length).toBe(before);
  });

  test("upstream permission and folder checks", async () => {
    const { provider, ro, sub } = await world();
    const item = { name: "x", type: "login" as const, websites: [], fields: [] };
    expect((await errorOf(provider.writeItem(ctx(), ro, item))).code).toBe(
      "provider_permission_denied",
    );
    expect((await errorOf(provider.writeItem(ctx(), sub, item))).code).toBe("provider_not_found");
    expect((await errorOf(provider.writeItem(ctx(), uid(), item))).code).toBe("provider_not_found");
  });

  test("a lost create response is ambiguous and not retried", async () => {
    const { fake, provider, rw } = await world();
    fake.hooks.dropResponse = "create_secret";
    const count = fake.records.size;
    const error = await errorOf(
      provider.writeItem(ctx(), rw, { name: "maybe", type: "note", websites: [], fields: [] }),
    );
    expect(error.code).toBe("provider_outcome_unknown");
    expect(fake.records.size).toBe(count + 1);
    expect(fake.requests.filter((request) => request.path === "create_secret")).toHaveLength(1);
  });

  test("a create applied and then answered with 502 is ambiguous, not unavailable", async () => {
    const { fake, provider, rw } = await world();
    fake.hooks.answerAfterApply = {
      path: "create_secret",
      status: 502,
      body: "<html><body>502 Bad Gateway</body></html>",
    };
    const count = fake.records.size;
    const error = await errorOf(
      provider.writeItem(ctx(), rw, { name: "maybe", type: "note", websites: [], fields: [] }),
    );
    expect(error.code).toBe("provider_outcome_unknown");
    expect(fake.records.size).toBe(count + 1);
    expect(fake.requests.filter((request) => request.path === "create_secret")).toHaveLength(1);
  });

  test("an update applied and then answered with 503 is ambiguous", async () => {
    const { fake, provider, rw, login } = await world();
    fake.hooks.answerAfterApply = { path: "update_secret", status: 503, body: "" };
    const error = await errorOf(
      provider.writeItem(ctx(), rw, {
        externalItemId: login,
        name: "Test Login",
        type: "login",
        websites: ["https://login.example.test"],
        fields: [
          { externalFieldId: "f:password", name: "password", kind: "concealed", value: "maybe" },
        ],
      }),
    );
    expect(error.code).toBe("provider_outcome_unknown");
    expect(fake.records.get(login)!.revision).toBe(2);
  });

  test("known rejections before applying stay definite", async () => {
    const { fake, provider, rw } = await world();
    fake.hooks.failNext = {
      path: "create_secret",
      status: 400,
      body: { result_code: "error", message: "Record data is invalid" },
    };
    const count = fake.records.size;
    const error = await errorOf(
      provider.writeItem(ctx(), rw, { name: "no", type: "note", websites: [], fields: [] }),
    );
    expect(error.code).not.toBe("provider_outcome_unknown");
    expect(fake.records.size).toBe(count);
  });

  test("a name freed in the same write is refused with nothing saved, never lost", async () => {
    const { fake, provider, rw, login } = await world();
    const record = fake.records.get(login)!;
    const custom = record.data.custom as Array<Record<string, unknown>>;
    custom.push({ type: "secret", label: "empty pin", value: [] });
    const password = (record.data.fields as Array<{ type: string; value: unknown[] }>).find(
      (field) => field.type === "password",
    )!;
    const listed = (await provider.listItems(ctx(), rw)).find(
      (item) => item.externalItemId === login,
    )!;
    const pin = listed.fields.find((field) => field.name === "empty pin")!.externalFieldId;
    const held = password.value;
    for (const [externalFieldId, name, value] of [
      ["f:password", "password", held],
      ["f:password", "password", []],
      [pin, "empty pin", held],
    ] as const) {
      password.value = [...value];
      const before = structuredClone(record.data);
      for (const freed of [
        // A standard field can be removed and filled again; see the next test.
        ...(externalFieldId === pin
          ? [{ externalFieldId, name, kind: "concealed", remove: true } as const]
          : []),
        {
          externalFieldId,
          name: "moved",
          renamed: true,
          kind: "concealed",
          value: "kept",
        } as const,
      ]) {
        const added = { name, kind: "concealed", value: "new" } as const;
        for (const fields of [
          [freed, added],
          [added, freed],
        ]) {
          const error = await errorOf(
            provider.writeItem(ctx(), rw, {
              externalItemId: login,
              name: "Test Login",
              type: "login",
              websites: [],
              fields,
            }),
          );
          expect(error.code).toBe("provider_conflict");
          expect(fake.records.get(login)!.data).toEqual(before);
        }
      }
    }
  });

  test("a standard field removed by id and added again in one write holds the new value", async () => {
    const { fake, provider, rw, login } = await world();
    const listed = async (id: string) =>
      (await provider.listItems(ctx(), rw)).find((item) => item.externalItemId === id)!;
    const card = await provider.writeItem(ctx(), rw, {
      name: "Card",
      type: "card",
      websites: [],
      fields: [
        { name: "number", kind: "concealed", value: "4111111111111111" },
        { name: "expiry month", kind: "text", value: "12" },
        { name: "expiry year", kind: "text", value: "2030" },
      ],
    });
    fake.records.get(login)!.data.notes = "old note";
    const saves = [
      [login, "username", "someone", "someone else"],
      [login, "password", "new password", "newer password"],
      [login, "notes", "new note", "newer note"],
      [card.externalItemId, "number", "5555555555554444", "378282246310005"],
      [card.externalItemId, "expiry month", "1", "11"],
    ] as const;
    for (const [id, name, first, second] of saves) {
      for (const reverse of [false, true]) {
        const value = reverse ? second : first;
        const item = await listed(id);
        const { externalFieldId, kind } = item.fields.find((field) => field.name === name)!;
        const others = item.fields.filter((field) => field.name !== name && field.kind !== "file");
        const read = async () =>
          (
            await provider.readFields(
              ctx(),
              rw,
              id,
              others.map((field) => field.externalFieldId),
            )
          ).map((field) => field.material);
        const before = await read();
        const fields = [
          { externalFieldId, name, kind, remove: true as const },
          { name, kind, value },
        ];
        await provider.writeItem(ctx(), rw, {
          externalItemId: id,
          name: item.name,
          type: item.type,
          websites: item.websites,
          fields: reverse ? fields.reverse() : fields,
        });
        const after = await listed(id);
        const field = after.fields.find((candidate) => candidate.name === name)!;
        expect(field.externalFieldId).toBe(externalFieldId);
        const [stored] = await provider.readFields(ctx(), rw, id, [externalFieldId]);
        expect(stored!.material).toMatchObject({ value });
        expect(await read()).toEqual(before);
      }
    }
  });

  test("a removed field's mirrored number is not reused in the same write", async () => {
    const { fake, provider, rw, login } = await world();
    const custom = fake.records.get(login)!.data.custom as Array<Record<string, unknown>>;
    // The mirror still calls these "gate (3)" and "gate (4)": two were deleted.
    custom.push(
      { type: "secret", label: "gate", value: ["v2"] },
      { type: "secret", label: "gate", value: ["v3"] },
    );
    const listed = (await provider.listItems(ctx(), rw)).find(
      (item) => item.externalItemId === login,
    )!;
    const { externalFieldId } = listed.fields.find((field) => field.name === "gate")!;
    const before = JSON.stringify(fake.records.get(login)!.data);
    const write = (name: string) =>
      provider.writeItem(ctx(), rw, {
        externalItemId: login,
        name: "Test Login",
        type: "login",
        websites: listed.websites,
        fields: [
          { externalFieldId, name: "gate (3)", kind: "concealed", remove: true },
          { name, kind: "concealed", value: "new" },
        ],
      });
    await expect(write("Gate (3)")).rejects.toMatchObject({ code: "provider_conflict" });
    expect(JSON.stringify(fake.records.get(login)!.data)).toBe(before);
    await write("door");
    const labels = (fake.records.get(login)!.data.custom as Array<{ label?: string }>).map(
      (field) => field.label,
    );
    expect(labels.filter((label) => label === "gate" || label === "door")).toEqual([
      "gate",
      "door",
    ]);
  });

  test("record notes added again under their mirrored number go back in place", async () => {
    const { fake, provider, rw, login } = await world();
    fake.records.get(login)!.data.notes = "old note";
    const listed = (await provider.listItems(ctx(), rw)).find(
      (item) => item.externalItemId === login,
    )!;
    const { externalFieldId } = listed.fields.find((field) => field.name === "notes")!;
    // The mirror still calls them "notes (2)": a custom field "notes" was deleted.
    await provider.writeItem(ctx(), rw, {
      externalItemId: login,
      name: "Test Login",
      type: "login",
      websites: listed.websites,
      fields: [
        { externalFieldId, name: "notes (2)", kind: "text", remove: true },
        { name: "Notes (2)", kind: "concealed", value: "new note" },
      ],
    });
    expect(fake.records.get(login)!.data.notes).toBe("new note");
    const after = (await provider.listItems(ctx(), rw)).find(
      (item) => item.externalItemId === login,
    )!;
    expect(after.fields).toEqual(listed.fields);
  });

  test("removing one field twice leaves the fields after it", async () => {
    const { fake, provider, rw, login } = await world();
    const custom = fake.records.get(login)!.data.custom as Array<Record<string, unknown>>;
    custom.push(
      { type: "secret", label: "one", value: ["1"] },
      { type: "secret", label: "two", value: ["2"] },
    );
    const listed = (await provider.listItems(ctx(), rw)).find(
      (item) => item.externalItemId === login,
    )!;
    const { externalFieldId } = listed.fields.find((field) => field.name === "one")!;
    const removal = { externalFieldId, name: "one", kind: "concealed", remove: true } as const;
    await provider.writeItem(ctx(), rw, {
      externalItemId: login,
      name: "Test Login",
      type: "login",
      websites: listed.websites,
      fields: [removal, removal],
    });
    const labels = (fake.records.get(login)!.data.custom as Array<{ label?: string }>).map(
      (field) => field.label,
    );
    expect(labels).not.toContain("one");
    expect(labels).toContain("two");
  });

  test("a change to the website field is saved", async () => {
    const { provider, rw } = await world();
    const [old, next] = ["https://old.example.test", "https://new.example.test"];
    const id = { externalFieldId: "f:url" };
    const website = { name: "website", kind: "text" as const };
    const save = async (
      start: string[],
      fields: ProviderWriteItem["fields"],
      websites: string[] = start,
    ) => {
      const item = { name: "Site", type: "login" as const };
      const { externalItemId } = await provider.writeItem(ctx(), rw, {
        ...item,
        websites: start,
        fields: [],
      });
      const read = async () =>
        (await provider.listItems(ctx(), rw)).find(
          (candidate) => candidate.externalItemId === externalItemId,
        )!.websites;
      const error = await provider
        .writeItem(ctx(), rw, { ...item, externalItemId, websites, fields })
        .then(
          () => null,
          (cause: { code?: string }) => cause.code,
        );
      return { error, websites: await read() };
    };
    const change = { ...id, ...website, value: next };
    const removal = { ...id, ...website, remove: true as const };
    const added = { ...website, value: next };
    const saved = { error: null, websites: [next] };
    expect(await save([old], [change])).toEqual(saved);
    expect(await save([old], [removal, added])).toEqual(saved);
    expect(await save([old], [added, removal])).toEqual(saved);
    expect(await save([], [added])).toEqual(saved);
    expect(await save([old], [removal])).toEqual({ error: null, websites: [] });
    // Other websites stay, and a new list still wins.
    const other = "https://other.example.test";
    expect(await save([old, other], [change])).toEqual({ error: null, websites: [next, other] });
    // The list comes back trimmed, or as the mirror could store it.
    for (const raw of [`${old} `, `${old}/\u0000`])
      expect(await save([raw], [change], [raw.replace("\u0000", "\ufffd").trim()])).toEqual(saved);
    expect(await save([old], [], [other])).toEqual({ error: null, websites: [other] });
    expect(await save([old], [removal], [other])).toEqual({ error: null, websites: [other] });
    expect(await save([old], [change], [next, other])).toEqual({
      error: null,
      websites: [next, other],
    });
    // A client may send the whole item back with only the list changed.
    const same = { ...id, ...website, value: old };
    expect(await save([old], [same], [other])).toEqual({ error: null, websites: [other] });
    expect(await save([old], [same], [])).toEqual({ error: null, websites: [] });
    // Only the field's last value counts.
    expect(await save([old], [change, same], [other])).toEqual({ error: null, websites: [other] });
    expect(await save([old], [change], [other])).toEqual({
      error: "provider_conflict",
      websites: [old],
    });
  });

  test("a URL field with another label changes beside a new website list", async () => {
    const { fake, provider, rw, login } = await world();
    const data = fake.records.get(login)!.data;
    type Entry = { type: string; label?: string; value: unknown[] };
    (data.custom as Entry[]).push({
      type: "url",
      label: "docs",
      value: ["https://docs.example.test"],
    });
    const item = (await provider.listItems(ctx(), rw)).find(
      (candidate) => candidate.externalItemId === login,
    )!;
    const { externalFieldId, name, kind } = item.fields.find((field) => field.name === "docs")!;
    await provider.writeItem(ctx(), rw, {
      externalItemId: login,
      name: item.name,
      type: item.type,
      websites: ["https://site.example.test"],
      fields: [{ externalFieldId, name, kind, value: "https://new-docs.example.test" }],
    });
    const urls = [
      ...(fake.records.get(login)!.data.fields as Entry[]),
      ...(fake.records.get(login)!.data.custom as Entry[]),
    ].filter((entry) => entry.type === "url");
    expect(urls.map(({ label, value }) => [label, value])).toEqual([
      [undefined, ["https://site.example.test"]],
      ["docs", ["https://new-docs.example.test"]],
    ]);
  });

  test("two new fields never share one emptied field", async () => {
    const { fake, provider, rw, login } = await world();
    const card = await provider.writeItem(ctx(), rw, {
      name: "Card",
      type: "card",
      websites: [],
      fields: [
        { name: "number", kind: "concealed", value: "4111111111111111" },
        { name: "security code", kind: "concealed", value: "123" },
      ],
    });
    for (const [id, name, other] of [
      [card.externalItemId, "security code", "cvv"],
      [login, "username", "username"],
    ] as const) {
      const item = (await provider.listItems(ctx(), rw)).find(
        (candidate) => candidate.externalItemId === id,
      )!;
      const { externalFieldId, kind } = item.fields.find((field) => field.name === name)!;
      const before = JSON.stringify(fake.records.get(id)!.data);
      await expect(
        provider.writeItem(ctx(), rw, {
          externalItemId: id,
          name: item.name,
          type: item.type,
          websites: item.websites,
          fields: [
            { externalFieldId, name, kind, remove: true },
            { name, kind, value: "1" },
            { name: other, kind, value: "2" },
          ],
        }),
      ).rejects.toMatchObject({ code: "provider_conflict" });
      expect(JSON.stringify(fake.records.get(id)!.data)).toBe(before);
    }
  });

  type RawEntry = { type: string; label?: string; value: unknown[] } & Record<string, unknown>;
  /** Saves changes to fields known by their listed name; the rest is sent back as listed. */
  function saver({ fake, provider, rw }: World, id: string) {
    const listed = async () =>
      (await provider.listItems(ctx({ forceRefresh: true }), rw)).find(
        (item) => item.externalItemId === id,
      )!;
    return {
      listed,
      data: () => fake.records.get(id)!.data as { fields: RawEntry[]; custom: RawEntry[] },
      raw: () => JSON.stringify(fake.records.get(id)!.data),
      read: async (name: string) => {
        const { externalFieldId } = (await listed()).fields.find((field) => field.name === name)!;
        const [value] = await provider.readFields(ctx({ forceRefresh: true }), rw, id, [
          externalFieldId,
        ]);
        return (value!.material as { value: string }).value;
      },
      save: async (
        changes: Array<{
          from?: string;
          name?: string;
          value?: string;
          kind?: "text" | "concealed";
        }>,
        item: Partial<ProviderWriteItem> = {},
      ) => {
        const before = await listed();
        return provider.writeItem(ctx(), rw, {
          externalItemId: id,
          name: before.name,
          type: before.type,
          websites: before.websites,
          ...item,
          fields: changes.map(({ from, name = from!, value, kind }) => {
            const field = before.fields.find((candidate) => candidate.name === from);
            if (from && !field) throw new Error(`no field ${from}`);
            return {
              ...(field ? { externalFieldId: field.externalFieldId } : {}),
              ...(field && name !== from ? { renamed: true as const } : {}),
              name,
              kind: kind ?? field?.kind ?? "text",
              ...(value === undefined ? { remove: true as const } : { value }),
            } as ProviderWriteItem["fields"][number];
          }),
        });
      },
    };
  }

  test("a custom field is renamed in place with its new value", async () => {
    const w = await world();
    const { data, save, read } = saver(w, w.login);
    data().custom.push(
      { type: "text", label: "spare", value: ["s"] },
      { type: "secret", label: "api key", value: ["old"], required: true },
    );
    const others = structuredClone([data().fields, data().custom.slice(0, -1)]);
    const saved = await save([{ from: "api key", name: "deploy key", value: "new" }]);
    expect(saved.fields.map((field) => field.name)).toContain("deploy key");
    expect(saved.fields.map((field) => field.name)).not.toContain("api key");
    expect(await read("deploy key")).toBe("new");
    expect(data().custom.at(-1)).toEqual({
      type: "secret",
      label: "deploy key",
      value: ["new"],
      required: true,
    });
    expect([data().fields, data().custom.slice(0, -1)]).toEqual(others);
    // Only the case differs, and a removed field's name can be taken.
    await save([{ from: "deploy key", name: "Deploy Key", value: "newer" }]);
    expect(data().custom.at(-1)!.label).toBe("Deploy Key");
    await save([{ from: "spare" }, { from: "Deploy Key", name: "spare", value: "newest" }]);
    expect(data().custom.at(-1)).toMatchObject({ label: "spare", value: ["newest"] });
  });

  test("a rename Keeper can't store is refused with nothing saved", async () => {
    const w = await world();
    const { data, raw, save } = saver(w, w.login);
    data().custom.push(
      { type: "secret", label: "one", value: ["1"] },
      { type: "secret", label: "two", value: ["2"] },
      { type: "text", label: "spare", value: ["s"] },
    );
    const secret = "private-new-value";
    for (const changes of [
      [{ from: "username", name: "account", value: secret }],
      [{ from: "password", name: "passphrase", value: secret }],
      [{ from: "notes", name: "memo", value: secret }],
      [{ from: "one", name: "two", value: secret }],
      [{ from: "one", name: "password", value: secret }],
      [{ from: "one", name: "opengeni.type", value: secret }],
      [{ name: "opengeni.type", value: secret }],
      // The second one's id would become the first one's.
      [{ from: "recovery", name: "backup", value: secret }],
      [
        { from: "one", name: "two", value: secret },
        { from: "two", name: "one", value: secret },
      ],
      [
        { from: "one", name: "three", value: secret },
        { name: "one", value: secret },
      ],
    ]) {
      const before = raw();
      const error = await errorOf(save([{ from: "spare", value: "also" }, ...changes]));
      expect(error.code).toBe("provider_conflict");
      expect(error.message).not.toContain(secret);
      expect(raw()).toBe(before);
    }
  });

  test("a custom field takes the kind it is saved with", async () => {
    const w = await world();
    const { data, save, read, listed } = saver(w, w.login);
    data().custom.push(
      { type: "text", label: "pin", value: ["1"] },
      { type: "text", value: ["2"] },
    );
    await save([
      { from: "pin", value: "3", kind: "concealed" },
      { from: "text", value: "4", kind: "concealed" },
    ]);
    expect(data().custom.slice(-2)).toEqual([
      { type: "secret", label: "pin", value: ["3"] },
      { type: "secret", label: "text", value: ["4"] },
    ]);
    const kinds = Object.fromEntries((await listed()).fields.map(({ name, kind }) => [name, kind]));
    expect(kinds).toMatchObject({ pin: "concealed", text: "concealed" });
    expect(await read("text")).toBe("4");
  });

  test("a card's expiry month and year are stored readably or refused", async () => {
    const w = await world();
    const { externalItemId } = await w.provider.writeItem(ctx(), w.rw, {
      name: "Card",
      type: "card",
      websites: [],
      fields: [
        { name: "number", kind: "concealed", value: "4111111111111111" },
        { name: "expiry month", kind: "text", value: "6" },
        { name: "expiry year", kind: "text", value: "2030" },
      ],
    });
    const { data, raw, save, read } = saver(w, externalItemId);
    const stored = () => data().fields[0]!.value[0] as Record<string, unknown>;
    const month = "expiry month";
    const year = "expiry year";
    for (const change of [
      { from: month, value: "December" },
      { from: month, value: "123" },
      { from: month, value: "13" },
      { from: month, value: "0" },
      { from: month, value: "00" },
      { from: year, value: "next year" },
      { from: year, value: "203" },
      { from: year, value: "5" },
      { from: year, value: "0" },
      { from: year, value: "20301" },
    ]) {
      const before = raw();
      const error = await errorOf(save([change, { from: "number", value: "5555" }]));
      expect(error.code).toBe("provider_conflict");
      expect(error.message).toContain(change.from);
      expect(error.message).not.toContain(`"${change.value}"`);
      expect(raw()).toBe(before);
    }
    await save([
      { from: month, value: "12" },
      { from: year, value: "31" },
    ]);
    expect(stored().cardExpirationDate).toBe("12/31");
    expect([await read(month), await read(year)]).toEqual(["12", "2031"]);
    // An impossible part already in Keeper can be sent back as it is.
    stored().cardExpirationDate = "13/2031";
    await save([{ from: month, value: await read(month) }]);
    expect(stored().cardExpirationDate).toBe("13/2031");
    // A date typed as words in Keeper: one part alone would lose the other.
    stored().cardExpirationDate = "end of 2031";
    const id = (part: string) => `f:paymentCard.cardExpirationDate:${part}`;
    const write = (fields: ProviderWriteItem["fields"]) =>
      w.provider.writeItem(ctx({ forceRefresh: true }), w.rw, {
        externalItemId,
        name: "Card",
        type: "card",
        websites: [],
        fields,
      });
    const both = [
      { externalFieldId: id("month"), name: month, kind: "text", value: "7" },
      { externalFieldId: id("year"), name: year, kind: "text", value: "2032" },
    ] as const;
    expect((await errorOf(write([both[0]]))).message).toContain(
      "save the expiry month and year together",
    );
    expect(stored().cardExpirationDate).toBe("end of 2031");
    await write([...both]);
    expect(stored().cardExpirationDate).toBe("07/2032");
    // A new card is refused the same way.
    const count = w.fake.records.size;
    for (const value of ["December", "13"]) {
      const created = await errorOf(
        w.provider.writeItem(ctx(), w.rw, {
          name: "New",
          type: "card",
          websites: [],
          fields: [{ name: month, kind: "text", value }],
        }),
      );
      expect(created.code).toBe("provider_conflict");
    }
    expect(w.fake.records.size).toBe(count);
  });

  test("a website list Keeper would list as before is refused; kept fields stay whole", async () => {
    const w = await world();
    const { data, raw, save, listed } = saver(w, w.login);
    const docs = "https://docs.example.test";
    const [site, extra] = ["https://login.example.test", "https://extra.example.test"];
    data().custom.push(
      { type: "url", label: "docs", value: [docs] },
      { type: "url", label: "website", value: [extra], required: true },
    );
    const before = raw();
    // The second order would be kept only in part.
    for (const websites of [
      [docs, site, extra],
      [extra, site, docs],
    ]) {
      const error = await errorOf(save([], { websites }));
      expect(error.code).toBe("provider_conflict");
      expect(raw()).toBe(before);
    }
    // A website field the new list still holds keeps its other properties.
    const added = "https://added.example.test";
    await save([], { websites: [site, docs, extra, added] });
    expect(data().custom).toContainEqual({
      type: "url",
      label: "website",
      value: [extra],
      required: true,
    });
    // An order Keeper does keep is saved.
    await save([], { websites: [extra, docs, site, added] });
    expect((await listed()).websites).toEqual([extra, docs, site, added]);
    // A URL this save gives the website field stays, also when "docs" has it.
    await save([{ from: "website", value: docs }], { websites: [docs] });
    expect(data().fields.find((entry) => entry.type === "url")!.value).toEqual([docs]);
    expect((await listed()).websites).not.toContain(site);
  });

  test("a website kept in a field with another name is never silently left", async () => {
    const w = await world();
    const { data, raw, save, listed } = saver(w, w.login);
    const docs = "https://docs.example.test";
    const [site, extra] = ["https://login.example.test", "https://extra.example.test"];
    data().custom.push(
      { type: "url", label: "docs", value: [docs] },
      { type: "url", label: "website", value: [extra], required: false },
    );
    expect((await listed()).websites).toEqual([site, docs, extra]);
    const before = raw();
    const error = await errorOf(save([], { websites: [site, extra] }));
    expect(error.code).toBe("provider_conflict");
    expect(error.message).toContain('"docs"');
    expect(error.message).not.toContain(docs);
    expect(raw()).toBe(before);
    // The site's own fields change freely beside it, and it is not copied.
    const added = "https://new.example.test";
    await save([], { websites: [docs, extra, added] });
    expect([...(await listed()).websites].sort()).toEqual([docs, added, extra].sort());
    const kept = data().custom.filter((entry) => entry.type === "url");
    expect(kept).toContainEqual({ type: "url", label: "docs", value: [docs] });
    // Removing the field itself takes the website with it.
    await save([{ from: "docs" }], { websites: [extra, added] });
    expect([...(await listed()).websites].sort()).toEqual([added, extra].sort());
  });

  test("a new login or note keeps every field's name, and a note its websites", async () => {
    const w = await world();
    const create = (item: Pick<ProviderWriteItem, "type" | "fields" | "websites">) =>
      w.provider.writeItem(ctx(), w.rw, { name: "New", ...item });
    const names = (item: { fields: { name: string }[] }) => item.fields.map((field) => field.name);
    const login = await create({
      type: "login",
      websites: [],
      fields: [
        { name: "username", kind: "text", value: "u" },
        { name: "pin", kind: "concealed", value: "1234" },
      ],
    });
    expect(names(login)).toContain("pin");
    expect(names(login)).not.toContain("password");
    expect(await saver(w, login.externalItemId).read("pin")).toBe("1234");
    const note = await create({
      type: "note",
      websites: ["https://wiki.example.test"],
      fields: [
        { name: "host", kind: "text", value: "db" },
        { name: "note", kind: "text", value: "text" },
      ],
    });
    expect(note.websites).toEqual(["https://wiki.example.test"]);
    expect(await saver(w, note.externalItemId).read("host")).toBe("db");
    expect(await saver(w, note.externalItemId).read("note")).toBe("text");
    const only = await create({
      type: "note",
      websites: [],
      fields: [{ name: "host", kind: "text", value: "db" }],
    });
    expect(names(only)).toContain("host");
    // Also when the name is a standard field's, with another kind.
    const site = "https://site.example.test";
    const value = "given";
    for (const [type, websites, field] of [
      ["login", [], { name: "username", kind: "concealed", value }],
      ["login", [], { name: "password", kind: "text", value }],
      ["login", [], { name: "website", kind: "text", value }],
      ["login", [site], { name: "website", kind: "text", value }],
      ["note", [], { name: "date", kind: "text", value }],
    ] as const) {
      const { externalItemId } = await create({ type, websites: [...websites], fields: [field] });
      const saved = saver(w, externalItemId);
      expect(await saved.read(field.name)).toBe(value);
      for (const url of websites) expect((await saved.listed()).websites).toContain(url);
    }
  });

  test("a title the caller left alone stays as Keeper has it", async () => {
    const w = await world();
    const { save, listed } = saver(w, w.login);
    const data = w.fake.records.get(w.login)!.data;
    data.title = "Team/Site";
    expect((await listed()).name).not.toBe("Team/Site");
    await save([{ from: "username", value: "x" }], { unchanged: { name: true } });
    expect(w.fake.records.get(w.login)!.data.title).toBe("Team/Site");
    await save([], { name: "Renamed" });
    expect(w.fake.records.get(w.login)!.data.title).toBe("Renamed");
  });

  test("updates by field patch with revision checks", async () => {
    const { fake, provider, rw, login } = await world();
    const before = (await provider.listItems(ctx(), rw)).find(
      (item) => item.externalItemId === login,
    )!;
    const updated = await provider.writeItem(ctx(), rw, {
      externalItemId: login,
      expectedVersion: before.version,
      name: "Renamed Login",
      type: "login",
      websites: before.websites,
      fields: [
        { externalFieldId: "f:password", name: "password", kind: "concealed", value: "next-pw" },
        { externalFieldId: "c:recovery#2", name: "recovery (2)", kind: "concealed", remove: true },
        {
          externalFieldId: "f:oneTimeCode",
          name: "one-time password",
          kind: "totp",
          value: "GEZDGNBVGY3TQOJQ",
        },
        { name: "api token", kind: "concealed", value: "tok" },
      ],
    });
    expect(updated.version).toBe("2");
    expect(updated.name).toBe("Renamed Login");
    expect(updated.fields.map((field) => field.name)).toContain("api token");
    expect(updated.fields.filter((field) => field.name.startsWith("recovery"))).toHaveLength(1);
    const record = fake.records.get(login)!;
    expect(
      (record.data.custom as Array<{ type: string }>).some((field) => field.type === "paymentCard"),
    ).toBe(true);
    expect(record.data.notes).toBe("rotate monthly");
    const values = await provider.readFields(ctx(), rw, login, ["f:password", "f:oneTimeCode"]);
    expect(values[0]!.material).toEqual({ type: "text", value: "next-pw" });
    expect(values[1]!.material.type === "totp" && values[1]!.material.params.secretBase32).toBe(
      "GEZDGNBVGY3TQOJQ",
    );

    const updates = () =>
      fake.requests.filter((request) => request.path === "update_secret").length;
    const sent = updates();
    const stale = await errorOf(
      provider.writeItem(ctx(), rw, {
        externalItemId: login,
        expectedVersion: before.version,
        name: "x",
        type: "login",
        websites: [],
        fields: [
          { externalFieldId: "f:password", name: "password", kind: "concealed", value: "z" },
        ],
      }),
    );
    expect(stale.code).toBe("provider_conflict");
    expect(updates()).toBe(sent);

    fake.hooks.failNext = {
      path: "update_secret",
      status: 400,
      body: { result_code: "error", message: "Record revision is out of date" },
    };
    const upstream = await errorOf(
      provider.writeItem(ctx(), rw, {
        externalItemId: login,
        expectedVersion: "2",
        name: "x",
        type: "login",
        websites: [],
        fields: [
          { externalFieldId: "f:password", name: "password", kind: "concealed", value: "z" },
        ],
      }),
    );
    expect(upstream.code).toBe("provider_conflict");
  });

  test("titles and labels the mirror cannot store are listed as ones it can, and stay readable", async () => {
    const { fake, provider, rw } = await world();
    const long = `${"x".repeat(119)}\u{1f600}`;
    const labels = [long, "half\ud83d", "other\ud83e", "a\0b"];
    const { uid: bad } = fake.addRecord(rw, {
      ...loginData("Bad"),
      title: long,
      custom: labels.map((label, index) => ({ type: "secret", label, value: [`v${index}`] })),
    });
    const listed = (await provider.listItems(ctx(), rw)).find(
      (item) => item.externalItemId === bad,
    )!;
    const custom = listed.fields.filter((field) => field.externalFieldId.startsWith("c:"));
    expect([listed.name, custom[0]!.name]).toEqual(["x".repeat(119), "x".repeat(119)]);
    for (const text of custom.flatMap((field) => [field.name, field.externalFieldId])) {
      expect(!/\p{Surrogate}/u.test(text) && !text.includes("\0")).toBe(true);
    }
    const values = await provider.readFields(
      ctx(),
      rw,
      bad,
      custom.map((field) => field.externalFieldId),
    );
    expect(values.map((value) => (value.material as { value: string }).value)).toEqual([
      "v0",
      "v1",
      "v2",
      "v3",
    ]);
  });

  test("a written SSH fingerprint is kept as a field, never dropped", async () => {
    const { provider, rw } = await world();
    const saved = await provider.writeItem(ctx(), rw, {
      name: "Deploy key",
      type: "ssh_key",
      websites: [],
      fields: [
        { name: "private key", kind: "concealed", value: "key" },
        { name: "public key", kind: "text", value: "ssh-ed25519 AAAA" },
        { name: "fingerprint", kind: "text", value: "SHA256:x" },
      ],
    });
    const field = saved.fields.find((candidate) => candidate.name === "fingerprint")!;
    const [read] = await provider.readFields(ctx(), rw, saved.externalItemId, [
      field.externalFieldId,
    ]);
    expect(read!.material).toMatchObject({ value: "SHA256:x" });
  });

  test("a field without an id never changes a listed one that holds a value", async () => {
    const { fake, provider, rw } = await world();
    const { uid: door } = fake.addRecord(
      rw,
      loginData("Door", {
        custom: [{ type: "secret", label: "pin", value: ["b"] }],
        notes: "keep",
      }),
    );
    const write = (field: Parameters<typeof provider.writeItem>[2]["fields"][number]) =>
      provider.writeItem(ctx(), rw, {
        externalItemId: door,
        name: "Door",
        type: "login",
        websites: ["https://login.example.test"],
        fields: [field],
      });
    for (const name of ["pin", "password", "notes"]) {
      for (const change of [{ value: "new" }, { remove: true as const }]) {
        const error = await errorOf(write({ name, kind: "concealed", ...change }));
        expect(error.code).toBe("provider_conflict");
      }
    }
    const gone = await errorOf(
      write({ externalFieldId: "c:pin#2", name: "pin", kind: "concealed", value: "new" }),
    );
    expect(gone.code).toBe("provider_not_found");
    const record = fake.records.get(door)!;
    expect(record.data.custom).toEqual([{ type: "secret", label: "pin", value: ["b"] }]);
    expect(record.data.notes).toBe("keep");
    // An empty standard field is filled.
    const { uid: empty } = fake.addRecord(
      rw,
      loginData("Empty", { fields: [{ type: "password", value: [] }], custom: [] }),
    );
    await provider.writeItem(ctx(), rw, {
      externalItemId: empty,
      name: "Empty",
      type: "login",
      websites: [],
      fields: [{ name: "password", kind: "concealed", value: "first" }],
    });
    expect(
      (fake.records.get(empty)!.data.fields as Array<{ type: string; value: unknown[] }>).find(
        (field) => field.type === "password",
      )!.value,
    ).toEqual(["first"]);
  });

  test("structured fields are patched part by part; read-only folders refuse updates", async () => {
    const { fake, provider, rw, login } = await world();
    await provider.writeItem(ctx(), rw, {
      externalItemId: login,
      name: "Test Login",
      type: "login",
      websites: ["https://login.example.test"],
      fields: [
        {
          externalFieldId: "c:paymentCard.cardNumber",
          name: "number",
          kind: "concealed",
          value: "4242",
        },
        {
          externalFieldId: "c:paymentCard.cardExpirationDate:month",
          name: "expiry month",
          kind: "text",
          value: "7",
        },
      ],
    });
    const card = (
      fake.records.get(login)!.data.custom as Array<{ type: string; value: unknown[] }>
    ).find((entry) => entry.type === "paymentCard")!;
    expect(card.value).toEqual([
      { cardNumber: "4242", cardExpirationDate: "07/2030", cardSecurityCode: "123" },
    ]);
    // A structured field with several values stays one JSON value, read only.
    const multi = fake.records.get(login)!;
    (multi.data.custom as Array<{ type: string; label?: string; value: unknown[] }>).push({
      type: "phone",
      label: "phones",
      value: [{ number: "1" }, { number: "2" }],
    });
    expect(
      (
        await errorOf(
          provider.writeItem(ctx(), rw, {
            externalItemId: login,
            name: "Test Login",
            type: "login",
            websites: ["https://login.example.test"],
            fields: [{ externalFieldId: "c:phones", name: "phones", kind: "text", value: "3" }],
          }),
        )
      ).code,
    ).toBe("provider_unavailable");
    const shared = [...fake.records.values()].find(
      (record) => record.data.title === "Shared Login",
    )!;
    const roFolder = shared.folderUid!;
    expect(
      (
        await errorOf(
          provider.writeItem(ctx(), roFolder, {
            externalItemId: shared.uid,
            name: "Shared Login",
            type: "login",
            websites: ["https://login.example.test"],
            fields: [
              { externalFieldId: "f:password", name: "password", kind: "concealed", value: "x" },
            ],
          }),
        )
      ).code,
    ).toBe("provider_permission_denied");
  });

  test("a lost update response is ambiguous", async () => {
    const { fake, provider, rw, login } = await world();
    fake.hooks.dropResponse = "update_secret";
    const error = await errorOf(
      provider.writeItem(ctx(), rw, {
        externalItemId: login,
        name: "Test Login",
        type: "login",
        websites: ["https://login.example.test"],
        fields: [
          { externalFieldId: "f:password", name: "password", kind: "concealed", value: "maybe" },
        ],
      }),
    );
    expect(error.code).toBe("provider_outcome_unknown");
    expect(fake.records.get(login)!.revision).toBe(2);
  });

  test("archive is not offered", async () => {
    const { fake, provider, rw, login } = await world();
    const before = fake.requests.length;
    expect((await errorOf(provider.archiveItem(ctx(), rw, login))).code).toBe(
      "provider_unavailable",
    );
    expect(fake.requests.length).toBe(before);
    const operations = provider.capabilities().operations!;
    expect(operations).toMatchObject({
      archiveItem: false,
      archiveKind: "none",
      deleteItem: false,
      createItemTypes: ["login", "note", "api_key", "card", "identity", "ssh_key"],
    });
  });
});

describe("SDK isolation", () => {
  test("refuses an SDK build other than the pinned 17.6.0", () => {
    const loader = createKeeperSdkLoader({ source: "module.exports = {}" });
    expect(() => loader.instance()).toThrow(/not @keeper-security\/secrets-manager-core 17.6.0/);
  });

  test("each instance has no filesystem and its own module state", async () => {
    const loader = createKeeperSdkLoader();
    const first = loader.instance();
    const second = loader.instance();
    expect(first.sdk).not.toBe(second.sdk);
    expect(first.sdk.platform).not.toBe(second.sdk.platform);
    await first.sdk.platform.importKey("probe", new Uint8Array(32));
    expect(first.sdk.platform.hasKeysCached()).toBe(true);
    expect(second.sdk.platform.hasKeysCached()).toBe(false);
    expect(() => first.sdk.localConfigStorage("client-config.json")).toThrow();
  });
});
