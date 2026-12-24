import { beforeEach, describe, expect, test } from "bun:test";
import {
  createProviderCallBudget,
  VaultProviderError,
  type VaultProviderAuthority,
  type VaultProviderContext,
} from "@opengeni/vaults";
import { BITWARDEN_ITEM_REUSE_MS, BITWARDEN_SNAPSHOT_REUSE_MS } from "../src/cache";
import { encryptString } from "../src/crypto";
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

const ITEM = /^GET \/api\/ciphers\/[0-9a-f-]+\/details$/;

/** As the API and the worker do it: a new provider for every use, one budget for the attempt. */
async function account() {
  const fake = await FakeBitwarden.create();
  let now = Date.parse("2026-12-01T00:00:00.000Z");
  let answer: ((url: string) => Response | Promise<Response> | null) | null = null;
  const fetch = async (url: string, init: RequestInit) =>
    (await answer?.(new URL(url).pathname)) ?? fake.fetch(url, init);
  const { credentials } = await connectBitwarden(
    {
      serverUrl: FAKE_SERVER,
      clientId: FAKE_CLIENT_ID,
      clientSecret: FAKE_CLIENT_SECRET,
      masterPassword: FAKE_MASTER_PASSWORD,
    },
    { fetch, now: () => now },
  );
  const budget = createProviderCallBudget(50);
  const authority: VaultProviderAuthority = {
    accountId: "account",
    workspaceId: "workspace",
    connectionWorkspaceId: "workspace",
    subjectId: "person",
  };
  const context = (extra: Partial<VaultProviderContext> = {}): VaultProviderContext => ({
    connectionId: "connection",
    budget,
    authority,
    ...extra,
  });
  const provider = () => createBitwardenVaultProvider({ credentials, fetch, now: () => now });
  fake.requests.length = 0;
  return {
    fake,
    authority,
    context,
    provider,
    pass: (ms: number) => (now += ms),
    /** Answers some requests in the server's place. */
    intercept: (next: typeof answer) => (answer = next),
    read: async (id: string, extra?: Partial<VaultProviderContext>, vault = PERSONAL_VAULT_ID) => {
      const [value] = await provider().readFields(context(extra), vault, id, ["login.password"]);
      return value!.material.type === "text" ? value!.material.value : null;
    },
    count: (match: RegExp | string) =>
      fake.requests.filter((request) =>
        typeof match === "string" ? request === match : match.test(request),
      ).length,
  };
}

const codeOf = (work: Promise<unknown>) =>
  work.then(
    () => null,
    (error: unknown) => (error instanceof VaultProviderError ? error.code : error),
  );

beforeEach(() => resetBitwardenTokens());

describe("reusing what Bitwarden answered", () => {
  test("a turn with 2,000 commands over an hour keeps its token at one request per period", async () => {
    const it = await account();
    const id = it.fake.addCipher(it.fake.login("Token", { password: "p1" }));
    for (let command = 0; command < 2_000; command += 1) {
      expect(await it.read(id)).toBe("p1");
      it.pass(1_800);
    }
    expect(it.count(ITEM)).toBeLessThanOrEqual(3_600_000 / BITWARDEN_ITEM_REUSE_MS);
    expect(it.count("GET /api/sync")).toBe(0);
    expect(it.fake.logins).toBe(1);
  });

  test("commands that start together share one request, and one giving up ends only its own wait", async () => {
    const it = await account();
    const id = it.fake.addCipher(it.fake.login("Token", { password: "p1" }));
    const gone = new AbortController();
    const first = codeOf(it.read(id, { signal: gone.signal }).then(() => null));
    const others = Array.from({ length: 40 }, () => it.read(id));
    gone.abort(new VaultProviderError("provider_unavailable", "stopped"));
    expect(await first).toBe("provider_unavailable");
    expect(new Set(await Promise.all(others))).toEqual(new Set(["p1"]));
    expect(it.count(ITEM)).toBe(1);
  });

  test("a changed, trashed or moved item takes effect within the period", async () => {
    const it = await account();
    const changed = it.fake.addCipher(it.fake.login("Changed", { password: "old" }));
    const trashed = it.fake.addCipher(it.fake.login("Trashed", { password: "t" }));
    const team = it.fake.addCollection("Team");
    const other = it.fake.addCollection("Other");
    const moved = it.fake.addCipher(
      it.fake.login("Moved", { password: "m" }, it.fake.orgKey, it.fake.orgId),
      [team],
    );
    await it.read(changed);
    await it.read(trashed);
    expect(await it.read(moved, {}, team)).toBe("m");
    it.fake.touch(changed, (cipher) => {
      cipher.login.password = encryptString("new", it.fake.userKey);
    });
    it.fake.touch(trashed, (cipher) => {
      cipher.deletedDate = "2026-12-01T00:00:00.000Z";
    });
    it.fake.touch(moved, (cipher) => {
      cipher.collectionIds = [other];
    });
    it.pass(BITWARDEN_ITEM_REUSE_MS);
    expect(await it.read(changed)).toBe("new");
    expect(await codeOf(it.read(trashed))).toBe("provider_not_found");
    expect(await codeOf(it.read(moved, {}, team))).toBe("provider_not_found");
    expect(await it.read(moved, {}, other)).toBe("m");
  });

  test("a write through Opengeni takes effect on the next read", async () => {
    const it = await account();
    const id = it.fake.addCipher(it.fake.login("Token", { password: "old" }));
    expect(await it.read(id)).toBe("old");
    await it.provider().writeItem(it.context(), PERSONAL_VAULT_ID, {
      externalItemId: id,
      name: "Token",
      type: "login",
      websites: [],
      fields: [
        { externalFieldId: "login.password", name: "password", kind: "concealed", value: "new" },
      ],
    });
    expect(await it.read(id)).toBe("new");
  });

  test("a field added since the last answer is found at once", async () => {
    const it = await account();
    const id = it.fake.addCipher(it.fake.login("Grown", { password: "p" }));
    await it.read(id);
    it.fake.touch(id, (cipher) => {
      cipher.login.username = encryptString("someone", it.fake.userKey);
    });
    const [value] = await it
      .provider()
      .readFields(it.context(), PERSONAL_VAULT_ID, id, ["login.username"]);
    expect(value!.material).toEqual({ type: "text", value: "someone" });
  });

  test.each([
    ["Bitwarden", { error: "invalid_client" }],
    ["Vaultwarden", { error: "", message: "Incorrect client_secret" }],
  ])("a refused answer is never reused, and a revoked key drops everything (%s)", async (_, no) => {
    const it = await account();
    const one = it.fake.addCipher(it.fake.login("One", { password: "1" }));
    const two = it.fake.addCipher(it.fake.login("Two", { password: "2" }));
    await it.read(one);
    it.intercept((path) => (path.includes(two) ? new Response("{}", { status: 503 }) : null));
    expect(await codeOf(it.read(two))).toBe("provider_unavailable");
    it.intercept(null);
    expect(await it.read(two)).toBe("2");
    it.pass(BITWARDEN_ITEM_REUSE_MS - 1);
    expect(await it.read(one)).toBe("1");
    // The key is revoked: tokens stop working and signing in is refused.
    it.fake.revokeTokens();
    it.intercept((path) =>
      path === "/identity/connect/token" ? new Response(JSON.stringify(no), { status: 400 }) : null,
    );
    expect(await codeOf(it.provider().listVaults(it.context()))).toBe("provider_auth_invalid");
    expect(await codeOf(it.read(two))).toBe("provider_auth_invalid");
  });

  test("the server's own 429 keeps its retry time", async () => {
    const it = await account();
    const id = it.fake.addCipher(it.fake.login("Token", { password: "p" }));
    it.intercept((path) =>
      path.includes(id)
        ? new Response("{}", { status: 429, headers: { "retry-after": "5" } })
        : null,
    );
    const error = await it.read(id).then(
      () => null,
      (caught: VaultProviderError) => caught,
    );
    expect(error).toMatchObject({
      code: "provider_rate_limited",
      retryAfterMs: 5_000,
      attemptLimit: undefined,
    });
  });

  test("nothing is shared with another person, workspace or connection", async () => {
    const it = await account();
    const id = it.fake.addCipher(it.fake.login("Token", { password: "p" }));
    await it.read(id);
    await it.read(id, { authority: { ...it.authority, subjectId: "another person" } });
    await it.read(id, { authority: { ...it.authority, subjectId: null } });
    await it.read(id, { authority: { ...it.authority, workspaceId: "another workspace" } });
    await it.read(id, { connectionId: "another connection" });
    expect(it.count(ITEM)).toBe(5);
    await it.read(id);
    expect(it.count(ITEM)).toBe(5);
  });

  test("an attachment is downloaded once per period", async () => {
    const it = await account();
    const id = it.fake.addCipher(it.fake.login("With file", { password: "p" }));
    it.fake.addAttachment(id, "key.pem", new TextEncoder().encode("PEM"), it.fake.userKey);
    const listed = await it.provider().listItems(it.context(), PERSONAL_VAULT_ID);
    const file = listed[0]!.fields.find((field) => field.kind === "file")!;
    for (let use = 0; use < 20; use += 1) {
      const [value] = await it
        .provider()
        .readFields(it.context(), PERSONAL_VAULT_ID, id, [file.externalFieldId]);
      expect(value!.material).toEqual({ type: "bytes", value: new TextEncoder().encode("PEM") });
    }
    expect(it.count(/^GET \/attachments\//)).toBe(1);
    it.pass(BITWARDEN_ITEM_REUSE_MS);
    await it.provider().readFields(it.context(), PERSONAL_VAULT_ID, id, [file.externalFieldId]);
    expect(it.count(/^GET \/attachments\//)).toBe(2);
  });
});

describe("refreshing linked vaults", () => {
  async function refresh(it: Awaited<ReturnType<typeof account>>, vaults: string[], force = false) {
    return Promise.all(
      vaults.map(async (vault) => {
        const provider = it.provider();
        const ctx: VaultProviderContext = {
          ...it.context(force ? { forceRefresh: true } : {}),
          budget: { take() {} },
        };
        const listed = await provider.listVaults(ctx);
        return {
          version: listed.find((entry) => entry.externalVaultId === vault)!.contentVersion,
          names: (await provider.listItems(ctx, vault)).map((item) => item.name).sort(),
        };
      }),
    );
  }

  test("twenty linked vaults download the account once, forced or not", async () => {
    const it = await account();
    const vaults = Array.from({ length: 20 }, (_, index) => it.fake.addCollection(`Team ${index}`));
    it.fake.addCipher(it.fake.login("Shared", {}, it.fake.orgKey, it.fake.orgId), vaults);
    await refresh(it, vaults);
    expect(it.count("GET /api/sync")).toBe(1);
    it.pass(60_000);
    await refresh(it, vaults);
    expect(it.count("GET /api/sync")).toBe(1);
    await refresh(it, vaults, true);
    expect(it.count("GET /api/sync")).toBe(2);
  });

  test("a change in Bitwarden is seen by the next refresh, forced or not", async () => {
    const it = await account();
    const vault = it.fake.addCollection("Team");
    const add = (name: string) =>
      it.fake.addCipher(it.fake.login(name, {}, it.fake.orgKey, it.fake.orgId), [vault]);
    add("One");
    const [first] = await refresh(it, [vault]);
    add("Two");
    const [second] = await refresh(it, [vault]);
    expect(second!.names).toEqual(["One", "Two"]);
    expect(second!.version).not.toBe(first!.version);
    add("Three");
    expect((await refresh(it, [vault], true))[0]!.names).toEqual(["One", "Three", "Two"]);
  });

  test("the account is downloaded again after the limit, or always when no change time is told", async () => {
    const it = await account();
    await refresh(it, [PERSONAL_VAULT_ID]);
    it.pass(BITWARDEN_SNAPSHOT_REUSE_MS);
    await refresh(it, [PERSONAL_VAULT_ID]);
    expect(it.count("GET /api/sync")).toBe(2);
    it.fake.tellsRevision = false;
    it.pass(BITWARDEN_SNAPSHOT_REUSE_MS);
    await refresh(it, [PERSONAL_VAULT_ID]);
    await refresh(it, [PERSONAL_VAULT_ID]);
    expect(it.count("GET /api/sync")).toBe(4);
  });
});
