import { beforeEach, describe, expect, test } from "bun:test";
import {
  createProviderCallBudget,
  VaultProviderError,
  type VaultProviderAuthority,
  type VaultProviderContext,
} from "@opengeni/vaults";
import { BITWARDEN_ITEM_REUSE_MS, BITWARDEN_SNAPSHOT_REUSE_MS, untilAborted } from "../src/cache";
import { BITWARDEN_MAX_RESPONSE_BYTES } from "../src/client";
import { encryptString } from "../src/crypto";
import {
  BITWARDEN_REFUSAL_REUSE_MS,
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
  let answer:
    | ((path: string, method: string) => Response | Promise<Response | null> | null)
    | null = null;
  // Like the real one, it rejects as soon as its signal is aborted.
  const fetch = (url: string, init: RequestInit) =>
    untilAborted(
      (async () =>
        (await answer?.(new URL(url).pathname, init.method ?? "GET")) ?? fake.fetch(url, init))(),
      init.signal ?? undefined,
    );
  const connect = () =>
    connectBitwarden(
      {
        serverUrl: FAKE_SERVER,
        clientId: FAKE_CLIENT_ID,
        clientSecret: FAKE_CLIENT_SECRET,
        masterPassword: FAKE_MASTER_PASSWORD,
      },
      { fetch, now: () => now },
    );
  const { credentials } = await connect();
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
  /** Without a state, as "Verify connection" makes it. */
  const provider = (connectionState: string | null = "connection@1") =>
    createBitwardenVaultProvider({
      credentials,
      fetch,
      now: () => now,
      ...(connectionState ? { connectionState } : {}),
    });
  fake.requests.length = 0;
  return {
    fake,
    authority,
    context,
    provider,
    credentials,
    fetch,
    connect,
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

describe("what is never kept", () => {
  const save = (it: Awaited<ReturnType<typeof account>>, id?: string) =>
    it.provider().writeItem(it.context(), PERSONAL_VAULT_ID, {
      ...(id ? { externalItemId: id } : {}),
      name: "Token",
      type: "login",
      websites: [],
      fields: [
        {
          ...(id ? { externalFieldId: "login.password" } : {}),
          name: "password",
          kind: "concealed",
          value: "new",
        },
      ],
    });

  test("the reuse times are the documented ones", () => {
    expect([
      BITWARDEN_ITEM_REUSE_MS,
      BITWARDEN_SNAPSHOT_REUSE_MS,
      BITWARDEN_REFUSAL_REUSE_MS,
    ]).toEqual([30_000, 300_000, 30_000]);
  });

  test("a failed download, account or attachment is asked for again", async () => {
    const it = await account();
    const team = it.fake.addCollection("Team");
    const id = it.fake.addCipher(
      it.fake.login("With file", { password: "p" }, it.fake.orgKey, it.fake.orgId),
      [team],
    );
    it.fake.addAttachment(id, "key.pem", new TextEncoder().encode("PEM"), it.fake.orgKey);
    const down = (part: string) =>
      it.intercept((path) => (path.includes(part) ? new Response("{}", { status: 503 }) : null));

    down("/api/sync");
    expect(await codeOf(it.provider().listVaults(it.context()))).toBe("provider_unavailable");
    it.intercept(null);
    const [file] = (await it.provider().listItems(it.context(), team))[0]!.fields.filter(
      (field) => field.kind === "file",
    );

    down("/accounts/profile");
    expect(await codeOf(it.provider().validate(it.context()))).toBe("provider_unavailable");
    it.intercept(null);
    // The organization's key comes from the account.
    expect(await it.read(id, { budget: createProviderCallBudget(50) }, team)).toBe("p");

    const attachment = () =>
      it.provider().readFields(it.context(), team, id, [file!.externalFieldId]);
    down("/attachments/");
    expect(await codeOf(attachment())).toBe("provider_unavailable");
    it.intercept(null);
    expect((await attachment())[0]!.material.type).toBe("bytes");
  });

  test("an item kept for one vault isn't answered through another", async () => {
    const it = await account();
    const team = it.fake.addCollection("Team");
    const other = it.fake.addCollection("Other");
    const id = it.fake.addCipher(
      it.fake.login("Token", { password: "p" }, it.fake.orgKey, it.fake.orgId),
      [team],
    );
    expect(await it.read(id, {}, team)).toBe("p");
    expect(await codeOf(it.read(id, {}, other))).toBe("provider_not_found");
    expect(await codeOf(it.read(id))).toBe("provider_not_found");
  });

  test("passkeys and writes read the item from the server each time", async () => {
    const it = await account();
    const id = it.fake.addCipher(it.fake.login("Token", { password: "old" }));
    await it.read(id);
    await it.provider().readPasskeys!(it.context(), PERSONAL_VAULT_ID, id);
    await it.provider().readPasskeys!(it.context(), PERSONAL_VAULT_ID, id);
    expect(it.count(ITEM)).toBe(3);
    // Changed in Bitwarden since it was read: the write must build on that.
    it.fake.touch(id, (cipher) => {
      cipher.login.username = encryptString("someone", it.fake.userKey);
    });
    await save(it, id);
    expect(it.count(ITEM)).toBe(4);
    expect(it.fake.ciphers.get(id)!.login.username).not.toBeNull();
    await it.provider().archiveItem(it.context(), PERSONAL_VAULT_ID, id);
    expect(it.count(ITEM)).toBe(5);
  });

  test.each(["/api/sync", "/api/accounts/profile", "/attachments/", "/identity/connect/token"])(
    "one caller giving up doesn't end the request others wait for (%s)",
    async (part) => {
      const it = await account();
      const id = it.fake.addCipher(it.fake.login("With file", {}, it.fake.orgKey, it.fake.orgId), [
        it.fake.addCollection("Team"),
      ]);
      const team = it.fake.ciphers.get(id)!.collectionIds[0] as string;
      it.fake.addAttachment(id, "key.pem", new TextEncoder().encode("PEM"), it.fake.orgKey);
      const file = (await it.provider().listItems(it.context(), team))[0]!.fields.find(
        (field) => field.kind === "file",
      )!.externalFieldId;
      it.pass(BITWARDEN_SNAPSHOT_REUSE_MS);
      if (part.includes("token")) it.pass(3 * 60 * 60_000);
      it.fake.requests.length = 0;

      let started!: () => void;
      let release!: () => void;
      const sent = new Promise<void>((resolve) => (started = resolve));
      const held = new Promise<void>((resolve) => (release = resolve));
      it.intercept(async (path) => {
        if (path.startsWith(part)) {
          started();
          await held;
        }
        return null;
      });
      const use = (extra: Partial<VaultProviderContext>) => {
        const ctx = it.context({ budget: createProviderCallBudget(50), ...extra });
        if (part === "/api/sync") return it.provider().listItems(ctx, team);
        // A write is asked live, so its own stop could reach the sign-in it shares.
        if (part.includes("token"))
          return it
            .provider()
            .archiveItem(ctx, team, id)
            .then(() => ["archived"]);
        return it.provider().readFields(ctx, team, id, [file]);
      };
      const gone = new AbortController();
      const first = codeOf(use({ signal: gone.signal }));
      await sent;
      const second = use({});
      gone.abort(new VaultProviderError("provider_unavailable", "stopped"));
      expect(await first).toBe("provider_unavailable");
      release();
      expect(await second).toHaveLength(1);
      expect(it.fake.requests.filter((request) => request.includes(part))).toHaveLength(1);
    },
  );

  test.each([
    ["unreadable", () => new Response("<html>", { status: 200 })],
    ["empty", () => new Response(null, { status: 200 })],
    ["too large", () => new Response("x".repeat(1_024 * 1_024 + 1), { status: 200 })],
    [
      "declared too large",
      () =>
        new Response("{}", {
          status: 200,
          headers: { "content-length": String(BITWARDEN_MAX_RESPONSE_BYTES) },
        }),
    ],
  ])("a write whose answer is %s may have been applied", async (_, spoiled) => {
    const it = await account();
    const id = it.fake.addCipher(it.fake.login("Token", { password: "old" }));
    it.intercept((_path, method) => (method === "GET" ? null : spoiled()));
    expect(await codeOf(save(it))).toBe("provider_outcome_unknown");
    expect(await codeOf(save(it, id))).toBe("provider_outcome_unknown");
    // A read says only that it failed.
    it.intercept((path) => (path.endsWith("/details") ? spoiled() : null));
    expect(await codeOf(it.read(id))).not.toBe("provider_outcome_unknown");
  });
});

describe("what the server refuses", () => {
  const SIGN_IN = "/identity/connect/token";
  const refuse = (answer: () => Response) => {
    let count = 0;
    return {
      signIns: () => count,
      answer: (path: string) => {
        if (path !== SIGN_IN) return null;
        count += 1;
        return answer();
      },
    };
  };
  const badKey = () => new Response(JSON.stringify({ error: "invalid_client" }), { status: 400 });

  test("300 commands with a refused key sign in once per period, not once each", async () => {
    const it = await account();
    const id = it.fake.addCipher(it.fake.login("Token", { password: "p" }));
    it.fake.revokeTokens();
    const refused = refuse(badKey);
    it.intercept(refused.answer);
    for (let command = 0; command < 300; command += 1) {
      expect(await codeOf(it.read(id))).toBe("provider_auth_invalid");
      it.pass(100);
    }
    expect(refused.signIns()).toBe(1);
    it.pass(BITWARDEN_REFUSAL_REUSE_MS);
    // Accepted again in Bitwarden: used after the period.
    it.intercept(null);
    expect(await it.read(id)).toBe("p");
  });

  test("a server that rejects every new token is not signed in to by every command", async () => {
    const it = await account();
    const id = it.fake.addCipher(it.fake.login("Token", { password: "p" }));
    it.intercept((path) =>
      path.startsWith("/api/ciphers") ? new Response("{}", { status: 401 }) : null,
    );
    for (let command = 0; command < 300; command += 1)
      expect(await codeOf(it.read(id))).toBe("provider_auth_expired");
    expect(it.fake.logins).toBe(2);
    it.intercept(null);
    it.pass(BITWARDEN_REFUSAL_REUSE_MS);
    expect(await it.read(id)).toBe("p");
  });

  test("connecting it again asks at once", async () => {
    const it = await account();
    const id = it.fake.addCipher(it.fake.login("Token", { password: "p" }));
    for (const answer of [
      badKey,
      () => new Response("{}", { status: 429, headers: { "retry-after": "600" } }),
    ]) {
      it.fake.revokeTokens();
      const refused = refuse(answer);
      it.intercept(refused.answer);
      expect(await codeOf(it.read(id))).not.toBeNull();
      expect(await codeOf(it.connect())).not.toBeNull();
      expect(refused.signIns()).toBe(2);
      it.intercept(null);
      await it.connect();
      expect(await it.read(id)).toBe("p");
      it.pass(BITWARDEN_ITEM_REUSE_MS);
    }
  });

  test("a connection with a new version doesn't inherit the refusal, as in another process", async () => {
    const it = await account();
    const id = it.fake.addCipher(it.fake.login("Token", { password: "p" }));
    const at = (version: number) =>
      createBitwardenVaultProvider({
        credentials: it.credentials,
        connectionState: `connection@${version}`,
        fetch: it.fetch,
      }).readFields(it.context(), PERSONAL_VAULT_ID, id, ["login.password"]);
    it.fake.revokeTokens();
    it.intercept(refuse(badKey).answer);
    expect(await codeOf(at(1))).toBe("provider_auth_invalid");
    it.intercept(null);
    expect(await codeOf(at(1))).toBe("provider_auth_invalid");
    expect(await at(2)).toHaveLength(1);
  });

  test("connecting it again signs in anew when the server ended the last sign-in", async () => {
    const it = await account();
    it.fake.revokeTokens();
    await it.connect();
    expect(it.fake.logins).toBe(2);
  });

  test.each([SIGN_IN, "/api/ciphers/"])(
    "a 429 is honored for its Retry-After and counts down (%s)",
    async (part) => {
      const it = await account();
      const kept = it.fake.addCipher(it.fake.login("Kept", { password: "kept" }));
      const id = it.fake.addCipher(it.fake.login("Token", { password: "p" }));
      let requests = 0;
      it.intercept((path) => {
        if (!path.startsWith(part)) return null;
        requests += 1;
        return new Response("{}", { status: 429, headers: { "retry-after": "20" } });
      });
      if (part === SIGN_IN) it.fake.revokeTokens();
      const failure = () =>
        it.read(id).then(
          () => null,
          (caught: VaultProviderError) => ({
            code: caught.code,
            message: caught.message,
            retryAfterMs: caught.retryAfterMs,
          }),
        );
      const first = await failure();
      expect(first).toMatchObject({ code: "provider_rate_limited", retryAfterMs: 20_000 });
      it.pass(5_000);
      expect(await failure()).toEqual({ ...first!, retryAfterMs: 15_000 });
      expect(requests).toBe(1);
      // A write isn't sent either, so it is a plain refusal.
      expect(await codeOf(it.provider().archiveItem(it.context(), PERSONAL_VAULT_ID, id))).toBe(
        "provider_rate_limited",
      );
      it.intercept(null);
      it.pass(14_999);
      expect(await codeOf(it.read(kept))).toBe("provider_rate_limited");
      it.pass(1);
      expect(await it.read(id)).toBe("p");
    },
  );

  const limited = (seconds: number) =>
    new Response("{}", { status: 429, headers: { "retry-after": String(seconds) } });

  test("a check a person starts always asks the server, and its answer ends the refusal", async () => {
    const it = await account();
    const id = it.fake.addCipher(it.fake.login("Token", { password: "p" }));
    let requests = 0;
    it.intercept(() => {
      requests += 1;
      return limited(600);
    });
    expect(await codeOf(it.read(id))).toBe("provider_rate_limited");
    for (const asked of [2, 3]) {
      expect(await codeOf(it.provider(null).validate(it.context({ forceRefresh: true })))).toBe(
        "provider_rate_limited",
      );
      expect(requests).toBe(asked);
    }
    expect(await codeOf(it.read(id))).toBe("provider_rate_limited");
    expect(requests).toBe(3);
    it.intercept(null);
    expect(await it.provider(null).validate(it.context({ forceRefresh: true }))).toBeDefined();
    expect(await it.read(id)).toBe("p");
  });

  test("a check a person starts is not remembered for the connection's commands", async () => {
    const it = await account();
    const id = it.fake.addCipher(it.fake.login("Token", { password: "p" }));
    it.intercept(() => limited(600));
    expect(await codeOf(it.provider(null).validate(it.context({ forceRefresh: true })))).toBe(
      "provider_rate_limited",
    );
    it.intercept(null);
    expect(await it.read(id)).toBe("p");
  });

  test("a 429 is honored for an hour at most", async () => {
    const it = await account();
    const id = it.fake.addCipher(it.fake.login("Token", { password: "p" }));
    it.intercept(() => limited(1_000_000));
    // Also what the caller stores as the vault's own wait.
    expect(
      await it.read(id).then(
        () => null,
        (error: VaultProviderError) => error.retryAfterMs,
      ),
    ).toBe(3_600_000);
    it.intercept(null);
    it.pass(3_599_999);
    expect(await codeOf(it.read(id))).toBe("provider_rate_limited");
    it.pass(1);
    expect(await it.read(id)).toBe("p");
  });

  test("a shorter wait that arrives later doesn't replace a longer one", async () => {
    const it = await account();
    const long = it.fake.addCipher(it.fake.login("Long", { password: "l" }));
    const short = it.fake.addCipher(it.fake.login("Short", { password: "s" }));
    const both = Promise.withResolvers<void>();
    const first = Promise.withResolvers<void>();
    let waiting = 0;
    it.intercept(async (path) => {
      if (!path.startsWith("/api/ciphers/")) return null;
      if ((waiting += 1) === 2) both.resolve();
      await both.promise;
      if (path.includes(long)) return limited(600);
      await first.promise;
      return limited(5);
    });
    const later = codeOf(it.read(short));
    expect(await codeOf(it.read(long))).toBe("provider_rate_limited");
    first.resolve();
    expect(await later).toBe("provider_rate_limited");
    it.intercept(null);
    it.pass(599_999);
    expect(await codeOf(it.read(long))).toBe("provider_rate_limited");
    it.pass(1);
    expect(await it.read(long)).toBe("l");
  });

  test("a 429 on the server's configuration stops the next requests too", async () => {
    const it = await account();
    const id = it.fake.addCipher(it.fake.login("Token", { password: "p" }));
    it.intercept((path) => (path.endsWith("/config") ? limited(20) : null));
    await codeOf(it.provider().listVaults(it.context()));
    const sent = it.fake.requests.length;
    expect(await codeOf(it.read(id))).toBe("provider_rate_limited");
    expect(it.fake.requests).toHaveLength(sent);
    it.intercept(null);
    it.pass(20_000);
    expect(await it.read(id)).toBe("p");
  });

  test("an answer read before a 429 is still used", async () => {
    const it = await account();
    const kept = it.fake.addCipher(it.fake.login("Kept", { password: "kept" }));
    const id = it.fake.addCipher(it.fake.login("Token", { password: "p" }));
    await it.read(kept);
    it.intercept((path) => (path.includes(id) ? new Response("{}", { status: 429 }) : null));
    expect(await codeOf(it.read(id))).toBe("provider_rate_limited");
    expect(await it.read(kept)).toBe("kept");
  });

  test("an outage while signing in is tried again at the next use", async () => {
    const it = await account();
    const id = it.fake.addCipher(it.fake.login("Token", { password: "p" }));
    it.fake.revokeTokens();
    it.intercept(refuse(() => new Response("", { status: 502 })).answer);
    expect(await codeOf(it.read(id))).toBe("provider_unavailable");
    it.intercept(null);
    expect(await it.read(id)).toBe("p");
  });

  test("another connection's refusal stops nobody else", async () => {
    const it = await account();
    const id = it.fake.addCipher(it.fake.login("Token", { password: "p" }));
    const other = createBitwardenVaultProvider({
      credentials: { ...it.credentials, clientSecret: "another-secret-0123456789" },
      connectionState: "other@1",
      fetch: it.fake.fetch,
    });
    expect(await codeOf(other.listVaults(it.context({ connectionId: "other" })))).toBe(
      "provider_auth_invalid",
    );
    expect(await it.read(id)).toBe("p");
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
