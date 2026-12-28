import { describe, expect, test } from "bun:test";
import { testSettings } from "@opengeni/testing/settings";
import type { CodexCredentialForRun, Database } from "@opengeni/db";
import { CodexReloginRequired } from "@opengeni/codex";
import { buildCodexTokenResolver, type CodexAuthDeps } from "@opengeni/db";

const db = {} as Database;
const settings = testSettings({ codexSubscriptionEnabled: true });

function makeCred(overrides: Partial<CodexCredentialForRun> = {}): CodexCredentialForRun {
  return {
    id: "cred_1",
    version: 1,
    workspaceId: "ws_1",
    tokens: { accessToken: "AC", refreshToken: "RF", idToken: "ID" },
    chatgptAccountId: "acct_1",
    scopes: null,
    planType: "pro",
    isFedramp: false,
    expiresAt: new Date(Date.now() + 60 * 60 * 1000), // fresh by default
    lastRefreshAt: new Date(),
    status: "active",
    lastError: null,
    exhaustedUntil: null,
    exhaustedKind: null,
    exhaustedRevision: 0,
    ...overrides,
  };
}

type Counts = {
  refresh: number;
  record: number;
  status: number;
  recordArgs: Array<{ id: string; version: number }>;
  plans: Array<string | null>;
};

/** `stored` answers whether the row still held the credential when it was written. */
function deps(
  overrides: Partial<CodexAuthDeps> = {},
  stored = true,
): { deps: CodexAuthDeps; counts: Counts } {
  const counts: Counts = { refresh: 0, record: 0, status: 0, recordArgs: [], plans: [] };
  const base: CodexAuthDeps = {
    loadCredential: async () => makeCred(),
    refresh: async () => {
      counts.refresh += 1;
      return { accessToken: "AC2", refreshToken: "RF2", idToken: "ID2" };
    },
    encrypt: () => "v1:enc",
    keyBytes: () => new Uint8Array(32),
    // Unit seam: production supplies the connection's refresh lease in
    // Postgres. These tests exercise resolver behavior without a database; the
    // refresh lease suite proves the exclusion between processes.
    withRefreshLease: async (_db, { id, version }, work) => {
      const exchanged = await work.exchange(new AbortController().signal);
      const recorded = await work.record(
        {
          persist: async ({ planType }) => {
            counts.record += 1;
            counts.recordArgs.push({ id, version });
            counts.plans.push(planType);
            return stored;
          },
          fail: async () => {
            counts.status += 1;
            return stored;
          },
        },
        exchanged,
      );
      return { status: "completed", recorded, exchanged };
    },
    ...overrides,
  };
  return { deps: base, counts };
}

describe("buildCodexTokenResolver", () => {
  test("returns the cached token without refreshing when not stale", async () => {
    const { deps: d, counts } = deps();
    const resolver = buildCodexTokenResolver(db, settings, "ws_fresh", "cred_1", d);
    const token = await resolver.getToken();
    expect(token.accessToken).toBe("AC");
    expect(token.credentialVersion).toBe(1);
    expect(counts.refresh).toBe(0);
  });

  test("refreshes and persists when the token is within the expiry window", async () => {
    const { deps: d, counts } = deps({
      loadCredential: async () => makeCred({ expiresAt: new Date(Date.now() - 1000) }),
    });
    const resolver = buildCodexTokenResolver(db, settings, "ws_stale", "cred_1", d);
    const token = await resolver.getToken();
    expect(token.accessToken).toBe("AC2");
    expect(token.credentialVersion).toBe(2);
    expect(counts.refresh).toBe(1);
    expect(counts.record).toBe(1);
  });

  test("single-flight: two concurrent getToken() trigger exactly one refresh", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { deps: d, counts } = deps({
      loadCredential: async () => makeCred({ expiresAt: new Date(Date.now() - 1000) }),
      refresh: async () => {
        counts.refresh += 1;
        await gate;
        return { accessToken: "AC2" };
      },
    });
    const resolver = buildCodexTokenResolver(db, settings, "ws_concurrent", "cred_1", d);
    const both = Promise.all([resolver.getToken(), resolver.getToken()]);
    release();
    const [a, b] = await both;
    expect(counts.refresh).toBe(1);
    expect(a.accessToken).toBe("AC2");
    expect(b.accessToken).toBe("AC2");
  });

  test("single-flight: a forced refresh concurrent with another refresh does not double-spend the token", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { deps: d, counts } = deps({
      loadCredential: async () => makeCred({ expiresAt: new Date(Date.now() - 1000) }),
      refresh: async () => {
        counts.refresh += 1;
        await gate;
        return { accessToken: "AC2" };
      },
    });
    const resolver = buildCodexTokenResolver(db, settings, "ws_force_concurrent", "cred_1", d);
    const both = Promise.all([resolver.refresh(), resolver.refresh()]); // two 401 retries at once
    release();
    await both;
    expect(counts.refresh).toBe(1); // coalesced -> the one-time refresh token spent once
  });

  test("a permanent refresh failure marks needs_relogin and rethrows", async () => {
    const { deps: d, counts } = deps({
      loadCredential: async () => makeCred({ expiresAt: new Date(Date.now() - 1000) }),
      refresh: async () => {
        counts.refresh += 1;
        throw new CodexReloginRequired("expired");
      },
    });
    const resolver = buildCodexTokenResolver(db, settings, "ws_relogin", "cred_1", d);
    await expect(resolver.getToken()).rejects.toBeInstanceOf(CodexReloginRequired);
    expect(counts.status).toBe(1);
  });

  test("a missing credential throws CodexReloginRequired", async () => {
    const { deps: d } = deps({ loadCredential: async () => null });
    const resolver = buildCodexTokenResolver(db, settings, "ws_missing", "cred_1", d);
    await expect(resolver.getToken()).rejects.toBeInstanceOf(CodexReloginRequired);
  });

  test("P1-c: the refresh write is compare-and-set on the loaded id+version", async () => {
    const { deps: d, counts } = deps({
      loadCredential: async () =>
        makeCred({ id: "cred_A", version: 7, expiresAt: new Date(Date.now() - 1000) }),
    });
    const resolver = buildCodexTokenResolver(db, settings, "ws_cas", "cred_1", d);
    await resolver.getToken();
    expect(counts.recordArgs).toEqual([{ id: "cred_A", version: 7 }]);
  });

  test("P1-c: a CAS miss (row changed under us) falls back to the now-active credential, no relogin", async () => {
    let load = 0;
    const { deps: d, counts } = deps(
      {
        // First load: the OLD credential (stale). After the failed CAS, a reload
        // returns the freshly RECONNECTED credential (new id, active).
        loadCredential: async () => {
          load += 1;
          return load === 1
            ? makeCred({ id: "cred_old", version: 1, expiresAt: new Date(Date.now() - 1000) })
            : makeCred({
                id: "cred_new",
                version: 1,
                tokens: { accessToken: "NEW", refreshToken: "RFn", idToken: "IDn" },
                status: "active",
              });
        },
      },
      false,
    ); // CAS miss
    const resolver = buildCodexTokenResolver(db, settings, "ws_reconnect", "cred_1", d);
    const token = await resolver.getToken();
    expect(token.accessToken).toBe("NEW"); // used the reconnected credential, not the stale rotation
    expect(counts.status).toBe(0); // never stamped needs_relogin on the new row
  });

  test("P1-c: a CAS miss with nothing active remaining surfaces relogin without marking the row", async () => {
    let load = 0;
    const { deps: d, counts } = deps(
      {
        loadCredential: async () => {
          load += 1;
          // The CAS miss reloads and sees that disconnect removed the row.
          return load === 1
            ? makeCred({ id: "cred_old", version: 3, expiresAt: new Date(Date.now() - 1000) })
            : null; // disconnected; nothing to fall back to
        },
      },
      false,
    ); // CAS miss
    const resolver = buildCodexTokenResolver(db, settings, "ws_reconnect_gone", "cred_1", d);
    await expect(resolver.getToken()).rejects.toBeInstanceOf(CodexReloginRequired);
    expect(counts.record).toBe(1);
    expect(counts.status).toBe(0);
  });

  test("P1-b: a reconnect's new row does NOT coalesce onto the old in-flight refresh", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let load = 0;
    const { deps: d, counts } = deps({
      loadCredential: async () => {
        load += 1;
        // first caller loads the old row; the second (post-reconnect) loads a new row id
        return makeCred({
          id: load === 1 ? "cred_old" : "cred_new",
          version: 1,
          expiresAt: new Date(Date.now() - 1000),
        });
      },
      refresh: async () => {
        counts.refresh += 1;
        await gate;
        return { accessToken: "AC2" };
      },
    });
    const resolver = buildCodexTokenResolver(db, settings, "ws_reconnect_inflight", "cred_1", d);
    const both = Promise.all([resolver.refresh(), resolver.refresh()]);
    release();
    await both;
    // Distinct credential instances → distinct single-flight keys → two refreshes,
    // NOT coalesced (the old behavior would have spent the new row's refresh onto
    // the old family).
    expect(counts.refresh).toBe(2);
  });
});

function idToken(planType: string | null): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${encode({ alg: "none" })}.${encode({
    "https://api.openai.com/auth": {
      chatgpt_account_id: "acct_1",
      ...(planType ? { chatgpt_plan_type: planType } : {}),
    },
  })}.sig`;
}

describe("Codex plan observation", () => {
  test("a token refresh persists the id_token's current plan with the rotated tokens", async () => {
    const { deps: d, counts } = deps({
      loadCredential: async () => makeCred({ expiresAt: new Date(Date.now() - 1000) }),
      refresh: async () => ({ accessToken: "AC2", refreshToken: "RF2", idToken: idToken("free") }),
    });
    const token = await buildCodexTokenResolver(
      db,
      settings,
      "ws_plan_refresh",
      "cred_1",
      d,
    ).getToken();
    expect(counts.plans).toEqual(["free"]);
    expect(token.planType).toBe("free");
  });

  test("a refresh without a rotated id_token leaves the recorded plan untouched", async () => {
    const { deps: d, counts } = deps({
      loadCredential: async () => makeCred({ expiresAt: new Date(Date.now() - 1000) }),
      refresh: async () => ({ accessToken: "AC2" }),
    });
    const token = await buildCodexTokenResolver(
      db,
      settings,
      "ws_plan_keep",
      "cred_1",
      d,
    ).getToken();
    expect(counts.plans).toEqual([null]);
    expect(token.planType).toBe("pro");
  });
});
